// Windows: filling logins and 2FA codes in other apps. This half watches the app in front with UI
// Automation, finds its sign-in boxes, and shows Vault's list beside the box in a small window that
// never takes the focus. The decisions (which logins fit, is this a sign-in or a code box, where the
// list may go) are in autofill.rs and tested there.
//
// How the list behaves, the same as the browser extension's:
//  - it shows only while a sign-in box (name or password) or a 2FA code box has the focus;
//  - it follows what is typed, offers the typed account's password, and goes away once both boxes
//    have text, a login or code is picked, Esc is pressed, or anything outside it is clicked (that box
//    then stays quiet until the focus moves to another box);
//  - it never covers the app: it goes beside the box where nothing is, else just outside the window.
//
// Safety rules this file keeps:
//  - it looks only at the process that owns the window in front, and only while Vault is unlocked;
//  - it reads the label of each box, and a box's text only to follow what is typed and to offer to save
//    what was typed; nothing is written anywhere;
//  - the input hooks only count key presses and note where the mouse was pressed; they never see which
//    key, and they never block or change any input;
//  - it fills with UI Automation's ValuePattern, which cannot move the focus; the SendInput fallback
//    is used only when the box already has the focus, so typing is never interrupted;
//  - a browser window is never filled (the extension fills pages), and a window this process may not
//    read (elevated) simply has no boxes.
use crate::autofill::{self, Field, Focus, Form, Index, Rect};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use windows::core::{BSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern, TreeScope_Descendants, UIA_AutomationIdPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId,
    UIA_EditControlTypeId, UIA_HelpTextPropertyId, UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId, UIA_IsEnabledPropertyId,
    UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId, UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId, UIA_NamePropertyId,
    UIA_RadioButtonControlTypeId, UIA_SplitButtonControlTypeId, UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_ValuePatternId,
    UIA_CONTROLTYPE_ID,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, SetTimer, UnhookWindowsHookEx, HHOOK, GetForegroundWindow, GetMessageW, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
    SetWindowLongPtrW, SetWindowsHookExW, ShowWindow, TranslateMessage, GWL_EXSTYLE, KBDLLHOOKSTRUCT, LLKHF_INJECTED, MSG, MSLLHOOKSTRUCT,
    SW_HIDE, SW_SHOWNOACTIVATE, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_RBUTTONDOWN, WM_SYSKEYDOWN, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW,
};

const POPUP: &str = "appfill";
/// The list's size in CSS pixels; fill.html draws exactly these (header, rows, 1px border).
const WIDTH: i32 = 300;
const HEAD: i32 = 28;
const ROW: i32 = 46;
const EDGE: i32 = 2;
const GAP: i32 = 6;
const MAX_ROWS: usize = 5;
/// How long a typed sign-in stays offerable to save (memory only, dropped after this).
const SAVE_FOR: Duration = Duration::from_secs(120);
/// Controls and text the list must not cover. Big panes and documents are left out: they are the
/// window's background, not something to click or read.
const UI_KINDS: [UIA_CONTROLTYPE_ID; 12] = [
    UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId,
    UIA_RadioButtonControlTypeId,
    UIA_ComboBoxControlTypeId,
    UIA_HyperlinkControlTypeId,
    UIA_TextControlTypeId,
    UIA_ImageControlTypeId,
    UIA_EditControlTypeId,
    UIA_ListItemControlTypeId,
    UIA_MenuItemControlTypeId,
    UIA_TabItemControlTypeId,
    UIA_SplitButtonControlTypeId,
];

/// Debug builds: `VAULT_APPFILL_LOG=<file>` appends what the list decided, one line per change.
macro_rules! trace {
    ($($arg:tt)*) => {
        #[cfg(debug_assertions)]
        if let Some(path) = std::env::var_os("VAULT_APPFILL_LOG") {
            use std::io::Write;
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(f, $($arg)*);
            }
        }
    };
}

// What the input hooks saw: counts only (which key is never kept), and where the mouse was last pressed.
static CLICKS: AtomicU32 = AtomicU32::new(0);
static CLICK_X: AtomicI32 = AtomicI32::new(0);
static CLICK_Y: AtomicI32 = AtomicI32::new(0);
static ESCAPES: AtomicU32 = AtomicU32::new(0);
static KEYS: AtomicU32 = AtomicU32::new(0);
static HOOKS_WANTED: AtomicBool = AtomicBool::new(false);

