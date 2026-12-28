//! 对话命令：Tauri 管道层。
//!
//! 这里只做四件事：**参数校验 → 解析配置与密钥 → 调 `api::stream_client`
//! 的纯核心 → 落库并向前端广播终态事件**。
//!
//! 真正的流式逻辑（重试策略、SSE 消费、`finish_reason` 宽限期、取消）
//! 全在 [`crate::api::stream_client`]，那里没有 `AppHandle` 也没有
//! `Database`，因此能对着一个本地假 SSE 服务端做端到端测试。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::oneshot;

use crate::agent::context;
use crate::api::stream_client::{self, StreamOutcome};
use crate::api::{complete, openai};
use crate::errors::{code, AppError, AppResult};
use crate::generation::HistoryAccess;
use crate::models::chat::{
    AcceptedTurn, ChatEvent, ChatMessage, ChatSendRequest, MessageStatus, SequencedChatEvent,
    ToolCall,
};
use crate::state::{
    AppState, ApprovalScope, ApprovalVerdict, PendingToolApproval, PendingToolApprovals,
    SessionToolApprovals,
};
use crate::storage::config::{AppConfig, ConfigStore, ProviderConfig, Skill};
use crate::storage::database::{AdmittedOutput, Database};
use crate::storage::{new_id, secrets};
use crate::tools::registry::{self, ToolDefinition};

/// 所有流式事件都走这一个通道。
pub const EVENT_CHANNEL: &str = "chat-event";

const MAX_CHAT_MESSAGES: usize = 200;
const MAX_MESSAGE_CHARS: usize = 200_000;
/// 系统提示词的字符上限。
const MAX_SYSTEM_PROMPT_CHARS: usize = 20_000;
/// 「测试连接」的整体超时。
const TEST_TIMEOUT_SECS: u64 = 30;
/// agent 循环最多跑几轮（模型连续调用工具的轮数上限）。
const MAX_AGENT_STEPS: usize = 5;
/// 敏感工具审批的最长等待时间，超时视为拒绝。
const APPROVAL_TIMEOUT_SECS: u64 = 60;
/// 单个工具结果回灌给模型时的字符上限。
///
/// `fetch_webpage` 最多能返回 512 KB 正文，原样塞回历史会让**下一轮**请求远超
/// 上下文预算（十万 token 量级），服务端直接 400 —— 而工具其实已经执行过了，
/// 用户只看到一个「请求被拒绝」，还不知道是自己刚批准的那个抓取干的。
/// 截断并明确告诉模型「内容被截断了」，它就知道该怎么继续（换更具体的问题、
/// 或者抓另一个页面）。
const MAX_TOOL_RESULT_CHARS: usize = 8_000;

// ------------------------------------------------------------------ 命令入口

mod history_context;
mod prepared_tools;
pub mod submit;

/// Compare and selection translation are transient requests.
#[tauri::command]
pub async fn chat_send(
    app: AppHandle,
    state: State<'_, AppState>,
    config: State<'_, ConfigStore>,
    db: State<'_, Database>,
    request: ChatSendRequest,
) -> AppResult<String> {
    if request.conversation_id.is_some() {
        return Err(AppError::invalid("持久聊天请使用 chat_submit"));
    }
    validate_request(&request)?;
    let snapshot = config.read(Clone::clone);
    start_temporary(app, &state, &db, snapshot, request, None)
}

pub(crate) fn selection_translate(
    app: &AppHandle,
    text: String,
    request_id: String,
    cancellation: tokio_util::sync::CancellationToken,
) -> AppResult<String> {
    let snapshot = app.state::<ConfigStore>().read(Clone::clone);
    let provider = snapshot
        .default_provider_id
        .as_deref()
        .and_then(|id| snapshot.provider(id))
        .ok_or_else(|| AppError::invalid("请在模型设置中选择默认服务商"))?;
    let model = snapshot
        .default_model_key
        .as_ref()
        .filter(|key| provider.models.iter().any(|entry| &entry.key == *key))
        .or_else(|| provider.models.first().map(|model| &model.key))
        .ok_or_else(|| AppError::invalid("请在模型设置中选择默认模型"))?;
    let request = ChatSendRequest {
        provider_id: provider.id.clone(),
        model_key: model.clone(),
        messages: vec![ChatMessage {
            role: "user".into(),
            content: text,
            ..ChatMessage::default()
        }],
        system_prompt: None,
        conversation_id: None,
        request_id: Some(request_id),
        temperature: Some(snapshot.temperature),
        max_tokens: snapshot.max_tokens,
        enable_tools: false,
        approval_session_id: None,
        skill_id: Some(crate::storage::config::TRANSLATE_SKILL_ID.to_owned()),
    };
    validate_request(&request)?;
    start_temporary(
        app.clone(),
        &app.state(),
        &app.state(),
        snapshot,
        request,
        Some(cancellation),
    )
}

fn start_temporary(
    app: AppHandle,
    state: &AppState,
    db: &Database,
    snapshot: AppConfig,
    request: ChatSendRequest,
    translation: Option<tokio_util::sync::CancellationToken>,
) -> AppResult<String> {
    let mut task = PreparedChat::new(&snapshot, request)?;
    if translation.is_some() {
        task.translation = true;
        task.request.system_prompt = task.skill.as_ref().map(|skill| skill.prompt.clone());
    }
    if let Some(query) = task
        .request
        .messages
        .iter()
        .rev()
        .find(|message| message.role == "user")
        .map(|message| message.content.clone())
    {
        task.prepare_memory(db, &query, &state.logs);
    }
    let request_id = task
        .request
        .request_id
        .clone()
        .unwrap_or_else(|| new_id("req_"));
    let registration = if let Some(cancellation) = translation {
        state.register_task(&request_id, None, cancellation, false)?
    } else {
        state.register_cancellation(&request_id, None)?
    };
    launch_chat(
        app,
        state,
        db,
        task,
        registration,
        request_id.clone(),
        None,
        None,
    );
    Ok(request_id)
}

struct PreparedChat {
    request: ChatSendRequest,
    provider: ProviderConfig,
    api_key: String,
    url: String,
    model: String,
    snapshot: AppConfig,
    skill: Option<Skill>,
    translation: bool,
    tools: Option<prepared_tools::PreparedTools>,
    memory_ids: Vec<String>,
}

