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
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use windows::core::{BSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, RECT};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern, TreeScope_Descendants, UIA_EditControlTypeId, UIA_ValuePatternId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, SetWindowLongPtrW, ShowWindow, GWL_EXSTYLE,
    SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

const POPUP: &str = "appfill";
const WIDTH: i32 = 320;
const ROW: i32 = 56;
/// How long a typed sign-in stays offerable to save (memory only, dropped after this).
const SAVE_FOR: Duration = Duration::from_secs(120);
const OTP_WORDS: [&str; 6] = ["otp", "2fa", "one-time", "verification", "security code", "auth code"];

/// What the popup is showing, so a click can be answered. Kept by the watcher thread only: UI
/// Automation elements are apartment-bound and never leave the thread that made them.
struct Shown {
    /// What is drawn (rows + place), so an unchanged screen does not redraw every tick.
    sig: String,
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
}

impl Fill {
    pub fn new() -> Self {
        Fill { index: Mutex::new(None), pick: Mutex::new(None), save: Mutex::new(false), hide: Mutex::new(false), window: Mutex::new(None) }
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
        self.window.lock().unwrap().as_ref().and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize)
    }
    fn close(&self) {
        if let Some(window) = self.window.lock().unwrap().as_ref() {
            let _ = window.hide();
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
        .always_on_top(true)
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
    let automation = unsafe { CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok();
    let mut shown: Option<Shown> = None;
    let mut scan: Option<Scan> = None;
    let mut capture: Option<Capture> = None;
    let mut hidden_for = String::new();

    loop {
        std::thread::sleep(Duration::from_millis(260));

        if fill.take_hide() {
            fill.close();
            shown = None;
            capture = None;
        }
        let index = fill.index.lock().unwrap().clone();
        let Some(index) = index else {
            fill.close();
            shown = None;
            scan = None;
            continue;
        };
        let Some(automation) = automation.as_ref() else { continue };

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
                    (ShownKind::Fill { form, fields, exe, title }, None) => {
                        // "Save this login": the values typed into the form still in front.
                        if save_click {
                            let user = form.user.and_then(|i| fields.get(i)).and_then(|e| unsafe { value_of(e) }).unwrap_or_default();
                            let pass = form.password.and_then(|i| fields.get(i)).and_then(|e| unsafe { value_of(e) }).unwrap_or_default();
                            if !pass.is_empty() {
                                let name = autofill::save_name(&index, &exe, &title);
                                let url = index.site_for_app(&exe).map(|s| format!("https://{s}")).unwrap_or_default();
                                let _ = app.emit_to("main", "fill-save", serde_json::json!({ "name": name, "url": url, "user": user, "password": pass }));
                            }
                        }
                    }
                    (ShownKind::Save { name, url, user, pass }, _) => {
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
                && s.focused.as_ref().is_some_and(|f| unsafe { automation.CompareElements(f, &focused) }.map(|b| b.as_bool()).unwrap_or(false))
        });
        if !same_focus {
            scan = unsafe { scan_window(automation, hwnd, &focused) };
            // A different field is not "not now" any more.
            hidden_for.clear();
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
        // Typing in the focused box closes the list, as on the phone; stay away from that box.
        let typed = scan_now.focused_value();
        remember_capture(&mut capture, &exe, scan_now, &form);
        if typed.as_deref().is_some_and(|v| !v.is_empty()) {
            hidden_for = scan_now.focused_key(&exe);
            fill.close();
            shown = None;
            continue;
        }
        if !hidden_for.is_empty() && hidden_for == scan_now.focused_key(&exe) {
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

        let password_typed = form.password.is_some_and(|i| scan_now.value_at(i).is_some_and(|v| !v.is_empty()));
        let save_row = password_typed && !scan_now.user_is_saved(&logins, &form);
        let rows: Vec<Row> = logins
            .iter()
            .take(5)
            .map(|l| {
                let (title, sub) = autofill::row_for(l, form.email_field);
                Row { id: l.id.clone(), title, sub }
            })
            .collect();
        let Some(anchor) = scan_now.anchor(&form) else {
            fill.close();
            shown = None;
            continue;
        };
        let sig = format!("fill|{}|{}|{}|{}", anchor.left, anchor.top, save_row, rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>().join(","));
        if shown.as_ref().is_some_and(|s| s.sig == sig) {
            continue;
        }
        show(&fill, &rows, save_row, anchor, "fill");
        shown = Some(Shown { sig, kind: ShownKind::Fill { form, fields: scan_now.elements.clone(), exe: exe.clone(), title: title.clone() } });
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
}

impl Scan {
    fn focused_key(&self, exe: &str) -> String {
        format!("{exe}|{}|{}", self.hwnd, self.focused_index.map(|i| i.to_string()).unwrap_or_default())
    }
    fn focused_value(&self) -> Option<String> {
        unsafe { value_of(self.elements.get(self.focused_index?)?) }
    }
    fn value_at(&self, field_index: usize) -> Option<String> {
        let f = self.fields.get(field_index)?;
        unsafe { value_of(self.elements.get(f.index)?) }
    }
    fn focused_is_otp(&self) -> bool {
        let Some(f) = self.focused_index.and_then(|i| self.fields.get(i)) else { return false };
        !f.is_password && OTP_WORDS.iter().any(|w| f.labels.contains(w))
    }
    fn user_is_saved(&self, logins: &[&autofill::Login], form: &Form) -> bool {
        let Some(typed) = form.user.and_then(|i| self.value_at(i)) else { return true };
        let typed = typed.trim().to_ascii_lowercase();
        if typed.is_empty() {
            return true;
        }
        logins.iter().any(|l| l.username.eq_ignore_ascii_case(&typed) || l.email.eq_ignore_ascii_case(&typed))
    }
    fn anchor(&self, form: &Form) -> Option<RECT> {
        let i = form.password.or(form.user)?;
        let e = self.elements.get(self.fields.get(i)?.index)?;
        unsafe { e.CurrentBoundingRectangle() }.ok().filter(|r| r.right > r.left && r.bottom > r.top)
    }
}

unsafe fn value_of(element: &IUIAutomationElement) -> Option<String> {
    let pattern: IUIAutomationValuePattern = element.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
    pattern.CurrentValue().ok().map(|v| v.to_string())
}

unsafe fn scan_window(automation: &IUIAutomation, hwnd: HWND, focused: &IUIAutomationElement) -> Option<Scan> {
    let root = automation.ElementFromHandle(hwnd).ok()?;
    let all = automation.CreateTrueCondition().ok()?;
    let found = root.FindAll(TreeScope_Descendants, &all).ok()?;
    let mut fields = Vec::new();
    let mut elements = Vec::new();
    let mut focused_index = None;
    let mut focused_copy = None;
    let count = found.Length().unwrap_or(0).min(400);
    for i in 0..count {
        let Ok(e) = found.GetElement(i) else { continue };
        let Ok(kind) = e.CurrentControlType() else { continue };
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
        for part in [e.CurrentName(), e.CurrentAutomationId(), e.CurrentHelpText()] {
            if let Ok(text) = part {
                let text = text.to_string();
                if !text.is_empty() {
                    labels.push(' ');
                    labels.push_str(&text);
                }
            }
        }
        let is_password = e.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
        let is_focused = automation.CompareElements(focused, &e).map(|b| b.as_bool()).unwrap_or(false);
        let index = fields.len();
        fields.push(Field { index, labels: labels.to_ascii_lowercase(), is_password, focused: is_focused });
        elements.push(e);
        if is_focused {
            focused_index = Some(index);
            focused_copy = Some(elements[index].clone());
        }
    }
    Some(Scan { hwnd: hwnd.0 as isize, fields, elements, focused: focused_copy, focused_index })
}

fn remember_capture(capture: &mut Option<Capture>, exe: &str, scan: &Scan, form: &Form) {
    let user = form.user.and_then(|i| scan.value_at(i)).unwrap_or_default();
    let pass = form.password.and_then(|i| scan.value_at(i)).unwrap_or_default();
    if pass.len() >= 4 && !user.trim().is_empty() {
        *capture = Some(Capture { exe: exe.to_string(), user: user.trim().to_string(), pass, at: Instant::now() });
    }
}

/// After a sign-in (the form went away), a small "Save login?" instead of a list.
fn offer_save(fill: &Fill, index: &Index, exe: &str, title: &str, capture: Option<&Capture>, shown: &mut Option<Shown>) {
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
    if index.logins.iter().any(|l| l.email.eq_ignore_ascii_case(&c.user) || l.username.eq_ignore_ascii_case(&c.user)) {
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
    let url = index.site_for_app(exe).map(|s| format!("https://{s}")).unwrap_or_default();
    let sig = format!("save|{}|{}|{}", c.user, name, rect.left);
    if shown.as_ref().is_some_and(|s| s.sig == sig) {
        return;
    }
    let rows = vec![Row { id: "__save".into(), title: format!("Save login for {name}?"), sub: c.user.clone() }];
    show(fill, &rows, true, rect, "save");
    *shown = Some(Shown { sig, kind: ShownKind::Save { name, url, user: c.user.clone(), pass: c.pass.clone() } });
}

struct Row {
    id: String,
    title: String,
    sub: String,
}

fn show(fill: &Fill, rows: &[Row], save_row: bool, anchor: RECT, mode: &str) {
    let window = fill.window.lock().unwrap().clone();
    let Some(window) = window else { return };
    let tall = ((rows.len() as i32) + if save_row { 1 } else { 0 }) * ROW + 8;
    let hwnd = window.hwnd().ok();
    let monitor = hwnd.map(|h| unsafe { MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST) });
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    let work = monitor.map(|m| unsafe { GetMonitorInfoW(m, &mut info).as_bool() }).unwrap_or(false);
    let (left, top, right, bottom) = if work {
        (info.rcWork.left, info.rcWork.top, info.rcWork.right, info.rcWork.bottom)
    } else {
        (0, 0, 1920, 1080)
    };
    let below = anchor.bottom + 6;
    let y = if below + tall <= bottom { below } else { (anchor.top - tall - 6).max(top) };
    let x = anchor.left.min(right - WIDTH - 8).max(left + 8);
    let _ = window.set_size(PhysicalSize::new(WIDTH as u32, tall.max(ROW) as u32));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    let payload: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| serde_json::json!({ "id": r.id, "title": r.title, "sub": r.sub }))
        .collect();
    let _ = window.emit("fill-rows", serde_json::json!({ "rows": payload, "save": save_row, "mode": mode }));
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }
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
