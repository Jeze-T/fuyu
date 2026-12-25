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
        messages: &[ChatMessage],
    ) -> AppResult<context::FittedContext> {
        if messages.is_empty() {
            return Err(AppError::invalid("找不到本轮问题"));
        }
        let mut stored = self.db.summary_snapshot(&accepted.conversation_id)?;
        let image_costs = self.db.image_token_costs(&accepted.conversation_id)?;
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
        let (mut covered, mut text) = match belongs_to_prefix(messages, stored.boundary.as_deref())
        {
            Some(covered) if !stored.text.trim().is_empty() => (covered, stored.text.clone()),
            _ => (0, String::new()),
        };
        let use_estimate =
            self.overhead + costs[covered..].iter().sum::<usize>() + summary_cost(&text);
        if use_estimate * 10 >= self.budget * 9 {
            let recent = first_turn_to_keep(messages, &costs, covered, self.budget / 4);
            let result = self
                .compress(
                    accepted,
                    &mut stored,
                    messages,
                    &image_costs,
                    covered,
                    recent,
                    &text,
                )
                .await;
            match result {
                Ok(()) => {}
                Err(error) if error.code == code::CANCELLED => return Err(error),
                Err(error) => self.logs.record(
                    "summary",
                    format!("{} · {}", accepted.request_id, error.code),
                ),
            }
            if let Some(index) = belongs_to_prefix(messages, stored.boundary.as_deref()) {
                covered = index;
                text = stored.text;
            }
        }
        self.fit_tail(messages, &costs, covered, &text)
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
        let include_summary = self.overhead + last_cost + summary_cost(text) <= self.budget;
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
        attach_images(self.db, &mut output);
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
        from: usize,
        until: usize,
        previous: &str,
    ) -> AppResult<()> {
        let output_limit = self.budget / 10;
        let chunk_budget = (self.budget.saturating_sub(output_limit * 2 + 256))
            .min(summary::MAX_SUMMARY_INPUT_TOKENS);
        let mut text = previous.to_owned();
        let mut block = Vec::new();
        let mut cost = 0;
        let mut complete = None;
        for message in &messages[from..until] {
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
                    if let Some(boundary) = complete.take() {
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
            let Ok(messages) = self.db.turn_context(&turn, true) else {
                return;
            };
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
            let _ = context.fit(&turn, &messages).await;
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
