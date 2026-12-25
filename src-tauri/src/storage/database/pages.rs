use rusqlite::{params, OptionalExtension};
use serde::Deserialize;

use super::{map_conversation, map_message, Database};
use crate::errors::{AppError, AppResult};
use crate::models::chat::{Conversation, StoredMessage};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationCursor {
    id: String,
    pinned: bool,
    updated_at: i64,
}

impl Database {
    pub fn conversation_page(
        &self,
        limit: i64,
        after: Option<&ConversationCursor>,
    ) -> AppResult<Vec<Conversation>> {
        self.with_conn(|conn| {
            let mut query = conn.prepare(
                "SELECT c.id, c.title, c.provider_id, c.model_key, c.system_prompt,
                        c.pinned, c.created_at, c.updated_at,
                        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id),
                        c.summary, c.summary_message_count, c.summary_covered_message_id, c.role_id
                   FROM conversations c
                  WHERE ?1 IS NULL OR (c.pinned,c.updated_at,c.id) < (?2,?3,?1)
                  ORDER BY c.pinned DESC,c.updated_at DESC,c.id DESC LIMIT ?4",
            )?;
            let rows = query.query_map(
                params![
                    after.map(|c| &c.id),
                    after.map(|c| c.pinned),
                    after.map(|c| c.updated_at),
                    limit
                ],
                map_conversation,
            )?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub fn message_page(
        &self,
        conversation_id: &str,
        cursor: Option<&str>,
        include_cursor: bool,
        limit: i64,
    ) -> AppResult<(Vec<StoredMessage>, bool)> {
        self.with_conn(|conn| {
            let anchor = cursor
                .map(|id| {
                    conn.query_row(
                    "SELECT created_at,rowid FROM messages WHERE id = ?1 AND conversation_id = ?2",
                    params![id, conversation_id],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
                ).optional()?.ok_or_else(|| AppError::invalid("找不到目标消息"))
                })
                .transpose()?;
            let mut query = conn.prepare(
                "SELECT m.id, m.conversation_id, m.role, m.content, m.reasoning, m.provider_id,
                        m.model_key, m.input_tokens, m.output_tokens, m.created_at,
                        m.status, m.error_json, m.images_json,
                        m.generation_kind
                   FROM messages m
                  WHERE m.conversation_id = ?1 AND
                        (?2 IS NULL OR (m.created_at,m.rowid) < (?2,?3)
                         OR (?4 AND (m.created_at,m.rowid) = (?2,?3)))
                  ORDER BY m.created_at DESC,m.rowid DESC LIMIT ?5",
            )?;
            let rows = query.query_map(
                params![
                    conversation_id,
                    anchor.map(|a| a.0),
                    anchor.map(|a| a.1),
                    include_cursor,
                    limit + 1
                ],
                |row| {
                    let mut message = map_message(row)?;
                    if row.get::<_, Option<String>>(13)?.as_deref() == Some("image")
                        || (message.role == "assistant" && !message.images.is_empty())
                    {
                        message.generation_kind = Some("image".to_owned());
                    }
                    Ok(message)
                },
            )?;
            let mut messages = rows.collect::<rusqlite::Result<Vec<_>>>()?;
            let has_older = messages.len() > limit as usize;
            messages.truncate(limit as usize);
            messages.reverse();
            Ok((messages, has_older))
        })
    }

    pub fn conversation_of_message(&self, id: &str) -> AppResult<String> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT conversation_id FROM messages WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| AppError::invalid("消息不存在"))
        })
    }
}
