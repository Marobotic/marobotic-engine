#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;

#[cfg(windows)]
fn wait_for_vault_popup(args: &[String]) -> i32 {
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{LPARAM, RECT};
    use windows::Win32::UI::WindowsAndMessaging::EnumWindows;

    let Some(target_exe) = args.get(2).map(|s| s.to_ascii_lowercase()) else {
        return 2;
    };
    let output = args.get(3);
    let timeout = args
        .get(4)
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(20);
    let deadline = Instant::now() + Duration::from_secs(timeout);
    struct Probe {
        target_exe: String,
        found: Vec<(isize, RECT)>,
    }
    loop {
        let mut probe = Probe {
            target_exe: target_exe.clone(),
            found: Vec::new(),
        };
        unsafe extern "system" fn each(
            hwnd: windows::Win32::Foundation::HWND,
            data: windows::Win32::Foundation::LPARAM,
        ) -> windows::core::BOOL {
            use windows::core::{BOOL, PWSTR};
            use windows::Win32::Foundation::CloseHandle;
            use windows::Win32::System::Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
                PROCESS_QUERY_LIMITED_INFORMATION,
            };
            use windows::Win32::UI::WindowsAndMessaging::{
                GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
            };

            if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
                return BOOL(1);
            }
            let mut title = [0u16; 256];
            let count = unsafe { GetWindowTextW(hwnd, &mut title) }.max(0) as usize;
            if String::from_utf16_lossy(&title[..count]) != "Vault" {
                return BOOL(1);
            }
            let mut pid = 0u32;
            unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
            let Ok(process) =
                (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
            else {
                return BOOL(1);
            };
            let mut path = [0u16; 1024];
            let mut len = path.len() as u32;
            let result = unsafe {
                QueryFullProcessImageNameW(
                    process,
                    PROCESS_NAME_FORMAT(0),
                    PWSTR(path.as_mut_ptr()),
                    &mut len,
                )
            };
            let _ = unsafe { CloseHandle(process) };
            if result.is_err()
                || !String::from_utf16_lossy(&path[..len as usize])
                    .eq_ignore_ascii_case(&unsafe { &*(data.0 as *const Probe) }.target_exe)
            {
                return BOOL(1);
            }
            let mut rect = RECT::default();
            if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok()
                && (rect.right - rect.left) <= 420
                && (rect.bottom - rect.top) >= 100
            {
                let probe = unsafe { &mut *(data.0 as *mut Probe) };
                probe.found.push((hwnd.0 as isize, rect));
            }
            BOOL(1)
        }

        unsafe {
            let _ = EnumWindows(Some(each), LPARAM(&mut probe as *mut _ as isize));
        }
        if let Some((hwnd, rect)) = probe.found.first() {
            let result = format!(
                "hwnd={hwnd:#x} rect={},{},{},{}",
                rect.left, rect.top, rect.right, rect.bottom
            );
            if let Some(path) = output {
                if let Err(e) = std::fs::write(path, &result) {
                    eprintln!("couldn't write popup state: {e}");
                    return 3;
                }
            }
            println!("VAULT_POPUP_VISIBLE {result}");
            return 0;
        }
        if Instant::now() >= deadline {
            eprintln!("Vault appfill popup wasn't visible within {timeout}s");
            return 1;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(windows)]
fn quit_test_window(args: &[String], post_quit: bool) -> i32 {
    use std::time::Duration;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, LPARAM, WPARAM};
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject, PROCESS_NAME_FORMAT,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, GetWindowThreadProcessId, PostMessageW, PostThreadMessageW, WM_CLOSE, WM_QUIT,
    };

    let (Some(path), Some(title)) = (args.get(2), args.get(3)) else {
        return 2;
    };
    let mut title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    let hwnd = match unsafe { FindWindowW(None, PCWSTR(title_wide.as_mut_ptr())) } {
        Ok(hwnd) if !hwnd.is_invalid() => hwnd,
        _ => return 3,
    };
    let mut pid = 0u32;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
    else {
        return 4;
    };
    let mut path_wide = [0u16; 32768];
    let mut len = path_wide.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_FORMAT(0),
            PWSTR(path_wide.as_mut_ptr()),
            &mut len,
        )
    }
    .is_ok();
    let matches =
        ok && String::from_utf16_lossy(&path_wide[..len as usize]).eq_ignore_ascii_case(path);
    let _ = unsafe { CloseHandle(process) };
    if !matches || thread == 0 {
        return 5;
    }

    if post_quit {
        let _ = unsafe { PostThreadMessageW(thread, WM_QUIT, WPARAM(0), LPARAM(0)) };
    } else {
        let _ = unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) };
    }
    let Ok(process) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }) else {
        return 6;
    };
    let exited =
        unsafe { WaitForSingleObject(process, Duration::from_secs(12).as_millis() as u32) }.0 == 0;
    let _ = unsafe { CloseHandle(process) };
    if exited {
        0
    } else {
        7
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--wait-vault-popup") {
        #[cfg(windows)]
        std::process::exit(wait_for_vault_popup(&args));
        #[cfg(not(windows))]
        std::process::exit(2);
    }
    if let Some(mode) = args.get(1).map(String::as_str) {
        match mode {
            "--quit-vault" => {
                #[cfg(windows)]
                std::process::exit(quit_test_window(&args, true));
            }
            "--quit-fixture" => {
                #[cfg(windows)]
                std::process::exit(quit_test_window(&args, false));
            }
            _ => {}
        }
    }
    tauri::Builder::default()
        .setup(|app| {
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
                use windows::Win32::UI::WindowsAndMessaging::{
                    BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId,
                    SetForegroundWindow,
                };
                if let Ok(hwnd) = window.hwnd() {
                    unsafe {
                        let foreground = GetForegroundWindow();
                        let foreground_thread = if foreground.is_invalid() {
                            0
                        } else {
                            GetWindowThreadProcessId(foreground, None)
                        };
                        let our_thread = GetCurrentThreadId();
                        let attached = foreground_thread != 0 && foreground_thread != our_thread;
                        if attached {
                            let _ = AttachThreadInput(foreground_thread, our_thread, true);
                        }
                        let _ = SetForegroundWindow(hwnd);
                        let _ = BringWindowToTop(hwnd);
                        if attached {
                            let _ = AttachThreadInput(foreground_thread, our_thread, false);
                        }
                    }
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Discord sign-in fixture failed to start");
}
