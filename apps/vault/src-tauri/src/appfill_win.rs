// Windows: filling logins in other apps. This half watches the app in front with UI Automation, finds
// its sign-in fields, and shows Vault's list next to the field in a small window that never takes the
// focus. The decisions (which login, is this a sign-in form) are in autofill.rs and tested there.
//
// Safety rules this file keeps:
//  - it looks only at the process that owns the window in front, and only while Vault is unlocked;
//  - it reads the label of each edit box, and a box's text only to know whether the person is typing
//    in it and to offer to save what was typed; nothing is written anywhere;
//  - it fills with UI Automation's ValuePattern, which cannot move the focus; the SendInput fallback
//    is used only when the box already has the focus, so typing is never interrupted;
//  - a browser window is never filled (the extension fills pages), and a window this process may not
//    read (elevated) simply has no fields.
use crate::autofill::{self, Field, Form, Index};
use std::sync::atomic::AtomicI32;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use windows::core::{BSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, POINT, RECT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
    TreeScope_Descendants, UIA_ButtonControlTypeId, UIA_EditControlTypeId, UIA_ValuePatternId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetForegroundWindow, GetWindowLongPtrW, GetWindowRect,
    GetWindowTextW, GetWindowThreadProcessId, PeekMessageW, SetWindowLongPtrW, SetWindowsHookExW,
    ShowWindow, TranslateMessage, UnhookWindowsHookEx, GWL_EXSTYLE, HHOOK, MSG, MSLLHOOKSTRUCT,
    PM_REMOVE, SW_SHOWNOACTIVATE, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN,
    WM_MBUTTONDOWN, WM_RBUTTONDOWN, WM_SYSKEYDOWN, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

const POPUP: &str = "appfill";
const WIDTH: i32 = 320;
const ROW: i32 = 56;
/// How long a typed sign-in stays offerable to save (memory only, dropped after this).
const SAVE_FOR: Duration = Duration::from_secs(120);
const OTP_WORDS: [&str; 6] = [
    "otp",
    "2fa",
    "one-time",
    "verification",
    "security code",
    "auth code",
];
const VK_ESCAPE: usize = 0x1b;
static ESC_PRESSED: AtomicBool = AtomicBool::new(false);
static MOUSE_PRESSED: AtomicBool = AtomicBool::new(false);
static MOUSE_X: AtomicI32 = AtomicI32::new(0);
static MOUSE_Y: AtomicI32 = AtomicI32::new(0);

#[derive(Default)]
struct InputHooks {
    keyboard: Option<isize>,
    mouse: Option<isize>,
}

impl InputHooks {
    fn enable(&mut self) -> bool {
        // These global hooks run only while an overlay is visible; close() removes both hooks.
        ESC_PRESSED.store(false, Ordering::Relaxed);
        MOUSE_PRESSED.store(false, Ordering::Relaxed);
        if self.keyboard.is_none() {
            self.keyboard =
                unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook_proc), None, 0) }
                    .ok()
                    .map(|hook| hook.0 as isize);
        }
        if self.mouse.is_none() {
            self.mouse = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook_proc), None, 0) }
                .ok()
                .map(|hook| hook.0 as isize);
        }
        if self.keyboard.is_some() && self.mouse.is_some() {
            true
        } else {
            false
        }
    }

    fn disable(&mut self) -> bool {
        let was_active = self.keyboard.is_some() || self.mouse.is_some();
        if let Some(hook) = self.keyboard.take() {
            let _ = unsafe { UnhookWindowsHookEx(HHOOK(hook as *mut core::ffi::c_void)) };
        }
        if let Some(hook) = self.mouse.take() {
            let _ = unsafe { UnhookWindowsHookEx(HHOOK(hook as *mut core::ffi::c_void)) };
        }
        ESC_PRESSED.store(false, Ordering::Relaxed);
        MOUSE_PRESSED.store(false, Ordering::Relaxed);
        was_active
    }
}

impl Drop for InputHooks {
    fn drop(&mut self) {
        let _ = self.disable();
    }
}