impl PreparedChat {
    fn new(config: &AppConfig, mut request: ChatSendRequest) -> AppResult<Self> {
        let provider = config
            .provider(&request.provider_id)
            .cloned()
            .ok_or_else(|| AppError::invalid("服务商已失效，请重新选择模型"))?;
        let model = if request.model_key.trim().is_empty() {
            provider
                .models
                .first()
                .map(|model| model.key.clone())
                .ok_or_else(|| AppError::invalid("该服务商还没有可用模型"))?
        } else {
            request.model_key.clone()
        };
        if !provider.models.iter().any(|entry| entry.key == model) {
            return Err(AppError::invalid("模型已失效，请重新选择模型"));
        }
        let skill = config
            .skills
            .iter()
            .find(|skill| Some(&skill.id) == request.skill_id.as_ref())
            .cloned();
        let mut prompt = resolve_system_prompt(config, &request);
        if let Some(skill) = &skill {
            prompt = append_system_block(prompt, &skill.prompt);
        }
        request.system_prompt = prompt;
        let api_key = secrets::get_api_key(&provider.id)
            .map_err(AppError::secret)?
            .unwrap_or_default();
        if api_key.is_empty() && !is_keyless_provider(&provider) {
            return Err(AppError::new(
                code::UNAUTHORIZED,
                format!("{} 还没有配置 API Key", provider.name),
            ));
        }
        let url = openai::chat_completions_url(&provider.base_url)?;
        Ok(Self {
            request,
            provider,
            api_key,
            url,
            model,
            snapshot: config.clone(),
            skill,
            translation: false,
            tools: None,
            memory_ids: Vec::new(),
        })
    }

    fn prepare_memory(&mut self, db: &Database, query: &str, logs: &crate::diagnostics::LogBuffer) {
        if self.translation
            || !self.snapshot.memory_enabled
            || !skill_allows_capability(self.skill.as_ref(), "remember")
        {
            return;
        }
        match db.memory_relevant(query, crate::memory::INJECT_LIMIT) {
            Ok(memories) if !memories.is_empty() => {
                self.request.system_prompt = append_system_block(
                    self.request.system_prompt.take(),
                    &crate::memory::prompt_block(&memories),
                );
                self.memory_ids = memories.into_iter().map(|memory| memory.id).collect();
            }
            Ok(_) => {}
            Err(error) => logs.record("memory", format!("检索记忆失败：{error}")),
        }
    }

    fn overhead(&self) -> usize {
        self.request
            .system_prompt
            .as_deref()
            .map_or(0, context::estimate_tokens)
            + self.tools.as_ref().map_or(0, |tools| tools.token_cost)
    }
}

#[allow(clippy::too_many_arguments)]
fn launch_chat(
    app: AppHandle,
    state: &AppState,
    db: &Database,
    prepared: PreparedChat,
    registration: crate::state::TaskRegistration,
    request_id: String,
    turn: Option<AcceptedTurn>,
    access: Option<HistoryAccess>,
) {
    let client = state.client();
    let tool_approvals = state.tool_approvals.clone();
    let session_tool_approvals = state.session_tool_approvals.clone();
    let db = db.clone();
    let logs = state.logs.clone();
    let slot = state.scheduler.enqueue();
    let mut emitter = EventEmitter::new(app.clone());
    if prepared.translation {
        emitter.target = "selection";
    }
    emitter.emit(ChatEvent::Queued {
        request_id: request_id.clone(),
    });
    tauri::async_runtime::spawn(async move {
        let token = registration.token.clone();
        let slot = slot.start(&token).await;
        if slot.is_none() {
            let error = finalize_start_failure(
                &db,
                turn.as_ref(),
                AppError::new(code::CANCELLED, "已取消排队任务"),
            );
            drop(access);
            drop(registration);
            emitter.emit(terminal_event(&request_id, Err(error)));
            return;
        }
        registration.mark_running();
        let config = app.state::<ConfigStore>().inner().clone();
        run_stream(
            app,
            client,
            db,
            prepared,
            request_id,
            token,
            tool_approvals,
            session_tool_approvals,
            config,
            logs,
            emitter,
            turn,
            access,
            registration,
        )
        .await;
    });
}

pub(super) fn finalize_start_failure(
    db: &Database,
    turn: Option<&AcceptedTurn>,
    error: AppError,
) -> AppError {
    let Some(turn) = turn else { return error };
    let cancelled = error.code == code::CANCELLED;
    let result = db.finalize_turn(
        turn,
        AdmittedOutput {
            content: "",
            reasoning: None,
            input_tokens: None,
            output_tokens: None,
            images: &[],
            status: if cancelled {
                MessageStatus::Cancelled
            } else {
                MessageStatus::Error
            },
            error: (!cancelled).then_some(&error),
        },
    );
    result.err().map(history_write_failure).unwrap_or(error)
}

pub(super) fn history_write_failure(error: AppError) -> AppError {
    AppError::new(
        "history_write_failed",
        format!("保存回答失败：{}", error.message),
    )
    .retryable(true)
}
/// 取消一次正在跑的生成。
///
/// 提交仍在跨 IPC 时，记录针对该请求的取消意图。
#[tauri::command]
pub fn chat_cancel(
    state: State<'_, AppState>,
    request_id: String,
    pending_start: Option<bool>,
) -> bool {
    state.cancel(&request_id, pending_start.unwrap_or(false))
}

/// 一次审批最终生效的作用域。
///
/// 不允许「记住」的审批（数据外发类工具、以及「发送本地数据给模型」）在这里
/// **降级成「仅这一次」**。前端虽然把按钮置灰了，但这条命令本身可以被直接调用；
/// 「每次联网都要用户看着 URL 点头」这条防线必须落在后端。
fn effective_scope(requested: ApprovalScope, can_remember: bool) -> ApprovalScope {
    if can_remember {
        requested
    } else {
        ApprovalScope::Once
    }
}

/// 用户对一次敏感工具审批的裁决。
///
/// `remember` 取值 `once` / `session` / `always`；`approved` 为假时忽略 scope。
/// 返回 `false` 表示审批已经超时（或被取消），裁决作废。
#[tauri::command]
pub fn chat_approve_tool(
    state: State<'_, AppState>,
    request_id: String,
    call_id: String,
    approved: bool,
    remember: String,
) -> bool {
    let scope = match remember.as_str() {
        "session" => ApprovalScope::Session,
        "always" => ApprovalScope::Always,
        _ => ApprovalScope::Once,
    };
    let key = format!("{request_id}:{call_id}");
    let pending = state
        .tool_approvals
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key);

    match pending {
        Some(entry) => {
            let scope = effective_scope(scope, entry.can_remember);
            let _ = entry.sender.send(ApprovalVerdict { approved, scope });
            true
        }
        None => false,
    }
}

