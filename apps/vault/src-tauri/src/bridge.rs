// The browser extension signs in through the desktop app. Chrome, Edge and Brave start `vault-host.exe`
// (a native messaging host, registered by the installer) when the extension asks; the host asks the
// running Vault app over a loopback socket whether it is unlocked and, if so, gets the vault key and
// the account session back. Nothing is written to disk: the app keeps them in memory only while it is
// unlocked, and forgets them when it locks, signs out or quits - the extension then locks too.
//
//   extension --(native messaging: 4-byte length + JSON)--> vault-host.exe --(one JSON line, TCP 127.0.0.1)--> Vault app
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const HOST_NAME: &str = "dev.marobotic.vault";
/// The extension by its own key (Load unpacked), and the one from the Chrome Web Store.
pub const EXTENSION_ORIGINS: [&str; 2] = ["chrome-extension://dhonkedgjnngkclmpofnejkddphdbnkp/", "chrome-extension://hjfadomoiinccfomhfnlblpckgdnmmel/"];
/// Requests are tiny; anything bigger is not from the extension.
const MAX_REQUEST: u32 = 64 * 1024;
const BRIDGE_FILE: &str = "bridge.json";

/// What the unlocked app hands over: enough for the extension to open the vault and sync.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Open {
    pub email: String,
    pub key: String,
    pub session: Option<String>,
}

pub type Shared = Arc<Mutex<Option<Open>>>;

#[derive(Debug, PartialEq)]
pub struct Request {
    pub t: String,
}

/// Reads one native messaging frame; None when the browser closed the pipe.
pub fn read_frame<R: Read>(r: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len);
    if len > MAX_REQUEST {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
    }
    let mut buf = vec![0u8; len as usize];
    r.read_exact(&mut buf)?;
    Ok(Some(buf))
}

pub fn write_frame<W: Write>(w: &mut W, body: &[u8]) -> io::Result<()> {
    w.write_all(&(body.len() as u32).to_le_bytes())?;
    w.write_all(body)?;
    w.flush()
}

/// Only `{"t":"state"}` is understood.
pub fn parse_request(bytes: &[u8]) -> Result<Request, String> {
    let v: Value = serde_json::from_slice(bytes).map_err(|_| "not JSON".to_string())?;
    match v.get("t").and_then(Value::as_str) {
        Some("state") => Ok(Request { t: "state".into() }),
        Some(other) => Err(format!("unknown request {other}")),
        None => Err("no request type".into()),
    }
}

/// The answer for the extension: locked (or the app isn't running), or the unlocked vault's key.
pub fn state_json(open: Option<&Open>, app_running: bool) -> Value {
    match open {
        Some(o) => json!({ "app": true, "unlocked": true, "email": o.email, "key": o.key, "session": o.session }),
        None => json!({ "app": app_running, "unlocked": false }),
    }
}

/// The native messaging host loop: every request is answered by `ask` (the app), until the pipe closes.
pub fn host_loop<R: Read, W: Write>(input: &mut R, output: &mut W, ask: &dyn Fn(&Request) -> Value) -> io::Result<()> {
    while let Some(frame) = read_frame(input)? {
        let answer = match parse_request(&frame) {
            Ok(req) => ask(&req),
            Err(e) => json!({ "error": e }),
        };
        write_frame(output, answer.to_string().as_bytes())?;
    }
    Ok(())
}

/// Where Vault keeps its data (the same folder Tauri uses for identifier dev.marobotic.vault).
pub fn data_dir() -> PathBuf {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_default();
    // Tauri's app_data_dir on Linux: $XDG_DATA_HOME (~/.local/share).
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).filter(|p| p.is_absolute())
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share"));
    base.join(HOST_NAME)
}

/// One request line from the host: checked against the app's token, answered with one JSON line.
pub fn answer_line(line: &str, token: &str, shared: &Shared) -> String {
    let v: Value = serde_json::from_str(line).unwrap_or(Value::Null);
    if token.is_empty() || v.get("token").and_then(Value::as_str) != Some(token) {
        return json!({ "error": "denied" }).to_string();
    }
    let open = shared.lock().unwrap_or_else(|e| e.into_inner()).clone();
    state_json(open.as_ref(), true).to_string()
}

fn random_token() -> String {
    let mut b = [0u8; 24];
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(alg: *mut u8, buf: *mut u8, len: u32, flags: u32) -> i32;
        }
        // BCRYPT_USE_SYSTEM_PREFERRED_RNG
        unsafe { BCryptGenRandom(std::ptr::null_mut(), b.as_mut_ptr(), b.len() as u32, 2) };
    }
    #[cfg(not(windows))]
    {
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            let _ = f.read_exact(&mut b);
        }
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// App side: listens on 127.0.0.1 (a free port) and writes the port and token where the host looks.
pub fn serve(dir: &Path, shared: Shared) -> io::Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let token = random_token();
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join(BRIDGE_FILE), json!({ "port": listener.local_addr()?.port(), "token": token }).to_string())?;
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (shared, token) = (shared.clone(), token.clone());
            std::thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                let mut line = String::new();
                if BufReader::new((&stream).take(4096)).read_line(&mut line).is_ok() {
                    let mut out = answer_line(line.trim(), &token, &shared);
                    out.push('\n');
                    let _ = (&stream).write_all(out.as_bytes());
                }
            });
        }
    });
    Ok(())
}