/// What the popup is showing, so a click can be answered. Kept by the watcher thread only: UI
/// Automation elements are apartment-bound and never leave the thread that made them.
struct Shown {
    /// What is drawn (rows + place), so an unchanged screen does not redraw every tick.
    sig: String,
    /// The foreground window this popup belongs to.
    target: isize,
    kind: ShownKind,
}

enum ShownKind {
    /// The list for a sign-in form.
    Fill { form: Form, fields: Vec<IUIAutomationElement>, exe: String, title: String },
    /// "Save what was typed?": the values, waiting for Save or Not now.
    Save { name: String, url: String, user: String, pass: String },
}

/// A sign-in seen on screen, kept in memory only, so Save can still offer it after the app clears its
/// own boxes on submit.
struct Capture {
    exe: String,
    user: String,
    pass: String,
    at: Instant,
}

pub struct Fill {
    index: Mutex<Option<Index>>,
    pick: Mutex<Option<String>>,
    save: Mutex<bool>,
    hide: Mutex<bool>,
    window: Mutex<Option<WebviewWindow>>,
    input_hooks: Mutex<InputHooks>,
}

impl Fill {
    pub fn new() -> Self {
        Fill {
            index: Mutex::new(None),
            pick: Mutex::new(None),
            save: Mutex::new(false),
            hide: Mutex::new(false),
            window: Mutex::new(None),
            input_hooks: Mutex::new(InputHooks::default()),
        }
    }

    /// Vault's window hands over the list while it is unlocked; `None` (locking) clears it.
    pub fn set(&self, json: Option<String>) {
        let parsed = match json {
            Some(text) if !text.trim().is_empty() => serde_json::from_str::<Index>(&text).ok(),
            _ => None,
        };
        let empty = parsed.is_none();
        *self.index.lock().unwrap() = parsed;
        if empty {
            self.dismiss();
        }
    }

    pub fn pick(&self, id: String) {
        *self.pick.lock().unwrap() = Some(id);
    }
    pub fn save_now(&self) {
        *self.save.lock().unwrap() = true;
    }
    /// Close the popup and stay away until the focus moves to another field.
    pub fn dismiss(&self) {
        *self.hide.lock().unwrap() = true;
    }
    fn take_hide(&self) -> bool {
        std::mem::take(&mut *self.hide.lock().unwrap())
    }
    fn popup_hwnd(&self) -> Option<isize> {
        self.window
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
    }
    fn close(&self) {
        let was_active = self.input_hooks.lock().unwrap().disable();
        if was_active {
            if let Some(window) = self.window.lock().unwrap().as_ref() {
                let _ = window.set_always_on_top(false);
                let _ = window.hide();
            }
        }
    }
}

/// Start watching (once, on Windows, from run()).
pub fn start(app: AppHandle, fill: Arc<Fill>) {
    // The hidden window first, on the main thread: a window built from a worker is not guaranteed.
    let built = WebviewWindowBuilder::new(&app, POPUP, WebviewUrl::App("fill.html".into()))
        .title("Vault")
        .inner_size(WIDTH as f64, ROW as f64)
        .decorations(false)
        .resizable(false)
        .shadow(false)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .additional_browser_args(crate::MAIN_BROWSER_ARGS)
        .build();
    let Ok(window) = built else { return };
    no_activate(&window);
    *fill.window.lock().unwrap() = Some(window);
    std::thread::spawn(move || watch(app, fill));
}

fn no_activate(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_NOACTIVATE.0 as isize | WS_EX_TOOLWINDOW.0 as isize);
    }
}

