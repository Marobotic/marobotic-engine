// "Stay logged in" (Windows): what unlocks Vault on this PC (the account email and password) is kept
// sealed with Windows DPAPI, CurrentUser scope, in one file in Vault's data folder. It is never written
// in plain text and never synced; only this Windows user, on this PC, can open it. Turning it off, or
// signing out, deletes the file. The same switch registers Vault to start with Windows (the HKCU Run key).
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Seals and opens bytes for this user on this machine.
pub trait Sealer {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String>;
    fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, String>;
}

/// Windows Data Protection API, CurrentUser scope (the key belongs to the signed-in Windows user).
pub struct Dpapi;

#[cfg(windows)]
mod dpapi {
    use super::{Dpapi, Sealer};

    #[repr(C)]
    struct Blob {
        len: u32,
        data: *mut u8,
    }
    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(input: *const Blob, descr: *const u16, entropy: *const Blob, reserved: *const u8, prompt: *const u8, flags: u32, out: *mut Blob) -> i32;
        fn CryptUnprotectData(input: *const Blob, descr: *mut *mut u16, entropy: *const Blob, reserved: *const u8, prompt: *const u8, flags: u32, out: *mut Blob) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(mem: *mut u8) -> *mut u8;
    }
    const UI_FORBIDDEN: u32 = 0x1;
    /// Mixed in so another program's DPAPI blob never opens as Vault's.
    const ENTROPY: &[u8] = b"dev.marobotic.vault.stay-logged-in";

    fn run(plain: &[u8], protect: bool) -> Result<Vec<u8>, String> {
        let input = Blob { len: plain.len() as u32, data: plain.as_ptr() as *mut u8 };
        let entropy = Blob { len: ENTROPY.len() as u32, data: ENTROPY.as_ptr() as *mut u8 };
        let mut out = Blob { len: 0, data: std::ptr::null_mut() };
        let ok = unsafe {
            if protect {
                CryptProtectData(&input, std::ptr::null(), &entropy, std::ptr::null(), std::ptr::null(), UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(&input, std::ptr::null_mut(), &entropy, std::ptr::null(), std::ptr::null(), UI_FORBIDDEN, &mut out)
            }
        };
        if ok == 0 || out.data.is_null() {
            return Err(if protect { "Windows couldn't seal the sign-in".into() } else { "Windows couldn't open the saved sign-in".into() });
        }
        let bytes = unsafe { std::slice::from_raw_parts(out.data, out.len as usize) }.to_vec();
        unsafe { LocalFree(out.data) };
        Ok(bytes)
    }

    impl Sealer for Dpapi {
        fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
            run(plain, true)
        }
        fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
            run(sealed, false)
        }
    }
}

/// Linux: the sign-in lives in the desktop's Secret Service (KWallet, GNOME Keyring), sealed by the
/// user's login; stay.bin only marks that it is there.
#[cfg(target_os = "linux")]
pub struct SecretService;

#[cfg(target_os = "linux")]
impl SecretService {
    const ATTRS: [&'static str; 4] = ["service", "dev.marobotic.vault", "key", "stay"];
}

#[cfg(target_os = "linux")]
impl Sealer for SecretService {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        use std::io::Write;
        let hex: String = plain.iter().map(|b| format!("{b:02x}")).collect();
        let mut child = std::process::Command::new("secret-tool")
            .args(["store", "--label=Vault sign-in"]).args(Self::ATTRS)
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().map_err(|e| format!("Stay logged in needs secret-tool (libsecret): {e}"))?;
        child.stdin.take().ok_or("secret-tool has no input")?.write_all(hex.as_bytes()).map_err(|e| e.to_string())?;
        if !child.wait().map_err(|e| e.to_string())?.success() {
            return Err("The desktop keyring refused to keep the sign-in".into());
        }
        Ok(b"secret-service:v1".to_vec())
    }
    fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        if sealed != b"secret-service:v1" {
            return Err("This sign-in was sealed elsewhere".into());
        }
        let out = std::process::Command::new("secret-tool").arg("lookup").args(Self::ATTRS)
            .output().map_err(|e| e.to_string())?;
        let hex = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !out.status.success() || hex.len() % 2 != 0 || hex.is_empty() {
            return Err("The desktop keyring no longer has the sign-in".into());
        }
        (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|e| e.to_string())).collect()
    }
}

#[cfg(target_os = "linux")]
pub fn forget_secret() {
    let _ = std::process::Command::new("secret-tool").arg("clear").args(SecretService::ATTRS).status();
}

/// Linux: start with the desktop session (XDG autostart), in the tray.
#[cfg(target_os = "linux")]
fn autostart_file() -> PathBuf {
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|p| p.is_absolute())
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".config"));
    config.join("autostart").join("dev.marobotic.vault.desktop")
}

