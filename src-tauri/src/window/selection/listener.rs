//! Low-level hooks only enqueue input. Selection detection and UI Automation run elsewhere.

use std::cell::RefCell;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, WebviewWindow};
use windows::Win32::Foundation::{LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetDoubleClickTime, VK_ESCAPE};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetAncestor, GetCursorPos, GetForegroundWindow, GetMessageW, GetSystemMetrics,
    GetWindowThreadProcessId, PeekMessageW, PostThreadMessageW, SetForegroundWindow,
    SetWindowsHookExW, UnhookWindowsHookEx, WindowFromPoint, GA_ROOT, KBDLLHOOKSTRUCT,
    LLMHF_LOWER_IL_INJECTED, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE, SM_CXDRAG, SM_CYDRAG,
    WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_QUIT,
    WM_RBUTTONDOWN, WM_SYSKEYDOWN,
};

use super::{dismiss_popup, enqueue_capture, Origin, Trigger, LABEL};
use crate::errors::{AppError, AppResult};

enum Input {
    Down(POINT),
    Up(POINT),
    OtherDown(POINT),
    Escape,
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
        // Remote and assistive input may mark ordinary user gestures as injected.
        if info.flags & LLMHF_LOWER_IL_INJECTED == 0 {
            match wparam.0 as u32 {
                WM_LBUTTONDOWN => enqueue(Input::Down(info.pt)),
                WM_LBUTTONUP => enqueue(Input::Up(info.pt)),
                WM_RBUTTONDOWN | WM_MBUTTONDOWN => enqueue(Input::OtherDown(info.pt)),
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
            enqueue(Input::Escape);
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

pub(super) fn show_preserving_foreground(window: &WebviewWindow) {
    let source = unsafe { GetForegroundWindow() };
    if window.show().is_ok() && !source.0.is_null() {
        let foreground = unsafe { GetForegroundWindow() };
        // Tao may activate a shown window on Windows even if it cannot take focus on mouse click.
        if source != foreground && window.hwnd().is_ok_and(|hwnd| hwnd == foreground) {
            let _ = unsafe { SetForegroundWindow(source) };
        }
    }
}

fn dispatch(app: AppHandle, events: Receiver<Input>) {
    let mut down = None;
    let mut previous = None;
    for event in events {
        match event {
            Input::Escape => {
                down = None;
                previous = None;
                dismiss_popup(&app, true);
            }
            Input::OtherDown(point) => {
                down = None;
                previous = None;
                dismiss_if_outside(&app, root_at(point).0);
            }
            Input::Down(point) => {
                let (window, owned) = root_at(point);
                down = (!owned && window != 0).then_some((point, window));
                dismiss_if_outside(&app, window);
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

fn dismiss_if_outside(app: &AppHandle, clicked: isize) {
    let in_popup = app
        .get_webview_window(LABEL)
        .and_then(|window| window.hwnd().ok())
        .is_some_and(|hwnd| hwnd.0 as isize == clicked);
    if !in_popup {
        dismiss_popup(app, false);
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