fn watch(app: AppHandle, fill: Arc<Fill>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let automation =
        unsafe { CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }
            .ok();
    let mut shown: Option<Shown> = None;
    let mut scan: Option<Scan> = None;
    let mut capture: Option<Capture> = None;
    let mut hidden_for = String::new();

    loop {
        std::thread::sleep(Duration::from_millis(if shown.is_some() {
            80
        } else {
            260
        }));
        if shown.is_some() {
            pump_messages();
        }

        if ESC_PRESSED.swap(false, Ordering::Relaxed) && shown.is_some() {
            hidden_for = scan.as_ref().map(Scan::focused_key).unwrap_or_default();
            fill.close();
            shown = None;
            scan = None;
            capture = None;
        }
        if MOUSE_PRESSED.swap(false, Ordering::Acquire) && shown.is_some() {
            let point = POINT {
                x: MOUSE_X.load(Ordering::Relaxed),
                y: MOUSE_Y.load(Ordering::Relaxed),
            };
            let popup_rect = fill.popup_hwnd().and_then(|h| {
                let mut rect = RECT::default();
                if unsafe { GetWindowRect(HWND(h as *mut core::ffi::c_void), &mut rect) }.is_ok() {
                    Some(rect)
                } else {
                    None
                }
            });
            let over_popup = popup_rect.is_some_and(|r| {
                point.x >= r.left && point.x < r.right && point.y >= r.top && point.y < r.bottom
            });
            if !over_popup {
                hidden_for = scan.as_ref().map(Scan::focused_key).unwrap_or_default();
                fill.close();
                shown = None;
                scan = None;
            }
        }

        if fill.take_hide() {
            hidden_for = scan.as_ref().map(Scan::focused_key).unwrap_or_default();
            fill.close();
            shown = None;
            scan = None;
            capture = None;
        }
        let index = fill.index.lock().unwrap().clone();
        let Some(index) = index else {
            fill.close();
            shown = None;
            scan = None;
            continue;
        };
        let Some(automation) = automation.as_ref() else {
            continue;
        };

        // A click in the popup: fill from the form in front, or keep what was typed.
        let pick = fill.pick.lock().unwrap().take();
        let save_click = std::mem::take(&mut *fill.save.lock().unwrap());
        if pick.is_some() || save_click {
            if let Some(now) = shown.take() {
                match (now.kind, pick) {
                    (ShownKind::Fill { form, fields, .. }, Some(id)) => {
                        if let Some(login) = index.logins.iter().find(|l| l.id == id) {
                            fill_form(&form, &fields, login);
                            let _ = app.emit_to("main", "fill-used", id);
                        }
                    }
                    (
                        ShownKind::Fill {
                            form,
                            fields,
                            exe,
                            title,
                        },
                        None,
                    ) => {
                        // "Save this login": the values typed into the form still in front.
                        if save_click {
                            let user = form
                                .user
                                .and_then(|i| fields.get(i))
                                .and_then(|e| unsafe { value_of(e) })
                                .unwrap_or_default();
                            let pass = form
                                .password
                                .and_then(|i| fields.get(i))
                                .and_then(|e| unsafe { value_of(e) })
                                .unwrap_or_default();
                            if !pass.is_empty() {
                                let name = autofill::save_name(&index, &exe, &title);
                                let url = index
                                    .site_for_app(&exe)
                                    .map(|s| format!("https://{s}"))
                                    .unwrap_or_default();
                                let _ = app.emit_to("main", "fill-save", serde_json::json!({ "name": name, "url": url, "user": user, "password": pass }));
                            }
                        }
                    }
                    (
                        ShownKind::Save {
                            name,
                            url,
                            user,
                            pass,
                        },
                        _,
                    ) => {
                        let _ = app.emit_to("main", "fill-save", serde_json::json!({ "name": name, "url": url, "user": user, "password": pass }));
                    }
                }
            }
            fill.close();
            scan = None;
            capture = None;
            continue;
        }

        let hwnd = unsafe { GetForegroundWindow() };
        if !hwnd.0.is_null() && shown.as_ref().is_some_and(|s| s.target != hwnd.0 as isize) {
            fill.close();
            shown = None;
        }
        // The popup itself in front (a click on it, on a window that never activates): keep it up and
        // wait for the pick that click sent.
        if fill.popup_hwnd() == Some(hwnd.0 as isize) {
            continue;
        }
        if hwnd.0.is_null() || is_ours(&app, hwnd) {
            fill.close();
            shown = None;
            scan = None;
            continue;
        }
        let exe = process_exe(hwnd);
        if exe.is_empty() || autofill::is_browser(&exe) {
            fill.close();
            shown = None;
            scan = None;
            continue;
        }
        let title = window_title(hwnd);

        let focused = unsafe { automation.GetFocusedElement() }.ok();
        let Some(focused) = focused else {
            fill.close();
            shown = None;
            scan = None;
            continue;
        };
        let same_focus = scan.as_ref().is_some_and(|s| {
            s.hwnd == hwnd.0 as isize
                && s.focused.as_ref().is_some_and(|f| {
                    unsafe { automation.CompareElements(f, &focused) }
                        .map(|b| b.as_bool())
                        .unwrap_or(false)
                })
        });
        if !same_focus {
            scan = unsafe { scan_window(automation, hwnd, &focused) };
            // A different window or field is a fresh focus, so a prior dismissal no longer applies.
            if scan.as_ref().is_some_and(|s| s.focused_key() != hidden_for) {
                hidden_for.clear();
            }
            capture = capture.filter(|c| c.exe == exe && c.at.elapsed() < SAVE_FOR);
        }
        let Some(scan_now) = scan.as_ref() else {
            offer_save(&fill, &index, &exe, &title, capture.as_ref(), &mut shown);
            continue;
        };

        let logins = index.logins_for_app(&exe);
        let Some(form) = autofill::classify(&scan_now.fields) else {
            // The form is gone (signed in) or this is not one.
            offer_save(&fill, &index, &exe, &title, capture.as_ref(), &mut shown);
            continue;
        };

        // A 2FA code box is not filled on Windows.
        if scan_now.focused_is_otp() {
            fill.close();
            shown = None;
            capture = None;
            continue;
        }
        // Only show while a login box has focus. Passwords already present (including a saved
        // login prefilled by the target app) must never be covered by suggestions.
        let Some(focused_index) = scan_now.focused_index else {
            fill.close();
            shown = None;
            continue;
        };
        if form.user != Some(focused_index) && form.password != Some(focused_index) {
            fill.close();
            shown = None;
            continue;
        }
        let typed = scan_now.focused_value();
        remember_capture(&mut capture, &exe, scan_now, &form);
        if form.password == Some(focused_index)
            && typed.as_deref().is_some_and(|v| !v.trim().is_empty())
        {
            fill.close();
            shown = None;
            continue;
        }
        if !hidden_for.is_empty() && hidden_for == scan_now.focused_key() {
            fill.close();
            shown = None;
            continue;
        }
        if logins.is_empty() {
            fill.close();
            shown = None;
            offer_save(&fill, &index, &exe, &title, capture.as_ref(), &mut shown);
            continue;
        }

        let password_typed = form
            .password
            .is_some_and(|i| scan_now.value_at(i).is_some_and(|v| !v.is_empty()));
        let save_row = password_typed && !scan_now.user_is_saved(&logins, &form);
        let typed_user = form
            .user
            .and_then(|i| scan_now.value_at(i))
            .unwrap_or_default();
        let rows: Vec<Row> = logins
            .iter()
            .filter(|l| {
                if form.user == Some(focused_index) {
                    login_matches_user(l, &typed_user)
                } else {
                    login_matches_password(l, &logins, &typed_user)
                }
            })
            .take(5)
            .map(|l| {
                let (title, sub) = autofill::row_for(l, form.email_field);
                Row {
                    id: l.id.clone(),
                    title,
                    sub,
                }
            })
            .collect();
        let Some(anchor) = scan_now.focused_anchor() else {
            fill.close();
            shown = None;
            continue;
        };
        let mut target = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut target) }.is_err() {
            fill.close();
            shown = None;
            continue;
        }
        let protected = scan_now.protected_rects(&form, focused_index);
        let protected_sig = protected
            .iter()
            .map(|r| format!("{},{},{},{}", r.left, r.top, r.right, r.bottom))
            .collect::<Vec<_>>()
            .join(";");
        let sig = format!(
            "fill|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
            hwnd.0 as isize,
            anchor.left,
            anchor.top,
            anchor.right,
            anchor.bottom,
            target.left,
            target.top,
            target.right,
            target.bottom,
            save_row,
            rows.iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>()
                .join(","),
            protected_sig
        );
        if shown.as_ref().is_some_and(|s| s.sig == sig) {
            continue;
        }
        if !show(&fill, &rows, save_row, anchor, target, &protected, "fill") {
            fill.close();
            shown = None;
            continue;
        }
        shown = Some(Shown {
            sig,
            target: hwnd.0 as isize,
            kind: ShownKind::Fill {
                form,
                fields: scan_now.elements.clone(),
                exe: exe.clone(),
                title: title.clone(),
            },
        });
    }
}

