//! 滚动摘要：把「最早那段装不下的历史」压缩成一段摘要，而不是直接丢掉。
//!
//! 为什么需要它：`context::fit_context` 的做法是「从最旧的开始丢」，聊久了
//! 用户会发现模型把前面说过的事**彻底忘了** —— 丢了就是真丢了。滚动摘要把
//! 那部分历史交给模型自己压成几段话留在提示词里，信息还在。
//!
//! 分工：**这里只做纯逻辑**（该不该摘要、要折叠哪一段、提示词怎么拼）。
//! 真正的网络调用在 `commands::chat` 里，落库在 `storage::database`。

use crate::models::chat::ChatMessage;

/// Maximum token budget for new transcript content in one summary request.
pub const MAX_SUMMARY_INPUT_TOKENS: usize = 12_000;

/// 拼出「请压缩这段历史」的请求消息。
///
/// `previous_summary` 非空时是**增量合并**：把新对话并进已有摘要，而不是
/// 从头重写 —— 否则每次摘要都要重读全部历史，成本和延迟都随会话长度增长。
pub fn build_summary_messages(
    previous_summary: &str,
    messages: &[ChatMessage],
) -> Vec<ChatMessage> {
    let instruction = if previous_summary.trim().is_empty() {
        "请把下面这段对话压缩成一段简洁的中文摘要。必须保留：用户的目标与偏好、\
         已经确认的事实与结论、尚未解决的问题、以及后续对话必须遵守的约束。\
         不要编造对话里没有的信息，不要写「用户说」这类转述，直接陈述要点。"
    } else {
        "下面是一份已有的对话摘要，以及之后新增的对话。请把新增内容合并进去，\
         输出一份更新后的完整摘要。同样保留目标、已确认的事实、未决问题与约束；\
         已有信息不要丢失，被推翻或过时的结论要更新。"
    };

    let mut transcript = String::new();
    for message in messages {
        let content = message.content.trim();
        if content.is_empty() {
            continue;
        }
        let speaker = match message.role.as_str() {
            "user" => "用户",
            "assistant" => "助手",
            other => other,
        };
        transcript.push_str(speaker);
        transcript.push('：');
        transcript.push_str(content);
        transcript.push('\n');
    }

    let mut body = String::new();
    if !previous_summary.trim().is_empty() {
        body.push_str("【已有摘要】\n");
        body.push_str(previous_summary.trim());
        body.push_str("\n\n");
    }
    body.push_str("【新增对话】\n");
    body.push_str(&transcript);
    body.push_str("\n请直接输出摘要正文，不要任何前缀或解释。");

    vec![
        ChatMessage {
            role: "system".to_string(),
            content: instruction.to_string(),
            ..Default::default()
        },
        ChatMessage {
            role: "user".to_string(),
            content: body,
            ..Default::default()
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.to_string(),
            content: content.to_string(),
            ..Default::default()
        }
    }

    /// 造一段「u/a 交替」的角色序列。
    #[test]
    fn summary_prompt_carries_previous_summary_and_transcript() {
        let messages = vec![msg("user", "我叫小明"), msg("assistant", "你好小明")];
        let fresh = build_summary_messages("", &messages);
        assert_eq!(fresh.len(), 2);
        assert_eq!(fresh[0].role, "system");
        assert!(fresh[1].content.contains("我叫小明"));
        assert!(fresh[1].content.contains("助手：你好小明"));
        assert!(!fresh[1].content.contains("已有摘要"));

        let merged = build_summary_messages("用户叫小明。", &messages);
        assert!(merged[1].content.contains("【已有摘要】"));
        assert!(merged[1].content.contains("用户叫小明。"));
    }

    #[test]
    fn empty_messages_are_skipped_in_the_transcript() {
        let messages = vec![msg("user", "  "), msg("assistant", "有内容")];
        let built = build_summary_messages("", &messages);
        assert!(!built[1].content.contains("用户："));
        assert!(built[1].content.contains("有内容"));
    }
}