/// What the popup is showing, so a click can be answered. Kept by the watcher thread only: UI
/// Automation elements are apartment-bound and never leave the thread that made them.
struct Shown {
    /// What is drawn (rows + place), so an unchanged screen does not redraw every tick.
    sig: String,
    /// The window in front it belongs to, and the box (see `Scan::focused_key`).
    target: isize,
    field: String,
    /// Where the popup and the box are: a click in either keeps the list.
    popup: Rect,
    anchor: Rect,
    kind: ShownKind,
}

enum ShownKind {
    /// The logins for a sign-in form.
    Logins { form: Form, fields: Vec<IUIAutomationElement>, exe: String },
    /// The 2FA codes for a code box.
    Codes { field: IUIAutomationElement, exe: String },
    /// "Save what was typed?": the values, waiting for Save or Not now.
    Save { name: String, url: String, exe: String, user: String, pass: String },
}

/// A sign-in seen on screen, kept in memory only, so Save can still offer it after the app clears its
/// own boxes on submit.
struct Capture {
    exe: String,
    user: String,
    pass: String,
    at: Instant,
}

/// The last fill: the list stays away from that window until the name box no longer holds the name
/// Vault put there (deleting it brings the accounts back).
struct Filled {
    target: isize,
    user: String,
}

pub struct Fill {
    index: Mutex<Option<Index>>,
    pick: Mutex<Option<String>>,
    code: Mutex<Option<(String, String)>>,
    save: Mutex<bool>,
    hide: Mutex<bool>,
    window: Mutex<Option<WebviewWindow>>,
    visible: AtomicBool,
}

/// Debug builds only: `VAULT_APPFILL_FIXTURE=<file.json>` gives the helper a made-up list (the same JSON
/// the window hands over) without an unlocked vault, so the popup can be tried against test apps.
#[cfg(debug_assertions)]
fn fixture() -> Option<Index> {
    let path = std::env::var_os("VAULT_APPFILL_FIXTURE")?;
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}
#[cfg(not(debug_assertions))]
fn fixture() -> Option<Index> {
    None
}

impl Fill {
    pub fn new() -> Self {
        Fill {
            index: Mutex::new(fixture()),
            pick: Mutex::new(None),
            code: Mutex::new(None),
            save: Mutex::new(false),
            hide: Mutex::new(false),
            window: Mutex::new(None),
            visible: AtomicBool::new(false),
        }
    }

    /// Vault's window hands over the list while it is unlocked; `None` (locking) clears it.
    pub fn set(&self, json: Option<String>) {
        let parsed = fixture().or(match json {
            Some(text) if !text.trim().is_empty() => serde_json::from_str::<Index>(&text).ok(),
            _ => None,
        });
        let empty = parsed.is_none();
        HOOKS_WANTED.store(!empty && test_file().is_none(), Ordering::Relaxed);
        *self.index.lock().unwrap() = parsed;
        if empty {
            self.dismiss();
        }
    }

    pub fn pick(&self, id: String) {
        *self.pick.lock().unwrap() = Some(id);
    }
    /// A 2FA code row: the popup works out the code (the same TOTP code as the rest of Vault).
    pub fn code(&self, id: String, code: String) {
        *self.code.lock().unwrap() = Some((id, code));
    }
    pub fn save_now(&self) {
        *self.save.lock().unwrap() = true;
    }
    /// Close the popup and stay away until the focus moves to another box.
    pub fn dismiss(&self) {
        *self.hide.lock().unwrap() = true;
    }
    fn take_hide(&self) -> bool {
        std::mem::take(&mut *self.hide.lock().unwrap())
    }
    fn popup_hwnd(&self) -> Option<isize> {
        self.window.lock().unwrap().as_ref().and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize)
    }
    /// Hidden the way it was shown (ShowWindow): Tauri's own hide() thinks a window it never showed is
    /// already hidden and does nothing, which left the list on screen for good.
    fn close(&self) {
        if self.visible.swap(false, Ordering::Relaxed) {
            if let Some(hwnd) = self.window.lock().unwrap().as_ref().and_then(|w| w.hwnd().ok()) {
                unsafe {
                    let _ = ShowWindow(hwnd, SW_HIDE);
                }
            }
        }
    }
}

