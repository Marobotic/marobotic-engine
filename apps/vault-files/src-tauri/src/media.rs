// The WebView's media loader can seek through a loopback HTTP resource. Plaintext
// exists only in memory, behind a per-preview URL that the UI revokes on close.
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    sync::{atomic::{AtomicU64, AtomicUsize, Ordering}, mpsc, Arc, Mutex, OnceLock},
    time::Duration,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use tauri::{ipc::{InvokeBody, Request}, Emitter};

const CHUNK: u64 = 1024 * 1024;
#[derive(Clone)]
struct Preview { size: u64, mime: String }
#[derive(Default)]
struct Media {
    previews: Mutex<HashMap<String, Preview>>,
    pending: Mutex<HashMap<u64, mpsc::SyncSender<Vec<u8>>>>,
    ticket: AtomicU64,
    connections: AtomicUsize,
}
static SERVER: OnceLock<(u16, Arc<Media>)> = OnceLock::new();
static START: Mutex<()> = Mutex::new(());

#[tauri::command]
pub fn media_open(app: tauri::AppHandle, token: String, size: u64, mime: String) -> Result<String, String> {
    if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) || size == 0 ||
        !mime.split_once('/').is_some_and(|(a, b)| matches!(a, "audio" | "video") && !b.is_empty() &&
            b.bytes().all(|c| c.is_ascii_alphanumeric() || b".+-_".contains(&c))) {
        return Err("Invalid preview".into());
    }
    let _start = START.lock().unwrap();
    if SERVER.get().is_none() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let media = Arc::new(Media::default());
        let state = Arc::clone(&media);
        std::thread::spawn(move || {
            for conn in listener.incoming().flatten() {
                if state.connections.fetch_add(1, Ordering::Relaxed) >= 12 {
                    state.connections.fetch_sub(1, Ordering::Relaxed);
                    continue;
                }
                let state = Arc::clone(&state);
                let app = app.clone();
                std::thread::spawn(move || {
                    let _ = reply(conn, &state, &app);
                    state.connections.fetch_sub(1, Ordering::Relaxed);
                });
            }
        });
        let _ = SERVER.set((port, media));
    }
    let (port, media) = SERVER.get().unwrap();
    media.previews.lock().unwrap().insert(token.clone(), Preview { size, mime });
    Ok(format!("http://127.0.0.1:{port}/{token}"))
}

#[tauri::command]
pub fn media_close(token: String) {
    if let Some((_, media)) = SERVER.get() { media.previews.lock().unwrap().remove(&token); }
}

#[tauri::command]
pub fn media_piece(request: Request<'_>) {
    let Some((_, media)) = SERVER.get() else { return };
    let Some(ticket) = request.headers().get("x-vf-piece")
        .and_then(|h| h.to_str().ok()).and_then(|h| h.parse::<u64>().ok()) else { return };
    let Some(send) = media.pending.lock().unwrap().remove(&ticket) else { return };
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(v) => v["text"].as_str().and_then(|t| URL_SAFE_NO_PAD.decode(t).ok()).unwrap_or_default(),
    };
    if bytes.len() <= CHUNK as usize { let _ = send.try_send(bytes); }
}

fn bounds(header: Option<&str>, size: u64) -> Option<(u64, u64)> {
    let Some(header) = header else { return Some((0, size - 1)) };
    let (left, right) = header.strip_prefix("bytes=")?.split_once('-')?;
    let (start, end) = if left.is_empty() {
        (size.saturating_sub(right.parse().ok()?), size - 1)
    } else {
        let end = if right.is_empty() { size - 1 } else { right.parse::<u64>().ok()?.min(size - 1) };
        (left.parse().ok()?, end)
    };
    (start <= end).then_some((start, end))
}

fn reply(mut conn: TcpStream, media: &Media, app: &tauri::AppHandle) -> std::io::Result<()> {
    conn.set_read_timeout(Some(Duration::from_secs(6)))?;
    conn.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut raw = Vec::new();
    let mut input = BufReader::new(&conn);
    for _ in 0..8192 {
        if input.read_until(b'\n', &mut raw)? == 0 { return Ok(()) }
        if raw.len() > 8192 { return Ok(()) }
        if raw.ends_with(b"\r\n\r\n") { break }
    }
    let Ok(text) = std::str::from_utf8(&raw) else { return Ok(()) };
    let mut lines = text.lines();
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("");
    if !matches!(method, "GET" | "HEAD") { return Ok(()) }
    let token = first.next().unwrap_or("").trim_start_matches('/');
    let preview = media.previews.lock().unwrap().get(token).cloned();
    let Some(preview) = preview else {
        return write!(conn, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    };
    let range = lines.filter_map(|line| line.split_once(':')).find_map(|(k, v)| k.eq_ignore_ascii_case("range").then_some(v.trim()));
    let Some((mut at, end)) = bounds(range, preview.size) else {
        return write!(conn, "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", preview.size);
    };
    if range.is_some() {
        write!(conn, "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {at}-{end}/{}\r\n", preview.size)?;
    } else { write!(conn, "HTTP/1.1 200 OK\r\n")?; }
    write!(conn, "Accept-Ranges: bytes\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n", preview.mime, end - at + 1)?;
    if method == "HEAD" { return Ok(()) }
    while at <= end && media.previews.lock().unwrap().contains_key(token) {
        let ticket = media.ticket.fetch_add(1, Ordering::Relaxed);
        let (send, receive) = mpsc::sync_channel(1);
        media.pending.lock().unwrap().insert(ticket, send);
        let sent = app.emit("vf-media-piece", (ticket, token, at / CHUNK)).is_ok();
        let data = if sent { receive.recv_timeout(Duration::from_secs(65)).ok() } else { None };
        media.pending.lock().unwrap().remove(&ticket);
        let Some(data) = data else { break };
        if !media.previews.lock().unwrap().contains_key(token) { break }
        let offset = (at % CHUNK) as usize;
        if data.len() <= offset { break }
        let len = (data.len() - offset).min((end - at + 1) as usize);
        conn.write_all(&data[offset..offset + len])?;
        at += len as u64;
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn media_ranges() {
    assert_eq!(bounds(Some("bytes=4-"), 10), Some((4, 9)));
    assert_eq!(bounds(Some("bytes=0-1"), 10), Some((0, 1)));
    assert_eq!(bounds(Some("bytes=-2"), 10), Some((8, 9)));
    assert_eq!(bounds(Some("bytes=20-"), 10), None);
}
