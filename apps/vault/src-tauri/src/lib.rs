// Vault's native side: only what a web page can't do. Everything secret is opened in the window;
// the file written here is already sealed.
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::time::Duration;
use tauri::{Emitter, Manager};

#[cfg(target_os = "ios")]
mod quick_unlock;
#[cfg(target_os = "ios")]
#[path = "../../../../packages/ui/ios/app_shell.rs"]
mod app_shell;
pub mod bridge;
pub mod stay;

/// Which login fills which app: pure, no Win32, so its tests run with `cargo test` anywhere.
#[cfg(any(windows, test))]
mod autofill;
/// Windows: the UI Automation watcher and Vault's list next to a sign-in box.
#[cfg(windows)]
mod appfill_win;


fn vault_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Some(home) = std::env::var_os("VAULT_HOME") {
        let dir = PathBuf::from(home);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        return Ok(dir.join("vault.json"));
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("vault.json"))
}

#[tauri::command]
fn vault_path(app: tauri::AppHandle) -> Result<String, String> {
    Ok(vault_file(&app)?.display().to_string())
}

#[tauri::command]
fn app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command(async)]
fn load_vault(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = vault_file(&app)?;
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("can't read {}: {e}", path.display())),
    }
}

/// Written to a temporary file and renamed over the old one, so a crash mid-write never leaves half
/// a vault; the previous version stays as vault.json.bak.
#[tauri::command(async)]
fn save_vault(app: tauri::AppHandle, json: String) -> Result<(), String> {
    static SAVING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one_at_a_time = SAVING.lock().unwrap_or_else(|e| e.into_inner());
    serde_json::from_str::<serde_json::Value>(&json).map_err(|_| "refusing to save something that isn't a vault".to_string())?;
    let path = vault_file(&app)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json.as_bytes()).map_err(|e| e.to_string())?;
    if path.exists() {
        let _ = fs::copy(&path, path.with_extension("json.bak"));
    }
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// A vault without an account whose password and recovery kit are both lost: deleted, with its older copy.
#[tauri::command(async)]
fn remove_vault(app: tauri::AppHandle) -> Result<(), String> {
    let path = vault_file(&app)?;
    for p in [path.with_extension("json.bak"), path] {
        match fs::remove_file(&p) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
    }
    Ok(())
}

/// One attempt at XIVLauncher's OTP endpoint (https://goatcorp.github.io/faq/mobile_otp):
/// GET http://<host>:4646/ffxivlauncher/<code>. True when it answered 200.
#[tauri::command(async)]
fn xl_send(code: String, host: String) -> bool {
    if code.is_empty() || code.len() > 10 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if host.is_empty() || !host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b':') {
        return false;
    }
    let Some(addr) = (host.as_str(), 4646).to_socket_addrs().ok().and_then(|mut a| a.next()) else { return false };
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(1500)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let req = format!("GET /ffxivlauncher/{code} HTTP/1.1\r\nHost: {host}:4646\r\nConnection: close\r\n\r\n");
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut head = [0u8; 32];
    let n = s.read(&mut head).unwrap_or(0);
    let status = String::from_utf8_lossy(&head[..n]);
    status.starts_with("HTTP/1.1 200") || status.starts_with("HTTP/1.0 200")
}

/// Windows: you pick the QR code on screen, like a snipping tool. Vault steps aside, every monitor is
/// captured, and each gets a full-screen window showing its picture dimmed (snip.html); you drag a box
/// around the QR code there. The text of the code(s) in that box comes back, or None when cancelled.
#[cfg(windows)]
#[derive(Default)]
struct Snip {
    shots: std::sync::Mutex<Vec<xcap::image::RgbaImage>>,
    reply: std::sync::Mutex<Option<std::sync::mpsc::Sender<Option<Vec<String>>>>>,
}

#[cfg(windows)]
const SNIP: &str = "snip-";
/// The main window's additionalBrowserArgs in tauri.conf.json, word for word.
#[cfg(windows)]
pub(crate) const MAIN_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

#[cfg(windows)]
fn snip_index(window: &tauri::WebviewWindow) -> Option<usize> {
    window.label().strip_prefix(SNIP)?.parse().ok()
}