/// Start watching (once, on Windows, from run()).
pub fn start(app: AppHandle, fill: Arc<Fill>) {
    // The hidden window first, on the main thread: a window built from a worker is not guaranteed.
    let built = WebviewWindowBuilder::new(&app, POPUP, WebviewUrl::App("fill.html".into()))
        .title("Vault")
        .inner_size(WIDTH as f64, (HEAD + ROW + EDGE) as f64)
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
    // A test run against a window that is not in front never listens to the keyboard or mouse.
    HOOKS_WANTED.store(fill.index.lock().unwrap().is_some() && test_file().is_none(), Ordering::Relaxed);
    start_hooks();
    std::thread::spawn(move || watch(app, fill));
}

fn no_activate(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_NOACTIVATE.0 as isize | WS_EX_TOOLWINDOW.0 as isize);
    }
}

// ------------------------------------------------------------------ test runs (debug builds)
/// Debug builds only: `VAULT_APPFILL_TEST=<file>` names a file with `hwnd=<window>` and `focus=<AutomationId>`.
/// The helper then treats that window as the one in front and that box as focused, so the list can be
/// tried against a real app on another monitor without taking the keyboard, the mouse or the focus.
#[cfg(debug_assertions)]
fn test_file() -> Option<std::path::PathBuf> {
    std::env::var_os("VAULT_APPFILL_TEST").map(Into::into)
}
#[cfg(not(debug_assertions))]
fn test_file() -> Option<std::path::PathBuf> {
    None
}

fn test_target(automation: &IUIAutomation) -> Option<(HWND, Option<IUIAutomationElement>)> {
    let text = std::fs::read_to_string(test_file()?).ok()?;
    let get = |k: &str| text.lines().find_map(|l| l.trim().strip_prefix(k).map(str::trim).map(str::to_string));
    let hwnd = HWND(get("hwnd=")?.parse::<isize>().ok()? as *mut core::ffi::c_void);
    let id = get("focus=").unwrap_or_default();
    let focus = (!id.is_empty()).then(|| unsafe {
        let root = automation.ElementFromHandle(hwnd).ok()?;
        let all = root.FindAll(TreeScope_Descendants, &automation.CreateTrueCondition().ok()?).ok()?;
        (0..all.Length().unwrap_or(0)).filter_map(|i| all.GetElement(i).ok()).find(|e| e.CurrentAutomationId().map(|a| a.to_string() == id).unwrap_or(false))
    }).flatten();
    Some((hwnd, focus))
}