unsafe extern "system" fn keyboard_hook_proc(
    code: i32,
    message: windows::Win32::Foundation::WPARAM,
    data: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    if code >= 0 && (message.0 as u32 == WM_KEYDOWN || message.0 as u32 == WM_SYSKEYDOWN) {
        let key = *(data.0 as *const windows::Win32::UI::WindowsAndMessaging::KBDLLHOOKSTRUCT);
        if key.vkCode as usize == VK_ESCAPE {
            ESC_PRESSED.store(true, Ordering::Relaxed);
        }
    }
    CallNextHookEx(None, code, message, data)
}

unsafe extern "system" fn mouse_hook_proc(
    code: i32,
    message: windows::Win32::Foundation::WPARAM,
    data: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    if code >= 0 && [WM_LBUTTONDOWN, WM_RBUTTONDOWN, WM_MBUTTONDOWN].contains(&(message.0 as u32)) {
        let click = *(data.0 as *const MSLLHOOKSTRUCT);
        MOUSE_X.store(click.pt.x, Ordering::Relaxed);
        MOUSE_Y.store(click.pt.y, Ordering::Relaxed);
        MOUSE_PRESSED.store(true, Ordering::Release);
    }
    CallNextHookEx(None, code, message, data)
}

fn pump_messages() {
    let mut msg = MSG::default();
    while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() } {
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

fn is_ours(app: &AppHandle, hwnd: HWND) -> bool {
    // The popup is handled before this (a click on it must not close it); these are Vault's other windows.
    app.webview_windows().iter().any(|(label, w)| label != POPUP && w.hwnd().map(|h| h.0 == hwnd.0).unwrap_or(false))
}

fn process_exe(hwnd: HWND) -> String {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if pid == 0 {
        return String::new();
    }
    let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else { return String::new() };
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, PROCESS_NAME_FORMAT(0), PWSTR(buf.as_mut_ptr()), &mut len) }.is_ok();
    let _ = unsafe { CloseHandle(handle) };
    if !ok {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize]).rsplit(['\\', '/']).next().unwrap_or("").to_ascii_lowercase()
}