/// 用一次极短的非流式请求验证「Base URL + Key + 模型」三者是否可用。
#[tauri::command]
pub async fn test_provider(
    state: State<'_, AppState>,
    config: State<'_, ConfigStore>,
    provider_id: String,
    model_key: String,
) -> AppResult<String> {
    let provider = config
        .read(|c| c.provider(&provider_id).cloned())
        .ok_or_else(|| AppError::invalid("找不到该服务商"))?;
    let api_key = secrets::get_api_key(&provider.id)
        .map_err(AppError::secret)?
        .unwrap_or_default();
    let url = openai::chat_completions_url(&provider.base_url)?;
    let client = state.client();

    let body = serde_json::json!({
        "model": model_key,
        "messages": [{ "role": "user", "content": "ping" }],
        "max_tokens": 4,
        "stream": false
    });

    // 复用 `complete::complete_once`：非流式请求的超时、状态码与 JSON 提取
    // 只有这一处实现，别再写第二份（滚动摘要走的是同一条路径）。
    let text = complete::complete_once(
        &client,
        &url,
        &api_key,
        &body,
        Duration::from_secs(TEST_TIMEOUT_SECS),
    )
    .await?;

    Ok(format!("连接正常，模型回复：{}", text.trim()))
}

// ------------------------------------------------------------------ 主流程