#[cfg(windows)]
#[tauri::command]
async fn scan_screen(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<Option<Vec<String>>, String> {
    use tauri::{PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};
    let _ = window.hide();
    let shots = tauri::async_runtime::spawn_blocking(|| {
        std::thread::sleep(Duration::from_millis(350)); // let the window finish disappearing
        xcap::Monitor::all().map(|ms| {
            ms.iter()
                .filter_map(|m| Some((m.x().ok()?, m.y().ok()?, m.capture_image().ok()?)))
                .collect::<Vec<_>>()
        })
    })
    .await
    .map_err(|e| e.to_string())?;
    let back = |w: &tauri::WebviewWindow| {
        let _ = w.show();
        let _ = w.set_focus();
    };
    let shots = match shots {
        Ok(s) if !s.is_empty() => s,
        Ok(_) => {
            back(&window);
            return Err("no screen could be captured".into());
        }
        Err(e) => {
            back(&window);
            return Err(e.to_string());
        }
    };
    let snip = app.state::<Snip>();
    let (tx, rx) = std::sync::mpsc::channel();
    *snip.reply.lock().unwrap() = Some(tx);
    let places: Vec<_> = shots.iter().map(|(x, y, img)| (*x, *y, img.width(), img.height())).collect();
    *snip.shots.lock().unwrap() = shots.into_iter().map(|(_, _, img)| img).collect();
    for (i, (x, y, w, h)) in places.into_iter().enumerate() {
        // Same browser arguments as the main window: WebView2 refuses a second set in one profile.
        let built = WebviewWindowBuilder::new(&app, format!("{SNIP}{i}"), WebviewUrl::App("snip.html".into()))
            .title("Vault - pick the QR code")
            .decorations(false)
            .resizable(false)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(false)
            .additional_browser_args(MAIN_BROWSER_ARGS)
            .build();
        match built {
            Ok(win) => {
                let _ = win.set_position(PhysicalPosition::new(x, y));
                let _ = win.set_size(PhysicalSize::new(w.max(1), h.max(1)));
            }
            Err(e) => {
                close_snips(&app);
                back(&window);
                return Err(e.to_string());
            }
        }
    }
    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.map_err(|e| e.to_string())?;
    close_snips(&app);
    back(&window);
    Ok(picked)
}

#[cfg(windows)]
fn close_snips(app: &tauri::AppHandle) {
    let snip = app.state::<Snip>();
    snip.shots.lock().unwrap().clear();
    snip.reply.lock().unwrap().take();
    for (label, w) in app.webview_windows() {
        if label.starts_with(SNIP) {
            let _ = w.destroy();
        }
    }
}

/// The picture of the monitor a snip window covers: width and height (u32, little endian), then RGBA.
#[cfg(windows)]
#[tauri::command]
fn snip_shot(window: tauri::WebviewWindow, snip: tauri::State<Snip>) -> Result<tauri::ipc::Response, String> {
    let shots = snip.shots.lock().unwrap();
    let img = snip_index(&window).and_then(|i| shots.get(i)).ok_or("no picture for this window")?;
    let mut out = Vec::with_capacity(8 + img.as_raw().len());
    out.extend_from_slice(&img.width().to_le_bytes());
    out.extend_from_slice(&img.height().to_le_bytes());
    out.extend_from_slice(img.as_raw());
    Ok(tauri::ipc::Response::new(out))
}

/// Shown once its picture is drawn, so the screen never flashes blank.
#[cfg(windows)]
#[tauri::command]
fn snip_show(window: tauri::WebviewWindow) {
    let _ = window.show();
    let _ = window.set_focus();
}

/// A second opinion on the picked box when the page's reader (jsQR) found nothing: rqrr, at the
/// size it is and blown up 2x and 3x (small QR codes on a dense screen).
#[cfg(windows)]
#[tauri::command]
fn snip_decode(window: tauri::WebviewWindow, snip: tauri::State<Snip>, x: u32, y: u32, w: u32, h: u32) -> Vec<String> {
    let shots = snip.shots.lock().unwrap();
    let Some(img) = snip_index(&window).and_then(|i| shots.get(i)) else { return Vec::new() };
    let (x, y) = (x.min(img.width().saturating_sub(1)), y.min(img.height().saturating_sub(1)));
    let (w, h) = (w.min(img.width() - x).max(1), h.min(img.height() - y).max(1));
    let px = img.as_raw();
    let stride = img.width() as usize;
    let mut found = Vec::new();
    for scale in [1usize, 2, 3] {
        let (sw, sh) = (w as usize * scale, h as usize * scale);
        let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(sw, sh, |cx, cy| {
            let i = ((y as usize + cy / scale) * stride + x as usize + cx / scale) * 4;
            ((px[i] as u32 * 77 + px[i + 1] as u32 * 150 + px[i + 2] as u32 * 29) >> 8) as u8
        });
        for grid in prepared.detect_grids() {
            if let Ok((_, text)) = grid.decode() {
                if !found.contains(&text) {
                    found.push(text);
                }
            }
        }
        if !found.is_empty() {
            break;
        }
    }
    found
}

/// The box was picked (the codes in it), or the snip was cancelled (None).
#[cfg(windows)]
#[tauri::command]
fn snip_done(snip: tauri::State<Snip>, texts: Option<Vec<String>>) {
    if let Some(tx) = snip.reply.lock().unwrap().take() {
        let _ = tx.send(texts);
    }
}

#[cfg(not(windows))]
#[tauri::command]
fn scan_screen() -> Option<Vec<String>> {
    None
}
#[cfg(not(windows))]
#[tauri::command]
fn snip_shot() {}
#[cfg(not(windows))]
#[tauri::command]
fn snip_show() {}
#[cfg(not(windows))]
#[tauri::command]
fn snip_decode() -> Vec<String> {
    Vec::new()
}
#[cfg(not(windows))]
#[tauri::command]
fn snip_done() {}

/// Windows: otpauth:// links (a site's "add to authenticator app" button) open Vault. Per user, no admin.
#[cfg(windows)]
#[tauri::command(async)]
fn set_link_handler(on: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let reg = |args: &[&str]| {
        std::process::Command::new("reg").args(args).creation_flags(0x0800_0000).output().map_err(|e| e.to_string())
    };
    let key = r"HKCU\Software\Classes\otpauth";
    let exe = std::env::current_exe().map_err(|e| e.to_string())?.display().to_string();
    if on {
        reg(&["add", key, "/ve", "/d", "URL:otpauth", "/f"])?;
        reg(&["add", key, "/v", "URL Protocol", "/d", "", "/f"])?;
        reg(&["add", &format!(r"{key}\DefaultIcon"), "/ve", "/d", &format!("{exe},0"), "/f"])?;
        reg(&["add", &format!(r"{key}\shell\open\command"), "/ve", "/d", &format!("\"{exe}\" \"%1\""), "/f"])?;
    } else {
        // Only remove the handler when it is Vault's, never another authenticator's.
        let cur = reg(&["query", &format!(r"{key}\shell\open\command"), "/ve"])?;
        if String::from_utf8_lossy(&cur.stdout).contains(&exe) {
            reg(&["delete", key, "/f"])?;
        }
    }
    Ok(())
}

#[cfg(not(windows))]
#[tauri::command(async)]
fn set_link_handler(_on: bool) {}

/// Windows: Brave, Chrome and Edge stop offering and filling their own saved passwords (and their
/// address and card autofill), so only Vault suggests anything. A browser keeps filling passwords it
/// saved before even with "Offer to save" off; its PasswordManagerEnabled policy is the switch for that.
/// Policies can only be written by an administrator, so this asks once (UAC) and writes them for the
/// whole PC. Nothing saved in the browser is deleted; it shows "managed by your organization" while on.
#[cfg(windows)]
const BROWSERS: [(&str, &str, &str); 3] = [
    ("Brave", r"BraveSoftware\Brave-Browser", r"SOFTWARE\Policies\BraveSoftware\Brave"),
    ("Chrome", r"Google\Chrome", r"SOFTWARE\Policies\Google\Chrome"),
    ("Edge", r"Microsoft\Edge", r"SOFTWARE\Policies\Microsoft\Edge"),
];
#[cfg(windows)]
const LOCKDOWN_VALUES: [&str; 3] = ["PasswordManagerEnabled", "AutofillAddressEnabled", "AutofillCreditCardEnabled"];

#[cfg(windows)]
fn installed_browsers() -> Vec<(&'static str, &'static str)> {
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    BROWSERS.iter().filter(|(_, dir, _)| std::path::Path::new(&local).join(dir).exists()).map(|(n, _, k)| (*n, *k)).collect()
}

#[cfg(windows)]
const VAULT_EXTENSION_IDS: [&str; 2] = ["dhonkedgjnngkclmpofnejkddphdbnkp", "hjfadomoiinccfomhfnlblpckgdnmmel"];

#[cfg(windows)]
/// The browser extension's folder: installed beside vault.exe ({app}\extension). A build run from the
/// source tree (debug) uses the extension's own build output instead.
fn extension_root() -> PathBuf {
    let installed = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|d| d.join("extension"))).unwrap_or_default();
    #[cfg(debug_assertions)]
    if !installed.join("manifest.json").exists() {
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("..").join("vault-extension").join("dist");
        return fs::canonicalize(&dev).map(|p| PathBuf::from(p.display().to_string().trim_start_matches(r"\\?\"))).unwrap_or(dev);
    }
    installed
}

#[cfg(windows)]
#[tauri::command(async)]
fn extension_browsers() -> Vec<serde_json::Value> {
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    [
        ("chrome", "Chrome", "Google/Chrome/User Data"),
        ("brave", "Brave", "BraveSoftware/Brave-Browser/User Data"),
        ("edge", "Edge", "Microsoft/Edge/User Data"),
    ].iter().filter_map(|(id, name, profile)| {
        let root = std::path::Path::new(&local).join(profile);
        if !root.exists() { return None; }
        // Any profile that has Vault and hasn't turned it off. Chromium keeps an unpacked extension's entry
        // in "Secure Preferences" (older versions in "Preferences"), with "state" only in older versions.
        let on = |v: &serde_json::Value| {
            let state = v.get("state").and_then(serde_json::Value::as_i64).unwrap_or(1);
            let off = v.get("disable_reasons").is_some_and(|d| d.as_array().map_or(d.as_i64().unwrap_or(0) != 0, |a| !a.is_empty()));
            state == 1 && !off
        };
        let installed = fs::read_dir(&root).ok()?.filter_map(Result::ok).any(|entry| {
            ["Secure Preferences", "Preferences"].iter().any(|f| {
                fs::read_to_string(entry.path().join(f)).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                    .is_some_and(|v| VAULT_EXTENSION_IDS.iter().any(|id| v.pointer(&format!("/extensions/settings/{id}")).is_some_and(on)))
            })
        });
        Some(serde_json::json!({ "id": id, "name": name, "installed": installed, "folder": extension_root().display().to_string() }))
    }).collect()
}

#[cfg(windows)]
#[tauri::command(async)]
fn open_extensions(id: String) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let (exe, url): (&str, &str) = match id.as_str() {
        "chrome" => ("Google/Chrome/Application/chrome.exe", "chrome://extensions"),
        "brave" => ("BraveSoftware/Brave-Browser/Application/brave.exe", "brave://extensions"),
        "edge" => ("Microsoft/Edge/Application/msedge.exe", "edge://extensions"),
        _ => return Err("unknown browser".into()),
    };
    let candidates = [std::env::var("PROGRAMFILES").unwrap_or_default(), std::env::var("PROGRAMFILES(X86)").unwrap_or_default(), std::env::var("LOCALAPPDATA").unwrap_or_default()];
    let path = candidates.iter().map(|p| std::path::Path::new(p).join(exe)).find(|p| p.exists()).ok_or("browser not found")?;
    std::process::Command::new(path).arg(url).creation_flags(0x0800_0000).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(windows)]
#[tauri::command(async)]
fn open_extension_folder() -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("explorer").arg(extension_root()).creation_flags(0x0800_0000).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
#[tauri::command(async)]
fn extension_browsers() -> Vec<serde_json::Value> { Vec::new() }
#[cfg(not(windows))]
#[tauri::command(async)]
fn open_extensions(_id: String) -> Result<(), String> { Err("Windows only".into()) }
#[cfg(not(windows))]
#[tauri::command(async)]
fn open_extension_folder() -> Result<(), String> { Err("Windows only".into()) }

/// Which installed browsers have their own password manager turned off (read from the registry).
#[cfg(windows)]
#[tauri::command(async)]
fn browser_lockdown_state() -> Vec<(String, bool)> {
    use std::os::windows::process::CommandExt;
    installed_browsers().into_iter().map(|(name, key)| {
        let out = std::process::Command::new("reg").args(["query", &format!(r"HKLM\{key}"), "/v", "PasswordManagerEnabled"])
            .creation_flags(0x0800_0000).output().map(|o| String::from_utf8_lossy(&o.stdout).to_string()).unwrap_or_default();
        (name.to_string(), out.contains("0x0"))
    }).collect()
}

#[cfg(windows)]
#[tauri::command(async)]
fn set_browser_lockdown(on: bool) -> Result<Vec<String>, String> {
    use std::os::windows::process::CommandExt;
    let browsers = installed_browsers();
    if browsers.is_empty() {
        return Ok(Vec::new());
    }
    let mut script = String::from("@echo off\r\n");
    for (_, key) in &browsers {
        for value in LOCKDOWN_VALUES {
            script += &if on {
                format!("reg add \"HKLM\\{key}\" /v {value} /t REG_DWORD /d 0 /f\r\n")
            } else {
                format!("reg delete \"HKLM\\{key}\" /v {value} /f\r\n")
            };
        }
    }
    let path = std::env::temp_dir().join("vault-browser-lockdown.cmd");
    std::fs::write(&path, script).map_err(|e| e.to_string())?;
    // One UAC prompt; declining it is an error the window reports.
    let status = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command",
            &format!("Start-Process -FilePath cmd.exe -ArgumentList '/c \"{}\"' -Verb RunAs -Wait -WindowStyle Hidden", path.display())])
        .creation_flags(0x0800_0000).status().map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&path);
    if !status.success() {
        return Err("Windows didn't allow it (the administrator prompt was declined)".into());
    }
    Ok(browsers.iter().map(|(n, _)| n.to_string()).collect())
}