fn window_title(hwnd: HWND) -> String {
    let mut buf = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..len.max(0) as usize])
}

/// The edit boxes of the window in front, with what UI Automation says about them (never their text).
struct Scan {
    hwnd: isize,
    fields: Vec<Field>,
    elements: Vec<IUIAutomationElement>,
    focused: Option<IUIAutomationElement>,
    focused_index: Option<usize>,
    action_elements: Vec<IUIAutomationElement>,
}

impl Scan {
    fn protected_rects(&self, form: &Form, focused_index: usize) -> Vec<RECT> {
        let mut rects = self.action_rects();
        for index in [form.user, form.password].into_iter().flatten() {
            if index == focused_index {
                continue;
            }
            let Some(element) = self.fields.get(index).and_then(|field| self.elements.get(field.index)) else {
                continue;
            };
            if let Ok(rect) = unsafe { element.CurrentBoundingRectangle() } {
                if rect.right > rect.left && rect.bottom > rect.top {
                    rects.push(rect);
                }
            }
        }
        rects
    }

    fn action_rects(&self) -> Vec<RECT> {
        self.action_elements
            .iter()
            .filter_map(|e| unsafe { e.CurrentBoundingRectangle().ok() })
            .filter(|r| r.right > r.left && r.bottom > r.top)
            .collect()
    }
    fn focused_key(&self) -> String {
        format!(
            "{}|{}",
            self.hwnd,
            self.focused_index
                .map(|i| i.to_string())
                .unwrap_or_default()
        )
    }
    fn focused_value(&self) -> Option<String> {
        unsafe { value_of(self.elements.get(self.focused_index?)?) }
    }
    fn value_at(&self, field_index: usize) -> Option<String> {
        let f = self.fields.get(field_index)?;
        unsafe { value_of(self.elements.get(f.index)?) }
    }
    fn focused_is_otp(&self) -> bool {
        let Some(f) = self.focused_index.and_then(|i| self.fields.get(i)) else {
            return false;
        };
        !f.is_password && OTP_WORDS.iter().any(|w| f.labels.contains(w))
    }
    fn user_is_saved(&self, logins: &[&autofill::Login], form: &Form) -> bool {
        let Some(typed) = form.user.and_then(|i| self.value_at(i)) else {
            return true;
        };
        let typed = typed.trim().to_ascii_lowercase();
        if typed.is_empty() {
            return true;
        }
        logins.iter().any(|l| {
            l.username.eq_ignore_ascii_case(&typed) || l.email.eq_ignore_ascii_case(&typed)
        })
    }
    fn focused_anchor(&self) -> Option<RECT> {
        let e = self.elements.get(self.focused_index?)?;
        unsafe { e.CurrentBoundingRectangle() }
            .ok()
            .filter(|r| r.right > r.left && r.bottom > r.top)
    }
}

