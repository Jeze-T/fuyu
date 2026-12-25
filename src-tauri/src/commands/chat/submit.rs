use tauri::{AppHandle, State};

use crate::agent::context;
use crate::commands::history::validate_images;
use crate::errors::{AppError, AppResult};
use crate::models::chat::{AcceptedTurn, ChatSendRequest, ChatSubmitRequest, TurnMode};
use crate::state::AppState;
use crate::storage::config::ConfigStore;
use crate::storage::database::{Database, TurnTarget};

use super::{launch_chat, PreparedChat, MAX_MESSAGE_CHARS};

#[tauri::command]
pub async fn chat_submit(
    app: AppHandle,
    state: State<'_, AppState>,
    config: State<'_, ConfigStore>,
    db: State<'_, Database>,
    request: ChatSubmitRequest,
) -> AppResult<AcceptedTurn> {
    check_identity(&request)?;
    if let Some(previous) = db.replay_turn(&request)? {
        return Ok(previous);
    }
    let id = conversation_id(&request)?;
    let access = match state.scheduler.write(id) {
        Ok(access) => {
            state.cancel_summary(id);
            access
        }
        Err(_) if state.cancel_summary(id) => {
            state
                .scheduler
                .write_after_cancel(Some(id), || {
                    state.cancel_summary(id);
                })
                .await?
        }
        Err(error) => return Err(error),
    };
    if let Some(previous) = db.replay_turn(&request)? {
        return Ok(previous);
    }
    let settings = config.read(Clone::clone);
    if matches!(request.mode, TurnMode::Image | TurnMode::RetryImage) {
        return crate::commands::image::submit_image(
            app, &state, &settings, &db, &request, id, access,
        );
    }
    if request.mode == TurnMode::Adopt {
        return Err(AppError::invalid("请使用采用对比回答命令"));
    }
    let conversation = request
        .conversation_id
        .as_deref()
        .map(|id| {
            db.get_conversation(id)?
                .ok_or_else(|| AppError::invalid("会话不存在"))
        })
        .transpose()?;
    let role_prompt = conversation
        .as_ref()
        .and_then(|conv| conv.role_id.as_deref())
        .and_then(|id| settings.roles.iter().find(|role| role.id == id))
        .map(|role| role.prompt.clone());
    let wire = ChatSendRequest {
        provider_id: request.provider_id.clone(),
        model_key: request.model_key.clone(),
        messages: Vec::new(),
        system_prompt: role_prompt,
        conversation_id: Some(id.to_owned()),
        request_id: Some(request.request_id.clone()),
        temperature: Some(settings.temperature),
        max_tokens: settings.max_tokens,
        enable_tools: request.enable_tools,
        approval_session_id: Some(id.to_owned()),
        skill_id: request.skill_id.clone(),
    };
    let mut prepared = PreparedChat::new(&settings, wire)?;
    let prompt = db.pending_user_input(id, &request)?;
    if prompt.content.trim().is_empty() && prompt.images.as_ref().is_none_or(Vec::is_empty) {
        return Err(AppError::invalid("本轮问题没有可发送的内容"));
    }
    prepared.prepare_memory(&db, &prompt.content, &state.logs);
    if prepared.request.enable_tools {
        prepared.tools = Some(
            super::prepared_tools::PreparedTools::load(
                &db,
                &settings,
                prepared.skill.as_ref(),
                &state.logs,
            )
            .await,
        );
    }
    if context::estimate_message_tokens(&prompt) + prepared.overhead()
        > settings.context_budget_tokens as usize
    {
        return Err(AppError::invalid(
            "这条消息、附件和模型指令超过输入预算，缩短后即可发送",
        ));
    }
    let registration = state.register_cancellation(&request.request_id, Some(id))?;
    let target = TurnTarget {
        conversation_id: id,
        provider_id: &prepared.provider.id,
        model_key: &prepared.model,
    };
    let accepted = db.admit_turn(&target, &request, None)?;
    launch_chat(
        app,
        &state,
        &db,
        prepared,
        registration,
        request.request_id.clone(),
        Some(accepted.clone()),
        Some(access),
    );
    Ok(accepted)
}

#[tauri::command]
pub async fn chat_admission(
    db: State<'_, Database>,
    request_id: String,
) -> AppResult<Option<AcceptedTurn>> {
    db.admission(&request_id)
}

#[tauri::command]
pub fn chat_task_state(state: State<'_, AppState>, request_id: String) -> Option<&'static str> {
    state.task_state(&request_id)
}

pub(crate) fn conversation_id(request: &ChatSubmitRequest) -> AppResult<&str> {
    match (
        request.conversation_id.as_deref(),
        request.new_conversation_id.as_deref(),
    ) {
        (Some(id), None) => Ok(id),
        (None, Some(id))
            if matches!(
                request.mode,
                TurnMode::Send | TurnMode::Image | TurnMode::Adopt
            ) =>
        {
            Ok(id)
        }
        _ => Err(AppError::invalid("请选择唯一的会话目标")),
    }
}

fn check_identity(request: &ChatSubmitRequest) -> AppResult<()> {
    let id = conversation_id(request)?;
    if id.trim().is_empty()
        || id.len() > 128
        || request.request_id.trim().is_empty()
        || request.request_id.len() > 128
    {
        return Err(AppError::invalid("会话或请求 ID 无效"));
    }
    if request.content.chars().count() > MAX_MESSAGE_CHARS {
        return Err(AppError::invalid("单条消息过长"));
    }
    if matches!(request.mode, TurnMode::Send | TurnMode::EditAndResend)
        && request.content.trim().is_empty()
        && request.images.is_empty()
    {
        return Err(AppError::invalid("请输入问题或添加附件"));
    }
    validate_images(&request.images)
}
