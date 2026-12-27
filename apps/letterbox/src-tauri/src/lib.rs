// Letterbox's native side: session persistence on this PC, saving mail attachments to Downloads,
// single-instance window activation, and the system tray.
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

#[cfg(target_os = "ios")]
#[path = "../../../../packages/ui/ios/app_shell.rs"]
mod app_shell;

fn session_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("session.json"))
}

#[tauri::command]
fn load_session(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = session_file(&app)?;
    match fs::read_to_string(&path) {
        Ok(text) => {
            let v: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
            Ok(v["session"].as_str().map(|s| s.to_string()).filter(|s| !s.is_empty()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("can't read {}: {e}", path.display())),
    }
}

#[tauri::command]
fn save_session(app: tauri::AppHandle, session: String) -> Result<(), String> {
    let path = session_file(&app)?;
    if session.trim().is_empty() {
        let _ = fs::remove_file(&path);
        return Ok(());
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::json!({ "session": session.trim() }).to_string();
    fs::write(&tmp, body.as_bytes()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err("invalid base64 length".into());
    }
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.chunks(4) {
        let a = b64_val(chunk[0]).ok_or("invalid base64")?;
        let b = b64_val(chunk[1]).ok_or("invalid base64")?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = b64_val(chunk[2]).ok_or("invalid base64")?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = b64_val(chunk[3]).ok_or("invalid base64")?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

fn safe_filename(name: &str) -> String {
    let leaf = name.rsplit(['/', '\\']).find(|s| !s.is_empty()).unwrap_or(name);
    let cleaned: String = leaf
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .collect::<String>()
        .trim_matches(|c: char| c == '.' || c.is_whitespace())
        .to_string();
    if cleaned.is_empty() { "attachment".into() } else { cleaned }
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let base = safe_filename(name);
    let candidate = dir.join(&base);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = match base.rfind('.') {
        Some(i) if i > 0 => (&base[..i], &base[i..]),
        _ => (base.as_str(), ""),
    };
    for n in 1..1000 {
        let p = dir.join(format!("{stem} ({n}){ext}"));
        if !p.exists() {
            return p;
        }
    }
    candidate
}

#[tauri::command]
fn save_attachment(app: tauri::AppHandle, name: String, data_b64: String) -> Result<String, String> {
    let bytes = b64_decode(&data_b64)?;
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = unique_path(&dir, &name);
    fs::write(&dest, &bytes).map_err(|e| e.to_string())?;
    Ok(dest.file_name().and_then(|s| s.to_str()).unwrap_or("attachment").to_string())
}

fn clip(s: &str, max_chars: usize) -> String {
    let clean = s.trim();
    if clean.chars().count() <= max_chars {
        return clean.to_string();
    }
    let mut out: String = clean.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// On the iPhone the only browser is Safari; ios/LetterboxPush.swift (letterbox_open_url) hands the URL to UIKit.
#[cfg(target_os = "ios")]
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let u = url.trim();
    if !(u.starts_with("https://") || u.starts_with("http://")) {
        return Err("only http and https links can be opened".into());
    }
    extern "C" {
        fn letterbox_open_url(url: *const std::ffi::c_char) -> bool;
    }
    let c = std::ffi::CString::new(u).map_err(|_| "bad link".to_string())?;
    if unsafe { letterbox_open_url(c.as_ptr()) } { Ok(()) } else { Err("iOS could not read that link".into()) }
}

/// A tapped link in a letter, on the iPhone. The letter's frame runs no scripts, and WebKit then runs no click
/// handler in it either (wireFrameLinks in main.ts never hears the tap); the link asks for a new window, which wry
/// has none of on iOS, so it went nowhere. Every navigation passes here first: web links go to Safari, a mail
/// address to a new letter, and the page itself stays where it is.
#[cfg(target_os = "ios")]
fn letter_links() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri::Emitter;
    tauri::plugin::Builder::new("letter-links")
        .on_navigation(|webview, url| match url.scheme() {
            "http" | "https" => {
                let _ = open_url(url.to_string());
                false
            }
            "mailto" => {
                let _ = webview.app_handle().emit("ios-mailto", url.path());
                false
            }
            _ => true,
        })
        .build()
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let u = url.trim();
    if !(u.starts_with("https://") || u.starts_with("http://")) {
        return Err("only http and https links can be opened".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: *mut core::ffi::c_void,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }
        let op: Vec<u16> = std::ffi::OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let file: Vec<u16> = std::ffi::OsStr::new(u).encode_wide().chain(Some(0)).collect();
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1, // SW_SHOWNORMAL
            );
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(u).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        open_in_browser(u.to_string());
    }
    Ok(())
}

/// Linux: the desktop's default browser, through xdg-open (then gio). Off the main thread, so a slow
/// browser start never stalls the window, and without this app's LD_PRELOAD (a WebKit-only shim).
#[cfg(target_os = "linux")]
fn open_in_browser(url: String) {
    use std::process::{Command, Stdio};
    std::thread::spawn(move || {
        let tries: [(&str, &[&str]); 2] = [("xdg-open", &[]), ("gio", &["open"])];
        for (cmd, pre) in tries {
            let status = Command::new(cmd)
                .args(pre)
                .arg(&url)
                .env_remove("LD_PRELOAD")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .status();
            match status {
                Ok(s) if s.success() => return,
                Ok(s) => eprintln!("letterbox: {cmd} {url} exited with {s}"),
                Err(e) => eprintln!("letterbox: can't run {cmd}: {e}"),
            }
        }
    });
}

#[cfg(windows)]
fn toast(app: &tauri::AppHandle, title: String, body: String, mail: Option<serde_json::Value>) {
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::Emitter;
    use tauri_winrt_notification::{Sound, Toast};
    // The Start menu shortcut the installer makes carries this AppUserModelID, so Windows shows the
    // toast as Letterbox. Without it the toast is credited to PowerShell, or never shows at all.
    const APP_ID: &str = "dev.marobotic.letterbox";
    let payload = mail.map(|m| m.to_string()).unwrap_or_default();
    let app = app.clone();
    std::thread::spawn(move || {
        // Windows keeps the toast in Action Center, and can still be clicked, only while this
        // object lives; the thread waits for the click or the dismissal and then lets it go.
        let (tx, rx) = mpsc::channel::<()>();
        let clicked = tx.clone();
        let dismissed = tx.clone();
        let handle = app.clone();
        let args = payload.clone();
        let toast = Toast::new(APP_ID)
            .title(&title)
            .text1(&body)
            .sound(Some(Sound::Mail))
            .on_activated(move |_| {
                let _ = clicked.send(());
                let app = handle.clone();
                let args = args.clone();
                let _ = handle.run_on_main_thread(move || {
                    show_main(&app);
                    if !args.is_empty() {
                        let _ = app.emit("open-mail", args);
                    }
                });
                Ok(())
            })
            .on_dismissed(move |_| {
                let _ = dismissed.send(());
                Ok(())
            });
        if toast.show().is_ok() {
            let _ = rx.recv_timeout(Duration::from_secs(6 * 60 * 60));
        }
    });
}

/// A new-mail notification. `mail` is what a click on it should open (account, folder and message
/// id); the Windows toast hands it back to the page as the `open-mail` event.
#[tauri::command]
fn notify(app: tauri::AppHandle, title: String, body: String, mail: Option<serde_json::Value>) {
    let t = clip(if title.trim().is_empty() { "Letterbox" } else { &title }, 60);
    let b = clip(if body.trim().is_empty() { "New message" } else { &body }, 200);
    #[cfg(windows)]
    {
        toast(&app, t, b, mail);
    }
    #[cfg(target_os = "linux")]
    {
        linux_notify(&app, t, b, mail);
    }
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
    {
        let _ = (&app, &t, &b, mail);
    }
}

/// Linux: notify-send with a default action, so a click on the notification opens the mail like the
/// Windows toast does. notify-send prints the chosen action's name and exits once it is closed.
#[cfg(target_os = "linux")]
fn linux_notify(app: &tauri::AppHandle, title: String, body: String, mail: Option<serde_json::Value>) {
    use std::process::{Command, Stdio};
    use tauri::Emitter;
    let payload = mail.map(|m| m.to_string()).unwrap_or_default();
    let app = app.clone();
    std::thread::spawn(move || {
        let out = Command::new("notify-send")
            .args(["--app-name=Letterbox", "--icon=dev.marobotic.letterbox", "--hint=string:desktop-entry:dev.marobotic.letterbox"])
            .args(["--action=default=Open", "--", &title, &body])
            .env_remove("LD_PRELOAD")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output();
        let Ok(out) = out else { return };
        if String::from_utf8_lossy(&out.stdout).trim() != "default" {
            return;
        }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            show_main(&handle);
            if !payload.is_empty() {
                let _ = handle.emit("open-mail", payload);
            }
        });
    });
}

#[cfg(desktop)]
fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[cfg(desktop)]
fn tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let show = MenuItem::with_id(app, "show", "Show Letterbox", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut tray = TrayIconBuilder::with_id("letterbox").tooltip("Letterbox").menu(&menu).show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, e| match e.id.as_ref() {
        "show" => show_main(app),
        "quit" => app.exit(0),
        _ => {}
    })
    .on_tray_icon_event(|tray, e| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            show_main(tray.app_handle());
        }
    })
    .build(app)?;
    Ok(())
}