unsafe fn value_of(element: &IUIAutomationElement) -> Option<String> {
    let pattern: IUIAutomationValuePattern = element.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
    pattern.CurrentValue().ok().map(|v| v.to_string())
}

unsafe fn scan_window(
    automation: &IUIAutomation,
    hwnd: HWND,
    focused: &IUIAutomationElement,
) -> Option<Scan> {
    let root = automation.ElementFromHandle(hwnd).ok()?;
    let all = automation.CreateTrueCondition().ok()?;
    let found = root.FindAll(TreeScope_Descendants, &all).ok()?;
    let mut fields = Vec::new();
    let mut elements = Vec::new();
    let mut focused_index = None;
    let mut focused_copy = None;
    let mut action_elements = Vec::new();
    let count = found.Length().unwrap_or(0).min(400);
    for i in 0..count {
        let Ok(e) = found.GetElement(i) else { continue };
        let Ok(kind) = e.CurrentControlType() else {
            continue;
        };
        if kind == UIA_ButtonControlTypeId {
            let name = [e.CurrentName(), e.CurrentAutomationId()]
                .into_iter()
                .filter_map(Result::ok)
                .map(|part| part.to_string().to_ascii_lowercase())
                .collect::<Vec<_>>()
                .join(" ");
            if ["login", "log in", "sign in", "signin", "play"]
                .iter()
                .any(|word| name.contains(word))
            {
                action_elements.push(e.clone());
            }
            continue;
        }
        if kind != UIA_EditControlTypeId {
            continue;
        }
        if e.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false) {
            continue;
        }
        if !e.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true) {
            continue;
        }
        let mut labels = String::new();
        for part in [
            e.CurrentName(),
            e.CurrentAutomationId(),
            e.CurrentHelpText(),
        ] {
            if let Ok(text) = part {
                let text = text.to_string();
                if !text.is_empty() {
                    labels.push(' ');
                    labels.push_str(&text);
                }
            }
        }
        let is_password = e.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
        let is_focused = automation
            .CompareElements(focused, &e)
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let index = fields.len();
        fields.push(Field {
            index,
            labels: labels.to_ascii_lowercase(),
            is_password,
            focused: is_focused,
        });
        elements.push(e);
        if is_focused {
            focused_index = Some(index);
            focused_copy = Some(elements[index].clone());
        }
    }
    Some(Scan {
        hwnd: hwnd.0 as isize,
        fields,
        elements,
        focused: focused_copy,
        focused_index,
        action_elements,
    })
}

