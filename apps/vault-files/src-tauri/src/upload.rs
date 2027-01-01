use std::{
    collections::HashMap, ffi::CString, fs::{self, OpenOptions}, io::Write,
    os::unix::ffi::OsStrExt, path::PathBuf,
};
use tauri::{ipc::{InvokeBody, Request}, AppHandle, Manager};

extern "C" { fn vf_upload_wake(path: *const std::ffi::c_char); fn vf_on_mobile() -> bool; }

fn folder(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("vault-uploads");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}
fn wake(dir: &std::path::Path) {
    if let Ok(path) = CString::new(dir.as_os_str().as_bytes()) {
        unsafe { vf_upload_wake(path.as_ptr()); } // The native queue copies the path before returning.
    }
}
pub fn resume(app: &AppHandle) { if let Ok(dir) = folder(app) { wake(&dir); } }

fn remove(path: &std::path::Path) { if fs::remove_file(path).is_err() { let _ = fs::remove_dir_all(path); } }

fn check_id(id: &str) -> Result<(), String> {
    if id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) { Ok(()) } else { Err("Invalid upload id".into()) }
}

/// The size of a part: what a dropped connection costs at most. The server takes up to 8 MB (MAX_PIECE).
const PART: u64 = 4 * 1024 * 1024;

/// A sealed file waits as <id>.up/: head.json and its parts, each named after its place in the file. The system uploads
/// them one by one (upload.m), and a part is deleted once the server has it. Until all are written it is <id>.part/.
#[tauri::command]
pub fn upload_write(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let header = |name| request.headers().get(name).and_then(|v| v.to_str().ok()).ok_or("Missing upload header");
    let id = header("x-vf-id")?;
    check_id(id)?;
    let offset: u64 = header("x-vf-offset")?.parse().map_err(|_| "Invalid upload offset")?;
    let InvokeBody::Raw(bytes) = request.body() else { return Err("Missing upload bytes".into()); };
    if bytes.len() > 1024 * 1024 { return Err("Upload piece too large".into()); }
    let dir = folder(&app)?.join(format!("{id}.part"));
    if offset == 0 { let _ = fs::remove_dir_all(&dir); }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let start = offset / PART * PART;
    let mut file = OpenOptions::new().create(true).append(true).open(dir.join(start.to_string())).map_err(|e| e.to_string())?;
    if file.metadata().map_err(|e| e.to_string())?.len() != offset - start { return Err("Invalid upload offset".into()); }
    file.write_all(bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn upload_finish(app: AppHandle, id: String, size: u64, meta: String) -> Result<(), String> {
    check_id(&id)?;
    let dir = folder(&app)?;
    let (part, up) = (dir.join(format!("{id}.part")), dir.join(format!("{id}.up")));
    let mut total = 0;
    for entry in fs::read_dir(&part).map_err(|e| e.to_string())? { total += entry.and_then(|e| e.metadata()).map_err(|e| e.to_string())?.len(); }
    if total != size { return Err("Incomplete upload".into()); }
    fs::write(part.join("head.json"), serde_json::json!({ "size": size.to_string(), "meta": meta }).to_string()).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(dir.join(format!("{id}.status")));
    let _ = fs::remove_dir_all(&up);
    fs::rename(part, up).map_err(|e| e.to_string())?;
    wake(&dir); Ok(())
}

#[tauri::command]
pub fn upload_config(app: AppHandle, session: String, paused: bool, rate: u32) -> Result<(), String> {
    let dir = folder(&app)?;
    let mut config = serde_json::json!({ "session": session, "paused": paused, "rate": rate });
    let kept = fs::read(dir.join("config.json")).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok());
    if let Some(old) = kept {
        if old["session"] == config["session"] && old["paused"] == config["paused"] && old["rate"] == config["rate"] { wake(&dir); return Ok(()); }
    }
    config["rev"] = serde_json::json!(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_micros() as u64);
    fs::write(dir.join("config.tmp"), config.to_string()).map_err(|e| e.to_string())?;
    fs::rename(dir.join("config.tmp"), dir.join("config.json")).map_err(|e| e.to_string())?;
    if session.is_empty() {
        for entry in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
            if entry.file_name() != "config.json" { remove(&entry.path()); }
        }
    }
    wake(&dir); Ok(())
}

#[tauri::command]
pub fn upload_remove(app: AppHandle, id: String) -> Result<(), String> {
    check_id(&id)?;
    let dir = folder(&app)?;
    for ext in ["part", "status", "up", "hold"] { remove(&dir.join(format!("{id}.{ext}"))); }
    wake(&dir); Ok(())
}

/// Paused by hand: the file stays, the uploader passes it by.
#[tauri::command]
pub fn upload_hold(app: AppHandle, id: String, on: bool) -> Result<(), String> {
    check_id(&id)?;
    let dir = folder(&app)?;
    let mark = dir.join(format!("{id}.hold"));
    if on { fs::write(mark, "").map_err(|e| e.to_string())?; } else { let _ = fs::remove_file(mark); }
    wake(&dir); Ok(())
}
/// On mobile data, where there is no upload limit.
#[tauri::command]
pub fn upload_mobile() -> bool { unsafe { vf_on_mobile() } }

#[tauri::command]
pub fn upload_results(app: AppHandle) -> Result<HashMap<String, u16>, String> {
    let dir = folder(&app)?;
    let mut result = HashMap::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let Some(id) = path.file_stem().and_then(|s| s.to_str()) else { continue };
        match path.extension().and_then(|s| s.to_str()) {
            Some("up") => { result.entry(id.to_owned()).or_insert(0); }
            Some("status") => if let Some(code) = fs::read_to_string(&path).ok().and_then(|s| s.parse::<u16>().ok()) { result.insert(id.to_owned(), code); },
            _ => {},
        }
    }
    wake(&dir);
    Ok(result)
}