/// 一轮完整的生成：建连 → 解析流 →（agent 循环：执行工具）→ 落库 → 广播终态。
///
/// 当 `request.enable_tools` 为真时，请求会带上 `tools`；模型返回 `tool_calls`
/// 时，这里逐个执行（敏感工具先审批），把结果回灌成 `tool` 消息再问一轮，
/// 直到模型不再调用工具、或者达到 [`MAX_AGENT_STEPS`]。
#[allow(clippy::too_many_arguments)]
async fn run_stream(
    app: AppHandle,
    client: reqwest::Client,
    db: Database,
    prepared: PreparedChat,
    request_id: String,
    token: tokio_util::sync::CancellationToken,
    tool_approvals: PendingToolApprovals,
    session_tool_approvals: SessionToolApprovals,
    config: ConfigStore,
    logs: crate::diagnostics::LogBuffer,
    emitter: EventEmitter,
    accepted: Option<AcceptedTurn>,
    access: Option<HistoryAccess>,
    registration: crate::state::TaskRegistration,
) {
    // Start 必须在发请求之前发出去，前端才能立刻进入「生成中」状态。
    emitter.emit(ChatEvent::Start {
        request_id: request_id.clone(),
    });

    let overhead = prepared.overhead();
    let PreparedChat {
        request,
        provider,
        api_key,
        url,
        model,
        snapshot,
        memory_ids,
        tools: prepared_tools,
        ..
    } = prepared;
    let context_budget = snapshot.context_budget_tokens as usize;
    if !memory_ids.is_empty() {
        if let Err(error) = db.memory_mark_used(&memory_ids) {
            logs.record("memory", format!("记录记忆使用失败：{error}"));
        }
    }
    let tools = prepared_tools.as_ref().map(|tooling| &tooling.schema);
    let fitted = if let Some(turn) = &accepted {
        let context = history_context::HistoryContext {
            db: &db,
            client: &client,
            url: &url,
            api_key: &api_key,
            model: &model,
            token: &token,
            emitter: &emitter,
            request_id: &request_id,
            budget: context_budget,
            overhead,
            logs: &logs,
        };
        context.fit(turn, false).await
    } else if overhead
        + request
            .messages
            .iter()
            .map(context::estimate_message_tokens)
            .sum::<usize>()
        > context_budget
    {
        Err(AppError::invalid("输入超出模型预算"))
    } else {
        Ok(context::fit_context(
            &request.messages,
            request.system_prompt.as_deref(),
            context_budget,
        ))
    };
    let fitted = match fitted {
        Ok(fitted) => fitted,
        Err(error) => {
            let error = finalize_start_failure(&db, accepted.as_ref(), error);
            drop(access);
            drop(registration);
            emitter.emit(terminal_event(&request_id, Err(error)));
            return;
        }
    };
    if fitted.was_trimmed() || fitted.summarized > 0 {
        emitter.emit(ChatEvent::ContextTrimmed {
            request_id: request_id.clone(),
            dropped_messages: fitted.dropped,
            summarized_messages: fitted.summarized,
            estimated_tokens: fitted.estimated_tokens,
        });
    }
    let estimated_input = fitted.estimated_tokens;
    let mut history = fitted.messages;

    // 数据流防泄漏：任何「读本地敏感数据」的工具成功执行过之后置位；
    // 下一轮把上下文发给模型服务商前，必须让用户再确认一次。
    let mut context_sensitive = false;

    // 多轮流式的产出都并进这里（见 `TurnAccumulator::absorb`）。
    let mut turn = TurnAccumulator::default();
    let mut terminal_error: Option<AppError> = None;
    let mut cancelled = false;
    // 循环是**正常结束**的吗（模型不再调工具了）？还是把 5 轮用满了？
    let mut completed = false;

    for _step in 0..MAX_AGENT_STEPS {
        if token.is_cancelled() {
            cancelled = true;
            break;
        }

        // 数据流防泄漏：本地敏感数据已经读进来了，再发给模型服务商前确认一次。
        if context_sensitive
            && !confirm_provider_send(&tool_approvals, &emitter, &request_id, &token).await
        {
            terminal_error = Some(AppError::new(
                code::CANCELLED,
                "已取消：你拒绝了把本地数据发送给模型服务商",
            ));
            cancelled = true;
            break;
        }

        let estimated = overhead
            + history
                .iter()
                .map(|message| {
                    context::estimate_message_tokens(message)
                        + message.tool_calls.as_ref().map_or(0, |calls| {
                            calls
                                .iter()
                                .map(|call| {
                                    context::estimate_tokens(&call.arguments)
                                        + context::estimate_tokens(&call.name)
                                        + 8
                                })
                                .sum()
                        })
                })
                .sum::<usize>();
        if estimated > context_budget {
            terminal_error = Some(AppError::invalid(
                "上下文超出模型预算，缩短问题或工具输出后重试",
            ));
            break;
        }

        let body = openai::build_stream_body(
            &model,
            &history,
            request.system_prompt.as_deref(),
            request.temperature,
            request.max_tokens,
            tools,
        );

        let response =
            match stream_client::send_with_retry(&client, &url, &api_key, &body, &token).await {
                Ok(response) => response,
                Err(e) => {
                    terminal_error = Some(e);
                    break;
                }
            };

        let outcome = stream_client::consume_stream(response, &request_id, &token, |event| {
            emitter.emit(event)
        })
        .await;

        // 累积 + 判断这一轮的去向。**顺序固化在 `absorb` 里面**：
        // 取消 / 出错也必须先收下已经吐出来的内容再跳出，
        // 否则「停止」之后那半截回答不会落库（详见 `absorb` 的注释）。
        let tooling = match turn.absorb(&outcome) {
            RoundFlow::Cancelled => {
                cancelled = true;
                break;
            }
            RoundFlow::Failed(e) => {
                terminal_error = Some(e);
                break;
            }
            RoundFlow::Done => {
                // 没有工具调用 → 这就是最终回答，循环正常结束。
                completed = true;
                break;
            }
            RoundFlow::Tools => match prepared_tools.as_ref() {
                Some(tooling) => tooling,
                None => {
                    terminal_error = Some(AppError::new(
                        code::SERVER,
                        "模型返回了此请求不允许的工具调用",
                    ));
                    break;
                }
            },
        };

        // 记录这一轮 assistant 发起的工具调用。
        //
        // **正文必须一起带上**：模型经常在调用工具前先说明一句
        // （「我先看一下你的剪贴板」），那段话已经推给前端、也会落库。
        // 如果这里塞空串，模型在后续轮次里就看不到自己说过什么 ——
        // 轻则重复叙述，重则前后矛盾；个别服务端还会因为
        // 「assistant 消息既没有 content 也没有 tool_calls 之外的上下文」而报参数错。
        history.push(ChatMessage {
            role: "assistant".to_string(),
            content: outcome.content.clone(),
            tool_calls: Some(outcome.tool_calls.clone()),
            ..Default::default()
        });

        // 逐个执行工具。
        for call in &outcome.tool_calls {
            if token.is_cancelled() {
                cancelled = true;
                break;
            }

            let resolved = tooling.find(&call.name);
            let Some(tool) = resolved else {
                emitter.emit(ChatEvent::ToolError {
                    request_id: request_id.clone(),
                    call_id: call.id.clone(),
                    name: call.name.clone(),
                    message: "未知工具".to_string(),
                });
                // 即使没执行也必须回灌一条 tool 消息，否则下一轮会 400。
                history.push(tool_message(
                    &call.id,
                    &call.name,
                    format!("错误：未知工具 {}", call.name),
                ));
                continue;
            };

            let approved = request_approval(
                &tool_approvals,
                &session_tool_approvals,
                &config,
                &emitter,
                &request_id,
                call,
                &tool,
                request.approval_session_id.as_deref(),
                &token,
                &logs,
            )
            .await;

            if !approved {
                emitter.emit(ChatEvent::ToolRejected {
                    request_id: request_id.clone(),
                    call_id: call.id.clone(),
                    name: call.name.clone(),
                });
                history.push(tool_message(
                    &call.id,
                    &call.name,
                    "用户拒绝了此操作".to_string(),
                ));
                continue;
            }

            emitter.emit(ChatEvent::ToolStart {
                request_id: request_id.clone(),
                call_id: call.id.clone(),
                name: call.name.clone(),
                arguments: call.arguments.clone(),
            });

            let args: serde_json::Value =
                serde_json::from_str(&call.arguments).unwrap_or_else(|_| serde_json::json!({}));

            // 执行也要能被取消。联网工具最长可以跑十几秒（单跳 15s × 最多 5 跳），
            // 不 race 的话用户点了「停止」要干等十几秒才有反应，
            // 而且像「写剪贴板」这种**有副作用**的工具在取消后照样会生效。
            let result = tokio::select! {
                _ = token.cancelled() => {
                    cancelled = true;
                    break;
                }
                result = registry::execute(&call.name, &args, &tooling.context) => result,
            };

            let clipped = clip_tool_result(&result.content);

            if result.touched_local_data {
                context_sensitive = true;
            }

            if result.is_error {
                emitter.emit(ChatEvent::ToolError {
                    request_id: request_id.clone(),
                    call_id: call.id.clone(),
                    name: call.name.clone(),
                    message: clipped.clone(),
                });
            } else {
                emitter.emit(ChatEvent::ToolEnd {
                    request_id: request_id.clone(),
                    call_id: call.id.clone(),
                    name: call.name.clone(),
                    result: clipped.clone(),
                });
            }
            // 回灌给模型的同样用截断版：一个几百 KB 的网页能把下一轮直接顶爆。
            history.push(tool_message(&call.id, &call.name, clipped));
        }

        if cancelled {
            break;
        }
    }

    // 把 5 轮用满了：最后一轮的工具有结果，但模型没有机会基于它们作答。
    //
    // 必须明确报错，不能当作「正常完成」—— 否则（尤其是这几轮一个字都没生成时）
    // 前端只收到一个 Finish，气泡在结算时直接消失：用户既没看到回答，
    // 也没有任何可重试的锚点，只会以为应用坏了。
    if !completed && terminal_error.is_none() && !cancelled {
        terminal_error = Some(AppError::new(
            code::INTERNAL,
            format!(
                "工具调用达到 {MAX_AGENT_STEPS} 轮上限，本轮没能得出最终回答。\
                 可以接着追问，或者把问题拆小一点。"
            ),
        ));
    }

    if let Some(accepted) = &accepted {
        let status = match terminal_error.as_ref() {
            Some(error) if error.code == code::CANCELLED => MessageStatus::Cancelled,
            Some(_) => MessageStatus::Error,
            None if cancelled => MessageStatus::Cancelled,
            None => MessageStatus::Ok,
        };
        if let Err(error) = db.finalize_turn(
            accepted,
            AdmittedOutput {
                content: &turn.content,
                reasoning: (!turn.reasoning.is_empty()).then_some(&turn.reasoning),
                input_tokens: turn
                    .usage
                    .as_ref()
                    .and_then(|usage| usage.input_tokens)
                    .map(|v| v as i64),
                output_tokens: turn
                    .usage
                    .as_ref()
                    .and_then(|usage| usage.output_tokens)
                    .map(|v| v as i64),
                images: &[],
                status,
                error: terminal_error
                    .as_ref()
                    .filter(|error| error.code != code::CANCELLED),
            },
        ) {
            terminal_error = Some(history_write_failure(error));
        }
    }

    drop(access);
    drop(registration);
    let background = if terminal_error.is_none()
        && !cancelled
        && !token.is_cancelled()
        && (estimated_input + context::estimate_tokens(&turn.content)) * 10 >= context_budget * 9
    {
        accepted.and_then(|turn| {
            db.summary_snapshot(&turn.conversation_id)
                .ok()
                .map(|summary| (turn, summary.revision))
        })
    } else {
        None
    };
    let terminal = match terminal_error {
        Some(e) => {
            // 记一条诊断日志。放在这里而不是错误产生的地方：无论错误来自建连、
            // SSE 解析还是「工具轮次用满」，终态只有这一处，记在这里一处就够。
            // **只记服务商 / 模型 / 错误码与信息** —— 诊断信息是要给用户复制
            // 出去给人看的，绝不能带上消息内容。
            logs.record("chat", format!("{} · {} · {e}", provider.id, model));
            terminal_event(&request_id, Err(e))
        }
        None if cancelled => ChatEvent::Cancelled {
            request_id: request_id.clone(),
        },
        None => ChatEvent::Finish {
            request_id: request_id.clone(),
            reason: turn.finish_reason,
        },
    };
    emitter.emit(terminal);
    if let Some((accepted, revision)) = background {
        history_context::BackgroundSummary {
            client,
            db,
            url,
            api_key,
            model,
            budget: context_budget,
            overhead,
        }
        .schedule(&app, accepted, revision);
    }
}

