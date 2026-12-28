//! 一问多答（模型对比）的后端。
//!
//! 对比本身**不需要新命令**：它复用 `chat_send`，只是：
//! - `conversationId: null` → 后端在没有会话时本来就不落库
//!   （落库那几处都是 `if let Some(conversation_id)`），
//!   于是对比天然是「草稿纸」，不会污染聊天历史；
//! - `enableTools: false` → 一路请求可能弹工具审批，N 路就会同时弹 N 个
//!   审批框，而对比面板并没有处理审批的界面。
//!
//! 这里只放一个「采用」命令：把选中的那一问一答写进会话。

use serde::Serialize;
use tauri::State;

use crate::errors::{AppError, AppResult};
use crate::models::chat::{ChatSubmitRequest, TurnMode};
use crate::state::AppState;
use crate::storage::database::{Database, TurnTarget};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptedTurn {
    pub user_message_id: String,
    pub assistant_message_id: String,
}

/// 把对比里的一问一答「采用」进会话。
///
/// 为什么连**问题**一起写：对比面板里的问题不在会话历史里，只写回答的话，
/// 会话里会出现一条没有提问的回答 —— 用户往后翻会看得莫名其妙。
///
/// 为什么带上服务商与模型：写进去之后它看起来就是一条正常的回答，
/// 而界面上会显示它是哪个模型答的（与其他回答一致）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn adopt_answer(
    db: State<'_, Database>,
    state: State<'_, AppState>,
    request_id: String,
    conversation_id: String,
    question: String,
    answer: String,
    provider_id: String,
    model_key: String,
) -> AppResult<AdoptedTurn> {
    let question = question.trim();
    let answer = answer.trim();
    if request_id.trim().is_empty()
        || request_id.len() > 128
        || question.is_empty()
        || answer.is_empty()
    {
        return Err(AppError::invalid("需要有效请求和完整的对比问答"));
    }
    let request = ChatSubmitRequest {
        conversation_id: Some(conversation_id.clone()),
        new_conversation_id: None,
        request_id,
        mode: TurnMode::Adopt,
        target_message_id: None,
        latest_only: false,
        content: question.to_owned(),
        images: vec![],
        provider_id: provider_id.clone(),
        model_key: model_key.clone(),
        skill_id: None,
        enable_tools: false,
    };
    let _access = state.scheduler.write(&conversation_id)?;
    let accepted = match db.replay_turn(&request)? {
        Some(accepted) => accepted,
        None => db.admit_turn(
            &TurnTarget {
                conversation_id: &conversation_id,
                provider_id: &provider_id,
                model_key: &model_key,
            },
            &request,
            Some(answer),
        )?,
    };
    if accepted.target_changed {
        return Err(AppError::invalid("已采纳的问答发生变化，请重新运行对比"));
    }
    Ok(AdoptedTurn {
        user_message_id: accepted.user_message_id,
        assistant_message_id: accepted.assistant_message_id,
    })
}
