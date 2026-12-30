//! Windows UI Automation and clipboard fallback for selection capture.

use std::time::Duration;

const POLL_TIMEOUT: Duration = Duration::from_millis(1350);
const POLL_INTERVAL: Duration = Duration::from_millis(25);
const MODIFIER_RELEASE_TIMEOUT: Duration = Duration::from_millis(1000);

/// UIA 成功但选区为空时通常不模拟复制。Chromium 虚拟编辑器和终端例外。
#[cfg(any(windows, test))]
enum Selection {
    Read(String),
    Password,
    Terminal,
    Unsupported,
}

#[cfg(any(windows, test))]
fn is_chromium_window(class: &str) -> bool {
    class.starts_with("Chrome_WidgetWin_")
}

#[cfg(any(windows, test))]
fn resolve_selection(
    selection: Selection,
    window_class: &str,
    copy: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    match selection {
        Selection::Password => Err("无法在密码框中取词".into()),
        Selection::Read(text) if text.trim().is_empty() => {
            if is_chromium_window(window_class)
                || matches!(
                    window_class,
                    "native-edit-context" | "xterm-helper-textarea"
                )
            {
                copy()
            } else {
                Err("请先选中文字再取词".into())
            }
        }
        Selection::Read(text) => Ok(text.trim().to_string()),
        // 在命令行里 Ctrl+C 可能中断正在执行的任务，仍允许直接读取选区。
        Selection::Terminal => Err("终端未提供选区，为避免中断命令，请手动复制文字".into()),
        Selection::Unsupported if is_terminal(window_class) => {
            Err("终端未提供选区，为避免中断命令，请手动复制文字".into())
        }
        Selection::Unsupported => copy(),
    }
}

#[cfg(any(windows, test))]
fn is_terminal(class: &str) -> bool {
    [
        "ConsoleWindowClass",
        "CASCADIA_HOSTING_WINDOW_CLASS",
        "mintty",
        "PuTTY",
        "VirtualConsoleClass",
        "VirtualConsoleClassMain",
        "wezterm-gui",
        "Alacritty",
    ]
    .iter()
    .any(|name| class.eq_ignore_ascii_case(name))
}

#[cfg(windows)]
fn read_selection(control: &mut String) -> Selection {
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationTextPattern, UIA_TextPatternId,
    };

    // 热键任务由线程池执行。S_OK 和 S_FALSE 都要配对释放，接口先于 COM 释放。
    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }

    unsafe {
        if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
            return Selection::Unsupported;
        }
        let _com = ComGuard;
        let api: windows::core::Result<IUIAutomation> =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER);
        let Ok(api) = api else {
            return Selection::Unsupported;
        };
        let Ok(element) = api.GetFocusedElement() else {
            return Selection::Unsupported;
        };
        if element
            .CurrentIsPassword()
            .is_ok_and(|value| value.as_bool())
        {
            return Selection::Password;
        }

        *control = element
            .CurrentClassName()
            .map(|s| s.to_string())
            .unwrap_or_default();
        let selected = || -> windows::core::Result<String> {
            let pattern =
                element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)?;
            let ranges = pattern.GetSelection()?;
            let mut result = String::new();
            for i in 0..ranges.Length()? {
                let text = ranges.GetElement(i)?.GetText(-1)?.to_string();
                if !text.is_empty() {
                    if !result.is_empty() {
                        result.push('\n');
                    }
                    result.push_str(&text);
                }
            }
            Ok(result)
        };
        match selected() {
            Ok(text) => Selection::Read(text),
            Err(_) if is_terminal(control) && control != "xterm-helper-textarea" => {
                Selection::Terminal
            }
            Err(_) => Selection::Unsupported,
        }
    }
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CopyKey {
    CtrlC,
    CtrlInsert,
    CtrlShiftF11,
}

// VS Code 的两个控件都可能报告一个长度为零的 UIA 范围。
// VS Code 的 Ctrl+Shift+F11 仅绑定终端复制，防止焦点切换导致打开外部终端。
#[cfg(any(windows, test))]
fn copy_key(window: &str, control: &str, vscode: bool) -> Option<CopyKey> {
    if is_terminal(window) || is_terminal(control) {
        return None;
    }
    if control == "xterm-helper-textarea" {
        return vscode.then_some(CopyKey::CtrlShiftF11);
    }
    if is_chromium_window(window) || control == "native-edit-context" {
        return Some(CopyKey::CtrlInsert);
    }
    Some(CopyKey::CtrlC)
}