/// 截断过长的工具结果，并留下明确的截断标记。
///
/// 前端上只显示几十个字符，所以事件里也发截断后的版本 —— 没必要为了显示
/// 48 个字符把 512 KB 走一遍 IPC。
fn clip_tool_result(content: &str) -> String {
    if content.chars().count() <= MAX_TOOL_RESULT_CHARS {
        return content.to_string();
    }
    let mut out: String = content.chars().take(MAX_TOOL_RESULT_CHARS).collect();
    out.push_str("\n\n（内容过长，已截断。如需更多，请分次抓取或问得更具体一些。）");
    out
}

/// 组装一条 `tool` 消息（工具结果回灌）。
fn tool_message(call_id: &str, name: &str, content: String) -> ChatMessage {
    ChatMessage {
        role: "tool".to_string(),
        content,
        tool_call_id: Some(call_id.to_string()),
        name: Some(name.to_string()),
        ..Default::default()
    }
}

/// 三级授权：永久（配置）→ 会话（内存）→ 单次（审批）。
///
/// 返回 `true` 表示允许执行。敏感工具在「非永久、非会话」两档之外都必须走
/// 一次审批；`always` 档会写进 `providers.json`，`session` 档只存在内存里。
#[allow(clippy::too_many_arguments)]
async fn request_approval(
    tool_approvals: &PendingToolApprovals,
    session_tool_approvals: &SessionToolApprovals,
    config: &ConfigStore,
    emitter: &EventEmitter,
    request_id: &str,
    call: &ToolCall,
    tool: &ToolDefinition,
    approval_session_id: Option<&str>,
    token: &tokio_util::sync::CancellationToken,
    logs: &crate::diagnostics::LogBuffer,
) -> bool {
    // 1) 永久允许。
    if config.read(|c| c.always_allowed_tools.contains(&tool.name)) {
        return true;
    }
    // 2) 本次会话允许。
    if let Some(session) = approval_session_id {
        let allowed = session_tool_approvals
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&(session.to_string(), tool.name.to_string()));
        if allowed {
            return true;
        }
    }
    // 3) 非敏感工具直接放行。
    if !tool.sensitive {
        return true;
    }

    // 4) 走审批：注册 oneshot，emit ToolPending，等待裁决（带超时）。
    //
    // 外发型工具（联网抓取）**不允许**「永久允许」：它的 URL 由模型生成，
    // 被注入的模型可以把对话内容塞进查询串带走。每次都让用户看着 URL 点头，
    // 是唯一可靠的防线。
    let can_remember = !tool.exfiltrates;
    let (tx, rx) = oneshot::channel();
    let key = format!("{request_id}:{}", call.id);
    tool_approvals
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            key.clone(),
            PendingToolApproval {
                sender: tx,
                can_remember,
            },
        );

    emitter.emit(ChatEvent::ToolPending {
        request_id: request_id.to_string(),
        call_id: call.id.clone(),
        name: tool.name.to_string(),
        summary: summarize_arguments(&call.arguments),
        can_remember,
    });

    let verdict = tokio::select! {
        _ = token.cancelled() => None,
        result = rx => result.ok(),
        _ = tokio::time::sleep(Duration::from_secs(APPROVAL_TIMEOUT_SECS)) => None,
    };

    // 无论结果如何，摘掉审批表里的条目，别让它一直挂着。
    tool_approvals
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key);

    match verdict {
        Some(v) if v.approved => {
            match v.scope {
                ApprovalScope::Session => {
                    if let Some(session) = approval_session_id {
                        session_tool_approvals
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert((session.to_string(), tool.name.to_string()));
                    }
                }
                ApprovalScope::Always => {
                    // 写盘失败**必须留痕**。
                    //
                    // `ConfigStore::update` 在落盘失败时会把内存里的改动一起回滚，
                    // 所以用户点了「永久允许」之后会什么都不记住 —— 下一次同一个
                    // 工具还要再问一遍。如果这里悄悄吞掉错误，这个现象没有任何线索
                    // 可查（用户只会觉得「这软件记性有问题」）。
                    if let Err(e) = config.update(|cfg| {
                        if !cfg.always_allowed_tools.contains(&tool.name) {
                            cfg.always_allowed_tools.push(tool.name.to_string());
                        }
                        Ok(())
                    }) {
                        logs.record(
                            "config",
                            format!("记住「永久允许」（工具 {}）失败：{e}", tool.name),
                        );
                    }
                }
                ApprovalScope::Once => {}
            }
            true
        }
        _ => false,
    }
}

/// 数据流防泄漏：本地敏感工具执行过之后，本轮上下文再发给模型服务商前，
/// 必须再让用户确认一次。
///
/// 这一次确认伪装成一个「不可记住」的工具审批（`can_remember: false`），
/// 前端呈现为「是否允许把本地数据发送给模型」。拒绝即终止整个请求。
async fn confirm_provider_send(
    tool_approvals: &PendingToolApprovals,
    emitter: &EventEmitter,
    request_id: &str,
    token: &tokio_util::sync::CancellationToken,
) -> bool {
    let call_id = format!("provider-{request_id}");
    let key = format!("{request_id}:{call_id}");

    // 这个审批本身也永远不能「记住」：本地数据是否允许外发，必须每次都问。
    let can_remember = false;
    let (tx, rx) = oneshot::channel();
    tool_approvals
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            key.clone(),
            PendingToolApproval {
                sender: tx,
                can_remember,
            },
        );

    emitter.emit(ChatEvent::ToolPending {
        request_id: request_id.to_string(),
        call_id: call_id.clone(),
        name: "发送本地数据至模型".to_string(),
        summary: "本轮对话已读取过本地敏感内容（如剪贴板），即将把它发送给模型服务商".to_string(),
        can_remember,
    });

    let verdict = tokio::select! {
        _ = token.cancelled() => None,
        result = rx => result.ok(),
        _ = tokio::time::sleep(Duration::from_secs(APPROVAL_TIMEOUT_SECS)) => None,
    };

    tool_approvals
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key);

    matches!(verdict, Some(v) if v.approved)
}