fn remember_capture(capture: &mut Option<Capture>, exe: &str, scan: &Scan, form: &Form) {
    let user = form.user.and_then(|i| scan.value_at(i)).unwrap_or_default();
    let pass = form.password.and_then(|i| scan.value_at(i)).unwrap_or_default();
    if pass.len() >= 4 && !user.trim().is_empty() {
        *capture = Some(Capture { exe: exe.to_string(), user: user.trim().to_string(), pass, at: Instant::now() });
    }
}

/// After a sign-in (the form went away), a small "Save login?" instead of a list.
fn offer_save(
    fill: &Fill,
    index: &Index,
    exe: &str,
    title: &str,
    capture: Option<&Capture>,
    shown: &mut Option<Shown>,
) {
    let Some(c) = capture else {
        fill.close();
        *shown = None;
        return;
    };
    if c.at.elapsed() > SAVE_FOR || c.exe != exe {
        fill.close();
        *shown = None;
        return;
    }
    if index
        .logins
        .iter()
        .any(|l| l.email.eq_ignore_ascii_case(&c.user) || l.username.eq_ignore_ascii_case(&c.user))
    {
        fill.close();
        *shown = None;
        return;
    }
    let hwnd = unsafe { GetForegroundWindow() };
    let mut rect = RECT::default();
    if hwnd.0.is_null() || unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
        fill.close();
        *shown = None;
        return;
    }
    let name = autofill::save_name(index, exe, title);
    let url = index
        .site_for_app(exe)
        .map(|s| format!("https://{s}"))
        .unwrap_or_default();
    let sig = format!(
        "save|{}|{}|{}|{}|{}|{}|{}",
        hwnd.0 as isize,
        c.user,
        name,
        rect.left,
        rect.top,
        rect.right,
        rect.bottom
    );
    if shown.as_ref().is_some_and(|s| s.sig == sig) {
        return;
    }
    let rows = vec![Row {
        id: "__save".into(),
        title: format!("Save login for {name}?"),
        sub: c.user.clone(),
    }];
    let height = (rows.len() as i32 + 1) * ROW + 8;
    let save_anchor = RECT {
        left: rect.left + 8,
        top: rect.bottom - height - 20,
        right: rect.right - 8,
        bottom: rect.bottom - height - 14,
    };
    if !show(fill, &rows, true, save_anchor, rect, &[], "save") {
        fill.close();
        *shown = None;
        return;
    }
    *shown = Some(Shown {
        sig,
        target: hwnd.0 as isize,
        kind: ShownKind::Save {
            name,
            url,
            user: c.user.clone(),
            pass: c.pass.clone(),
        },
    });
}

struct Row {
    id: String,
    title: String,
    sub: String,
}

fn login_matches_user(login: &autofill::Login, typed: &str) -> bool {
    if typed.is_empty() {
        return true;
    }
    let typed = typed.to_lowercase();
    let username = login.username.trim().to_lowercase();
    let email = login.email.trim().to_lowercase();
    (username != typed && email != typed)
        && ([username.as_str(), email.as_str()]
            .iter()
            .any(|v| v.contains(&typed))
            || login.name.to_lowercase().starts_with(&typed))
}

fn login_matches_password(
    login: &autofill::Login,
    logins: &[&autofill::Login],
    typed: &str,
) -> bool {
    if typed.is_empty() {
        return true;
    }
    let typed = typed.to_lowercase();
    let exact: Vec<&autofill::Login> = logins
        .iter()
        .copied()
        .filter(|l| l.username.eq_ignore_ascii_case(&typed) || l.email.eq_ignore_ascii_case(&typed))
        .collect();
    if !exact.is_empty() {
        return exact.iter().any(|l| l.id == login.id);
    }
    login.username.to_lowercase().starts_with(&typed)
        || login.email.to_lowercase().starts_with(&typed)
}

