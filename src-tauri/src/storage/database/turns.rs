use rusqlite::{params, Connection, OptionalExtension};

use super::{encode_images, Database, DEFAULT_CONVERSATION_TITLE};
use crate::errors::{AppError, AppResult};
use crate::models::chat::{AcceptedTurn, ChatMessage, ChatSubmitRequest, MessageStatus, TurnMode};
use crate::storage::{new_id, now_ms};

pub struct TurnTarget<'a> {
    pub conversation_id: &'a str,
    pub provider_id: &'a str,
    pub model_key: &'a str,
}

pub struct AdmittedOutput<'a> {
    pub content: &'a str,
    pub reasoning: Option<&'a str>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub images: &'a [String],
    pub status: MessageStatus,
    pub error: Option<&'a AppError>,
}

pub(crate) struct HistoryMessage {
    pub message: ChatMessage,
    pub status: MessageStatus,
    pub reply_to_message_id: Option<String>,
}

impl Database {
    pub fn admission(&self, request_id: &str) -> AppResult<Option<AcceptedTurn>> {
        self.with_conn(|conn| Ok(read_admission(conn, request_id)?.map(|(turn, _, _)| turn)))
    }

    pub fn replay_turn(&self, request: &ChatSubmitRequest) -> AppResult<Option<AcceptedTurn>> {
        self.with_conn(|conn| {
            let Some((turn, mode, target)) = read_admission(conn, &request.request_id)? else {
                return Ok(None);
            };
            if request
                .conversation_id
                .as_ref()
                .or(request.new_conversation_id.as_ref())
                != Some(&turn.conversation_id)
                || request.mode.as_str() != mode
                || request.target_message_id != target
            {
                return Err(AppError::invalid("请求 ID 已用于另一项操作"));
            }
            if !conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM conversations WHERE id = ?1)",
                [&turn.conversation_id],
                |row| row.get::<_, bool>(0),
            )? {
                return Err(AppError::invalid("原会话已删除，不能重放该请求"));
            }
            Ok(Some(turn))
        })
    }

    pub fn admit_turn(
        &self,
        target: &TurnTarget<'_>,
        request: &ChatSubmitRequest,
        adopted: Option<&str>,
    ) -> AppResult<AcceptedTurn> {
        let image_json = encode_images(&request.images)?;
        let interrupted = serde_json::to_string(
            &AppError::new("interrupted", "上次生成未完成，可以重试").retryable(true),
        )?;
        let id = target.conversation_id;
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            // A supplied new ID is an allocation, never an alias for an existing conversation.
            let now = now_ms();
            if request.conversation_id.is_none() {
                let was_deleted: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM deleted_conversations WHERE id = ?1)",
                    [id],
                    |row| row.get(0),
                )?;
                if was_deleted {
                    return Err(AppError::invalid("原会话已删除，不能重放该请求"));
                }
                tx.execute(
                    "INSERT INTO conversations
                       (id, title, provider_id, model_key, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
                    params![id, DEFAULT_CONVERSATION_TITLE, request.provider_id, request.model_key, now],
                )?;
            }
            let (user_id, reply_id) = match request.mode {
                TurnMode::Send | TurnMode::Image | TurnMode::Adopt => {
                    let user_id = new_id("msg_");
                    let reply_id = new_id("msg_");
                    tx.execute(
                        "INSERT INTO messages (id, conversation_id, role, content, images_json, created_at)
                         VALUES (?1, ?2, 'user', ?3, ?4, ?5)",
                        params![user_id, id, request.content, image_json, now],
                    )?;
                    insert_reply(&tx, target, &reply_id, adopted, &interrupted)?;
                    if request.mode == TurnMode::Image {
                        tx.execute("UPDATE messages SET generation_kind = 'image' WHERE id = ?1", [&reply_id])?;
                    }
                    (user_id, reply_id)
                }
                TurnMode::Retry | TurnMode::RetryImage | TurnMode::EditAndResend => {
                    replace_turn(&tx, target, request, &interrupted)?
                }
            };
            tx.execute(
                "INSERT OR REPLACE INTO reply_prompts(assistant_message_id, user_message_id)
                 VALUES (?1, ?2)",
                params![reply_id, user_id],
            )?;
            tx.execute(
                "INSERT INTO turn_admissions VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![request.request_id, id, request.mode.as_str(), request.target_message_id, user_id, reply_id],
            )?;
            tx.execute(
                "UPDATE conversations
                    SET updated_at = ?2,
                        title = CASE WHEN title = ?3 AND ?4 != '' THEN ?4 ELSE title END
                  WHERE id = ?1",
                params![id, now, DEFAULT_CONVERSATION_TITLE, title_from(&request.content)],
            )?;
            tx.commit()?;
            Ok(AcceptedTurn {
                request_id: request.request_id.clone(),
                conversation_id: id.to_owned(),
                user_message_id: user_id,
                assistant_message_id: reply_id,
                target_changed: false,
            })
        })
    }

    pub fn pending_user_input(
        &self,
        conversation_id: &str,
        request: &ChatSubmitRequest,
    ) -> AppResult<ChatMessage> {
        let (content, images) = match request.mode {
            TurnMode::Send | TurnMode::Image | TurnMode::Adopt => {
                (request.content.clone(), Some(request.images.clone()))
            }
            mode => {
                let target = request
                    .target_message_id
                    .as_deref()
                    .ok_or_else(|| AppError::invalid("缺少目标消息"))?;
                let (content, images) = self.with_conn(|conn| {
                    let user = if mode == TurnMode::EditAndResend {
                        target.to_owned()
                    } else {
                        user_for_reply(conn, conversation_id, target)?
                    };
                    conn.query_row(
                        "SELECT content,images_json FROM messages WHERE id = ?2 AND conversation_id = ?1 AND role = 'user'",
                        params![conversation_id, user],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                    ).optional()?.ok_or_else(|| AppError::invalid("找不到目标问题"))
                })?;
                let content = if mode == TurnMode::EditAndResend {
                    request.content.clone()
                } else {
                    content
                };
                (content, images.as_deref().and_then(super::decode_images))
            }
        };
        Ok(ChatMessage {
            role: "user".into(),
            content,
            images,
            ..ChatMessage::default()
        })
    }

    pub(crate) fn turn_context(
        &self,
        turn: &AcceptedTurn,
        include_reply: bool,
        after: Option<&str>,
    ) -> AppResult<Option<Vec<HistoryMessage>>> {
        let end = if include_reply {
            &turn.assistant_message_id
        } else {
            &turn.user_message_id
        };
        self.with_conn(|conn| {
            let position = |id: &str| {
                conn.query_row(
                    "SELECT created_at, rowid FROM messages WHERE conversation_id = ?1 AND id = ?2",
                    params![turn.conversation_id, id],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
                )
                .optional()
            };
            let end = position(end)?.ok_or_else(|| AppError::invalid("找不到本轮问题"))?;
            let start = if let Some(boundary) = after {
                let Some(start) = position(boundary)?.filter(|start| *start < end) else {
                    return Ok(None);
                };
                start
            } else {
                (i64::MIN, i64::MIN)
            };
            let mut query = conn.prepare(
                "SELECT m.id, m.role, m.content, m.status, p.user_message_id
                   FROM messages m LEFT JOIN reply_prompts p ON p.assistant_message_id = m.id
                  WHERE m.conversation_id = ?1
                    AND (m.created_at, m.rowid) > (?2, ?3) AND (m.created_at, m.rowid) <= (?4, ?5)
                    AND (m.content != '' OR m.images_json IS NOT NULL)
                  ORDER BY m.created_at, m.rowid",
            )?;
            let rows = query.query_map(
                params![turn.conversation_id, start.0, start.1, end.0, end.1],
                |row| {
                    Ok(HistoryMessage {
                        message: ChatMessage {
                            id: Some(row.get(0)?),
                            role: row.get(1)?,
                            content: row.get(2)?,
                            ..ChatMessage::default()
                        },
                        status: MessageStatus::from_db(&row.get::<_, String>(3)?),
                        reply_to_message_id: row.get(4)?,
                    })
                },
            )?;
            Ok(Some(rows.collect::<rusqlite::Result<_>>()?))
        })
    }

    pub fn finalize_turn(&self, turn: &AcceptedTurn, output: AdmittedOutput<'_>) -> AppResult<()> {
        let error_json = output.error.map(serde_json::to_string).transpose()?;
        let images = encode_images(output.images)?;
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let count = tx.execute(
                "UPDATE messages SET content = ?3, reasoning = ?4, images_json = ?5,
                        input_tokens = ?6, output_tokens = ?7, status = ?8, error_json = ?9
                  WHERE id = ?1 AND conversation_id = ?2",
                params![
                    turn.assistant_message_id,
                    turn.conversation_id,
                    output.content,
                    output.reasoning,
                    images,
                    output.input_tokens,
                    output.output_tokens,
                    output.status.as_str(),
                    error_json
                ],
            )?;
            if count != 1 {
                return Err(AppError::db("助手消息已不存在"));
            }
            tx.execute(
                "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
                params![turn.conversation_id, now_ms()],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn set_conversation_model(&self, target: &TurnTarget<'_>) -> AppResult<()> {
        self.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE conversations SET provider_id = ?2, model_key = ?3 WHERE id = ?1",
                params![target.conversation_id, target.provider_id, target.model_key],
            )?;
            if changed == 0 {
                return Err(AppError::invalid("会话不存在"));
            }
            Ok(())
        })
    }
}