/// Host side: asks the running app. If the app isn't running (no file, nothing listening) it is locked.
pub fn ask_app(dir: &Path, _req: &Request) -> Value {
    let try_ask = || -> Option<Value> {
        let info: Value = serde_json::from_slice(&std::fs::read(dir.join(BRIDGE_FILE)).ok()?).ok()?;
        let port = u16::try_from(info.get("port")?.as_u64()?).ok()?;
        let token = info.get("token")?.as_str()?;
        let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(800)).ok()?;
        s.set_read_timeout(Some(Duration::from_secs(3))).ok()?;
        s.write_all(format!("{}\n", json!({ "token": token, "t": "state" })).as_bytes()).ok()?;
        let mut line = String::new();
        BufReader::new(s).read_line(&mut line).ok()?;
        serde_json::from_str(line.trim()).ok()
    };
    try_ask().unwrap_or_else(|| state_json(None, false))
}

/// `vault-host.exe`: the browser starts it with the calling extension's origin as the first argument.
pub fn run_host(args: &[String]) -> i32 {
    if let Some(origin) = args.iter().find(|a| a.starts_with("chrome-extension://")) {
        if !EXTENSION_ORIGINS.contains(&origin.as_str()) {
            return 2;
        }
    }
    let dir = data_dir();
    let (stdin, stdout) = (io::stdin(), io::stdout());
    match host_loop(&mut stdin.lock(), &mut stdout.lock(), &|req| ask_app(&dir, req)) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn frame(s: &str) -> Vec<u8> {
        let mut v = (s.len() as u32).to_le_bytes().to_vec();
        v.extend_from_slice(s.as_bytes());
        v
    }

    #[test]
    fn frames_round_trip() {
        let mut out = Vec::new();
        write_frame(&mut out, b"{\"t\":\"state\"}").unwrap();
        assert_eq!(out, frame("{\"t\":\"state\"}"));
        assert_eq!(read_frame(&mut Cursor::new(out)).unwrap().unwrap(), b"{\"t\":\"state\"}");
    }

    #[test]
    fn closed_pipe_and_oversized_frames() {
        assert_eq!(read_frame(&mut Cursor::new(Vec::new())).unwrap(), None);
        assert!(read_frame(&mut Cursor::new((MAX_REQUEST + 1).to_le_bytes().to_vec())).is_err());
        // A frame that promises more than it carries is an error, not a hang or a short read.
        let mut short = 10u32.to_le_bytes().to_vec();
        short.extend_from_slice(b"abc");
        assert!(read_frame(&mut Cursor::new(short)).is_err());
    }

    #[test]
    fn requests_parse() {
        assert_eq!(parse_request(br#"{"t":"state"}"#).unwrap().t, "state");
        assert!(parse_request(br#"{"t":"dump"}"#).is_err());
        assert!(parse_request(br#"{"x":1}"#).is_err());
        assert!(parse_request(b"nope").is_err());
    }

    fn open() -> Open {
        Open { email: "a@b.c".into(), key: "S0VZ".into(), session: Some("sess".into()) }
    }

    #[test]
    fn state_locked_and_unlocked() {
        assert_eq!(state_json(None, true), json!({ "app": true, "unlocked": false }));
        assert_eq!(state_json(None, false), json!({ "app": false, "unlocked": false }));
        let v = state_json(Some(&open()), true);
        assert_eq!((v["unlocked"].clone(), v["key"].clone(), v["email"].clone()), (json!(true), json!("S0VZ"), json!("a@b.c")));
    }

    #[test]
    fn line_needs_the_token_and_follows_the_lock() {
        let shared: Shared = Arc::new(Mutex::new(None));
        let ask = |tok: &str| answer_line(&json!({ "token": tok, "t": "state" }).to_string(), "secret", &shared);
        assert!(ask("wrong").contains("denied"));
        assert!(answer_line("garbage", "secret", &shared).contains("denied"));
        assert!(answer_line(r#"{"token":"","t":"state"}"#, "", &shared).contains("denied"));
        assert!(ask("secret").contains(r#""unlocked":false"#));
        *shared.lock().unwrap() = Some(open());
        assert!(ask("secret").contains(r#""unlocked":true"#));
        *shared.lock().unwrap() = None; // the app locked or signed out
        assert!(!ask("secret").contains("S0VZ"));
    }

    #[test]
    fn host_answers_each_frame_and_rejects_bad_ones() {
        let mut input = frame(r#"{"t":"state"}"#);
        input.extend(frame(r#"{"t":"other"}"#));
        let mut out = Vec::new();
        host_loop(&mut Cursor::new(input), &mut out, &|_| json!({ "unlocked": true })).unwrap();
        let mut r = Cursor::new(out);
        let a: Value = serde_json::from_slice(&read_frame(&mut r).unwrap().unwrap()).unwrap();
        let b: Value = serde_json::from_slice(&read_frame(&mut r).unwrap().unwrap()).unwrap();
        assert_eq!(a["unlocked"], json!(true));
        assert!(b["error"].as_str().unwrap().contains("unknown"));
    }

    #[test]
    fn serve_and_ask_over_loopback() {
        let dir = std::env::temp_dir().join(format!("vault-bridge-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let shared: Shared = Arc::new(Mutex::new(None));
        let req = Request { t: "state".into() };
        assert_eq!(ask_app(&dir, &req)["app"], json!(false)); // app not running
        serve(&dir, shared.clone()).unwrap();
        let locked = ask_app(&dir, &req);
        assert_eq!((locked["app"].clone(), locked["unlocked"].clone()), (json!(true), json!(false)));
        *shared.lock().unwrap() = Some(open());
        assert_eq!(ask_app(&dir, &req)["key"], json!("S0VZ"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn foreign_extension_is_refused() {
        assert_eq!(run_host(&["chrome-extension://abcdefghijklmnopabcdefghijklmnop/".into()]), 2);
    }
}