// ------------------------------------------------------------------ input hooks
/// Low-level hooks on their own thread with a real message loop, so they answer at once and never slow
/// down typing anywhere. They count and pass everything on.
/// They are on only while Vault is unlocked with filling in apps turned on (`HOOKS_WANTED`); a timer on
/// the same thread puts them on and takes them off.
fn start_hooks() {
    std::thread::spawn(|| unsafe {
        let module = GetModuleHandleW(None).ok().map(|m| HINSTANCE(m.0));
        let mut hooks: Option<(Option<HHOOK>, Option<HHOOK>)> = None;
        let _ = SetTimer(None, 0, 400, None);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let want = HOOKS_WANTED.load(Ordering::Relaxed);
            if want && hooks.is_none() {
                let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), module, 0).ok();
                let keys = SetWindowsHookExW(WH_KEYBOARD_LL, Some(key_proc), module, 0).ok();
                hooks = Some((mouse, keys));
            } else if !want {
                if let Some((mouse, keys)) = hooks.take() {
                    for h in [mouse, keys].into_iter().flatten() {
                        let _ = UnhookWindowsHookEx(h);
                    }
                }
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
}

unsafe extern "system" fn key_proc(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    let message = w.0 as u32;
    if code >= 0 && (message == WM_KEYDOWN || message == WM_SYSKEYDOWN) {
        let key = &*(l.0 as *const KBDLLHOOKSTRUCT);
        match key.vkCode {
            0x1b => {
                ESCAPES.fetch_add(1, Ordering::Release);
            }
            // Backspace, Delete, space, digits, letters, the number pad, punctuation. Vault's own typed
            // fill is injected: that is not the person typing.
            0x08 | 0x2e | 0x20 | 0x30..=0x5a | 0x60..=0x6f | 0xba..=0xe2 if key.flags.0 & LLKHF_INJECTED.0 == 0 => {
                KEYS.fetch_add(1, Ordering::Release);
            }
            _ => {}
        }
    }
    CallNextHookEx(None, code, w, l)
}

unsafe extern "system" fn mouse_proc(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 && [WM_LBUTTONDOWN, WM_RBUTTONDOWN, WM_MBUTTONDOWN].contains(&(w.0 as u32)) {
        let click = &*(l.0 as *const MSLLHOOKSTRUCT);
        CLICK_X.store(click.pt.x, Ordering::Relaxed);
        CLICK_Y.store(click.pt.y, Ordering::Relaxed);
        CLICKS.fetch_add(1, Ordering::Release);
    }
    CallNextHookEx(None, code, w, l)
}

// ------------------------------------------------------------------ the watcher
fn watch(app: AppHandle, fill: Arc<Fill>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let automation = unsafe { CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok();
    let mut shown: Option<Shown> = None;
    let mut scan: Option<Scan> = None;
    let mut capture: Option<Capture> = None;
    let mut filled: Option<Filled> = None;
    // The box clicked away from / Esc'd: quiet until the focus moves to another box.
    let mut dismissed = String::new();
    // Password boxes the person typed in (or Vault filled) that hide their text (WPF's PasswordBox).
    let mut typed: HashSet<String> = HashSet::new();
    let mut last_login: HashMap<String, String> = HashMap::new();
    let (mut clicks_seen, mut escapes_seen) = (CLICKS.load(Ordering::Acquire), ESCAPES.load(Ordering::Acquire));
    let mut keys_at_focus = KEYS.load(Ordering::Acquire);
    let mut last_target = 0isize;
    let mut last_line = String::new();
    // Whether the sign-in form of the window in front was looked at as it first appeared.
    let mut judged = false;

    loop {
        std::thread::sleep(Duration::from_millis(if shown.is_some() { 110 } else { 250 }));

        // Esc, or a press anywhere but the list and its box: close, and that box stays quiet.
        let escapes = ESCAPES.load(Ordering::Acquire);
        let clicks = CLICKS.load(Ordering::Acquire);
        let pressed_away = clicks != clicks_seen
            && shown.as_ref().is_some_and(|s| {
                let (x, y) = (CLICK_X.load(Ordering::Relaxed), CLICK_Y.load(Ordering::Relaxed));
                !s.popup.contains(x, y) && !s.anchor.contains(x, y)
            });
        let escaped = escapes != escapes_seen && shown.is_some();
        let away = escaped || pressed_away || fill.take_hide();
        clicks_seen = clicks;
        escapes_seen = escapes;
        if away {
            trace!("away: escape={escaped} pressed_away={pressed_away}");
            if let Some(s) = shown.take() {
                dismissed = s.field;
                if matches!(s.kind, ShownKind::Save { .. }) {
                    capture = None;
                }
            }
            fill.close();
        }

        let index = fill.index.lock().unwrap().clone();
        let Some(index) = index else {
            fill.close();
            shown = None;
            scan = None;
            capture = None;
            continue;
        };
        let Some(automation) = automation.as_ref() else { continue };

        // A click in the popup: fill the login or the code, or keep what was typed.
        let pick = fill.pick.lock().unwrap().take();
        let code = fill.code.lock().unwrap().take();
        let save_click = std::mem::take(&mut *fill.save.lock().unwrap());
        if pick.is_some() || code.is_some() || save_click {
            if let Some(now) = shown.take() {
                match now.kind {
                    ShownKind::Logins { form, fields, exe } => {
                        if let Some(login) = pick.and_then(|id| index.logins.iter().find(|l| l.id == id)) {
                            let name = fill_form(&form, &fields, login);
                            filled = Some(Filled { target: now.target, user: name });
                            if let Some(i) = form.password {
                                typed.insert(format!("{}|{i}", now.target));
                            }
                            last_login.insert(exe, login.id.clone());
                            let _ = app.emit_to("main", "fill-used", login.id.clone());
                        }
                    }
                    ShownKind::Codes { field, exe } => {
                        if let Some((id, code)) = code {
                            set_value(&field, &code);
                            dismissed = now.field;
                            if index.logins.iter().any(|l| l.id == id) {
                                last_login.insert(exe, id.clone());
                                let _ = app.emit_to("main", "fill-used", id);
                            }
                        }
                    }
                    ShownKind::Save { name, url, exe, user, pass } => {
                        if save_click {
                            let _ = app.emit_to("main", "fill-save", serde_json::json!({ "name": name, "url": url, "app": exe, "username": user, "password": pass }));
                        }
                        capture = None;
                    }
                }
            }
            fill.close();
            scan = None;
            continue;
        }

        let test = test_target(automation);
        let hwnd = test.as_ref().map(|t| t.0).unwrap_or_else(|| unsafe { GetForegroundWindow() });
        // The popup itself in front (a click on it): keep it up and wait for the pick that click sent.
        if fill.popup_hwnd() == Some(hwnd.0 as isize) {
            continue;
        }
        if shown.as_ref().is_some_and(|s| s.target != hwnd.0 as isize) {
            fill.close();
            shown = None;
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
        let fresh_window = last_target != hwnd.0 as isize;
        if fresh_window {
            last_target = hwnd.0 as isize;
            typed.clear();
            filled = None;
            judged = false;
        }
        let title = window_title(hwnd);

        let focused = match test {
            Some((_, focus)) => focus,
            None => unsafe { automation.GetFocusedElement() }.ok(),
        };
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
            keys_at_focus = KEYS.load(Ordering::Acquire);
            // A different box is not "not now" any more.
            if scan.as_ref().map(Scan::focused_key).unwrap_or_default() != dismissed {
                dismissed.clear();
            }
            capture = capture.filter(|c| c.exe == exe && c.at.elapsed() < SAVE_FOR);
        }
        let Some(scan_now) = scan.as_ref() else {
            offer_save(&fill, &index, hwnd, &exe, &title, &Ui::default(), capture.as_ref(), &mut shown);
            continue;
        };
        let key = scan_now.focused_key();
        // Typing in a password box that hides its text: it has something in it now.
        if KEYS.load(Ordering::Acquire) != keys_at_focus && scan_now.focused_index.is_some_and(|i| scan_now.fields[i].is_password) {
            typed.insert(key.clone());
        }
        let Some(window) = window_rect(hwnd) else {
            fill.close();
            shown = None;
            continue;
        };
        let ui = scan_now.ui_now(window);

        // A 2FA code box: the codes for this app, until one is picked or something is typed.
        if autofill::is_code_box(&scan_now.fields, &title) {
            let empty = scan_now.focused_index.and_then(|i| scan_now.value_at(i)).is_none_or(|v| v.trim().is_empty());
            let codes = index.codes_for_app(&exe, last_login.get(&exe).map(String::as_str));
            let (Some(anchor), Some(field)) = (scan_now.focused_anchor(), scan_now.focused.clone()) else {
                fill.close();
                shown = None;
                continue;
            };
            if !empty || dismissed == key || codes.is_empty() {
                fill.close();
                shown = None;
                continue;
            }
            let rows: Vec<serde_json::Value> = codes
                .iter()
                .take(MAX_ROWS)
                .map(|c| serde_json::json!({ "kind": "code", "id": c.id, "title": c.title, "sub": c.sub, "otp": c.otp }))
                .collect();
            present(&fill, &mut shown, hwnd, key, anchor, window, &ui, "2FA code", rows, ShownKind::Codes { field, exe: exe.clone() });
            continue;
        }

        let Some(form) = autofill::classify(&scan_now.fields) else {
            // The form is gone (signed in) or this is not one; a pick's quiet ends with it.
            filled = None;
            judged = false;
            offer_save(&fill, &index, hwnd, &exe, &title, &ui, capture.as_ref(), &mut shown);
            continue;
        };
        remember_capture(&mut capture, &exe, scan_now, &form);
        let focus = match scan_now.focused_index {
            Some(i) if form.user == Some(i) => Focus::User,
            Some(i) if form.password == Some(i) => Focus::Password,
            _ => {
                fill.close();
                shown = None;
                continue;
            }
        };
        let user_value = form.user.and_then(|i| scan_now.value_at(i));
        let user_text = user_value.clone().unwrap_or_default();
        let password_filled = form.password.is_some_and(|i| {
            let value = scan_now.value_at(i).unwrap_or_default();
            !value.is_empty() || (scan_now.fields[i].is_password && typed.contains(&format!("{}|{i}", scan_now.hwnd)))
        });

        // A sign-in the app filled in itself (a saved password, as XIVLauncher keeps it): the name is there
        // when the window is first seen and the password box shows nothing Vault may read. Quiet, as after
        // a pick, until the name changes.
        if !judged {
            judged = true;
            let hidden_password = form.password.is_some_and(|i| scan_now.fields[i].is_password && scan_now.value_at(i).unwrap_or_default().is_empty());
            if hidden_password && !user_text.trim().is_empty() && filled.is_none() {
                trace!("{key} saved sign-in: name already there, password unreadable");
                filled = Some(Filled { target: scan_now.hwnd, user: user_text.clone() });
            }
        }
        // After a pick: stay away while the name Vault put there is still there.
        if let Some(f) = filled.as_ref().filter(|f| f.target == scan_now.hwnd) {
            let changed = user_value.as_deref().is_some_and(|v| !v.trim().eq_ignore_ascii_case(f.user.trim()));
            if changed {
                filled = None;
                if let Some(i) = form.password {
                    typed.remove(&format!("{}|{i}", scan_now.hwnd));
                }
            } else {
                fill.close();
                shown = None;
                continue;
            }
        }
        if dismissed == key {
            fill.close();
            shown = None;
            continue;
        }

        let logins = index.logins_for_app(&exe);
        let fits = autofill::suggest(&logins, focus, &user_text, password_filled);
        let line = format!("{key} {focus:?} user={user_text:?} password_filled={password_filled} fits={}", fits.len());
        if line != last_line {
            trace!("{line}");
            last_line = line;
        }
        let Some(anchor) = scan_now.focused_anchor() else {
            fill.close();
            shown = None;
            continue;
        };
        if fits.is_empty() {
            fill.close();
            shown = None;
            continue;
        }
        let rows: Vec<serde_json::Value> = fits
            .iter()
            .take(MAX_ROWS)
            .map(|l| {
                let (title, sub) = autofill::row_for(l);
                serde_json::json!({ "kind": "login", "id": l.id, "title": title, "sub": sub })
            })
            .collect();
        let kind = ShownKind::Logins { form, fields: scan_now.elements.clone(), exe: exe.clone() };
        present(&fill, &mut shown, hwnd, key, anchor, window, &ui, "sign in", rows, kind);
    }
}

/// Place and show the list, or leave it as it is when nothing changed. Nowhere free to put it: hidden.
#[allow(clippy::too_many_arguments)]
fn present(
    fill: &Fill,
    shown: &mut Option<Shown>,
    target: HWND,
    field: String,
    anchor: Rect,
    window: Rect,
    ui: &Ui,
    head: &str,
    rows: Vec<serde_json::Value>,
    kind: ShownKind,
) {
    // The monitor's scale, not the app's: a DPI-unaware app (XIVLauncher by default) always reports 100%.
    let scale = monitor_scale(target);
    let px = |v: i32| (v as f64 * scale).round() as i32;
    let (w, h) = (px(WIDTH), px(HEAD + ROW * rows.len() as i32 + EDGE));
    let screen = work_area(target);
    let placed = autofill::place(anchor, window, screen, w, h, &ui.all, px(GAP)).or_else(|| autofill::place(anchor, window, screen, w, h, &ui.controls, px(GAP)));
    let Some((x, y)) = placed else {
        trace!("no free place: anchor={anchor:?} window={window:?}");
        fill.close();
        *shown = None;
        return;
    };
    let ids: Vec<&str> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
    let sig = format!("{head}|{x},{y},{w},{h}|{}", ids.join(","));
    let popup = Rect::at(x, y, w, h);
    if shown.as_ref().is_some_and(|s| s.sig == sig) && fill.visible.load(Ordering::Relaxed) {
        if let Some(s) = shown.as_mut() {
            s.anchor = anchor;
            s.kind = kind;
        }
        return;
    }
    let window_handle = fill.window.lock().unwrap().clone();
    let Some(popup_window) = window_handle else { return };
    let _ = popup_window.emit("fill-rows", serde_json::json!({ "head": head, "rows": rows }));
    let _ = popup_window.set_position(PhysicalPosition::new(x, y));
    let _ = popup_window.set_size(PhysicalSize::new(w as u32, h as u32));
    if let Ok(hwnd) = popup_window.hwnd() {
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }
    fill.visible.store(true, Ordering::Relaxed);
    *shown = Some(Shown { sig, target: target.0 as isize, field, popup, anchor, kind });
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

fn rect(r: RECT) -> Rect {
    Rect { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
}

/// The window as it is seen (without the invisible resize border Windows 10/11 adds around it).
fn window_rect(hwnd: HWND) -> Option<Rect> {
    let mut r = RECT::default();
    let seen = unsafe { DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut r as *mut RECT as *mut _, std::mem::size_of::<RECT>() as u32) };
    if seen.is_err() && unsafe { GetWindowRect(hwnd, &mut r) }.is_err() {
        return None;
    }
    Some(rect(r)).filter(|r| r.right > r.left && r.bottom > r.top)
}

fn monitor_scale(hwnd: HWND) -> f64 {
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let (mut x, mut y) = (96u32, 96u32);
    if unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y) }.is_err() {
        x = 96;
    }
    x.max(96) as f64 / 96.0
}

fn work_area(hwnd: HWND) -> Rect {
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        rect(info.rcWork)
    } else {
        Rect { left: 0, top: 0, right: 1920, bottom: 1080 }
    }
}

