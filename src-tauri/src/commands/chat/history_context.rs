use std::collections::HashMap;
use std::time::Duration;

use tauri::{AppHandle, Manager};
use tokio_util::sync::CancellationToken;

use crate::agent::{context, summary};
use crate::api::{complete, openai};
use crate::errors::{code, AppError, AppResult};
use crate::models::chat::{AcceptedTurn, ChatEvent, ChatMessage, MessageStatus};
use crate::storage::database::{Database, HistoryMessage, SummarySnapshot};

use super::{attach_images, EventEmitter};

pub(super) struct HistoryContext<'a> {
    pub db: &'a Database,
    pub client: &'a reqwest::Client,
    pub url: &'a str,
    pub api_key: &'a str,
    pub model: &'a str,
    pub token: &'a CancellationToken,
    pub emitter: &'a EventEmitter,
    pub request_id: &'a str,
    pub budget: usize,
    pub overhead: usize,
    pub logs: &'a crate::diagnostics::LogBuffer,
}

impl HistoryContext<'_> {
    pub async fn fit(
        &self,
        accepted: &AcceptedTurn,
        include_reply: bool,
    ) -> AppResult<context::FittedContext> {
        let mut stored = self.db.summary_snapshot(&accepted.conversation_id)?;
        let budget_for_history = self.budget.saturating_sub(self.overhead);
        let boundary = stored.boundary.as_deref().filter(|_| {
            !stored.text.trim().is_empty() && summary_within_limit(&stored.text, self.budget)
        });
        let message_costs = |messages: &[HistoryMessage]| {
            let ids = messages
                .iter()
                .filter_map(|entry| entry.message.id.as_deref())
                .collect::<Vec<_>>();
            let image_costs = self.db.image_token_costs(&accepted.conversation_id, &ids)?;
            let costs: Vec<usize> = messages
                .iter()
                .map(|entry| {
                    let message = &entry.message;
                    context::estimate_message_tokens(message)
                        + image_costs
                            .get(message.id.as_deref().unwrap_or_default())
                            .copied()
                            .unwrap_or_default()
                })
                .collect();
            Ok::<_, AppError>((costs, image_costs))
        };
        let mut tail = None;
        if boundary.is_some() {
            if let Some(messages) = self.db.turn_context(accepted, include_reply, boundary)? {
                let (costs, images) = message_costs(&messages)?;
                // A tail without a bound turn cannot rule out a covered recent turn.
                let recent = RecentHistory::new(&messages);
                if recent.complete.is_some()
                    && self
                        .budget_after_summary(&recent, &costs, 0, &stored.text)
                        .is_some()
                {
                    tail = Some((messages, costs, images));
                }
            }
        }
        let skip_covered = tail.is_some();
        let (messages, costs, image_costs) = match tail {
            Some(tail) => tail,
            None => {
                let messages = self
                    .db
                    .turn_context(accepted, include_reply, None)?
                    .filter(|messages| !messages.is_empty())
                    .ok_or_else(|| AppError::invalid("找不到本轮问题"))?;
                let (costs, images) = message_costs(&messages)?;
                (messages, costs, images)
            }
        };
        let (mut covered, mut text) = match belongs_to_prefix(&messages, stored.boundary.as_deref())
        {
            Some(covered) if !stored.text.trim().is_empty() => (covered, stored.text.clone()),
            _ if skip_covered => (0, stored.text.clone()),
            _ => (0, String::new()),
        };
        let recent = RecentHistory::new(&messages);
        let skipped = if skip_covered { stored.count } else { 0 };
        let raw_cost = costs[covered..].iter().sum::<usize>();
        let use_estimate = self.overhead + raw_cost + summary_cost(&text);
        if let Some(raw_budget) = self
            .budget_after_summary(&recent, &costs, covered, &text)
            .filter(|&budget| raw_cost > budget)
        {
            let mut tail = HistoryTail {
                start: covered,
                cost: raw_cost,
                omitted: Vec::new(),
            };
            tail.trim_cancelled(&messages, &costs, recent.current, raw_budget);
            // If every other message still fits, there is no older raw interval to roll up.
            if tail.cost <= raw_budget {
                let mut fitted = self.assemble(&messages, tail, covered, &text)?;
                fitted.summarized += skipped;
                return Ok(fitted);
            }
        }
        let rebuild = !summary_within_limit(&text, self.budget)
            || recent.is_covered(&costs, covered, budget_for_history);
        if rebuild || use_estimate * 10 >= self.budget * 9 {
            let from = if rebuild { 0 } else { covered };
            let frame = summary_cost("x");
            let with_summary = budget_for_history.saturating_sub(self.budget / 10 + frame);
            let recent_budget = (self.budget / 4)
                .min(with_summary)
                .max(recent.required_cost(&costs, budget_for_history));
            let tail = recent.select(&messages, &costs, from, recent_budget);
            let output_limit =
                (self.budget / 10).min(budget_for_history.saturating_sub(tail.cost + frame));
            let result = if output_limit == 0 {
                Ok(())
            } else {
                self.compress(
                    accepted,
                    &mut stored,
                    &messages,
                    &image_costs,
                    from..tail.start,
                    if rebuild { "" } else { &text },
                    rebuild,
                    output_limit,
                )
                .await
            };
            match result {
                Ok(()) => {}
                Err(error) if error.code == code::CANCELLED => return Err(error),
                Err(error) => self.logs.record(
                    "summary",
                    format!("{} · {}", accepted.request_id, error.code),
                ),
            }
            if let Some(index) = belongs_to_prefix(&messages, stored.boundary.as_deref()) {
                covered = index;
                text = stored.text;
            }
        }
        let mut fitted = self.fit_tail(&messages, &costs, recent, covered, &text)?;
        fitted.summarized += skipped;
        Ok(fitted)
    }

    fn fit_tail(
        &self,
        messages: &[HistoryMessage],
        costs: &[usize],
        recent: RecentHistory,
        mut covered: usize,
        text: &str,
    ) -> AppResult<context::FittedContext> {
        let available = self.budget.saturating_sub(self.overhead);
        if costs[recent.current..].iter().sum::<usize>() > available {
            return Err(AppError::invalid("当前问题、附件和模型指令超过输入预算"));
        }
        let (raw_budget, text) = match self.budget_after_summary(&recent, costs, covered, text) {
            Some(raw_budget) => (raw_budget, text),
            None => {
                covered = 0;
                (available, "")
            }
        };
        let tail = recent.select(messages, costs, covered, raw_budget);
        self.assemble(messages, tail, covered, text)
    }

    fn budget_after_summary(
        &self,
        recent: &RecentHistory,
        costs: &[usize],
        covered: usize,
        text: &str,
    ) -> Option<usize> {
        let available = self.budget.saturating_sub(self.overhead);
        if text.trim().is_empty()
            || !summary_within_limit(text, self.budget)
            || recent.is_covered(costs, covered, available)
        {
            return None;
        }
        available
            .checked_sub(summary_cost(text))
            .filter(|&budget| recent.required_cost(costs, available) <= budget)
    }

    fn assemble(
        &self,
        messages: &[HistoryMessage],
        tail: HistoryTail,
        covered: usize,
        text: &str,
    ) -> AppResult<context::FittedContext> {
        let mut output = Vec::new();
        if let Some(summary) = context::summary_message(text) {
            output.push(summary);
        }
        output.extend(
            messages
                .iter()
                .enumerate()
                .skip(tail.start)
                .filter(|(index, _)| tail.omitted.binary_search(index).is_err())
                .map(|(_, entry)| entry.message.clone()),
        );
        attach_images(self.db, &mut output)?;
        Ok(context::FittedContext {
            messages: output,
            dropped: tail.start - covered + tail.omitted.len(),
            summarized: covered,
            estimated_tokens: self.overhead + summary_cost(text) + tail.cost,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn compress(
        &self,
        turn: &AcceptedTurn,
        stored: &mut SummarySnapshot,
        messages: &[HistoryMessage],
        image_costs: &std::collections::HashMap<String, usize>,
        interval: std::ops::Range<usize>,
        previous: &str,
        rebuild: bool,
        output_limit: usize,
    ) -> AppResult<()> {
        let previous_limit = output_limit.max(context::estimate_tokens(previous));
        let chunk_budget = (self
            .budget
            .saturating_sub(output_limit + previous_limit + 256))
        .min(summary::MAX_SUMMARY_INPUT_TOKENS);
        let mut text = previous.to_owned();
        let mut block = Vec::new();
        let mut cost = 0;
        let mut complete = None;
        for entry in &messages[interval.clone()] {
            let message = &entry.message;
            let id = message
                .id
                .as_deref()
                .ok_or_else(|| AppError::internal("摘要消息缺少 ID"))?;
            let mut body = message.content.clone();
            if image_costs.contains_key(id) {
                body.push_str("\n（此消息附有图片）");
            }
            let mut remaining = body.as_str();
            while !remaining.is_empty() {
                let (piece, rest) = take_chunk(remaining, chunk_budget);
                let entry = ChatMessage {
                    role: message.role.clone(),
                    content: piece.to_owned(),
                    ..ChatMessage::default()
                };
                let estimate = context::estimate_message_tokens(&entry) + 8;
                if !block.is_empty() && cost + estimate > chunk_budget {
                    text = self.merge(&text, &block, output_limit).await?;
                    if let Some(boundary) = complete.take().filter(|_| !rebuild) {
                        self.commit(turn, stored, &text, boundary)?;
                    }
                    block.clear();
                    cost = 0;
                }
                block.push(entry);
                cost += estimate;
                remaining = rest;
                // Any incomplete message in this block prevents advancing its prefix.
                complete = remaining.is_empty().then_some(id);
            }
        }
        if !block.is_empty() {
            text = self.merge(&text, &block, output_limit).await?;
            if let Some(boundary) = complete {
                self.commit(turn, stored, &text, boundary)?;
            }
        }
        Ok(())
    }

    async fn merge(
        &self,
        previous: &str,
        block: &[ChatMessage],
        limit: usize,
    ) -> AppResult<String> {
        let messages = summary::build_summary_messages(previous, block);
        let estimate: usize = messages.iter().map(context::estimate_message_tokens).sum();
        if estimate + limit > self.budget {
            return Err(AppError::invalid("摘要输入超过模型预算"));
        }
        let body = openai::build_completion_body(self.model, &messages, None, Some(limit as u32));
        let response = tokio::select! {
            biased;
            _ = self.token.cancelled() => return Err(AppError::new(code::CANCELLED, "已取消摘要")),
            response = complete::complete_once(self.client, self.url, self.api_key, &body, Duration::from_secs(45)) => response?,
        };
        if response.trim().is_empty() || context::estimate_tokens(&response) > limit {
            return Err(AppError::invalid("模型返回了空摘要或超出摘要预算"));
        }
        Ok(response.trim().to_owned())
    }

    fn commit(
        &self,
        turn: &AcceptedTurn,
        stored: &mut SummarySnapshot,
        text: &str,
        boundary: &str,
    ) -> AppResult<()> {
        if self.token.is_cancelled() {
            return Err(AppError::new(code::CANCELLED, "已取消摘要"));
        }
        if !self
            .db
            .advance_summary(&turn.conversation_id, stored, text, boundary)?
        {
            return Err(AppError::new("summary_changed", "摘要所依据的历史已变更"));
        }
        stored.boundary = Some(boundary.to_owned());
        stored.text = text.to_owned();
        self.emitter.emit(ChatEvent::SummaryUpdated {
            request_id: self.request_id.to_owned(),
            conversation_id: turn.conversation_id.clone(),
        });
        Ok(())
    }
}

pub(super) struct BackgroundSummary {
    pub client: reqwest::Client,
    pub db: Database,
    pub url: String,
    pub api_key: String,
    pub model: String,
    pub budget: usize,
    pub overhead: usize,
}

impl BackgroundSummary {
    pub fn schedule(self, app: &AppHandle, turn: AcceptedTurn, revision: i64) {
        let state = app.state::<crate::state::AppState>();
        let scheduler = state.scheduler.clone();
        let id = crate::storage::new_id("summary_");
        let token = CancellationToken::new();
        let Ok(registration) =
            state.register_task(&id, Some(&turn.conversation_id), token.clone(), true)
        else {
            return;
        };
        let slot = scheduler.enqueue_background();
        let logs = state.logs.clone();
        let emitter = EventEmitter::new(app.clone());
        tauri::async_runtime::spawn(async move {
            let Some(_slot) = slot.start(&token).await else {
                return;
            };
            let Ok(_access) = scheduler.write(&turn.conversation_id) else {
                return;
            };
            let Ok(current) = self.db.summary_snapshot(&turn.conversation_id) else {
                return;
            };
            if current.revision != revision || token.is_cancelled() {
                return;
            }
            registration.mark_running();
            let context = HistoryContext {
                db: &self.db,
                client: &self.client,
                url: &self.url,
                api_key: &self.api_key,
                model: &self.model,
                token: &token,
                emitter: &emitter,
                request_id: &id,
                budget: self.budget,
                overhead: self.overhead,
                logs: &logs,
            };
            let _ = context.fit(&turn, true).await;
        });
    }
}

fn belongs_to_prefix(messages: &[HistoryMessage], boundary: Option<&str>) -> Option<usize> {
    let id = boundary?;
    messages
        .iter()
        .take(messages.len().saturating_sub(1))
        .position(|entry| entry.message.id.as_deref() == Some(id))
        .map(|index| index + 1)
}

struct RecentHistory {
    current: usize,
    complete: Option<(usize, usize)>,
}

struct HistoryTail {
    start: usize,
    cost: usize,
    omitted: Vec<usize>,
}

impl HistoryTail {
    fn trim_cancelled(
        &mut self,
        messages: &[HistoryMessage],
        costs: &[usize],
        end: usize,
        budget: usize,
    ) {
        for (index, entry) in messages.iter().enumerate().take(end).skip(self.start) {
            if self.cost <= budget {
                break;
            }
            if entry.message.role == "assistant" && entry.status == MessageStatus::Cancelled {
                self.omitted.push(index);
                self.cost -= costs[index];
            }
        }
    }
}

impl RecentHistory {
    fn new(messages: &[HistoryMessage]) -> Self {
        let current = messages
            .iter()
            .rposition(|entry| entry.message.role == "user")
            .unwrap_or_else(|| messages.len().saturating_sub(1));
        let mut replies = HashMap::new();
        for (index, entry) in messages[..current].iter().enumerate().rev() {
            if entry.message.role == "user" {
                if let Some(reply) = entry.message.id.as_deref().and_then(|id| replies.get(id)) {
                    return Self {
                        current,
                        complete: Some((index, *reply)),
                    };
                }
            } else if entry.message.role == "assistant" && entry.status == MessageStatus::Ok {
                if let Some(question_id) = entry.reply_to_message_id.as_deref() {
                    replies.entry(question_id).or_insert(index);
                }
            }
        }
        Self {
            current,
            complete: None,
        }
    }

    fn fitting_turn(&self, costs: &[usize], budget: usize) -> Option<(usize, usize)> {
        let current_cost: usize = costs[self.current..].iter().sum();
        self.complete
            .filter(|&(question, reply)| current_cost + costs[question] + costs[reply] <= budget)
    }

    fn is_covered(&self, costs: &[usize], covered: usize, budget: usize) -> bool {
        self.current < covered
            || self
                .fitting_turn(costs, budget)
                .is_some_and(|(question, _)| question < covered)
    }

    fn required_cost(&self, costs: &[usize], budget: usize) -> usize {
        let current_cost: usize = costs[self.current..].iter().sum();
        current_cost
            + self
                .fitting_turn(costs, budget)
                .map_or(0, |(question, reply)| costs[question] + costs[reply])
    }

    fn select(
        &self,
        messages: &[HistoryMessage],
        costs: &[usize],
        from: usize,
        budget: usize,
    ) -> HistoryTail {
        let current_cost = costs[self.current..].iter().sum::<usize>();
        let mut tail = HistoryTail {
            start: self.current,
            cost: current_cost,
            omitted: Vec::new(),
        };
        if let Some((question, reply)) = self
            .fitting_turn(costs, budget)
            .filter(|&(question, _)| question >= from)
        {
            tail.start = question;
            tail.cost = costs[question..].iter().sum();
            tail.trim_cancelled(messages, costs, self.current, budget);
            if tail.cost > budget {
                // Keep both messages of the bound turn even if an intervening input is oversized.
                tail.cost = current_cost + costs[question] + costs[reply];
                tail.omitted.clear();
                for index in (question + 1..self.current).rev() {
                    if index == reply {
                        continue;
                    }
                    if messages[index].message.role == "user" && tail.cost + costs[index] <= budget
                    {
                        tail.cost += costs[index];
                    } else {
                        tail.omitted.push(index);
                    }
                }
                tail.omitted.reverse();
            }
        }
        while let Some(prior) = messages[from..tail.start]
            .iter()
            .rposition(|entry| entry.message.role == "user")
        {
            let prior = from + prior;
            let cost: usize = costs[prior..tail.start].iter().sum();
            if tail.cost + cost > budget {
                break;
            }
            tail.cost += cost;
            tail.start = prior;
        }
        tail
    }
}

fn summary_within_limit(text: &str, budget: usize) -> bool {
    context::estimate_tokens(text) <= budget / 10
}

fn summary_cost(text: &str) -> usize {
    context::summary_message(text)
        .as_ref()
        .map_or(0, context::estimate_message_tokens)
}

fn take_chunk(text: &str, budget: usize) -> (&str, &str) {
    // One token per scalar is a conservative bound, including non-CJK text.
    let split = text
        .char_indices()
        .nth(budget.saturating_sub(12).max(1))
        .map_or(text.len(), |(index, _)| index);
    text.split_at(split)
}
