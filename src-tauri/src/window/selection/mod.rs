//! Selection owns capture IDs, a bounded pending queue and the action window.

mod dictionary;
#[cfg(windows)]
mod listener;
#[cfg(any(windows, test))]
mod platform;

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewWindow, WindowEvent,
};

use crate::errors::{AppError, AppResult};
use crate::storage::config::ConfigStore;
use crate::storage::new_id;
use crate::window::manager;

const LABEL: &str = "selection";

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Trigger {
    Manual,
    Automatic,
}

struct Capture {
    id: String,
    trigger: Trigger,
    origin: Origin,
}

struct Translation {
    id: String,
    cancellation: tokio_util::sync::CancellationToken,
    lookup_word: Option<String>,
    pinned: bool,
}

#[derive(Clone, Copy, Default)]
struct Origin {
    handle: isize,
    x: i32,
    y: i32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureStart<'a> {
    capture_id: &'a str,
    trigger: Trigger,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureResult<'a> {
    capture_id: &'a str,
    trigger: Trigger,
    text: Option<&'a str>,
    error: Option<&'a AppError>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TranslationStart<'a> {
    capture_id: &'a str,
    request_id: &'a str,
    source: &'a str,
    lookup_word: Option<&'a str>,
}

#[derive(Default)]
pub struct Selection {
    state: Mutex<SelectionState>,
    dictionary: dictionary::Dictionary,
    #[cfg(windows)]
    listener: Mutex<Option<listener::Listener>>,
}

#[derive(Default)]
struct SelectionState {
    processing: bool,
    pending: Option<Capture>,
    current: Option<(String, Trigger)>,
    action: Option<(String, String, Origin)>,
    translation: Option<Translation>,
    ready: bool,
}

fn muted(app: &AppHandle) -> bool {
    !app.state::<ConfigStore>()
        .read(|config| config.auto_selection_enabled)
}

pub fn trigger(app: &AppHandle) {
    #[cfg(windows)]
    let origin = listener::foreground();
    #[cfg(not(windows))]
    let origin = Origin::default();
    enqueue_capture(app, Trigger::Manual, origin);
}

pub fn keep_action_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let app = app.clone();
        window.on_window_event(move |event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                close(&app);
            }
            WindowEvent::Focused(false) => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(180)).await;
                    let target = app.clone();
                    let _ = app.run_on_main_thread(move || manager::hide_main_on_blur(&target));
                });
            }
            _ => {}
        });
    }
}

pub fn apply_setting(app: &AppHandle) -> AppResult<()> {
    #[cfg(windows)]
    {
        let selection = app.state::<Selection>();
        let mut listener = selection
            .listener
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if muted(app) {
            *listener = None;
        } else if listener.is_none() {
            *listener = Some(listener::Listener::start(app.clone())?);
        }
    }
    if muted(app) {
        dismiss_popup(app, true);
    }
    Ok(())
}

fn enqueue_capture(app: &AppHandle, trigger: Trigger, origin: Origin) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || begin(&handle, trigger, origin));
}

fn begin(app: &AppHandle, trigger: Trigger, origin: Origin) {
    if trigger == Trigger::Automatic && muted(app) {
        return;
    }
    close(app);
    let selection = app.state::<Selection>();
    let id = new_id("capture_");
    let start_worker = {
        let mut state = selection
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.current = Some((id.clone(), trigger));
        state.pending = Some(Capture {
            id: id.clone(),
            trigger,
            origin,
        });
        !std::mem::replace(&mut state.processing, true)
    };
    if let Some(destination) = app.get_webview_window(if trigger == Trigger::Manual {
        "main"
    } else {
        LABEL
    }) {
        let _ = destination.emit_to(
            destination.label(),
            "capture-start",
            CaptureStart {
                capture_id: &id,
                trigger,
            },
        );
    }
    if start_worker {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || process(app));
    }
}