/// What the list must not cover: every control and text, and (when nothing is free of those) the
/// controls alone - the things that can be clicked or typed in.
#[derive(Default)]
struct Ui {
    all: Vec<Rect>,
    controls: Vec<Rect>,
}

/// The boxes of the window in front, with what UI Automation says about them, and where its controls
/// and text are (so the list can stay off them).
struct Scan {
    hwnd: isize,
    fields: Vec<Field>,
    elements: Vec<IUIAutomationElement>,
    focused: Option<IUIAutomationElement>,
    focused_index: Option<usize>,
    /// Controls and text, as offsets from the window's top-left when scanned (the window may move), and
    /// whether each can be clicked or typed in.
    ui: Vec<(Rect, bool)>,
    window: Rect,
}

impl Scan {
    fn focused_key(&self) -> String {
        format!("{}|{}", self.hwnd, self.focused_index.map(|i| i.to_string()).unwrap_or_default())
    }
    fn value_at(&self, field_index: usize) -> Option<String> {
        let f = self.fields.get(field_index)?;
        unsafe { value_of(self.elements.get(f.index)?) }
    }
    fn focused_anchor(&self) -> Option<Rect> {
        let e = self.elements.get(self.focused_index?)?;
        unsafe { e.CurrentBoundingRectangle() }.ok().map(rect).filter(|r| r.right > r.left && r.bottom > r.top)
    }
    /// The controls where they are now, after the window moved.
    fn ui_now(&self, window: Rect) -> Ui {
        let (dx, dy) = (window.left - self.window.left, window.top - self.window.top);
        let mut ui = Ui::default();
        for (r, control) in &self.ui {
            let moved = Rect { left: r.left + dx, top: r.top + dy, right: r.right + dx, bottom: r.bottom + dy };
            if *control {
                ui.controls.push(moved);
            }
            ui.all.push(moved);
        }
        ui
    }
}

