//! 悬浮窗的显示 / 隐藏 / 尺寸切换 / 位置记忆。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Emitter, LogicalSize, Manager, PhysicalPosition, WebviewWindow, WindowEvent, Wry};

use crate::storage::config::{AppConfig, ConfigStore};

/// 等前端播完退场动画的上限。
///
/// 超过这个时间就强制隐藏 —— 否则一旦渲染进程卡住或崩了，用户会得到一个
/// **关不掉的窗口**，只能去任务管理器杀进程。
const HIDE_GRACE_MS: u64 = 320;
const SHOW_GUARD: Duration = Duration::from_millis(700);
const FOCUS_SETTLE: Duration = Duration::from_millis(180);

#[derive(Clone, Copy)]
pub enum HideReason {
    Explicit,
    Blur,
}

static NEXT_HIDE_ID: AtomicU64 = AtomicU64::new(1);
static FOCUS_REVISION: AtomicU64 = AtomicU64::new(0);
static PENDING_HIDE: Mutex<Option<(u64, HideReason)>> = Mutex::new(None);
struct ShowGuard {
    shown: Instant,
    recheck_scheduled: bool,
}

static LAST_SHOW: Mutex<Option<ShowGuard>> = Mutex::new(None);

pub fn main_window<M: Manager<Wry>>(app: &M) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

/// 显示窗口并抢焦点，必要时把它拉回屏幕内。
///
/// 动画完全由前端用 `transform` / `opacity` 驱动，后端**不**参与逐帧移动：
/// 每一帧都调 `set_position` 会走系统窗口管理器，抖动且昂贵。
pub fn show_and_focus(window: &WebviewWindow) {
    *LAST_SHOW.lock().unwrap_or_else(|error| error.into_inner()) = Some(ShowGuard {
        shown: Instant::now(),
        recheck_scheduled: false,
    });
    *PENDING_HIDE
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = None;
    #[cfg(target_os = "windows")]
    force_rounded_corners(window);

    let target = resolve_position(window);
    let _ = window.set_position(target);
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();

    // 前端播放入场动画，主窗和译文窗的失焦通知共用这次唤出的保护期。
    let _ = window.emit_to(window.label(), "window-shown", true);
}

/// 快捷键 / 托盘左键的语义：可见且聚焦 → 隐藏；否则 → 显示。
pub fn toggle<M: Manager<Wry>>(app: &M) {
    let Some(window) = main_window(app) else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);

    if visible && focused {
        hide_with_animation(&window, HideReason::Explicit);
    } else {
        show_and_focus(&window);
    }
}

#[cfg(windows)]
pub fn foreground_belongs_to_app() -> bool {
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
        pid == GetCurrentProcessId()
    }
}

#[cfg(not(windows))]
pub fn foreground_belongs_to_app() -> bool {
    false
}

/// 交给前端播退场动画，并挂一个兜底定时器。
pub fn hide_with_animation(window: &WebviewWindow, reason: HideReason) {
    let id = NEXT_HIDE_ID.fetch_add(1, Ordering::Relaxed);
    {
        let mut pending = PENDING_HIDE
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if matches!(reason, HideReason::Blur) && pending.is_some() {
            return;
        }
        *pending = Some((id, reason));
    }
    let _ = window.emit_to(window.label(), "window-prepare-hide", id);
    let app = window.app_handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(HIDE_GRACE_MS));
        let inner = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = main_window(&inner) {
                finish_hide(&window, id);
            }
        });
    });
}

fn should_hide_on_blur(window: &WebviewWindow) -> bool {
    !window.is_focused().unwrap_or(false)
        && !foreground_belongs_to_app()
        && window
            .app_handle()
            .state::<ConfigStore>()
            .read(|cfg| cfg.hide_on_blur && !cfg.always_on_top)
}

pub fn watch_focus(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    window.on_window_event(move |event| {
        let WindowEvent::Focused(focused) = event else {
            return;
        };
        let revision = FOCUS_REVISION
            .fetch_add(1, Ordering::Relaxed)
            .wrapping_add(1);
        if *focused {
            let cancelled = PENDING_HIDE
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take_if(|(_, reason)| matches!(reason, HideReason::Blur))
                .is_some();
            if cancelled {
                if let Some(main) = main_window(&app) {
                    let _ = main.emit_to(main.label(), "window-shown", false);
                }
            }
        } else {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(FOCUS_SETTLE).await;
                let target = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if FOCUS_REVISION.load(Ordering::Relaxed) == revision
                        && !foreground_belongs_to_app()
                    {
                        super::selection::dismiss_unpinned_translation(&target);
                        hide_main_on_blur(&target);
                    }
                });
            });
        }
    });
}

fn hide_main_on_blur(app: &tauri::AppHandle) {
    {
        let mut last_show = LAST_SHOW.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(guard) = last_show
            .as_mut()
            .filter(|guard| guard.shown.elapsed() < SHOW_GUARD)
        {
            if !guard.recheck_scheduled {
                guard.recheck_scheduled = true;
                recheck_blur_after_show(app.clone(), guard.shown);
            }
            return;
        }
    }
    hide_main_if_blurred(app);
}

fn recheck_blur_after_show(app: tauri::AppHandle, shown: Instant) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(tokio::time::Instant::from_std(shown + SHOW_GUARD)).await;
        let target = app.clone();
        let _ = app.run_on_main_thread(move || {
            let same_show = LAST_SHOW
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_ref()
                .is_some_and(|guard| guard.shown == shown);
            if same_show {
                hide_main_if_blurred(&target);
            }
        });
    });
}