fn process(app: AppHandle) {
    let selection = app.state::<Selection>();
    loop {
        let capture = {
            let mut guard = selection
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            match guard.pending.take() {
                Some(capture) => capture,
                None => {
                    guard.processing = false;
                    return;
                }
            }
        };
        let started = std::time::Instant::now();
        #[cfg(windows)]
        let result = {
            let owner = manager::main_window(&app)
                .and_then(|window| window.hwnd().ok())
                .map_or(0, |hwnd| hwnd.0 as isize);
            let state = app.state::<crate::state::AppState>();
            platform::capture_selection(
                capture.origin.handle,
                owner,
                capture.trigger == Trigger::Automatic,
                &state.logs,
            )
        };
        #[cfg(not(windows))]
        let result: Result<String, String> = Err("当前平台暂不支持划词取词".into());
        app.state::<crate::state::AppState>().logs.record(
            "selection",
            format!(
                "{} · {} · {}ms",
                capture.id,
                if result.is_ok() { "ok" } else { "unavailable" },
                started.elapsed().as_millis()
            ),
        );
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || deliver(&handle, capture, result));
    }
}

fn deliver(app: &AppHandle, capture: Capture, result: Result<String, String>) {
    if !is_current(app, &capture.id) {
        return;
    }
    if capture.trigger == Trigger::Manual {
        if let Some(window) = manager::main_window(app) {
            manager::show_and_focus(&window);
            let error = result
                .as_ref()
                .err()
                .map(|message| AppError::invalid(message.as_str()));
            let _ = window.emit_to(
                "main",
                "capture-result",
                CaptureResult {
                    capture_id: &capture.id,
                    trigger: capture.trigger,
                    text: result.as_ref().ok().map(String::as_str),
                    error: error.as_ref(),
                },
            );
        }
    } else if !muted(app) {
        if let Ok(text) = result {
            let toolbar = (capture.id, text, capture.origin);
            let selection = app.state::<Selection>();
            let ready = {
                let mut state = selection
                    .state
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                state.action = Some(toolbar.clone());
                state.ready
            };
            if ready {
                show_toolbar(app, &toolbar);
            }
        }
    }
}

fn is_current(app: &AppHandle, id: &str) -> bool {
    app.state::<Selection>()
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .current
        .as_ref()
        .is_some_and(|(current, _)| current == id)
}

fn show_toolbar(app: &AppHandle, (id, text, origin): &(String, String, Origin)) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.emit_to(
            LABEL,
            "capture-result",
            CaptureResult {
                capture_id: id,
                trigger: Trigger::Automatic,
                text: Some(text),
                error: None,
            },
        );
        show_at(&window, *origin, false);
    }
}

fn dismiss_popup(app: &AppHandle, include_pinned: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let selection = handle.state::<Selection>();
        let dismiss = {
            let state = selection
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state
                .current
                .as_ref()
                .is_some_and(|(_, trigger)| *trigger == Trigger::Automatic)
                && (include_pinned || !state.translation.as_ref().is_some_and(|card| card.pinned))
        };
        if dismiss {
            close(&handle);
        }
    });
}

fn close(app: &AppHandle) {
    let selection = app.state::<Selection>();
    let translation = {
        let mut state = selection
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.current = None;
        state.pending = None;
        state.action = None;
        state.translation.take()
    };
    if let Some(card) = translation {
        card.cancellation.cancel();
        let _ = app.emit_to(LABEL, "selection-translation-closed", card.id);
    }
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
}