#[cfg(windows)]
fn is_vscode(target: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(target, Some(&mut pid));
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut path = [0u16; 1024];
        let mut size = path.len() as u32;
        let ok = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(path.as_mut_ptr()),
            &mut size,
        );
        let _ = CloseHandle(process);
        ok.is_ok()
            && String::from_utf16_lossy(&path[..size as usize])
                .rsplit('\\')
                .next()
                .is_some_and(|exe| {
                    exe.eq_ignore_ascii_case("Code.exe")
                        || exe.eq_ignore_ascii_case("Code - Insiders.exe")
                })
    }
}

/// 抓取当前选区。UIA 和剪贴板操作都在阻塞任务里完成。
#[cfg(windows)]
pub(super) fn capture_selection(
    source: isize,
    owner: isize,
    automatic: bool,
    logs: &crate::diagnostics::LogBuffer,
) -> Result<String, String> {
    use windows::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetForegroundWindow};

    let target = unsafe { GetForegroundWindow() };
    if target.0 as isize != source {
        return Err("前台窗口已切换，请重新选择文字".into());
    }
    let mut class = [0; 128];
    let size = unsafe { GetClassNameW(target, &mut class) };
    if size <= 0 {
        return Err("找不到取词窗口，请重新选择文字".into());
    }
    let class = String::from_utf16_lossy(&class[..size as usize]);
    let focus = focused_control(target);
    let mut control = String::new();
    let mut selection = read_selection(&mut control);
    // Chromium 首次打开辅助功能树时，焦点可能暂时是空白的 View。
    if is_chromium_window(&class)
        && (control == "View" || control.is_empty())
        && matches!(selection, Selection::Unsupported)
    {
        std::thread::sleep(Duration::from_millis(130));
        if unsafe { GetForegroundWindow() } != target {
            return Err("前台窗口已切换，请重新选择文字".into());
        }
        selection = read_selection(&mut control);
    }
    if unsafe { GetForegroundWindow() } != target || focused_control(target) != focus {
        return Err("前台窗口已切换，请重新选择文字".into());
    }
    let outcome = match &selection {
        Selection::Read(text) if !text.trim().is_empty() => "text",
        Selection::Read(_) => "empty",
        Selection::Password => "protected",
        Selection::Terminal => "terminal",
        Selection::Unsupported => "unavailable",
    };
    logs.record("selection", format!("UI Automation {outcome}"));
    let context = match control.as_str() {
        "xterm-helper-textarea" | "native-edit-context" => control.as_str(),
        _ => &class,
    };
    resolve_selection(selection, context, || {
        let code_terminal = control == "xterm-helper-textarea" && is_vscode(target);
        let key = copy_key(&class, &control, code_terminal)
            .ok_or("终端未提供选区，请使用终端的复制菜单后手动粘贴")?;
        if automatic && key == CopyKey::CtrlC {
            return Err("此控件未提供可安全自动读取的选区".into());
        }
        copy_selection(target, owner, focus, key, is_chromium_window(&class), logs)
    })
}

#[cfg(windows)]
fn focused_control(target: windows::Win32::Foundation::HWND) -> isize {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
    };
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..GUITHREADINFO::default()
    };
    unsafe {
        let thread = GetWindowThreadProcessId(target, None);
        let _ = GetGUIThreadInfo(thread, &mut info);
    }
    info.hwndFocus.0 as isize
}

#[cfg(windows)]
fn is_chromium_message_window(writer: windows::Win32::Foundation::HWND) -> bool {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, HWND_MESSAGE};

    let mut previous = None;
    while let Ok(window) = unsafe {
        FindWindowExW(
            Some(HWND_MESSAGE),
            previous,
            w!("Chrome_MessageWindow"),
            PCWSTR::null(),
        )
    } {
        if window == writer {
            return true;
        }
        previous = Some(window);
    }
    false
}