/// Linux: the window is made here (tauri.linux.conf.json turns off the automatic one) so a link that asks
/// for a new window (target=_blank, window.open) goes to the browser; WebKitGTK would otherwise drop it.
#[cfg(target_os = "linux")]
fn main_window(app: &tauri::App) -> tauri::Result<()> {
    let Some(cfg) = app.config().app.windows.iter().find(|w| w.label == "main").cloned() else { return Ok(()) };
    tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?
        .on_new_window(|url, _| {
            if matches!(url.scheme(), "http" | "https") {
                open_in_browser(url.to_string());
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

/// Proton Mail itself, in a window of its own (Proton refuses Letterbox's sign-in, see server/proton.ts). It is
/// Proton's site and nothing of Letterbox's: Tauri gives an outside page none of the app's commands, and its cookies
/// live in their own folder, so the sign-in is kept there. Off the main thread: a sync command that builds a window
/// can deadlock.
#[cfg(target_os = "linux")]
#[tauri::command]
async fn open_proton(app: tauri::AppHandle) -> Result<(), String> {
    proton_window(&app).map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn proton_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window("proton") {
        let _ = w.unminimize();
        let _ = w.show();
        return w.set_focus();
    }
    let url = "https://mail.proton.me/".parse().expect("a fixed address");
    let handle = app.clone();
    tauri::WebviewWindowBuilder::new(app, "proton", tauri::WebviewUrl::External(url))
        .title("Proton Mail - Letterbox")
        .inner_size(1120.0, 760.0)
        .min_inner_size(420.0, 560.0)
        .data_directory(app.path().app_local_data_dir()?.join("proton"))
        .on_new_window(move |url, _| {
            // Proton's own pages (its settings) stay in this window, where the sign-in is; links in mail go to the browser.
            if is_proton(&url) {
                if let Some(w) = handle.get_webview_window("proton") {
                    let _ = w.navigate(url);
                }
            } else if matches!(url.scheme(), "http" | "https") {
                open_in_browser(url.to_string());
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_download(|webview, event| {
            if let tauri::webview::DownloadEvent::Requested { destination, .. } = event {
                let Ok(dir) = webview.path().download_dir() else { return false };
                let name = destination.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                *destination = unique_path(&dir, &safe_filename(&name));
            }
            true
        })
        .build()?;
    Ok(())
}

#[cfg(any(target_os = "linux", test))]
fn is_proton(url: &tauri::Url) -> bool {
    url.scheme() == "https" && url.host_str().is_some_and(|h| h == "proton.me" || h.ends_with(".proton.me"))
}

/// iPhone notifications: the Swift side is ios/LetterboxPush.swift (linked in by letterbox-ios.yml). The server
/// sends one alert per new mail; these hand the push token and settings page to the page and give back the mail a
/// tapped alert was about.
#[cfg(target_os = "ios")]
mod ios_push {
    use std::ffi::{c_char, c_void, CStr};
    use std::sync::OnceLock;
    use tauri::Emitter;

    extern "C" {
        fn letterbox_push_boot();
        fn letterbox_push_request();
        fn letterbox_push_state() -> *mut c_char;
        fn letterbox_push_take() -> *mut c_char;
        fn letterbox_push_badge(count: i32);
        fn letterbox_push_settings();
        fn free(p: *mut c_void);
    }

    pub static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

    fn owned(p: *mut c_char) -> String {
        if p.is_null() {
            return String::new();
        }
        let s = unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned();
        unsafe { free(p as *mut c_void) };
        s
    }

    /// Swift: an alert was tapped; the page takes its mail with ios_push_take.
    #[no_mangle]
    pub extern "C" fn letterbox_ios_mail_ready() {
        if let Some(app) = APP.get() {
            let _ = app.emit("ios-mail", ());
        }
    }

    /// Swift: a mail alert came in while Letterbox is in front; the page looks for new mail at once.
    #[no_mangle]
    pub extern "C" fn letterbox_ios_mail_arrived() {
        if let Some(app) = APP.get() {
            let _ = app.emit("ios-mail-new", ());
        }
    }

    pub fn boot() {
        unsafe { letterbox_push_boot() }
    }

    /// iOS asks to allow notifications (once), then registers with Apple. Waits for the answer off the main thread.
    #[tauri::command]
    pub async fn ios_push_request() {
        let _ = tauri::async_runtime::spawn_blocking(|| unsafe { letterbox_push_request() }).await;
    }
    #[tauri::command]
    pub fn ios_push_state() -> String {
        owned(unsafe { letterbox_push_state() })
    }
    #[tauri::command]
    pub fn ios_push_take() -> String {
        owned(unsafe { letterbox_push_take() })
    }
    #[tauri::command]
    pub fn ios_push_badge(count: i32) {
        unsafe { letterbox_push_badge(count) }
    }
    #[tauri::command]
    pub fn ios_push_settings() {
        unsafe { letterbox_push_settings() }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before UIKit launches: a tap on an alert that starts the app reaches the notification delegate.
    #[cfg(target_os = "ios")]
    ios_push::boot();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(letter_links()).setup(|app| {
        let _ = ios_push::APP.set(app.handle().clone());
        ios_push::boot();
        if let Some(w) = app.get_webview_window("main") {
            w.with_webview(|v| app_shell::install(v.inner()))?;
        }
        Ok(())
    });
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            #[cfg(target_os = "linux")]
            if _args.iter().any(|a| a == "--proton") {
                let _ = proton_window(app);
                return;
            }
            show_main(app);
        }))
        .setup(|app| {
            #[cfg(target_os = "linux")]
            {
                main_window(app)?;
                // `letterbox --proton`: straight to the Proton window.
                if std::env::args().any(|a| a == "--proton") {
                    proton_window(app.handle())?;
                }
            }
            Ok(tray(app)?)
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() != "main" {
                    return; // the Proton window really closes
                }
                api.prevent_close();
                let _ = window.hide();
            }
        });
    #[cfg(target_os = "ios")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        load_session, save_session, save_attachment, open_url, notify,
        ios_push::ios_push_request, ios_push::ios_push_state, ios_push::ios_push_take,
        ios_push::ios_push_badge, ios_push::ios_push_settings
    ]);
    #[cfg(target_os = "linux")]
    let builder = builder.invoke_handler(tauri::generate_handler![load_session, save_session, save_attachment, open_url, notify, open_proton]);
    #[cfg(not(any(target_os = "ios", target_os = "linux")))]
    let builder = builder.invoke_handler(tauri::generate_handler![load_session, save_session, save_attachment, open_url, notify]);
    builder
        .run(tauri::generate_context!())
        .expect("error while running Letterbox");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_protons_own_pages_stay_in_its_window() {
        let is = |u: &str| is_proton(&u.parse().unwrap());
        assert!(is("https://account.proton.me/u/0/mail") && is("https://proton.me/support"));
        assert!(!is("http://mail.proton.me/") && !is("https://proton.me.evil.com/") && !is("https://notproton.me/"));
    }

    #[test]
    fn base64_and_filenames() {
        assert_eq!(b64_decode("aGVsbG8gd29ybGQ=").unwrap(), b"hello world");
        assert_eq!(b64_decode("YQ==").unwrap(), b"a");
        assert_eq!(safe_filename("..//invoice:2026?.pdf"), "invoice_2026_.pdf");
        assert_eq!(safe_filename("..."), "attachment");
        assert_eq!(clip("hello", 10), "hello");
        assert_eq!(clip("abcdefghij", 5), "abcd…");
    }
}