#[cfg(not(windows))]
#[tauri::command(async)]
fn browser_lockdown_state() -> Vec<(String, bool)> {
    Vec::new()
}

#[cfg(not(windows))]
#[tauri::command(async)]
fn set_browser_lockdown(_on: bool) -> Vec<String> {
    Vec::new()
}

/// iPhone: quick unlock with Face ID (quick_unlock.rs). Async, off the main thread: the Keychain waits
/// for Face ID while it reads.
#[cfg(target_os = "ios")]
#[tauri::command]
async fn unlock_save(email: String, password: String) -> Result<(), String> {
    let secret = serde_json::json!({ "email": email, "password": password }).to_string();
    tauri::async_runtime::spawn_blocking(move || quick_unlock::save(secret.as_bytes())).await.map_err(|e| e.to_string())?
}

#[cfg(target_os = "ios")]
#[tauri::command]
async fn unlock_open() -> Result<serde_json::Value, String> {
    // One Face ID check in Swift (VaultAutofillBridge.swift vault_quick_unlock_open), which tells a cancel by the
    // person from iOS cutting it short while Vault opens, and reads the item with that same check: one scan.
    let text = tauri::async_runtime::spawn_blocking(|| unsafe {
        let prompt = std::ffi::CString::new("Unlock Vault").unwrap();
        let mut status: i32 = 3;
        let p = vault_quick_unlock_open(prompt.as_ptr(), &mut status);
        if p.is_null() {
            return Err(match status {
                1 => "cancelled".to_string(),
                2 => "gone".to_string(),
                _ => "Face ID didn't open it".to_string(),
            });
        }
        let s = std::ffi::CStr::from_ptr(p).to_string_lossy().into_owned();
        free(p as *mut std::os::raw::c_void);
        Ok(s)
    })
    .await
    .map_err(|e| e.to_string())??;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
fn unlock_clear() {
    quick_unlock::clear();
}

#[cfg(target_os = "ios")]
#[tauri::command]
fn unlock_present() -> bool {
    unsafe { vault_quick_unlock_present() == 1 }
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn unlock_save() -> Result<(), String> {
    Err("not on this device".into())
}
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn unlock_open() -> Result<(), String> {
    Err("not on this device".into())
}
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn unlock_clear() {}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn unlock_present() -> bool {
    false
}

// ------------------------------------------------------------------ iPhone: Vault as the AutoFill provider
// The Swift side (apps/vault/ios/VaultAutofillBridge.swift, linked by Xcode) keeps the open vault's list
// for the AutoFill extension: names and sites for its list, the rest behind Face ID in the Keychain.
#[cfg(target_os = "ios")]
extern "C" {
    fn vault_autofill_set(json: *const std::os::raw::c_char) -> i32;
    fn vault_autofill_state() -> i32;
    fn vault_autofill_settings();
    fn vault_autofill_forget();
    fn vault_autofill_take() -> *mut std::os::raw::c_char;
    fn vault_quick_unlock_present() -> i32;
    fn vault_quick_unlock_open(prompt: *const std::os::raw::c_char, status: *mut i32) -> *mut std::os::raw::c_char;
    fn free(p: *mut std::os::raw::c_void);
}

/// Passkeys the AutoFill extension made for sites since the app last looked (JSON array), taken once.
#[cfg(target_os = "ios")]
#[tauri::command(async)]
fn ios_autofill_take() -> String {
    unsafe {
        let p = vault_autofill_take();
        if p.is_null() {
            return "[]".into();
        }
        let s = std::ffi::CStr::from_ptr(p).to_string_lossy().into_owned();
        free(p as *mut std::os::raw::c_void);
        s
    }
}

#[cfg(target_os = "ios")]
#[tauri::command(async)]
fn ios_autofill_set(json: String) -> Result<(), String> {
    let json = std::ffi::CString::new(json).map_err(|e| e.to_string())?;
    match unsafe { vault_autofill_set(json.as_ptr()) } {
        1 => Ok(()),
        _ => Err("the Keychain refused the autofill list; is a passcode set on this iPhone?".into()),
    }
}

/// "on" when Vault is picked under Settings > General > AutoFill & Passwords, else "off".
#[cfg(target_os = "ios")]
#[tauri::command(async)]
fn ios_autofill_state() -> String {
    if unsafe { vault_autofill_state() } == 1 { "on" } else { "off" }.into()
}

#[cfg(target_os = "ios")]
#[tauri::command]
fn ios_autofill_settings() {
    unsafe { vault_autofill_settings() }
}

#[cfg(target_os = "ios")]
#[tauri::command(async)]
fn ios_autofill_forget() {
    unsafe { vault_autofill_forget() }
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn ios_autofill_set() -> Result<(), String> {
    Err("not on this device".into())
}
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn ios_autofill_state() -> String {
    "unsupported".into()
}
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn ios_autofill_settings() {}
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn ios_autofill_take() -> String {
    "[]".into()
}
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn ios_autofill_forget() {}

// ------------------------------------------------------------------ stay logged in (Windows)
/// What the unlocked window shares with the browser extension's native host (bridge.rs): memory only.
#[derive(Default)]
struct Bridge(bridge::Shared);

#[derive(serde::Serialize)]
struct Login {
    email: String,
    password: String,
}

#[cfg(windows)]
fn stay_store(app: &tauri::AppHandle) -> Result<stay::StayStore<stay::Dpapi>, String> {
    Ok(stay::StayStore::new(&app.path().app_data_dir().map_err(|e| e.to_string())?, stay::Dpapi))
}

/// Seals the sign-in with DPAPI and makes Vault start with Windows (in the tray, unlocking by itself).
#[cfg(windows)]
#[tauri::command(async)]
fn stay_save(app: tauri::AppHandle, email: String, password: String) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let store = stay_store(&app)?;
    store.save(serde_json::json!({ "email": email, "password": password }).to_string().as_bytes())?;
    if let Err(e) = stay::enable_start_with_windows(&stay::HkcuRun, &exe) {
        store.clear();
        return Err(e);
    }
    Ok(())
}

#[cfg(windows)]
#[tauri::command(async)]
fn stay_open(app: tauri::AppHandle) -> Result<Option<Login>, String> {
    let Some(bytes) = stay_store(&app)?.load()? else { return Ok(None) };
    let v: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    match (v["email"].as_str(), v["password"].as_str()) {
        (Some(email), Some(password)) => Ok(Some(Login { email: email.into(), password: password.into() })),
        _ => Ok(None),
    }
}

/// Deletes the sealed sign-in and Vault's start-with-Windows entry.
#[cfg(windows)]
#[tauri::command(async)]
fn stay_clear(app: tauri::AppHandle) {
    if let Ok(store) = stay_store(&app) {
        store.clear();
    }
    if let Ok(exe) = std::env::current_exe() {
        let _ = stay::disable_start_with_windows(&stay::HkcuRun, &exe);
    }
}

#[cfg(windows)]
#[tauri::command(async)]
fn stay_present(app: tauri::AppHandle) -> bool {
    stay_store(&app).is_ok_and(|s| s.present())
}

/// Windows: Vault's window hands its logins to the in-app fill helper while it is unlocked (memory
/// only), and takes them back when it locks (`None`).
#[cfg(windows)]
#[tauri::command]
fn set_desktop_fill(fill: tauri::State<std::sync::Arc<appfill_win::Fill>>, json: Option<String>) {
    fill.set(json);
}

/// Windows: the row picked in the popup (a login id).
#[cfg(windows)]
#[tauri::command]
fn appfill_pick(fill: tauri::State<std::sync::Arc<appfill_win::Fill>>, id: String) {
    fill.pick(id);
}

/// Windows: a 2FA code row picked in the popup, with the code it worked out.
#[cfg(windows)]
#[tauri::command]
fn appfill_code(fill: tauri::State<std::sync::Arc<appfill_win::Fill>>, id: String, code: String) {
    fill.code(id, code);
}

/// Windows: "Save this login" in the popup.
#[cfg(windows)]
#[tauri::command]
fn appfill_save(fill: tauri::State<std::sync::Arc<appfill_win::Fill>>) {
    fill.save_now();
}

/// Windows: close the popup (Esc, or a tap outside it).
#[cfg(windows)]
#[tauri::command]
fn appfill_hide(fill: tauri::State<std::sync::Arc<appfill_win::Fill>>) {
    appfill_win::hide(&fill);
}

#[cfg(target_os = "linux")]
fn stay_store(app: &tauri::AppHandle) -> Result<stay::StayStore<stay::SecretService>, String> {
    Ok(stay::StayStore::new(&app.path().app_data_dir().map_err(|e| e.to_string())?, stay::SecretService))
}

/// Linux: the sign-in goes to the desktop keyring and Vault starts with the session (in the tray).
#[cfg(target_os = "linux")]
#[tauri::command(async)]
fn stay_save(app: tauri::AppHandle, email: String, password: String) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let store = stay_store(&app)?;
    store.save(serde_json::json!({ "email": email, "password": password }).to_string().as_bytes())?;
    if let Err(e) = stay::enable_autostart(&exe) {
        store.clear();
        stay::forget_secret();
        return Err(e);
    }
    Ok(())
}
#[cfg(target_os = "linux")]
#[tauri::command(async)]
fn stay_open(app: tauri::AppHandle) -> Result<Option<Login>, String> {
    let Some(bytes) = stay_store(&app)?.load()? else { return Ok(None) };
    let v: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    match (v["email"].as_str(), v["password"].as_str()) {
        (Some(email), Some(password)) => Ok(Some(Login { email: email.into(), password: password.into() })),
        _ => Ok(None),
    }
}
#[cfg(target_os = "linux")]
#[tauri::command(async)]
fn stay_clear(app: tauri::AppHandle) {
    if let Ok(store) = stay_store(&app) {
        store.clear();
    }
    stay::forget_secret();
    stay::disable_autostart();
}
#[cfg(target_os = "linux")]
#[tauri::command(async)]
fn stay_present(app: tauri::AppHandle) -> bool {
    stay_store(&app).is_ok_and(|s| s.present())
}

#[cfg(not(any(windows, target_os = "linux")))]
#[tauri::command]
fn stay_save(_email: String, _password: String) -> Result<(), String> {
    Err("Windows only".into())
}
#[cfg(not(any(windows, target_os = "linux")))]
#[tauri::command]
fn stay_open() -> Result<Option<Login>, String> {
    Ok(None)
}
#[cfg(not(any(windows, target_os = "linux")))]
#[tauri::command]
fn stay_clear() {}
#[cfg(not(any(windows, target_os = "linux")))]
#[tauri::command]
fn stay_present() -> bool {
    false
}

/// The window is unlocked: the browser extension may open the vault with this key (memory only).
#[tauri::command]
fn bridge_set(state: tauri::State<Bridge>, email: String, key: String, session: Option<String>) {
    *state.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(bridge::Open { email, key, session });
}

/// The window locked or signed out: the extension locks at its next check.
#[tauri::command]
fn bridge_clear(state: tauri::State<Bridge>) {
    *state.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
}
#[cfg(not(windows))]
#[tauri::command]
fn set_desktop_fill(json: Option<String>) {
    let _ = json;
}
#[cfg(not(windows))]
#[tauri::command]
fn appfill_pick(_id: String) {}
#[cfg(not(windows))]
#[tauri::command]
fn appfill_save() {}
#[cfg(not(windows))]
#[tauri::command]
fn appfill_code(_id: String, _code: String) {}
#[cfg(not(windows))]
#[tauri::command]
fn appfill_hide() {}

/// Linux: WebKitGTK lets a page touch the clipboard only during a click, so the page can't empty it 30
/// seconds later. wl-clipboard does it, and only while the clipboard still holds what Vault put there.
/// The text goes over pipes, never on a command line.
#[cfg(target_os = "linux")]
#[tauri::command(async)]
fn clipboard_clear_if(text: String) {
    use std::process::Command;
    let Ok(now) = Command::new("wl-paste").args(["--no-newline", "--type", "text"]).env_remove("LD_PRELOAD").output() else { return };
    if now.status.success() && now.stdout == text.as_bytes() {
        let _ = Command::new("wl-copy").arg("--clear").env_remove("LD_PRELOAD").status();
    }
}
#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn clipboard_clear_if() {}

/// iPhone: a password or code goes on the clipboard and iOS clears it after `seconds`. The page would have to read the
/// clipboard to clear it, and that asks "Allow Paste".
#[cfg(target_os = "ios")]
#[tauri::command]
fn clipboard_copy_for(app: tauri::AppHandle, text: String, seconds: f64) -> Result<(), String> {
    app.run_on_main_thread(move || app_shell::copy(&text, Some(seconds))).map_err(|e| e.to_string())
}
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn clipboard_copy_for() {}

/// The otpauth:// link Vault was started with (Windows), handed to the window once.
struct LaunchLink(std::sync::Mutex<Option<String>>);

fn link_in(args: &[String]) -> Option<String> {
    args.iter().find(|a| a.to_ascii_lowercase().starts_with("otpauth")).cloned()
}

#[tauri::command]
fn take_launch_link(state: tauri::State<LaunchLink>) -> Option<String> {
    state.0.lock().ok()?.take()
}

#[tauri::command]
fn show_window(app: tauri::AppHandle) {
    #[cfg(desktop)]
    show_main(&app);
    #[cfg(not(desktop))]
    let _ = app;
}

/// Bring the window back from the tray (or from behind other windows).
#[cfg(desktop)]
fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Closing the window keeps Vault running in the tray, unlocked, for quick codes. Quit from the
/// tray menu ends it, and the next start asks for the password again.
#[cfg(desktop)]
fn tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let show = MenuItem::with_id(app, "show", "Show Vault", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit (locks Vault)", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut tray = TrayIconBuilder::with_id("vault").tooltip("Vault").menu(&menu).show_menu_on_left_click(false);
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().manage(LaunchLink(std::sync::Mutex::new(link_in(&std::env::args().collect::<Vec<_>>()))));
    let builder = builder.manage(Bridge::default());
    #[cfg(windows)]
    let builder = builder.manage(Snip::default());
    #[cfg(windows)]
    let builder = builder.manage(std::sync::Arc::new(appfill_win::Fill::new()));
    #[cfg(target_os = "ios")]
    let builder = builder.setup(|app| {
        if let Some(w) = app.get_webview_window("main") {
            w.with_webview(|v| app_shell::install(v.inner()))?;
        }
        Ok(())
    });
    // Starting Vault again (Start menu, shortcut, an otpauth:// link) shows the one already in the tray.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show_main(app);
            if let Some(link) = link_in(&args) {
                let _ = app.emit_to("main", "link", link);
            }
        }))
        .setup(|app| {
            #[cfg(windows)]
            {
                let fill = app.state::<std::sync::Arc<appfill_win::Fill>>().inner().clone();
                appfill_win::start(app.handle().clone(), fill);
            }
            tray(app)?;
            // Started with Windows (--hidden): straight to the tray, unlocking by itself in the hidden window.
            if std::env::args().any(|a| a == stay::HIDDEN_FLAG) {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            let _ = bridge::serve(&bridge::data_dir(), app.state::<Bridge>().0.clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            // A snip window closed some other way (Alt+F4): the same as Esc.
            #[cfg(windows)]
            if let tauri::WindowEvent::Destroyed = event {
                if window.label().starts_with(SNIP) {
                    snip_done(window.state::<Snip>(), None);
                }
            }
        });
    builder
        .invoke_handler(tauri::generate_handler![
            app_version, vault_path, load_vault, save_vault, remove_vault, xl_send, scan_screen, snip_shot, snip_show, snip_decode, snip_done, set_link_handler, take_launch_link, show_window, set_browser_lockdown, browser_lockdown_state, extension_browsers, open_extensions, open_extension_folder,
            unlock_save, unlock_open, unlock_clear, unlock_present, ios_autofill_set, ios_autofill_state, ios_autofill_settings, ios_autofill_forget, ios_autofill_take,
            stay_save, stay_open, stay_clear, stay_present, bridge_set, bridge_clear, set_desktop_fill, appfill_pick, appfill_code, appfill_save, appfill_hide,
            clipboard_clear_if, clipboard_copy_for
        ])
        .build(tauri::generate_context!())
        .expect("error while running Vault")
        .run(|_app, _event| {
            // iPhone: an otpauth:// link (a site's "add to authenticator" link, or Vault picked under Settings >
            // AutoFill & Passwords > Set Up Codes In) opens Vault: kept for a cold start, sent to a running window.
            #[cfg(target_os = "ios")]
            if let tauri::RunEvent::Opened { urls } = &_event {
                for u in urls.iter().filter(|u| u.scheme().eq_ignore_ascii_case("otpauth")) {
                    if let Ok(mut l) = _app.state::<LaunchLink>().0.lock() {
                        *l = Some(u.to_string());
                    }
                    let _ = _app.emit_to("main", "link", u.to_string());
                }
            }
        });
}