#[cfg(windows)]
fn copy_selection(
    target: windows::Win32::Foundation::HWND,
    owner: isize,
    focus: isize,
    key: CopyKey,
    chromium: bool,
    logs: &crate::diagnostics::LogBuffer,
) -> Result<String, String> {
    use windows::Win32::System::DataExchange::{GetClipboardOwner, GetClipboardSequenceNumber};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, GetWindowThreadProcessId, GA_ROOT,
    };

    if !wait_for_modifier_release(MODIFIER_RELEASE_TIMEOUT) {
        return Err("请松开快捷键后重试".into());
    }
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("无法访问剪贴板：{e}"))?;
    let snapshot_sequence = unsafe { GetClipboardSequenceNumber() };
    let previous = clipboard.get_text().ok();
    let before = unsafe { GetClipboardSequenceNumber() };
    let previous = previous.filter(|_| snapshot_sequence == before);
    let mut target_pid = 0;
    let target_thread = unsafe { GetWindowThreadProcessId(target, Some(&mut target_pid)) };
    let source_root = unsafe { GetAncestor(target, GA_ROOT) };
    let fresh_owner = || unsafe {
        let owner = GetClipboardOwner().ok()?;
        let mut clipboard_pid = 0;
        let writer_thread = GetWindowThreadProcessId(owner, Some(&mut clipboard_pid));
        if target_pid == 0 || target_pid != clipboard_pid {
            return None;
        }
        let source_window = !source_root.0.is_null() && GetAncestor(owner, GA_ROOT) == source_root;
        // Chromium 在源 GUI 线程上通过独立的仅消息窗口持有剪贴板。
        (source_window
            || (chromium && writer_thread == target_thread && is_chromium_message_window(owner)))
        .then_some(owner)
    };
    let still_focused =
        || unsafe { GetForegroundWindow() == target } && focused_control(target) == focus;
    if !still_focused() {
        return Err("前台窗口已切换，请重新选择文字".into());
    }
    if unsafe { GetClipboardSequenceNumber() } != before {
        return Err("剪贴板内容已变化，请重新选择文字".into());
    }
    send_copy(key)?;

    let deadline = std::time::Instant::now() + POLL_TIMEOUT;
    let mut lost_focus = false;
    while std::time::Instant::now() < deadline {
        std::thread::sleep(POLL_INTERVAL);
        lost_focus |= !still_focused();
        let after = unsafe { GetClipboardSequenceNumber() };
        if before == after {
            continue;
        }
        let Some(writer) = fresh_owner() else {
            return Err("剪贴板内容已变化，请重新选择文字".into());
        };
        let attributable = || {
            if !lost_focus && still_focused() {
                return true;
            }
            // 同进程的其他控件可能共用源窗口的剪贴板拥有者。
            let mut foreground_pid = 0;
            unsafe { GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut foreground_pid)) };
            foreground_pid != 0 && foreground_pid != target_pid
        };
        if !attributable() {
            return Err("前台窗口已切换，请重新选择文字".into());
        }
        let Ok(text) = clipboard.get_text() else {
            continue;
        };
        if fresh_owner() != Some(writer) || unsafe { GetClipboardSequenceNumber() } != after {
            return Err("剪贴板内容已变化，请重新选择文字".into());
        }
        if !is_fresh_copy(before, after, &text) {
            continue;
        }
        if let Some(previous) = previous {
            restore_locked(owner, writer.0 as isize, after, &previous, attributable);
        }
        logs.record(
            "selection",
            format!("copy {key:?} · sequence {before} → {after}"),
        );
        return if lost_focus || !still_focused() {
            Err("前台窗口已切换，请重新选择文字".into())
        } else {
            Ok(text.trim().to_string())
        };
    }

    if lost_focus {
        return Err("前台窗口已切换，请重新选择文字".into());
    }
    logs.record(
        "selection",
        format!("copy {key:?} · timeout at sequence {before}"),
    );
    Err("没有收到选文。请选好文字后轻按并松开 Alt+Q，或先手动复制再粘贴。".into())
}

// 相同文本也可以是一次新的复制。超时时不要把剪贴板原文重新写回。
fn is_fresh_copy(before: u32, after: u32, current: &str) -> bool {
    before != after && !current.trim().is_empty()
}

/// Hold the Windows clipboard lock across the sequence check and replacement.
#[cfg(windows)]
fn restore_locked(
    owner: isize,
    writer: isize,
    expected: u32,
    text: &str,
    attributable: impl FnOnce() -> bool,
) {
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HWND};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardOwner, GetClipboardSequenceNumber,
        OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    if owner == 0 {
        return;
    }
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let Ok(handle) = GlobalAlloc(GMEM_MOVEABLE, wide.len() * std::mem::size_of::<u16>()) else {
            return;
        };
        let destination = GlobalLock(handle).cast::<u16>();
        if destination.is_null() {
            let _ = GlobalFree(Some(handle));
            return;
        }
        destination.copy_from_nonoverlapping(wide.as_ptr(), wide.len());
        let _ = GlobalUnlock(handle);
        let mut transferred = false;
        if OpenClipboard(Some(HWND(owner as *mut _))).is_ok() {
            if GetClipboardSequenceNumber() == expected
                && GetClipboardOwner().is_ok_and(|current| current.0 as isize == writer)
                && attributable()
                && EmptyClipboard().is_ok()
            {
                const UNICODE_TEXT: u32 = 13; // CF_UNICODETEXT
                transferred = SetClipboardData(UNICODE_TEXT, Some(HANDLE(handle.0))).is_ok();
            }
            let _ = CloseClipboard();
        }
        if !transferred {
            let _ = GlobalFree(Some(handle));
        }
    }
}

