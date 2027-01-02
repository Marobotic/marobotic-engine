// Vault-Files' native side: only what a web page can't do. Android's is MainActivity.kt; here is the iPhone's: half of
// the PIN's key and the Face ID copy of the file key, both in the Keychain of this device alone.
#[cfg(target_os = "ios")]
#[path = "../../../../packages/ui/ios/app_shell.rs"]
#[allow(dead_code)]
mod app_shell;
#[cfg(target_os = "ios")]
mod keychain;
#[cfg(any(target_os = "ios", test))]
mod pin;
mod media;
#[cfg(target_os = "ios")]
mod upload;

#[cfg(target_os = "ios")]
mod commands {
    use crate::{keychain, pin};
    const PIN: &str = "dev.marobotic.vaultfiles.pin";
    const BIO: &str = "dev.marobotic.vaultfiles.face";

    #[tauri::command]
    pub fn pin_set(verifier: String, share: String) -> Result<(), String> {
        keychain::save(PIN, pin::new(&verifier, &share).as_bytes(), false)
    }
    /// { share } | { left }. The try is written down before the answer is given.
    #[tauri::command]
    pub fn pin_open(verifier: String) -> Result<String, String> {
        let Ok(kept) = keychain::open(PIN) else { return Ok(r#"{"left":0}"#.into()) };
        let (keep, answer) = pin::open(&kept, &verifier);
        match keep {
            Some(k) => keychain::save(PIN, k.as_bytes(), false)?,
            None => keychain::clear(PIN),
        }
        Ok(answer)
    }
    #[tauri::command]
    pub fn pin_clear() {
        keychain::clear(PIN);
    }
    #[tauri::command]
    pub async fn bio_save(secret: String) -> Result<(), String> {
        tauri::async_runtime::spawn_blocking(move || keychain::save(BIO, secret.as_bytes(), true)).await.map_err(|e| e.to_string())?
    }
    /// Waits for Face ID, so never on the main thread.
    #[tauri::command]
    pub async fn bio_open() -> Result<String, String> {
        tauri::async_runtime::spawn_blocking(|| keychain::open_face(BIO, "Open Vault-Files")).await.map_err(|e| e.to_string())?
    }
    #[tauri::command]
    pub fn bio_clear() {
        keychain::clear(BIO);
    }
    /// A photo or a video has the whole screen: the clock goes too.
    #[tauri::command]
    pub fn bare(on: bool) {
        extern "C" {
            fn vf_bare(on: bool);
        }
        unsafe { vf_bare(on) };
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "ios")]
    let builder = builder
        .setup(|app| {
            use tauri::Manager;
            upload::resume(app.handle());
            if let Some(w) = app.get_webview_window("main") {
                extern "C" {
                    fn vf_cover(webview: *mut std::ffi::c_void);
                }
                w.with_webview(|v| {
                    app_shell::install(v.inner());
                    unsafe { vf_cover(v.inner()) };
                })?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![commands::pin_set, commands::pin_open, commands::pin_clear, commands::bio_save, commands::bio_open, commands::bio_clear, commands::bare,
            media::media_open, media::media_close, media::media_piece,
            upload::upload_write, upload::upload_finish, upload::upload_config, upload::upload_remove, upload::upload_hold, upload::upload_mobile, upload::upload_results]);
    #[cfg(not(target_os = "ios"))]
    let builder = builder.invoke_handler(tauri::generate_handler![media::media_open, media::media_close, media::media_piece]);
    let app = builder.build(tauri::generate_context!()).expect("error while starting Vault-Files");
    app.run(|_app, _event| {
        // Swiped away, the app would end here and take the upload with it (SealedUploads.kt). It stays, and makes its window
        // again when it is opened the next time.
        #[cfg(target_os = "android")]
        match _event {
            tauri::RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
            tauri::RunEvent::ActivityRequested { activity_id, .. } => {
                let window = &_app.config().app.windows[0];
                let made = tauri::WebviewWindowBuilder::from_config(_app, window).and_then(|w| w.activity_id(activity_id).build());
                if let Err(e) = made { eprintln!("Vault-Files: no window: {e}"); _app.exit(1); }   // opened once more, it starts afresh
            }
            _ => {}
        }
    });
}
