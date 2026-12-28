use rusqlite::params;

use super::Database;
use crate::agent::context::{IMAGE_BASE64_BYTES_PER_TOKEN, IMAGE_BASE64_SCALE, MIN_IMAGE_TOKENS};
use crate::errors::AppResult;

pub struct SummarySnapshot {
    pub revision: i64,
    pub text: String,
    pub boundary: Option<String>,
    pub count: usize,
}

impl Database {
    pub fn summary_snapshot(&self, id: &str) -> AppResult<SummarySnapshot> {
        self.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT history_revision, summary, summary_covered_message_id, summary_message_count
                 FROM conversations WHERE id = ?1",
                [id],
                |row| Ok(SummarySnapshot {
                    revision: row.get(0)?, text: row.get(1)?, boundary: row.get(2)?, count: row.get(3)?
                }),
            )?)
        })
    }

    pub fn advance_summary(
        &self,
        id: &str,
        expected: &SummarySnapshot,
        text: &str,
        boundary: &str,
    ) -> AppResult<bool> {
        self.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE conversations SET summary = ?4, summary_covered_message_id = ?5,
                    summary_message_count = (
                        SELECT COUNT(*) FROM messages m JOIN messages b ON b.id = ?5
                         WHERE m.conversation_id = ?1
                           AND (m.created_at,m.rowid) <= (b.created_at,b.rowid)
                    )
                  WHERE id = ?1 AND history_revision = ?2 AND summary_covered_message_id IS ?3
                    AND EXISTS (SELECT 1 FROM messages WHERE conversation_id = ?1 AND id = ?5)",
                params![id, expected.revision, expected.boundary, text, boundary],
            )?;
            Ok(changed != 0)
        })
    }

    pub fn image_token_costs(
        &self,
        conversation_id: &str,
        ids: &[&str],
    ) -> AppResult<std::collections::HashMap<String, usize>> {
        self.with_conn(|conn| {
            let mut query = conn.prepare(
                "SELECT m.id, SUM(MAX(?2, LENGTH(CAST(i.value AS BLOB)) * ?3 / ?4))
                   FROM messages m, json_each(
                     CASE WHEN json_valid(m.images_json)
                          THEN CASE WHEN json_type(m.images_json) = 'array' THEN m.images_json ELSE '[]' END
                          ELSE '[]' END
                   ) i
                  WHERE m.conversation_id = ?1 AND m.id IN (SELECT value FROM json_each(?5)) AND i.type = 'text'
                    AND i.value LIKE 'data:image/%' GROUP BY m.id",
            )?;
            let rows = query.query_map(
                params![conversation_id, MIN_IMAGE_TOKENS, IMAGE_BASE64_SCALE, IMAGE_BASE64_BYTES_PER_TOKEN, serde_json::to_string(ids)?],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_rejects_a_changed_history_revision_and_budgets_corrupt_legacy_images() {
        let db = Database::open(std::path::Path::new(":memory:")).unwrap();
        let conversation = db.create_conversation("provider", "model", None).unwrap();
        let id = db
            .insert_message(
                &conversation.id,
                "user",
                "old question",
                &[],
                None,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        let snapshot = db.summary_snapshot(&conversation.id).unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE messages SET images_json = 'not json' WHERE id = ?1",
                [&id],
            )?;
            Ok(())
        })
        .unwrap();
        assert!(db
            .image_token_costs(&conversation.id, &[&id])
            .unwrap()
            .is_empty());
        assert!(!db
            .advance_summary(&conversation.id, &snapshot, "old summary", &id)
            .unwrap());
        assert!(db
            .summary_snapshot(&conversation.id)
            .unwrap()
            .text
            .is_empty());
    }
}