/// 等 Alt / Shift / Win 松开。Ctrl 刻意不等 —— 复制和弦本来就需要它。
#[cfg(windows)]
fn wait_for_modifier_release(timeout: Duration) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
    };

    fn held(vk: i32) -> bool {
        // 高位为 1 表示当前正按下。
        unsafe { (GetAsyncKeyState(vk) as u16) & 0x8000 != 0 }
    }

    let deadline = std::time::Instant::now() + timeout;
    loop {
        let busy = held(VK_MENU.0 as i32)
            || held(VK_SHIFT.0 as i32)
            || held(VK_LWIN.0 as i32)
            || held(VK_RWIN.0 as i32);
        if !busy {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

#[cfg(windows)]
fn send_copy(method: CopyKey) -> Result<(), String> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
        KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_C, VK_CONTROL, VK_F11, VK_INSERT,
        VK_SHIFT,
    };

    fn key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if up {
                        KEYEVENTF_KEYUP
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    } | if vk == VK_INSERT {
                        KEYEVENTF_EXTENDEDKEY
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    let main = match method {
        CopyKey::CtrlC => VK_C,
        CopyKey::CtrlInsert => VK_INSERT,
        CopyKey::CtrlShiftF11 => VK_F11,
    };
    let mut inputs = vec![key(VK_CONTROL, false)];
    if method == CopyKey::CtrlShiftF11 {
        inputs.push(key(VK_SHIFT, false));
    }
    inputs.extend([key(main, false), key(main, true)]);
    if method == CopyKey::CtrlShiftF11 {
        inputs.push(key(VK_SHIFT, true));
    }
    inputs.push(key(VK_CONTROL, true));
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent != inputs.len() as u32 {
        return Err("模拟复制按键失败（目标窗口可能是管理员权限）".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_read_preserves_lines_and_never_copies() {
        let text = "  中文第一行\nEnglish 🌍\n ";
        let actual = resolve_selection(Selection::Read(text.into()), "ConsoleWindowClass", || {
            panic!("已有 UIA 选区，不应操作剪贴板")
        });
        assert_eq!(actual.unwrap(), text.trim());
    }

    #[test]
    fn empty_and_password_controls_do_not_trigger_copy() {
        for probe in [
            Selection::Read(String::new()),
            Selection::Read(" \n".into()),
            Selection::Password,
            Selection::Terminal,
        ] {
            assert!(resolve_selection(probe, "Edit", || panic!("禁止复制")).is_err());
        }
    }

    #[test]
    fn only_unsupported_non_terminal_controls_fall_back_to_copy() {
        let actual = resolve_selection(Selection::Unsupported, "Editor", || Ok("复制结果".into()));
        assert_eq!(actual.unwrap(), "复制结果");
        for class in [
            "ConsoleWindowClass",
            "CASCADIA_HOSTING_WINDOW_CLASS",
            "mintty",
            "PuTTY",
        ] {
            assert!(
                resolve_selection(Selection::Unsupported, class, || panic!("禁止中断终端"))
                    .is_err()
            );
        }
    }

    #[test]
    fn quick_action_timeouts_are_sane() {
        // 抓取路径需要真实桌面会话，这里只校验不可交互的常量。
        assert!(POLL_TIMEOUT.as_millis() >= 500);
        assert!(MODIFIER_RELEASE_TIMEOUT.as_millis() >= 200);
    }

    #[test]
    fn clipboard_requires_a_new_write_not_different_contents() {
        assert!(is_fresh_copy(91, 92, "一样"));
        assert!(!is_fresh_copy(91, 91, "旧文字"));
        assert!(!is_fresh_copy(91, 92, "   "));
    }

    #[test]
    fn terminal_shortcuts_do_not_interrupt_commands() {
        assert_eq!(
            copy_key("Chrome_WidgetWin_1", "native-edit-context", false),
            Some(CopyKey::CtrlInsert)
        );
        assert_eq!(
            copy_key("Chrome_WidgetWin_1", "xterm-helper-textarea", true),
            Some(CopyKey::CtrlShiftF11)
        );
        assert_eq!(
            copy_key("Chrome_WidgetWin_1", "xterm-helper-textarea", false),
            None
        );
        assert_eq!(copy_key("ConsoleWindowClass", "", false), None);
        assert_eq!(copy_key("Edit", "", false), Some(CopyKey::CtrlC));
    }
}

#[cfg(test)]
mod chromium_fixture_tests {
    use super::*;
    #[test]
    fn chromium_virtual_controls_need_copy_even_for_empty_ranges() {
        for class in [
            "native-edit-context",
            "xterm-helper-textarea",
            "Chrome_WidgetWin_1",
        ] {
            let actual = resolve_selection(Selection::Read(String::new()), class, || {
                Ok("FuyuFixture_67289".into())
            });
            assert_eq!(
                actual.as_deref(),
                Ok("FuyuFixture_67289"),
                "empty TextPattern in {class}"
            );
        }
    }
}
