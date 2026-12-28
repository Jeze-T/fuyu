use std::time::Duration;

use tauri::{AppHandle, Manager};
use tokio_util::sync::CancellationToken;

use crate::agent::{context, summary};
use crate::api::{complete, openai};
use crate::errors::{code, AppError, AppResult};
use crate::models::chat::{AcceptedTurn, ChatEvent, ChatMessage};
use crate::storage::database::{Database, SummarySnapshot};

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
        let oversized = context::estimate_tokens(&stored.text) > self.budget / 10;
        let boundary = stored
            .boundary
            .as_deref()
            .filter(|_| !oversized && !stored.text.trim().is_empty());
        let message_costs = |messages: &[ChatMessage]| {
            let ids = messages
                .iter()
                .filter_map(|message| message.id.as_deref())
                .collect::<Vec<_>>();
            let image_costs = self.db.image_token_costs(&accepted.conversation_id, &ids)?;
            let costs: Vec<usize> = messages
                .iter()
                .map(|message| {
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
                if let Some(current) = costs.last() {
                    let protected = recent_complete_cost(&messages, &costs, 0)
                        .filter(|cost| *cost <= budget_for_history)
                        .unwrap_or(*current);
                    if protected + summary_cost(&stored.text) <= budget_for_history {
                        tail = Some((messages, costs, images));
                    }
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
        let skipped = if skip_covered { stored.count } else { 0 };
        let use_estimate =
            self.overhead + costs[covered..].iter().sum::<usize>() + summary_cost(&text);
        let rebuild = context::estimate_tokens(&text) > self.budget / 10;
        if rebuild || use_estimate * 10 >= self.budget * 9 {
            let from = if rebuild { 0 } else { covered };
            let whole_turn = recent_complete_cost(&messages, &costs, from)
                .filter(|cost| *cost <= budget_for_history)
                .unwrap_or(0);
            let frame = summary_cost("x");
            let with_summary = budget_for_history.saturating_sub(self.budget / 10 + frame);
            let recent_budget = (self.budget / 4).min(with_summary).max(whole_turn);
            let recent = first_turn_to_keep(&messages, &costs, from, recent_budget);
            let tail_cost = costs[recent..].iter().sum::<usize>();
            let output_limit =
                (self.budget / 10).min(budget_for_history.saturating_sub(tail_cost + frame));
            let result = if output_limit == 0 {
                Ok(())
            } else {
                self.compress(
                    accepted,
                    &mut stored,
                    &messages,
                    &image_costs,
                    from..recent,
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
        let mut fitted = self.fit_tail(&messages, &costs, covered, &text)?;
        fitted.summarized += skipped;
        Ok(fitted)
    }

    fn fit_tail(
        &self,
        messages: &[ChatMessage],
        costs: &[usize],
        mut covered: usize,
        text: &str,
    ) -> AppResult<context::FittedContext> {
        let last_cost = costs
            .last()
            .copied()
            .ok_or_else(|| AppError::invalid("找不到本轮问题"))?;
        if self.overhead + last_cost > self.budget {
            return Err(AppError::invalid("当前问题、附件和模型指令超过输入预算"));
        }
        let summary = context::summary_message(text);
        let available = self.budget - self.overhead;
        let protected = recent_complete_cost(messages, costs, covered)
            .filter(|cost| *cost <= available)
            .unwrap_or(last_cost);
        let include_summary = protected + summary_cost(text) <= available;
        if !include_summary {
            covered = 0;
        }
        let mut used = self.overhead
            + if include_summary {
                summary_cost(text)
            } else {
                0
            };
        let tail = first_turn_to_keep(messages, costs, covered, self.budget.saturating_sub(used));
        used += costs[tail..].iter().sum::<usize>();
        let mut output = Vec::new();
        if let Some(summary) = summary.filter(|_| include_summary) {
            output.push(summary);
        }
        output.extend_from_slice(&messages[tail..]);
        attach_images(self.db, &mut output)?;
        Ok(context::FittedContext {
            messages: output,
            dropped: tail - covered,
            summarized: covered,
            estimated_tokens: used,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn compress(
        &self,
        turn: &AcceptedTurn,
        stored: &mut SummarySnapshot,
        messages: &[ChatMessage],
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
        for message in &messages[interval.clone()] {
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

fn belongs_to_prefix(messages: &[ChatMessage], boundary: Option<&str>) -> Option<usize> {
    let id = boundary?;
    messages
        .iter()
        .take(messages.len().saturating_sub(1))
        .position(|message| message.id.as_deref() == Some(id))
        .map(|index| index + 1)
}

fn first_turn_to_keep(
    messages: &[ChatMessage],
    costs: &[usize],
    from: usize,
    budget: usize,
) -> usize {
    let mut start = messages[from..]
        .iter()
        .rposition(|message| message.role == "user")
        .map_or(messages.len() - 1, |index| index + from);
    let mut used = costs[start..].iter().sum::<usize>();
    while let Some(prior) = messages[from..start]
        .iter()
        .rposition(|message| message.role == "user")
    {
        let prior = from + prior;
        let cost: usize = costs[prior..start].iter().sum();
        if used + cost > budget {
            break;
        }
        used += cost;
        start = prior;
    }
    start
}

fn recent_complete_cost(messages: &[ChatMessage], costs: &[usize], from: usize) -> Option<usize> {
    let mut users = (from..messages.len())
        .rev()
        .filter(|&index| messages[index].role == "user");
    let mut end = users.next()?;
    for start in users {
        if messages[start + 1..end]
            .iter()
            .any(|message| message.role == "assistant")
        {
            return Some(costs[start..].iter().sum());
        }
        end = start;
    }
    None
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