/// 把参数 JSON 截成一句人话，给审批卡片当摘要用。
fn summarize_arguments(arguments: &str) -> String {
    let trimmed = arguments.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return "（无参数）".to_string();
    }
    if trimmed.chars().count() <= 160 {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(160).collect();
    out.push('…');
    out
}

pub(super) fn terminal_event(request_id: &str, result: Result<(), AppError>) -> ChatEvent {
    match result {
        Ok(()) => ChatEvent::Finish {
            request_id: request_id.to_string(),
            reason: None,
        },
        Err(e) if e.code == code::CANCELLED => ChatEvent::Cancelled {
            request_id: request_id.to_string(),
        },
        Err(e) => ChatEvent::Error {
            request_id: request_id.to_string(),
            code: e.code,
            message: e.message,
            retryable: e.retryable,
        },
    }
}

pub(super) struct EventEmitter {
    target: &'static str,
    app: AppHandle,
    seq: AtomicU64,
}

impl EventEmitter {
    pub(super) fn new(app: AppHandle) -> Self {
        Self {
            target: "main",
            app,
            seq: AtomicU64::new(0),
        }
    }

    pub(super) fn emit(&self, event: ChatEvent) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        if let Err(e) = self.app.emit_to(
            self.target,
            EVENT_CHANNEL,
            SequencedChatEvent { seq, event },
        ) {
            eprintln!("向前端推送事件失败：{e}");
        }
    }
}

/// 一轮流式产出该往哪走。
enum RoundFlow {
    /// 没有工具调用：这就是最终回答。
    Done,
    /// 有工具调用：执行它们，再问一轮。
    Tools,
    /// 用户点了停止。
    Cancelled,
    /// 出错了（`content` 里可能还有半截回答）。
    Failed(AppError),
}

/// 把多轮流式产出并成一份最终结果。
#[derive(Default)]
struct TurnAccumulator {
    content: String,
    reasoning: String,
    usage: Option<openai::Usage>,
    finish_reason: Option<String>,
}

impl TurnAccumulator {
    /// 收下一轮产出，并判断这一轮该往哪走。
    ///
    /// **累积发生在判断之前 —— 这是刻意的，而且是必须的。**
    /// 取消和出错都要保留已经吐出来的内容，因为 `persist_turn` 对
    /// 「空正文的非 error 轮」是直接 `return` 的：漏掉这一步，
    /// 用户点「停止」后屏幕上那半截回答就**不会落库** ——
    /// 切走再切回来（或重开应用）它就消失了，连「重试」的锚点都没有。
    /// （README 里「停止生成：已生成内容照常落库」这句承诺就靠它兑现。）
    ///
    /// 把顺序固化在函数内部，调用点就没机会写反 —— 这个 bug 当初就是
    /// 在调用点先 `break` 再累积造成的。
    fn absorb(&mut self, outcome: &StreamOutcome) -> RoundFlow {
        self.content.push_str(&outcome.content);
        self.reasoning.push_str(&outcome.reasoning);
        if outcome.usage.is_some() {
            self.usage = outcome.usage.clone();
        }
        if outcome.finish_reason.is_some() {
            self.finish_reason = outcome.finish_reason.clone();
        }

        if outcome.cancelled {
            return RoundFlow::Cancelled;
        }
        if let Some(e) = outcome.error.clone() {
            return RoundFlow::Failed(e);
        }
        if outcome.tool_calls.is_empty() {
            RoundFlow::Done
        } else {
            RoundFlow::Tools
        }
    }
}

fn validate_request(request: &ChatSendRequest) -> AppResult<()> {
    validate_messages(&request.messages)?;
    if request.provider_id.trim().is_empty() {
        return Err(AppError::invalid("未选择服务商"));
    }
    if let Some(prompt) = &request.system_prompt {
        if prompt.chars().count() > MAX_SYSTEM_PROMPT_CHARS {
            return Err(AppError::invalid(format!(
                "系统提示词过长（上限 {MAX_SYSTEM_PROMPT_CHARS} 字）"
            )));
        }
    }
    Ok(())
}

fn validate_messages(messages: &[ChatMessage]) -> AppResult<()> {
    if messages.is_empty() {
        return Err(AppError::invalid("消息列表为空"));
    }
    if messages.len() > MAX_CHAT_MESSAGES {
        return Err(AppError::invalid(format!(
            "单次请求最多 {MAX_CHAT_MESSAGES} 条消息，请新开一个对话"
        )));
    }
    for m in messages {
        if m.content.chars().count() > MAX_MESSAGE_CHARS {
            return Err(AppError::invalid("单条消息过长"));
        }
        if m.role != "user" && m.role != "assistant" && m.role != "system" {
            return Err(AppError::invalid(format!("不支持的消息角色：{}", m.role)));
        }
        // 正常情况下图片走 `save_user_message` 落库、再由 `attach_images` 按 id
        // 补回来；但前端**也**可以直接塞图片，所以这里同样要校验一遍 ——
        // 否则一条精心构造的 `data:text/html` 就能绕过落库那关。
        if let Some(images) = &m.images {
            crate::commands::history::validate_images(images)?;
        }
    }
    Ok(())
}

/// 把库里存的图片按消息 id 补回历史。
///
/// 前端回传历史时**只带 id、不带图片字节**：一个带图的多轮会话如果每次都把
/// base64 走一遍 IPC，几十 MB 的负载就白搬了。这里一次 `IN (...)` 查询补全，
/// 顺带避免了 N+1。
///
/// 如果附件读取失败，保留本轮并显示错误，避免向模型提交残缺请求。
fn attach_images(db: &Database, messages: &mut [ChatMessage]) -> AppResult<()> {
    let ids: Vec<String> = messages
        .iter()
        .filter(|m| m.images.is_none())
        .filter_map(|m| m.id.clone())
        .collect();
    let mut stored = db.images_for_ids(&ids)?;

    for message in messages.iter_mut() {
        if message.images.is_some() {
            continue;
        }
        if let Some(id) = &message.id {
            if let Some(images) = stored.remove(id) {
                message.images = Some(images);
            }
        }
    }
    Ok(())
}

/// 技能是否允许某项**能力**。
///
/// 只用于「不是工具调用、但同样会把本地数据发出去」的东西 —— 目前是长期记忆
/// （它拼进系统提示词，`tools_for` 那套工具清单过滤管不到）。
/// 技能不限制工具（`None` 或空名单）时一律允许。
fn skill_allows_capability(skill: Option<&Skill>, capability: &str) -> bool {
    match skill {
        Some(s) if s.restricts_tools() => s.allows(capability),
        _ => true,
    }
}