fn read_admission(
    conn: &Connection,
    id: &str,
) -> rusqlite::Result<Option<(AcceptedTurn, String, Option<String>)>> {
    conn.query_row(
        "SELECT a.conversation_id, a.user_message_id, a.assistant_message_id, a.mode,
                a.target_message_id,
                u.id IS NULL OR r.id IS NULL OR c.id IS NULL
           FROM turn_admissions a
           LEFT JOIN conversations c ON c.id = a.conversation_id
           LEFT JOIN messages u ON u.id = a.user_message_id AND u.conversation_id = a.conversation_id AND u.role = 'user'
           LEFT JOIN messages r ON r.id = a.assistant_message_id AND r.conversation_id = a.conversation_id AND r.role = 'assistant'
          WHERE a.request_id = ?1",
        [id],
        |row| {
            Ok((
                AcceptedTurn {
                    request_id: id.to_owned(),
                    conversation_id: row.get(0)?,
                    user_message_id: row.get(1)?,
                    assistant_message_id: row.get(2)?,
                    target_changed: row.get(5)?,
                },
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )
    .optional()
}

fn insert_reply(
    conn: &Connection,
    target: &TurnTarget<'_>,
    id: &str,
    adopted: Option<&str>,
    interrupted: &str,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO messages (id, conversation_id, role, content, provider_id, model_key,
                              created_at, status, error_json)
         VALUES (?1, ?2, 'assistant', ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            id,
            target.conversation_id,
            adopted.unwrap_or_default(),
            target.provider_id,
            target.model_key,
            now_ms(),
            if adopted.is_some() { "ok" } else { "error" },
            adopted.is_none().then_some(interrupted)
        ],
    )?;
    Ok(())
}

fn replace_turn(
    conn: &Connection,
    target: &TurnTarget<'_>,
    request: &ChatSubmitRequest,
    interrupted: &str,
) -> AppResult<(String, String)> {
    let id = request
        .target_message_id
        .as_deref()
        .ok_or_else(|| AppError::invalid("缺少目标消息"))?;
    let conv = target.conversation_id;
    if request.mode == TurnMode::EditAndResend {
        let changed = conn.execute(
            "UPDATE messages SET content = ?3 WHERE id = ?1 AND conversation_id = ?2 AND role = 'user'",
            params![id, conv, request.content],
        )?;
        if changed == 0 {
            return Err(AppError::invalid("找不到要编辑的用户消息"));
        }
        conn.execute(
            "DELETE FROM messages WHERE conversation_id = ?1 AND
                 (created_at,rowid) > (SELECT created_at,rowid FROM messages WHERE id = ?2)",
            params![conv, id],
        )?;
        invalidate_summary(conn, conv)?;
        let reply_id = new_id("msg_");
        insert_reply(conn, target, &reply_id, None, interrupted)?;
        return Ok((id.to_owned(), reply_id));
    }

    let user_id = user_for_reply(conn, conv, id)?;
    let image_reply: bool = conn.query_row(
        "SELECT generation_kind IS 'image'
                OR CASE WHEN json_valid(images_json) THEN json_array_length(images_json) > 0 ELSE false END
           FROM messages WHERE id = ?1",
        [id],
        |row| row.get(0),
    )?;
    if image_reply != (request.mode == TurnMode::RetryImage) {
        return Err(AppError::invalid(
            "回复的生成类型已变化，请重新打开会话后重试",
        ));
    }
    if request.latest_only {
        let latest: String = conn.query_row(
            "SELECT id FROM messages WHERE conversation_id = ?1
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [conv],
            |row| row.get(0),
        )?;
        if latest != id {
            return Err(AppError::invalid("会话已有更新，请回到最新消息后重新生成"));
        }
    }
    conn.execute(
        "UPDATE messages SET content = '', reasoning = NULL, images_json = NULL,
                provider_id = ?2, model_key = ?3, input_tokens = NULL, output_tokens = NULL,
                status = 'error', error_json = ?4, generation_kind = ?5 WHERE id = ?1",
        params![
            id,
            target.provider_id,
            target.model_key,
            interrupted,
            (request.mode == TurnMode::RetryImage).then_some("image")
        ],
    )?;
    invalidate_summary(conn, conv)?;
    Ok((user_id, id.to_owned()))
}

fn user_for_reply(conn: &Connection, conversation_id: &str, reply: &str) -> AppResult<String> {
    let user = conn
        .query_row(
            "SELECT user_message_id FROM reply_prompts WHERE assistant_message_id = ?1",
            [reply],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .ok_or_else(|| AppError::invalid("未记录这条回答的原始问题，无法安全重试"))?;
    let intact = conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM messages u JOIN messages a ON a.id = ?3
             WHERE u.id = ?2 AND u.conversation_id = ?1 AND a.conversation_id = ?1
               AND u.role = 'user' AND a.role = 'assistant'
        )",
        params![conversation_id, user, reply],
        |row| row.get::<_, bool>(0),
    )?;
    intact
        .then_some(user)
        .ok_or_else(|| AppError::invalid("该回答的原始问题已删除"))
}

fn invalidate_summary(conn: &Connection, id: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE conversations SET summary = '', summary_message_count = 0,
                summary_covered_message_id = NULL WHERE id = ?1",
        [id],
    )?;
    Ok(())
}