unsafe fn value_of(element: &IUIAutomationElement) -> Option<String> {
    let pattern: IUIAutomationValuePattern = element.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
    pattern.CurrentValue().ok().map(|v| v.to_string())
}

unsafe fn scan_window(automation: &IUIAutomation, hwnd: HWND, focused: &IUIAutomationElement) -> Option<Scan> {
    let window = window_rect(hwnd)?;
    let root = automation.ElementFromHandle(hwnd).ok()?;
    let all = automation.CreateTrueCondition().ok()?;
    // One round trip for every property read below, instead of one per property per element.
    let cache = automation.CreateCacheRequest().ok()?;
    for p in [
        UIA_ControlTypePropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_IsOffscreenPropertyId,
        UIA_IsEnabledPropertyId,
        UIA_NamePropertyId,
        UIA_AutomationIdPropertyId,
        UIA_HelpTextPropertyId,
        UIA_IsPasswordPropertyId,
    ] {
        let _ = cache.AddProperty(p);
    }
    let found = root.FindAllBuildCache(TreeScope_Descendants, &all, &cache).ok()?;
    let mut fields = Vec::new();
    let mut elements = Vec::new();
    let mut ui = Vec::new();
    let mut focused_index = None;
    let mut focused_copy = None;
    let big = (window.right - window.left) as i64 * (window.bottom - window.top) as i64 * 2 / 5;
    let count = found.Length().unwrap_or(0).min(800);
    for i in 0..count {
        let Ok(e) = found.GetElement(i) else { continue };
        let Ok(kind) = e.CachedControlType() else { continue };
        if e.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(false) {
            continue;
        }
        if UI_KINDS.contains(&kind) {
            if let Ok(r) = e.CachedBoundingRectangle() {
                let r = rect(r);
                if r.area() > 0 && r.area() < big {
                    let control = kind != UIA_TextControlTypeId && kind != UIA_ImageControlTypeId;
                    ui.push((Rect { left: r.left - window.left, top: r.top - window.top, right: r.right - window.left, bottom: r.bottom - window.top }, control));
                }
            }
        }
        if kind != UIA_EditControlTypeId {
            continue;
        }
        if !e.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(true) {
            continue;
        }
        let mut labels = String::new();
        for part in [e.CachedName(), e.CachedAutomationId(), e.CachedHelpText()] {
            if let Ok(text) = part {
                let text = text.to_string();
                if !text.is_empty() {
                    labels.push(' ');
                    labels.push_str(&text);
                }
            }
        }
        let is_password = e.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(false);
        let is_focused = automation.CompareElements(focused, &e).map(|b| b.as_bool()).unwrap_or(false);
        let index = fields.len();
        fields.push(Field { index, labels: labels.to_ascii_lowercase(), is_password, focused: is_focused });
        elements.push(e);
        if is_focused {
            focused_index = Some(index);
            focused_copy = Some(elements[index].clone());
        }
    }
    Some(Scan { hwnd: hwnd.0 as isize, fields, elements, focused: focused_copy, focused_index, ui, window })
}