/// 往系统提示词后面接一段说明（记忆、技能指令都走这里）。
///
/// 单独抽出来是为了能测：这些注入都发生在 `chat_send` 里、又依赖真库与真服务商，
/// 端到端跑不起来；而「怎么拼」这条规则本身是纯的，值得单测盯着。
///
/// 两条规则：
/// - 本来没有系统提示词时，这一块**就是**系统提示词（不能拼出一个以空行
///   开头的提示词）；
/// - 空块不改变原样（否则每次都会多出一个空行）。
fn append_system_block(base: Option<String>, block: &str) -> Option<String> {
    if block.trim().is_empty() {
        return base;
    }
    Some(match base {
        Some(base) if !base.trim().is_empty() => format!("{base}\n\n{block}"),
        _ => block.to_string(),
    })
}

/// 系统提示词优先级：请求 > 全局默认。
fn resolve_system_prompt(cfg: &AppConfig, request: &ChatSendRequest) -> Option<String> {
    if let Some(prompt) = request
        .system_prompt
        .as_ref()
        .filter(|p| !p.trim().is_empty())
    {
        return Some(prompt.clone());
    }
    if !cfg.system_prompt.trim().is_empty() {
        return Some(cfg.system_prompt.clone());
    }
    None
}

/// 本地服务（Ollama 等）允许不带 Key。
fn is_keyless_provider(provider: &ProviderConfig) -> bool {
    // 判断收到 `ProviderConfig` 上，因为文生图那边也要用同一套规则 ——
    // 两处各写一份迟早会漂移（例如一边认 localhost、一边不认）。
    provider.is_local_endpoint()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_skill_that_restricts_tools_can_also_shut_off_memory_injection() {
        use crate::storage::config::Skill;

        // 「纯离线总结」这类技能：只点名了 get_current_time
        let offline = Skill {
            id: "s".to_string(),
            name: "纯离线".to_string(),
            description: String::new(),
            prompt: "只依据用户发来的内容".to_string(),
            tools: vec!["get_current_time".to_string()],
            builtin: false,
        };
        assert!(
            !skill_allows_capability(Some(&offline), "remember"),
            "记忆注入也是把本地数据发出去，必须能被技能关掉"
        );

        // 不限制工具的技能不管这件事
        let plain = Skill {
            tools: Vec::new(),
            ..offline.clone()
        };
        assert!(skill_allows_capability(Some(&plain), "remember"));
        // 没选技能时也不管
        assert!(skill_allows_capability(None, "remember"));

        // 点名了记忆的技能当然允许
        let with_memory = Skill {
            tools: vec!["remember".to_string()],
            ..offline
        };
        assert!(skill_allows_capability(Some(&with_memory), "remember"));
    }

    #[test]
    fn a_block_is_appended_to_the_system_prompt() {
        let merged = append_system_block(Some("你是浮语。".into()), "关于用户：喜欢 Rust")
            .expect("有内容就该合出来");
        assert!(merged.starts_with("你是浮语。"), "{merged}");
        assert!(merged.ends_with("关于用户：喜欢 Rust"), "{merged}");
        // 中间要有空行，不然会跟上一条规则粘在一起
        assert!(merged.contains("。\n\n"), "{merged}");
    }

    #[test]
    fn a_block_becomes_the_prompt_when_there_is_none() {
        // 不能拼出一个以空行开头的系统提示词
        assert_eq!(
            append_system_block(None, "关于用户：喜欢 Rust"),
            Some("关于用户：喜欢 Rust".to_string())
        );
        // 空白提示词等同于没有
        assert_eq!(
            append_system_block(Some("   ".into()), "关于用户：喜欢 Rust"),
            Some("关于用户：喜欢 Rust".to_string())
        );
    }

    #[test]
    fn an_empty_block_changes_nothing() {
        assert_eq!(append_system_block(None, ""), None);
        assert_eq!(
            append_system_block(Some("你是浮语。".into()), "  "),
            Some("你是浮语。".to_string())
        );
    }

    fn user(content: &str) -> ChatMessage {
        ChatMessage {
            role: "user".to_string(),
            content: content.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn memories_are_injected_end_to_end_without_the_unrelated_ones() {
        // 真库 + 真检索 + 真拼接：验证「开了长期记忆之后，系统提示词里到底带上
        // 了什么」这条链路。它不碰网络（注入发生在发请求之前），所以离线也能跑完。
        let dir =
            std::env::temp_dir().join(format!("floatai-meminject-{}", crate::storage::new_id("")));
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::storage::database::Database::open(&dir.join("m.db")).unwrap();
        db.memory_add("用户偏好 Rust 而不是 Python", "tool")
            .unwrap();
        db.memory_add("用户的猫叫团子", "tool").unwrap();

        // 用户这次的提问决定挑哪几条记忆
        let query = "我想用 Rust 重写这个模块";
        let memories = db
            .memory_relevant(query, crate::memory::INJECT_LIMIT)
            .unwrap();
        assert_eq!(
            memories.len(),
            1,
            "只该挑中与 Rust 相关的那条：{memories:?}"
        );

        let base = Some("你是浮语。".to_string());
        let prompt =
            append_system_block(base, &crate::memory::prompt_block(&memories)).expect("应当合出来");
        assert!(prompt.starts_with("你是浮语。"), "{prompt}");
        assert!(prompt.contains("用户偏好 Rust"), "{prompt}");
        assert!(!prompt.contains("团子"), "不相关的记忆不该被注入：{prompt}");

        // 注入过的记忆要计一次数（界面据此显示「用过 N 次」）
        let ids: Vec<String> = memories.iter().map(|m| m.id.clone()).collect();
        db.memory_mark_used(&ids).unwrap();
        let used = db
            .memory_list()
            .unwrap()
            .into_iter()
            .find(|m| m.text.contains("Rust"))
            .unwrap();
        assert_eq!(used.used_count, 1);
        assert!(used.last_used_at.is_some());

        std::fs::remove_dir_all(&dir).ok();
    }

    fn request(messages: Vec<ChatMessage>) -> ChatSendRequest {
        ChatSendRequest {
            provider_id: "deepseek".to_string(),
            model_key: "deepseek-chat".to_string(),
            messages,
            system_prompt: None,
            conversation_id: None,
            request_id: None,
            temperature: None,
            max_tokens: None,
            enable_tools: false,
            approval_session_id: None,
            skill_id: None,
        }
    }

    #[test]
    fn long_tool_results_are_clipped_for_the_model() {
        let short = "很短的结果";
        assert_eq!(clip_tool_result(short), short, "短结果不该被改动");

        let long = "字".repeat(MAX_TOOL_RESULT_CHARS + 5_000);
        let clipped = clip_tool_result(&long);

        assert!(
            clipped.chars().count() < long.chars().count(),
            "长结果必须截断"
        );
        assert!(clipped.starts_with(&"字".repeat(100)), "保留开头的内容");
        assert!(
            clipped.contains("已截断"),
            "要明确告诉模型内容被截断了，它才知道该怎么继续"
        );
        assert!(
            clipped.chars().count() <= MAX_TOOL_RESULT_CHARS + 100,
            "截断后不该仍是个巨型字符串"
        );
    }

    #[test]
    fn exfiltrating_tools_can_never_be_remembered() {
        // 即使请求「永久允许」，后端也把它降级成「仅这一次」。
        assert_eq!(
            effective_scope(ApprovalScope::Always, false),
            ApprovalScope::Once
        );
        assert_eq!(
            effective_scope(ApprovalScope::Session, false),
            ApprovalScope::Once
        );

        // 允许记住的工具照旧。
        assert_eq!(
            effective_scope(ApprovalScope::Always, true),
            ApprovalScope::Always
        );
        assert_eq!(
            effective_scope(ApprovalScope::Session, true),
            ApprovalScope::Session
        );
        assert_eq!(
            effective_scope(ApprovalScope::Once, true),
            ApprovalScope::Once
        );
    }

    #[test]
    fn a_cancelled_round_still_contributes_what_already_streamed() {
        // 这条守的是**实测抓到的真 bug**：如果先跳出循环、再累积这一轮的产出，
        // `final_content` 会永远是空的，而 `persist_turn` 对
        // 「空正文的非 error 轮」是直接 return 的 ——
        // 结果是用户点「停止」之后，屏幕上已经显示出来的那半截回答**不落库**，
        // 切走再切回来（或重开应用）它就消失了，连「重试」的锚点都没有。
        let mut turn = TurnAccumulator::default();
        let outcome = StreamOutcome {
            content: "第0片。第1片。".to_string(),
            cancelled: true,
            ..Default::default()
        };

        assert!(matches!(turn.absorb(&outcome), RoundFlow::Cancelled));
        assert_eq!(
            turn.content, "第0片。第1片。",
            "取消也必须保留已经生成的内容（README 承诺了「已生成内容照常落库」）"
        );
    }

    #[test]
    fn a_failed_round_still_contributes_what_already_streamed() {
        // 出错同理：错误轮会落库，但如果正文是空的，
        // 结算回读数据库之后气泡里的半截内容就会变没。
        let mut turn = TurnAccumulator::default();
        let outcome = StreamOutcome {
            content: "半截".to_string(),
            error: Some(AppError::new(code::NETWORK, "连接断了")),
            ..Default::default()
        };

        assert!(matches!(turn.absorb(&outcome), RoundFlow::Failed(_)));
        assert_eq!(turn.content, "半截");
    }

    #[test]
    fn multi_round_output_is_accumulated_in_order() {
        // agent 循环：中间轮可能只有 tool_calls、没有正文，但只要有正文
        // 就要按轮次拼起来（模型经常在调工具前先说一句）。
        let mut turn = TurnAccumulator::default();

        let with_tool = StreamOutcome {
            content: "我先看一下。".to_string(),
            tool_calls: vec![ToolCall {
                id: "c1".to_string(),
                name: "calculator".to_string(),
                arguments: "{}".to_string(),
            }],
            ..Default::default()
        };
        assert!(matches!(turn.absorb(&with_tool), RoundFlow::Tools));

        let final_round = StreamOutcome {
            content: "算完了。".to_string(),
            finish_reason: Some("stop".to_string()),
            ..Default::default()
        };
        assert!(matches!(turn.absorb(&final_round), RoundFlow::Done));

        assert_eq!(turn.content, "我先看一下。算完了。");
    }

    #[test]
    fn usage_and_finish_reason_survive_accumulation() {
        let mut turn = TurnAccumulator::default();
        let outcome = StreamOutcome {
            content: "答案".to_string(),
            finish_reason: Some("stop".to_string()),
            usage: Some(openai::Usage {
                input_tokens: Some(3),
                output_tokens: Some(4),
            }),
            ..Default::default()
        };

        assert!(matches!(turn.absorb(&outcome), RoundFlow::Done));
        assert_eq!(turn.usage.and_then(|u| u.output_tokens), Some(4));
        assert_eq!(turn.finish_reason.as_deref(), Some("stop"));
    }

    #[test]
    fn empty_message_list_is_rejected() {
        assert!(validate_messages(&[]).is_err());
    }

    #[test]
    fn unknown_role_is_rejected() {
        let messages = vec![ChatMessage {
            role: "tool".to_string(),
            content: "x".to_string(),
            ..Default::default()
        }];
        assert!(validate_messages(&messages).is_err());
    }

    #[test]
    fn too_many_messages_are_rejected() {
        let messages: Vec<_> = (0..MAX_CHAT_MESSAGES + 1)
            .map(|i| user(&i.to_string()))
            .collect();
        assert!(validate_messages(&messages).is_err());
    }

    #[test]
    fn system_prompt_falls_back_to_global_default() {
        let cfg = AppConfig::seeded();
        let req = request(vec![user("hi")]);
        assert_eq!(
            resolve_system_prompt(&cfg, &req),
            Some(cfg.system_prompt.clone())
        );

        let mut req2 = request(vec![user("hi")]);
        req2.system_prompt = Some("  专属人设  ".to_string());
        assert_eq!(
            resolve_system_prompt(&cfg, &req2),
            Some("  专属人设  ".to_string())
        );

        let mut blank = AppConfig::seeded();
        blank.system_prompt = "   ".to_string();
        assert_eq!(
            resolve_system_prompt(&blank, &request(vec![user("hi")])),
            None
        );
    }

    #[test]
    fn local_endpoints_may_skip_the_api_key() {
        let mut provider = ProviderConfig {
            id: "custom".to_string(),
            name: "自定义".to_string(),
            base_url: "http://localhost:11434/v1".to_string(),
            models: vec![],
            is_preset: false,
        };
        assert!(is_keyless_provider(&provider));

        provider.base_url = "https://api.deepseek.com/v1".to_string();
        assert!(!is_keyless_provider(&provider));
    }

    #[test]
    fn cancelled_error_becomes_a_cancelled_event() {
        let event = terminal_event("r1", Err(AppError::new(code::CANCELLED, "已取消")));
        assert!(matches!(event, ChatEvent::Cancelled { .. }));
    }

    #[test]
    fn ordinary_error_becomes_an_error_event() {
        let event = terminal_event(
            "r1",
            Err(AppError::new(code::UNAUTHORIZED, "没配 Key").retryable(false)),
        );
        match event {
            ChatEvent::Error {
                code: c,
                retryable,
                message,
                ..
            } => {
                assert_eq!(c, code::UNAUTHORIZED);
                assert!(!retryable);
                assert_eq!(message, "没配 Key");
            }
            other => panic!("expected error event, got {other:?}"),
        }
    }
}