fn title_from(content: &str) -> String {
    let mut chars = content.trim().chars();
    let mut title: String = chars.by_ref().take(24).collect();
    if chars.next().is_some() {
        title.push('…');
    }
    title
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Fixture(Database, PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(new_id("fuyu-admission-"));
            Self(Database::open(&path.join("floatai.db")).unwrap(), path)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if let Ok(empty) = Database::open(std::path::Path::new(":memory:")) {
                drop(std::mem::replace(&mut self.0, empty));
                let _ = std::fs::remove_dir_all(&self.1);
            }
        }
    }

    fn request() -> ChatSubmitRequest {
        ChatSubmitRequest {
            request_id: "request".into(),
            conversation_id: None,
            new_conversation_id: Some("conversation".into()),
            target_message_id: None,
            latest_only: false,
            mode: TurnMode::Send,
            content: "question".into(),
            images: vec![],
            provider_id: "provider".into(),
            model_key: "M1".into(),
            skill_id: None,
            enable_tools: false,
        }
    }

    fn target() -> TurnTarget<'static> {
        TurnTarget {
            conversation_id: "conversation",
            provider_id: "provider",
            model_key: "M1",
        }
    }

    #[test]
    fn deleted_conversation_cannot_be_recreated_by_a_first_turn_replay() {
        let fixture = Fixture::new();
        let request = request();
        fixture.0.admit_turn(&target(), &request, None).unwrap();
        let backup = fixture.0.export_backup().unwrap();
        fixture.0.delete_history(None, &[]).unwrap();

        let reopened = Database::open(&fixture.1.join("floatai.db")).unwrap();
        assert!(reopened.replay_turn(&request).unwrap().is_none());
        assert!(reopened.admit_turn(&target(), &request, None).is_err());
        assert!(reopened.get_conversation("conversation").unwrap().is_none());
        assert!(reopened.admission(&request.request_id).unwrap().is_none());
        assert_eq!(reopened.import_backup(&backup).unwrap().imported, 1);
    }

    #[test]
    fn backup_does_not_infer_legacy_prompt_from_compacted_rowids() {
        let fixture = Fixture::new();
        let source = &fixture.0;
        let turn = source.admit_turn(&target(), &request(), None).unwrap();
        // Older importers inserted the surviving messages in order without reply bindings.
        source
            .insert_message(
                "conversation",
                "user",
                "unanswered",
                &[],
                None,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        let orphan = source
            .insert_message(
                "conversation",
                "assistant",
                "reply to deleted question",
                &[],
                None,
                None,
                None,
                None,
                None,
            )
            .unwrap();

        let mut retry = request();
        retry.request_id = "retry-orphan".into();
        retry.mode = TurnMode::Retry;
        retry.conversation_id = Some("conversation".into());
        retry.new_conversation_id = None;
        retry.target_message_id = Some(orphan.clone());
        assert!(source.pending_user_input("conversation", &retry).is_err());
        assert!(source.admit_turn(&target(), &retry, None).is_err());
        assert!(source.admission(&retry.request_id).unwrap().is_none());
        assert_eq!(
            source
                .list_messages("conversation")
                .unwrap()
                .last()
                .unwrap()
                .content,
            "reply to deleted question"
        );

        let restored = Fixture::new();
        let backup = source.export_backup().unwrap();
        restored.0.import_backup(&backup).unwrap();
        restored
            .0
            .with_conn(|conn| {
                assert_eq!(
                    user_for_reply(conn, "conversation", &turn.assistant_message_id)?,
                    turn.user_message_id
                );
                assert!(user_for_reply(conn, "conversation", &orphan).is_err());
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn admission_replays_across_restart_and_completion_preserves_new_model_choice() {
        let fixture = Fixture::new();
        let request = request();
        let turn = fixture.0.admit_turn(&target(), &request, None).unwrap();
        let reopened = Database::open(&fixture.1.join("floatai.db")).unwrap();
        let history = reopened.list_messages("conversation").unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[1].error.as_ref().unwrap().code, "interrupted");
        assert_eq!(
            reopened
                .replay_turn(&request)
                .unwrap()
                .unwrap()
                .assistant_message_id,
            turn.assistant_message_id
        );
        reopened
            .set_conversation_model(&TurnTarget {
                model_key: "M2",
                ..target()
            })
            .unwrap();
        reopened
            .finalize_turn(
                &turn,
                AdmittedOutput {
                    content: "reply",
                    reasoning: None,
                    input_tokens: None,
                    output_tokens: None,
                    images: &[],
                    status: MessageStatus::Ok,
                    error: None,
                },
            )
            .unwrap();
        let history = reopened.list_messages("conversation").unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[1].id, turn.assistant_message_id);
        assert_eq!(history[1].model_key.as_deref(), Some("M1"));
        assert_eq!(
            reopened
                .get_conversation("conversation")
                .unwrap()
                .unwrap()
                .model_key,
            "M2"
        );
        reopened.delete_conversation("conversation").unwrap();
        assert!(reopened.replay_turn(&request).unwrap().is_none());
    }

    #[test]
    fn retry_never_uses_an_earlier_question_when_the_admitted_question_was_deleted() {
        let fixture = Fixture::new();
        let mut first = request();
        fixture.0.admit_turn(&target(), &first, None).unwrap();
        first.request_id = "follow-up".into();
        first.conversation_id = Some("conversation".into());
        first.new_conversation_id = None;
        first.content = "different question".into();
        let second = fixture.0.admit_turn(&target(), &first, None).unwrap();
        fixture.0.delete_message(&second.user_message_id).unwrap();
        first.mode = TurnMode::Retry;
        first.target_message_id = Some(second.assistant_message_id);
        assert!(fixture
            .0
            .pending_user_input("conversation", &first)
            .is_err());
        let backup = fixture.0.export_backup().unwrap();
        let restored = Database::open(std::path::Path::new(":memory:")).unwrap();
        restored.import_backup(&backup).unwrap();
        assert!(restored.pending_user_input("conversation", &first).is_err());
        assert!(restored.admission("follow-up").unwrap().is_none());
    }

    #[test]
    fn a_bound_v18_image_keeps_its_type_after_a_retry_clears_the_pixels() {
        let fixture = Fixture::new();
        let mut image = request();
        image.mode = TurnMode::Image;
        image.content = "draw".into();
        let turn = fixture.0.admit_turn(&target(), &image, None).unwrap();
        fixture
            .0
            .finalize_turn(
                &turn,
                AdmittedOutput {
                    content: "drawn",
                    reasoning: None,
                    input_tokens: None,
                    output_tokens: None,
                    images: &["data:image/png;base64,AAAA".into()],
                    status: MessageStatus::Ok,
                    error: None,
                },
            )
            .unwrap();
        fixture
            .0
            .with_conn(|conn| {
                conn.execute_batch("DROP TABLE reply_prompts; PRAGMA user_version = 18;")?;
                conn.execute(
                    "UPDATE messages SET generation_kind = NULL WHERE id = ?1",
                    [&turn.assistant_message_id],
                )?;
                Ok(())
            })
            .unwrap();

        let upgraded = Database::open(&fixture.1.join("floatai.db")).unwrap();
        let mut retry = request();
        retry.request_id = "retry-image".into();
        retry.mode = TurnMode::RetryImage;
        retry.conversation_id = Some(turn.conversation_id.clone());
        retry.new_conversation_id = None;
        retry.target_message_id = Some(turn.assistant_message_id.clone());
        upgraded.admit_turn(&target(), &retry, None).unwrap();
        let reopened = Database::open(&fixture.1.join("floatai.db")).unwrap();
        let (page, _) = reopened
            .message_page(&turn.conversation_id, None, false, 20)
            .unwrap();
        let output = page.last().unwrap();
        assert_eq!(output.id, turn.assistant_message_id);
        assert!(output.images.is_empty());
        assert_eq!(output.generation_kind.as_deref(), Some("image"));
        assert_eq!(
            reopened
                .pending_user_input(&turn.conversation_id, &retry)
                .unwrap()
                .content,
            "draw"
        );
    }

    #[test]
    fn latest_only_retry_leaves_a_historical_answer_intact() {
        let fixture = Fixture::new();
        let mut input = request();
        let original = fixture
            .0
            .admit_turn(&target(), &input, Some("original answer"))
            .unwrap();
        input.request_id = "later".into();
        input.conversation_id = Some("conversation".into());
        input.new_conversation_id = None;
        fixture
            .0
            .admit_turn(&target(), &input, Some("later answer"))
            .unwrap();
        input.mode = TurnMode::Retry;
        input.request_id = "regenerate".into();
        input.latest_only = true;
        input.target_message_id = Some(original.assistant_message_id);
        assert!(fixture.0.admit_turn(&target(), &input, None).is_err());
        assert_eq!(
            fixture.0.list_messages("conversation").unwrap()[1].content,
            "original answer"
        );
        assert!(fixture.0.admission("regenerate").unwrap().is_none());
    }

    #[test]
    fn failure_writing_the_receipt_rolls_back_every_record() {
        let fixture = Fixture::new();
        fixture.0.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER stop_admission BEFORE INSERT ON turn_admissions BEGIN SELECT RAISE(FAIL, 'fault'); END;",
            )?;
            Ok(())
        }).unwrap();
        assert!(fixture.0.admit_turn(&target(), &request(), None).is_err());
        assert!(fixture
            .0
            .get_conversation("conversation")
            .unwrap()
            .is_none());
        assert!(fixture.0.admission("request").unwrap().is_none());
        assert!(fixture.0.list_messages("conversation").unwrap().is_empty());
    }
}