fn show(
    fill: &Fill,
    rows: &[Row],
    save_row: bool,
    anchor: RECT,
    target: RECT,
    protected: &[RECT],
    mode: &str,
) -> bool {
    let window = fill.window.lock().unwrap().clone();
    let Some(window) = window else { return false };
    if rows.is_empty() && !save_row {
        return false;
    }
    let tall = (rows.len() as i32 + i32::from(save_row)) * ROW + 8;
    let left = target.left + 8;
    let right = target.right - 8;
    let top = target.top + 8;
    let bottom = target.bottom - 8;
    let width = WIDTH.min(right - left);
    let below = anchor.bottom + 6;
    let above = anchor.top - tall - 6;
    if width <= 0
        || tall <= 8
        || anchor.left < target.left
        || anchor.right > target.right
        || anchor.top < target.top
        || anchor.bottom > target.bottom
    {
        return false;
    }
    let x = anchor.left.min(right - width).max(left);
    let overlaps_action = |y: i32| {
        let popup = RECT {
            left: x,
            top: y,
            right: x + width,
            bottom: y + tall,
        };
        protected.iter().any(|r| {
            popup.left < r.right
                && popup.right > r.left
                && popup.top < r.bottom
                && popup.bottom > r.top
        })
    };
    let below_fits = below + tall <= bottom && !overlaps_action(below);
    let above_fits = above >= top && !overlaps_action(above);
    let y = if below_fits {
        below
    } else if above_fits {
        above
    } else {
        return false;
    };
    let _ = window.set_size(PhysicalSize::new(width as u32, tall as u32));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    let payload: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| serde_json::json!({ "id": r.id, "title": r.title, "sub": r.sub }))
        .collect();
    let _ = window.emit(
        "fill-rows",
        serde_json::json!({ "rows": payload, "save": save_row, "mode": mode }),
    );
    let hooks_ready = fill.input_hooks.lock().unwrap().enable();
    if !hooks_ready {
        fill.close();
        return false;
    }
    let _ = window.set_always_on_top(true);
    // Tauri's topmost change can rewrite extended styles. Restore both popup styles afterward.
    no_activate(&window);
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }
    true
}

/// Fill through ValuePattern (no focus change). A box without the pattern gets the text typed only
/// when it already has the focus, so what the person is doing is never interrupted.
fn fill_form(form: &Form, fields: &[IUIAutomationElement], login: &autofill::Login) {
    if let Some(i) = form.user {
        if let Some(e) = fields.get(i) {
            let name = login.sign_in_name(form.email_field);
            if !name.is_empty() {
                set_value(e, &name);
            }
        }
    }
    if let Some(i) = form.password {
        if let Some(e) = fields.get(i) {
            set_value(e, &login.password);
        }
    }
}

fn set_value(element: &IUIAutomationElement, text: &str) {
    let pattern: Option<IUIAutomationValuePattern> = unsafe { element.GetCurrentPatternAs(UIA_ValuePatternId).ok() };
    if let Some(pattern) = pattern {
        if unsafe { pattern.SetValue(&BSTR::from(text)) }.is_ok() {
            return;
        }
    }
    let focused = unsafe { element.CurrentHasKeyboardFocus() }.map(|b| b.as_bool()).unwrap_or(false);
    if focused {
        type_text(text);
    }
}

fn type_text(text: &str) {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, VIRTUAL_KEY,
    };
    let mut inputs: Vec<INPUT> = Vec::new();
    for unit in text.encode_utf16() {
        for up in [false, true] {
            let mut flags = KEYEVENTF_UNICODE;
            if up {
                flags |= KEYEVENTF_KEYUP;
            }
            inputs.push(INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(0), wScan: unit, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
            });
        }
    }
    if !inputs.is_empty() {
        unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    }
}

/// The page's Esc / a tap outside closes the popup.
pub fn hide(fill: &Fill) {
    fill.dismiss();
}