fn remember_capture(capture: &mut Option<Capture>, exe: &str, scan: &Scan, form: &Form) {
    let user = form.user.and_then(|i| scan.value_at(i)).unwrap_or_default();
    let pass = form.password.and_then(|i| scan.value_at(i)).unwrap_or_default();
    // A masked value ("••••") is not the password: only text the app lets Vault read is kept.
    if pass.len() >= 4 && !pass.chars().all(|c| c == '•' || c == '*') && !user.trim().is_empty() {
        *capture = Some(Capture { exe: exe.to_string(), user: user.trim().to_string(), pass, at: Instant::now() });
    }
}

/// After a sign-in (the form went away), a small "Save login?" beside the window instead of a list.
#[allow(clippy::too_many_arguments)]
fn offer_save(fill: &Fill, index: &Index, hwnd: HWND, exe: &str, title: &str, ui: &Ui, capture: Option<&Capture>, shown: &mut Option<Shown>) {
    let fresh = capture.filter(|c| c.at.elapsed() <= SAVE_FOR && c.exe == exe);
    let Some(c) = fresh else {
        fill.close();
        *shown = None;
        return;
    };
    if index.logins.iter().any(|l| l.email.eq_ignore_ascii_case(&c.user) || l.username.eq_ignore_ascii_case(&c.user)) {
        fill.close();
        *shown = None;
        return;
    }
    let Some(window) = window_rect(hwnd) else {
        fill.close();
        *shown = None;
        return;
    };
    let name = autofill::save_name(index, exe, title);
    let url = index.site_for_app(exe).map(|s| format!("https://{s}")).unwrap_or_default();
    let rows = vec![
        serde_json::json!({ "kind": "save", "id": "__save", "title": format!("Save login for {name}"), "sub": c.user }),
        serde_json::json!({ "kind": "quiet", "id": "__quiet", "title": "Not now", "sub": "Vault won't ask again for this sign-in" }),
    ];
    // Anchored at the window's top-right corner: beside the window, never over it.
    let corner = Rect { left: window.right - 1, top: window.top + 40, right: window.right, bottom: window.top + 41 };
    let kind = ShownKind::Save { name, url, exe: exe.to_string(), user: c.user.clone(), pass: c.pass.clone() };
    present(fill, shown, hwnd, format!("{}|save", hwnd.0 as isize), corner, window, ui, "save login", rows, kind);
}

/// Fill through ValuePattern (no focus change). A box without the pattern gets the text typed only
/// when it already has the focus, so what the person is doing is never interrupted. Returns the name
/// put in the name box.
fn fill_form(form: &Form, fields: &[IUIAutomationElement], login: &autofill::Login) -> String {
    let mut put = String::new();
    if let Some(e) = form.user.and_then(|i| fields.get(i)) {
        let name = login.sign_in_name(form.email_field);
        if !name.is_empty() {
            set_value(e, &name);
            put = name;
        }
    }
    if let Some(e) = form.password.and_then(|i| fields.get(i)) {
        set_value(e, &login.password);
    }
    put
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

/// The page's Esc / Not now closes the popup.
pub fn hide(fill: &Fill) {
    fill.dismiss();
}