pub fn allows_command(label: &str, command: &str) -> bool {
    label == LABEL
        && matches!(
            command,
            "selection_ready"
                | "selection_action"
                | "selection_pin_translation"
                | "selection_lookup_pronunciations"
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Ask,
    Explain,
    Translate,
}

#[tauri::command]
pub fn selection_ready(window: WebviewWindow) -> AppResult<()> {
    verify_window(&window)?;
    let app = window.app_handle();
    let selection = app.state::<Selection>();
    let toolbar = {
        let mut state = selection
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.ready = true;
        state.action.clone()
    };
    if let Some(toolbar) = toolbar {
        show_toolbar(app, &toolbar);
    }
    Ok(())
}

#[tauri::command]
pub fn selection_pin_translation(
    window: WebviewWindow,
    request_id: String,
    pinned: bool,
) -> AppResult<()> {
    verify_window(&window)?;
    let selection = window.app_handle().state::<Selection>();
    let mut state = selection
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let card = state
        .translation
        .as_mut()
        .filter(|card| card.id == request_id)
        .ok_or_else(|| AppError::invalid("译文已关闭，请重新翻译"))?;
    card.pinned = pinned;
    Ok(())
}

#[tauri::command]
pub fn selection_action(
    window: WebviewWindow,
    capture_id: String,
    action: Action,
) -> AppResult<()> {
    verify_window(&window)?;
    let app = window.app_handle();
    let selection = app.state::<Selection>();
    let (id, text, origin) = selection
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .action
        .take_if(|(id, _, _)| *id == capture_id)
        .ok_or_else(|| AppError::invalid("选词操作已失效，请重新划选"))?;
    match action {
        Action::Ask | Action::Explain => {
            let _ = window.hide();
            if let Some(main) = manager::main_window(app) {
                manager::show_and_focus(&main);
                let channel = if matches!(action, Action::Ask) {
                    "selection-ask"
                } else {
                    "selection-explain"
                };
                main.emit_to(
                    "main",
                    channel,
                    CaptureResult {
                        capture_id: &id,
                        trigger: Trigger::Automatic,
                        text: Some(&text),
                        error: None,
                    },
                )
                .map_err(|error| AppError::internal(format!("无法传递选文：{error}")))?;
            }
        }
        Action::Translate => {
            let request_id = new_id("translate_");
            let lookup_word = dictionary::english_word(&text);
            window
                .emit_to(
                    LABEL,
                    "selection-translation",
                    TranslationStart {
                        capture_id: &id,
                        request_id: &request_id,
                        source: &text,
                        lookup_word: lookup_word.as_deref(),
                    },
                )
                .map_err(|error| AppError::internal(format!("无法打开翻译卡片：{error}")))?;
            let cancellation = tokio_util::sync::CancellationToken::new();
            selection
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .translation = Some(Translation {
                id: request_id.clone(),
                cancellation: cancellation.clone(),
                lookup_word,
                pinned: false,
            });
            show_at(&window, origin, true);
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if !is_current(&app, &id) {
                    return;
                }
                let result = crate::commands::chat::selection_translate(
                    &app,
                    text,
                    request_id.clone(),
                    cancellation,
                );
                if !is_current(&app, &id) {
                    app.state::<crate::state::AppState>()
                        .cancel(&request_id, false);
                } else if let Err(error) = result {
                    let _ = app.emit_to(LABEL, "selection-translation-error", (&request_id, error));
                }
            });
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn selection_lookup_pronunciations(
    window: WebviewWindow,
    request_id: String,
) -> AppResult<Option<Vec<dictionary::Pronunciation>>> {
    verify_window(&window)?;
    let app = window.app_handle();
    let selection = app.state::<Selection>();
    let (word, cancellation) = {
        let state = selection
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let card = state
            .translation
            .as_ref()
            .filter(|card| card.id == request_id)
            .ok_or_else(|| AppError::invalid("译文已关闭，请重新翻译"))?;
        let word = card
            .lookup_word
            .clone()
            .ok_or_else(|| AppError::invalid("当前选文不是单个英文单词"))?;
        (word, card.cancellation.clone())
    };
    let client = app.state::<crate::state::AppState>().client();
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => Ok(None),
        rows = selection.dictionary.lookup(&client, &word) => Ok(rows),
    }
}

fn verify_window(window: &WebviewWindow) -> AppResult<()> {
    if window.label() != LABEL {
        return Err(AppError::invalid("请从划词操作窗口执行"));
    }
    Ok(())
}

fn show_at(window: &WebviewWindow, origin: Origin, translation: bool) {
    let (width, height) = if translation {
        (336.0, 220.0)
    } else {
        let Some(config) = window
            .app_handle()
            .config()
            .app
            .windows
            .iter()
            .find(|item| item.label == LABEL)
        else {
            return;
        };
        (config.width, config.height)
    };
    let _ = window.set_size(LogicalSize::new(width, height));
    if let Ok(Some(monitor)) = window.monitor_from_point(f64::from(origin.x), f64::from(origin.y)) {
        let work = monitor.work_area();
        let scale = monitor.scale_factor();
        let right = (work.position.x + work.size.width as i32 - (width * scale).ceil() as i32)
            .max(work.position.x);
        let bottom = (work.position.y + work.size.height as i32 - (height * scale).ceil() as i32)
            .max(work.position.y);
        let x = (origin.x + 8).clamp(work.position.x, right);
        let y = if origin.y + 14 > bottom {
            origin.y - (height * scale).ceil() as i32 - 8
        } else {
            origin.y + 14
        };
        let _ = window.set_position(PhysicalPosition::new(x, y.clamp(work.position.y, bottom)));
    }
    let _ = window.set_focusable(translation);
    if translation {
        let _ = window.show();
        let _ = window.set_focus();
    } else {
        #[cfg(windows)]
        listener::show_preserving_foreground(window);
        #[cfg(not(windows))]
        let _ = window.show();
    }
}