#[cfg(target_os = "linux")]
pub fn enable_autostart(exe: &Path) -> Result<(), String> {
    let f = autostart_file();
    fs::create_dir_all(f.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(&f, format!("[Desktop Entry]\nType=Application\nName=Vault\nExec=\"{}\" {HIDDEN_FLAG}\nIcon=dev.marobotic.vault\nX-GNOME-Autostart-enabled=true\n", exe.display()))
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
pub fn disable_autostart() {
    let _ = fs::remove_file(autostart_file());
}

#[cfg(not(windows))]
impl Sealer for Dpapi {
    fn seal(&self, _: &[u8]) -> Result<Vec<u8>, String> {
        Err("Stay logged in is for Windows".into())
    }
    fn open(&self, _: &[u8]) -> Result<Vec<u8>, String> {
        Err("Stay logged in is for Windows".into())
    }
}

/// The sealed secret on disk.
pub struct StayStore<S: Sealer> {
    path: PathBuf,
    sealer: S,
}

impl<S: Sealer> StayStore<S> {
    pub fn new(dir: &Path, sealer: S) -> Self {
        StayStore { path: dir.join("stay.bin"), sealer }
    }
    pub fn present(&self) -> bool {
        self.path.is_file()
    }
    pub fn save(&self, secret: &[u8]) -> Result<(), String> {
        let sealed = self.sealer.seal(secret)?;
        if let Some(dir) = self.path.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = self.path.with_extension("bin.tmp");
        fs::write(&tmp, sealed).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &self.path).map_err(|e| e.to_string())
    }
    /// None when nothing is saved. An unreadable file (another Windows user, a damaged copy) is removed
    /// and reported, so Vault falls back to asking for the password.
    pub fn load(&self) -> Result<Option<Vec<u8>>, String> {
        let sealed = match fs::read(&self.path) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        match self.sealer.open(&sealed) {
            Ok(plain) => Ok(Some(plain)),
            Err(e) => {
                self.clear();
                Err(e)
            }
        }
    }
    pub fn clear(&self) {
        let _ = fs::remove_file(&self.path);
        let _ = fs::remove_file(self.path.with_extension("bin.tmp"));
    }
}

// ------------------------------------------------------------------ start with Windows
pub const RUN_VALUE: &str = "Vault";
/// Passed by the Run entry: Vault starts in the tray, window closed.
pub const HIDDEN_FLAG: &str = "--hidden";

/// The per-user Run key, behind a trait so the on/off logic is testable without touching the registry.
pub trait RunKey {
    fn get(&self, name: &str) -> Option<String>;
    fn set(&self, name: &str, command: &str) -> Result<(), String>;
    fn delete(&self, name: &str) -> Result<(), String>;
}

pub fn run_command(exe: &Path) -> String {
    format!("\"{}\" {HIDDEN_FLAG}", exe.display())
}

pub fn enable_start_with_windows(key: &dyn RunKey, exe: &Path) -> Result<(), String> {
    key.set(RUN_VALUE, &run_command(exe))
}

/// Removes the entry only when it is Vault's (it runs this exe), never another program's of the same name.
pub fn disable_start_with_windows(key: &dyn RunKey, exe: &Path) -> Result<(), String> {
    match key.get(RUN_VALUE) {
        Some(cmd) if cmd.to_ascii_lowercase().contains(&exe.display().to_string().to_ascii_lowercase()) => key.delete(RUN_VALUE),
        _ => Ok(()),
    }
}

pub fn starts_with_windows(key: &dyn RunKey, exe: &Path) -> bool {
    key.get(RUN_VALUE).is_some_and(|c| c == run_command(exe))
}

/// The value out of `reg query` output: "    Vault    REG_SZ    "C:\...\vault.exe" --hidden".
pub fn parse_reg_value(output: &str, name: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let rest = line.trim_start().strip_prefix(name)?;
        let rest = rest.trim_start().strip_prefix("REG_SZ")?;
        Some(rest.trim().to_string())
    })
}

#[cfg(windows)]
pub struct HkcuRun;

#[cfg(windows)]
impl HkcuRun {
    const KEY: &'static str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    fn reg(args: &[&str]) -> Result<std::process::Output, String> {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("reg").args(args).creation_flags(0x0800_0000).output().map_err(|e| e.to_string())
    }
}