fn hide_main_if_blurred(app: &tauri::AppHandle) {
    if let Some(window) = main_window(app) {
        if window.is_visible().unwrap_or(false) && should_hide_on_blur(&window) {
            hide_with_animation(&window, HideReason::Blur);
        }
    }
}

pub fn finish_hide(window: &WebviewWindow, id: u64) {
    let pending = PENDING_HIDE
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take_if(|(pending_id, _)| *pending_id == id);
    match pending {
        Some((_, HideReason::Blur)) if !should_hide_on_blur(window) => {
            let _ = window.emit_to(window.label(), "window-shown", false);
        }
        Some(_) => {
            save_position(window);
            let _ = window.hide();
        }
        None => {}
    }
}

pub fn apply_always_on_top(app: &tauri::AppHandle, enabled: bool) -> crate::errors::AppResult<()> {
    if let Some(window) = main_window(app) {
        window
            .set_always_on_top(enabled)
            .map_err(|error| crate::errors::AppError::internal(format!("切换置顶失败：{error}")))?;
    }
    Ok(())
}

/// 切换悬浮 / 完整模式，并按当前显示器重新居中。
pub fn apply_mode(window: &WebviewWindow, expanded: bool, cfg: &AppConfig) -> tauri::Result<()> {
    let (width, height) = if expanded {
        (cfg.expanded_width as f64, cfg.expanded_height as f64)
    } else {
        let Some(initial) = window
            .app_handle()
            .config()
            .app
            .windows
            .iter()
            .find(|item| item.label == window.label())
        else {
            return Ok(());
        };
        (initial.width, initial.height)
    };
    window.set_size(LogicalSize::new(width, height))?;

    // 悬浮窗贴着屏幕上方 1/6 处更接近「呼之即来」的手感；完整模式居中。
    let y_ratio = if expanded { 0.5 } else { 1.0 / 6.0 };
    if let (Ok(Some(monitor)), Ok(size)) = (window.current_monitor(), window.outer_size()) {
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let x = m_pos.x + (m_size.width as i32 - size.width as i32) / 2;
        let y = m_pos.y + ((m_size.height as i32 - size.height as i32) as f64 * y_ratio) as i32;
        let _ = window.set_position(PhysicalPosition::new(x, y.max(m_pos.y + 8)));
    }
    Ok(())
}

/// 记忆窗口位置。
pub fn save_position(window: &WebviewWindow) {
    let Ok(pos) = window.outer_position() else {
        return;
    };
    if let Some(store) = window.app_handle().try_state::<ConfigStore>() {
        let _ = store.remember_window_position(pos.x, pos.y);
    }
}

/// 决定这次显示时窗口落在哪里。
///
/// 注意是**算**出来的，而不是 `set_position` 之后再 `outer_position()` 读回来：
/// `set_position` 是异步的，紧接着读到的还是旧值 —— 参考项目就踩过这个坑，
/// 表现为「唤出动效飞回了窗口移动前的位置」。
fn resolve_position(window: &WebviewWindow) -> PhysicalPosition<i32> {
    let current = window
        .outer_position()
        .unwrap_or(PhysicalPosition::new(0, 0));

    let saved = window
        .app_handle()
        .try_state::<ConfigStore>()
        .and_then(|c| {
            c.read(|cfg| {
                if cfg.remember_window_position {
                    cfg.window_x.zip(cfg.window_y)
                } else {
                    None
                }
            })
        });

    if let Some((x, y)) = saved {
        if !mostly_off_screen(window, PhysicalPosition::new(x, y)) {
            return PhysicalPosition::new(x, y);
        }
    }

    // 当前位置几乎完全在屏幕外（例如拔掉了外接显示器）→ 重新居中。
    if mostly_off_screen(window, current) {
        if let (Ok(Some(monitor)), Ok(size)) = (window.current_monitor(), window.outer_size()) {
            let m_pos = monitor.position();
            let m_size = monitor.size();
            return PhysicalPosition::new(
                m_pos.x + (m_size.width as i32 - size.width as i32) / 2,
                m_pos.y + (m_size.height as i32 - size.height as i32) / 3,
            );
        }
    }

    current
}

fn mostly_off_screen(window: &WebviewWindow, pos: PhysicalPosition<i32>) -> bool {
    let (Ok(Some(monitor)), Ok(size)) = (window.current_monitor(), window.outer_size()) else {
        return false;
    };
    let m_pos = monitor.position();
    let m_size = monitor.size();
    let (mw, mh) = (m_size.width as i32, m_size.height as i32);
    let (ww, wh) = (size.width as i32, size.height as i32);

    pos.x + ww < m_pos.x + 48
        || pos.x > m_pos.x + mw - 48
        || pos.y + wh < m_pos.y + 48
        || pos.y > m_pos.y + mh - 48
}

/// 去掉窗口阴影之后，Windows 11 会连带丢掉圆角，这里显式要回来。
#[cfg(target_os = "windows")]
pub fn force_rounded_corners(window: &WebviewWindow) {
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };

    let Ok(hwnd) = window.hwnd() else { return };
    let preference = DWMWCP_ROUND;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &preference as *const _ as *const _,
            std::mem::size_of_val(&preference) as u32,
        );
    }
}
