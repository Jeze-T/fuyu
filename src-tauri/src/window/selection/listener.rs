//! Low-level hooks only enqueue input. Selection detection and UI Automation run elsewhere.

use std::cell::RefCell;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, WebviewWindow};
use windows::Win32::Foundation::{LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetDoubleClickTime, VK_ESCAPE};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetAncestor, GetCursorPos, GetForegroundWindow, GetMessageW, GetSystemMetrics,
    GetWindowThreadProcessId, PeekMessageW, PostThreadMessageW, SetWindowsHookExW, ShowWindow,
    UnhookWindowsHookEx, WindowFromPoint, GA_ROOT, KBDLLHOOKSTRUCT, LLMHF_INJECTED, MSG,
    MSLLHOOKSTRUCT, PM_NOREMOVE, SM_CXDRAG, SM_CYDRAG, SW_SHOWNOACTIVATE, WH_KEYBOARD_LL,
    WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_QUIT, WM_RBUTTONDOWN,
    WM_SYSKEYDOWN,
};

use super::{dismiss_toolbar, enqueue_capture, Origin, Trigger, LABEL};
use crate::errors::{AppError, AppResult};

enum Input {
    Down(POINT),
    Up(POINT),
    Dismiss,
}

thread_local! {
    static INPUT: RefCell<Option<SyncSender<Input>>> = const { RefCell::new(None) };
}

pub struct Listener {
    thread_id: u32,
    hook: Option<JoinHandle<()>>,
}

impl Listener {
    pub fn start(app: AppHandle) -> AppResult<Self> {
        let (events, receiver) = mpsc::sync_channel(32);
        let (ready, installed) = mpsc::sync_channel(1);
        let hook = thread::spawn(move || run_hooks(events, ready));
        let thread_id = installed
            .recv()
            .map_err(|_| AppError::internal("划词监听未能启动"))??;
        thread::spawn(move || dispatch(app, receiver));
        Ok(Self {
            thread_id,
            hook: Some(hook),
        })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        unsafe {
            let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
        }
        if let Some(hook) = self.hook.take() {
            let _ = hook.join();
        }
    }
}

fn run_hooks(events: SyncSender<Input>, ready: SyncSender<AppResult<u32>>) {
    INPUT.with(|channel| *channel.borrow_mut() = Some(events));
    let mut message = MSG::default();
    unsafe {
        // Create the thread message queue before publishing its ID.
        let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
        let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), None, 0);
        let keyboard = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), None, 0);
        if ready
            .send(match (&mouse, &keyboard) {
                (Ok(_), Ok(_)) => Ok(GetCurrentThreadId()),
                _ => Err(AppError::internal("无法注册 Windows 划词监听")),
            })
            .is_ok()
            && mouse.is_ok()
            && keyboard.is_ok()
        {
            while GetMessageW(&mut message, None, 0, 0).0 > 0 {}
        }
        if let Ok(hook) = mouse {
            let _ = UnhookWindowsHookEx(hook);
        }
        if let Ok(hook) = keyboard {
            let _ = UnhookWindowsHookEx(hook);
        }
    }
}

fn enqueue(input: Input) {
    INPUT.with(|channel| {
        if let Some(sender) = channel.borrow().as_ref() {
            let _ = sender.try_send(input);
        }
    });
}

unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
        if info.flags & LLMHF_INJECTED == 0 {
            match wparam.0 as u32 {
                WM_LBUTTONDOWN => enqueue(Input::Down(info.pt)),
                WM_LBUTTONUP => enqueue(Input::Up(info.pt)),
                WM_RBUTTONDOWN | WM_MBUTTONDOWN => enqueue(Input::Dismiss),
                _ => {}
            }
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN) {
        let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        if info.vkCode == u32::from(VK_ESCAPE.0) {
            enqueue(Input::Dismiss);
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

pub(super) fn foreground() -> Origin {
    let mut point = POINT::default();
    unsafe {
        let _ = GetCursorPos(&mut point);
        Origin {
            handle: GetForegroundWindow().0 as isize,
            x: point.x,
            y: point.y,
        }
    }
}

fn dispatch(app: AppHandle, events: Receiver<Input>) {
    let mut down = None;
    let mut previous = None;
    for event in events {
        match event {
            Input::Dismiss => {
                down = None;
                previous = None;
                dismiss_toolbar(&app);
            }
            Input::Down(point) => {
                let (window, owned) = root_at(point);
                down = (!owned && window != 0).then_some((point, window));
                let is_toolbar = app
                    .get_webview_window(LABEL)
                    .and_then(|window| window.hwnd().ok())
                    .is_some_and(|hwnd| hwnd.0 as isize == window);
                if !is_toolbar {
                    dismiss_toolbar(&app);
                }
            }
            Input::Up(point) => {
                let Some((start, source)) = down.take() else {
                    continue;
                };
                let (window, owned) = root_at(point);
                if owned || window != source || foreground().handle != window {
                    previous = None;
                    continue;
                }
                let moved = !near(start, point);
                let double_click =
                    previous
                        .take()
                        .is_some_and(|(last, prior, time): (POINT, isize, Instant)| {
                            prior == source
                                && near(last, point)
                                && time.elapsed()
                                    < Duration::from_millis(u64::from(unsafe {
                                        GetDoubleClickTime()
                                    }))
                        });
                if moved || double_click {
                    enqueue_capture(
                        &app,
                        Trigger::Automatic,
                        Origin {
                            handle: window,
                            x: point.x,
                            y: point.y,
                        },
                    );
                } else {
                    previous = Some((point, source, Instant::now()));
                }
            }
        }
    }
}

fn root_at(point: POINT) -> (isize, bool) {
    unsafe {
        let root = GetAncestor(WindowFromPoint(point), GA_ROOT);
        let mut pid = 0;
        GetWindowThreadProcessId(root, Some(&mut pid));
        (root.0 as isize, pid == GetCurrentProcessId())
    }
}

fn near(a: POINT, b: POINT) -> bool {
    unsafe {
        a.x.abs_diff(b.x) < GetSystemMetrics(SM_CXDRAG).max(3) as u32
            && a.y.abs_diff(b.y) < GetSystemMetrics(SM_CYDRAG).max(3) as u32
    }
}

pub(super) fn show_at(window: &WebviewWindow, origin: Origin, translation: bool) {
    let (width, height) = if translation {
        (336.0, 220.0)
    } else {
        (224.0, 44.0)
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
    if translation {
        let _ = window.show();
        let _ = window.set_focus();
    } else if let Ok(hwnd) = window.hwnd() {
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }
}