#[cfg(windows)]
impl RunKey for HkcuRun {
    fn get(&self, name: &str) -> Option<String> {
        let out = Self::reg(&["query", Self::KEY, "/v", name]).ok()?;
        parse_reg_value(&String::from_utf8_lossy(&out.stdout), name)
    }
    fn set(&self, name: &str, command: &str) -> Result<(), String> {
        let out = Self::reg(&["add", Self::KEY, "/v", name, "/t", "REG_SZ", "/d", command, "/f"])?;
        if out.status.success() { Ok(()) } else { Err("Windows wouldn't register Vault to start with it".into()) }
    }
    fn delete(&self, name: &str) -> Result<(), String> {
        Self::reg(&["delete", Self::KEY, "/v", name, "/f"]).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    /// Reverses the bytes: enough to show the file is not the plain secret.
    struct Fake;
    impl Sealer for Fake {
        fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
            Ok(plain.iter().rev().copied().collect())
        }
        fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
            if sealed.is_empty() {
                return Err("empty".into());
            }
            Ok(sealed.iter().rev().copied().collect())
        }
    }

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("vault-stay-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn store_round_trip_and_clear() {
        let dir = temp("rt");
        let s = StayStore::new(&dir, Fake);
        assert!(!s.present());
        assert_eq!(s.load().unwrap(), None);
        s.save(b"{\"email\":\"a@b.c\",\"password\":\"hunter22\"}").unwrap();
        assert!(s.present());
        assert!(!String::from_utf8_lossy(&fs::read(dir.join("stay.bin")).unwrap()).contains("hunter22"));
        assert_eq!(s.load().unwrap().unwrap(), b"{\"email\":\"a@b.c\",\"password\":\"hunter22\"}");
        s.clear();
        assert!(!s.present());
        assert_eq!(s.load().unwrap(), None);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unreadable_file_is_removed() {
        let dir = temp("bad");
        fs::write(dir.join("stay.bin"), b"").unwrap();
        let s = StayStore::new(&dir, Fake);
        assert!(s.load().is_err());
        assert!(!s.present());
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_round_trip() {
        let dir = temp("dpapi");
        let s = StayStore::new(&dir, Dpapi);
        let secret = br#"{"email":"test@example.invalid","password":"not-a-real-password"}"#;
        s.save(secret).unwrap();
        let on_disk = fs::read(dir.join("stay.bin")).unwrap();
        assert!(!on_disk.windows(12).any(|w| w == b"not-a-real-p"), "plain text reached the disk");
        assert_eq!(s.load().unwrap().unwrap(), secret);
        // A damaged blob is refused, not returned as garbage.
        let mut bad = on_disk.clone();
        let last = bad.len() - 1;
        bad[last] ^= 0xff;
        fs::write(dir.join("stay.bin"), bad).unwrap();
        assert!(s.load().is_err());
        assert!(!s.present());
        let _ = fs::remove_dir_all(dir);
    }

    #[derive(Default)]
    struct FakeRun(RefCell<HashMap<String, String>>);
    impl RunKey for FakeRun {
        fn get(&self, n: &str) -> Option<String> {
            self.0.borrow().get(n).cloned()
        }
        fn set(&self, n: &str, c: &str) -> Result<(), String> {
            self.0.borrow_mut().insert(n.into(), c.into());
            Ok(())
        }
        fn delete(&self, n: &str) -> Result<(), String> {
            self.0.borrow_mut().remove(n);
            Ok(())
        }
    }

    #[test]
    fn run_key_toggle() {
        let exe = Path::new(r"C:\Users\x\AppData\Local\Vault\vault.exe");
        let k = FakeRun::default();
        assert!(!starts_with_windows(&k, exe));
        enable_start_with_windows(&k, exe).unwrap();
        assert_eq!(k.get("Vault").unwrap(), r#""C:\Users\x\AppData\Local\Vault\vault.exe" --hidden"#);
        assert!(starts_with_windows(&k, exe));
        disable_start_with_windows(&k, exe).unwrap();
        assert!(k.get("Vault").is_none());
    }

    #[test]
    fn run_key_leaves_other_programs_alone() {
        let k = FakeRun::default();
        k.set("Vault", r#""D:\other\vault.exe" --go"#).unwrap();
        disable_start_with_windows(&k, Path::new(r"C:\Vault\vault.exe")).unwrap();
        assert!(k.get("Vault").is_some());
        disable_start_with_windows(&FakeRun::default(), Path::new("x")).unwrap(); // nothing there: fine
    }

    #[test]
    fn reg_query_output_parses() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    Vault    REG_SZ    \"C:\\V\\vault.exe\" --hidden\r\n\r\n";
        assert_eq!(parse_reg_value(out, "Vault").unwrap(), "\"C:\\V\\vault.exe\" --hidden");
        assert_eq!(parse_reg_value("ERROR: not found", "Vault"), None);
    }
}
