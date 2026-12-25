// What Vault needs from the device. Inside the app (Tauri) it goes through the native side; in a browser
// (web Vault at vault.marobotic.dev, or a local preview) it uses the browser's storage, and XIVLauncher
// can't be reached.
type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type Listen = (event: string, cb: (e: { payload: unknown }) => void) => Promise<() => void>;
const T = (globalThis as { __TAURI__?: { core?: { invoke?: Invoke }; event?: { listen?: Listen }; app?: { getVersion?: () => Promise<string> } } }).__TAURI__;
const tauri = T?.core?.invoke;

export const inApp = Boolean(tauri);
export const isAndroid = /Android/i.test(navigator.userAgent);
export const isIos = /iPhone|iPad/i.test(navigator.userAgent);
export const isMobile = isAndroid || isIos;
/** The iPhone app: Vault's AutoFill extension fills passwords there (apps/vault/ios). */
const iosFill = Boolean(tauri) && isIos;
/** The Windows app: the screen can be scanned, the browser extension can connect. */
export const isDesktopApp = inApp && !isMobile;
/** The Linux app: no screen picker, extension setup or filling other apps there yet. */
export const isLinuxApp = isDesktopApp && /Linux/i.test(navigator.userAgent);
/** Linux: empties the clipboard if it still holds `text`. WebKitGTK lets a page touch it only during a click. */
export const clearClipboard = (text: string): Promise<void> => tauri!<void>("clipboard_clear_if", { text });
/** iPhone: on the clipboard for `ms`, then iOS clears it by itself (reading the clipboard to clear it asks "Allow Paste"). */
export const copyFor = (text: string, ms: number): Promise<void> => tauri!<void>("clipboard_copy_for", { text, seconds: ms / 1000 });
/** Web Vault: the real site (https), not the app and not a local preview. */
export const isWeb = !inApp && location.protocol === "https:";

// Web Vault keeps its sealed copy in localStorage when this browser is remembered (the mailed code's
// "Remember this browser"), else only in this tab (sessionStorage), so a borrowed browser keeps nothing.
const WEB_FILE = "vault.file";
export const webRemembered = () => { try { return localStorage.getItem("vault.remember") === "1"; } catch { return false; } };
export function setWebRemembered(on: boolean) {
  try {
    if (on) localStorage.setItem("vault.remember", "1");
    else { localStorage.removeItem("vault.remember"); localStorage.removeItem(WEB_FILE); }
  } catch { /* storage off */ }
}
const webStore = () => (webRemembered() ? localStorage : sessionStorage);

/** The app's packaged version, supplied by Tauri at runtime. */
export async function appVersion(): Promise<string> {
  if (T?.app?.getVersion) return T.app.getVersion();
  if (tauri) return tauri<string>("app_version");
  return "";
}

/** The sealed vault file (JSON text), or null before the first setup. */
export async function loadVault(): Promise<string | null> {
  if (tauri) return (await tauri<string | null>("load_vault")) ?? null;
  if (isWeb) return webStore().getItem(WEB_FILE) ?? sessionStorage.getItem(WEB_FILE);
  return localStorage.getItem("vault.dev.file");
}

/** Written whole after every change. It is already sealed: nothing readable reaches the disk. */
export async function saveVault(json: string): Promise<void> {
  if (tauri) return tauri<void>("save_vault", { json });
  if (isWeb) { webStore().setItem(WEB_FILE, json); return; }
  localStorage.setItem("vault.dev.file", json);
}

/** Deletes the vault on this device (one without an account, whose password and recovery kit are both lost). */
export async function removeVault(): Promise<void> {
  if (tauri) return tauri<void>("remove_vault");
  if (isWeb) { webStore().removeItem(WEB_FILE); return; }
  localStorage.removeItem("vault.dev.file");
}

/** One attempt at XIVLauncher's OTP endpoint. */
export async function xlSend(code: string, host: string): Promise<boolean> {
  if (tauri) return tauri<boolean>("xl_send", { code, host });
  return false;
}

/** Where the vault file lives, to show in settings. */
export async function vaultPath(): Promise<string> {
  if (tauri) return tauri<string>("vault_path");
  if (isWeb) return webRemembered() ? "this browser (remembered; sealed, it opens only with your password)" : "this tab only (gone when it closes)";
  return "this browser's storage (local preview)";
}

/** Windows: Vault steps aside and you drag a box around the QR code on screen; the text of the code(s)
 *  in it comes back, or null when you cancel (Esc). */
export async function scanScreen(): Promise<string[] | null> {
  if (!isDesktopApp) return [];
  return tauri!<string[] | null>("scan_screen");
}

/** Windows: open otpauth:// links (an "add to authenticator" link on a web page) with Vault. */
export async function setLinkHandler(on: boolean): Promise<void> {
  if (isDesktopApp) await tauri!<void>("set_link_handler", { on });
}

/** Something from the native side: "link" is an otpauth:// link Vault was opened with. */
export function on(event: string, cb: (payload: unknown) => void) {
  void T?.event?.listen?.(event, (e) => cb(e.payload));
}

/** The otpauth:// link Vault was started with, once. */
export async function takeLaunchLink(): Promise<string | null> {
  if (android) return android.takeLink() || null;
  if (isDesktopApp) return tauri!<string | null>("take_launch_link");
  return null;
}

/** Windows: the browsers' own password managers (and address/card autofill) off or back on. Asks
 *  for administrator approval once (browser policies are machine-wide). */
export async function setBrowserLockdown(on: boolean): Promise<string[]> {
  if (!isDesktopApp) return [];
  return tauri!<string[]>("set_browser_lockdown", { on });
}
/** Each installed browser, and whether its own password manager is off. */
export async function browserLockdownState(): Promise<[string, boolean][]> {
  if (!isDesktopApp) return [];
  return tauri!<[string, boolean][]>("browser_lockdown_state");
}

export type ExtensionBrowser = { id: string; name: string; folder: string; installed: boolean };
export const extensionBrowsers = (): Promise<ExtensionBrowser[]> => isDesktopApp ? tauri!<ExtensionBrowser[]>("extension_browsers") : Promise.resolve([]);
export const openExtensions = (id: string): Promise<void> => tauri!<void>("open_extensions", { id });
export const openExtensionFolder = (): Promise<void> => tauri!<void>("open_extension_folder");

/** Bring the window to the front (an otpauth link). */
export async function showWindow(): Promise<void> {
  if (isDesktopApp) await tauri!<void>("show_window");
}

// ------------------------------------------------------------------ Windows: filling other apps
// The Rust side watches the app in front, finds its sign-in fields and shows Vault's list next to
// them. It gets the same list Android gets, and only while the vault is open (memory only).
export async function setDesktopFill(index: unknown | null): Promise<void> {
  if (!isDesktopApp || isLinuxApp) return;
  await tauri!<void>("set_desktop_fill", { json: index ? JSON.stringify(index) : null });
}

// ------------------------------------------------------------------ Android: autofill and links
// MainActivity adds `VaultAndroid` to the page: the autofill service reads what Vault hands it here,
// and only while Vault is unlocked (it lives in memory, never on disk).
type AndroidBridge = {
  setAutofill(json: string): void;
  clearAutofill(): void;
  takeSaves(): string;
  takePasskeys(): string;
  takeLink(): string;
  takeUses(): string;                // JSON [loginId, ...]: logins picked in Android autofill since last asked
  autofillState(): string;           // "on" | "off" | "unsupported"
  autofillProvider(): string;        // the app filling passwords now ("Vault", "Proton Pass", "")
  passkeyProviderIsVault(): boolean;
  keptReady(): boolean;
  keepReady(): void;
  openAutofillSettings(): void;
  overlayOn(): boolean;              // Vault's own list in apps like Discord (an accessibility service)
  openOverlaySettings(): void;
  browsers(): string;                // JSON [{ name, pkg, how }] of installed browsers that need a setting of their own
  openApp(pkg: string): void;
  unlockState(): string;             // "unavailable" | "ready" | "saved"
  unlockClear(): void;
  unlockSave(id: number, email: string, password: string): void;
  unlockOpen(id: number): void;
  bootSave(json: string): boolean;   // seal the open vault until the phone restarts (BootSession.kt)
  bootOpen(): string;                // that JSON, or "" (none, an earlier boot, or the phone is locked)
  bootClear(): void;
};
const android = (globalThis as { VaultAndroid?: AndroidBridge }).VaultAndroid;
export const hasAutofill = Boolean(android) || iosFill;
// iPhone: whether Vault is on under Settings > General > AutoFill & Passwords. iOS answers asynchronously,
// so the rows read this copy and refreshAutofillState() asks again (on start, focus and the setup screen).
let iosFillState = "off";
export async function refreshAutofillState(): Promise<void> {
  if (iosFill) iosFillState = await tauri!<string>("ios_autofill_state").catch(() => "off");
}

export function setAutofill(index: unknown | null, session: string | null = null) {
  // iPhone: the extension keeps its own copy behind Face ID, so locking Vault leaves it (like Android's sealed copy).
  // The session goes along for "Code from your email" (Letterbox, VaultShared.swift VaultMail).
  if (iosFill) { if (index) void tauri!("ios_autofill_set", { json: JSON.stringify({ ...(index as object), mailSession: session ?? "" }) }).catch(() => { /* no passcode: nothing kept */ }); return; }
  if (!android) return;
  if (index) android.setAutofill(JSON.stringify(index)); else android.clearAutofill();
}
export type SaveRequest = { url: string; app: string; username: string; password: string };
export function takeSaves(): SaveRequest[] {
  if (!android) return [];
  try { return JSON.parse(android.takeSaves() || "[]") as SaveRequest[]; } catch { return []; }
}
/** Passkeys Android's credential manager made in Vault (items ready for the vault). */
export function takePasskeys(): Record<string, unknown>[] {
  if (!android) return [];
  try { return JSON.parse(android.takePasskeys() || "[]") as Record<string, unknown>[]; } catch { return []; }
}
/** iPhone: passkeys the AutoFill extension made for sites (VaultShared.swift "pending"), taken once. */
export async function takeIosPasskeys(): Promise<Record<string, unknown>[]> {
  if (!iosFill) return [];
  try { return JSON.parse((await tauri!<string>("ios_autofill_take")) || "[]") as Record<string, unknown>[]; } catch { return []; }
}
/** Logins picked in Android autofill (one id per pick), for the usage counts (src/usage.ts). */
export function takeUses(): string[] {
  if (!android) return [];
  try { return JSON.parse(android.takeUses() || "[]") as string[]; } catch { return []; }
}
export const autofillState = () => (android ? android.autofillState() : iosFill ? iosFillState : "unsupported");
/** Android may pause Vault in the background (Samsung freezes it): autofill then answers late or not at all. */
export const keptReady = () => { try { return android ? android.keptReady() : true; } catch { return true; } };
export const keepReady = () => android?.keepReady();
export const autofillProvider = () => (android ? android.autofillProvider() : iosFill && iosFillState === "on" ? "Vault" : "");
export const passkeysOnVault = () => (android ? android.passkeyProviderIsVault() : false);
/** iPhone 18+: iOS asks "Turn on AutoFill from Vault?" right here; iOS 17 opens the AutoFill settings. */
export const openAutofillSettings = () => (iosFill ? void tauri!("ios_autofill_settings").catch(() => {}) : android?.openAutofillSettings());
export const overlayOn = () => { try { return android ? android.overlayOn() : true; } catch { return true; } };
export const openOverlaySettings = () => android?.openOverlaySettings();
export type Browser = { name: string; pkg: string; how: string };
export const browsers = (): Browser[] => { try { return android ? (JSON.parse(android.browsers() || "[]") as Browser[]) : []; } catch { return []; } };
export const openApp = (pkg: string) => android?.openApp(pkg);

// ------------------------------------------------------------------ Android: unlock with fingerprint / screen lock
// The account password, sealed by the phone's keystore behind a fingerprint, face or the phone's PIN.
let asked = 0;
function nativeAnswer<T>(start: (id: number) => void): Promise<T> {
  const id = ++asked;
  return new Promise((done) => {
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail as T & { id: number };
      if (d.id !== id) return;
      removeEventListener("vault-native", on);
      done(d);
    };
    addEventListener("vault-native", on);
    start(id);
  });
}
// iPhone: the same, behind Face ID in the Keychain (quick_unlock.rs). Whether it's on is remembered
// here so the sign-in screen knows straight away; the Keychain item is what really unlocks.
const ios = tauri && isIos;
const IOS_ON = "vault.quickUnlock";
let iosPresence: Promise<boolean> | undefined;
const iosOn = (on?: boolean) => {
  try {
    if (on === true) localStorage.setItem(IOS_ON, "1");
    else if (on === false) localStorage.removeItem(IOS_ON);
    return localStorage.getItem(IOS_ON) === "1";
  } catch { return false; }
};
export const quickUnlock = {
  /** What the phone unlocks with, for buttons and settings. */
  label: ios ? "Face ID" : "fingerprint or screen lock",
  /** "unavailable" (no fingerprint/screen lock, or not a phone), "ready", or "saved". */
  state: (): string => (android ? android.unlockState() : ios ? (iosOn() ? "saved" : "ready") : "unavailable"),
  /** Refresh the iPhone's cached state from Keychain metadata, without prompting for Face ID. */
  present: (): Promise<boolean> => {
    if (!ios) return Promise.resolve(false);
    return iosPresence ??= tauri!<boolean>("unlock_present").then(
      (present) => (iosOn(present), present),
      () => (iosOn(false), false),
    );
  },
  clear: () => {
    if (android) return android.unlockClear();
    if (ios) { iosOn(false); void tauri("unlock_clear"); }
  },
  save: (email: string, password: string): Promise<{ ok: boolean; error: string }> => {
    if (android) return nativeAnswer((id) => android!.unlockSave(id, email, password));
    return tauri!<void>("unlock_save", { email, password }).then(
      () => (iosOn(true), { ok: true, error: "" }),
      (e) => ({ ok: false, error: String(e) }),
    );
  },
  open: (): Promise<{ email?: string; password?: string; error?: string }> => {
    if (android) return nativeAnswer((id) => android!.unlockOpen(id));
    return tauri!<{ email: string; password: string }>("unlock_open").catch((e) => {
      const error = String(e);
      if (error !== "gone") return { error };
      iosOn(false);
      return { error: "Face ID unlock was turned off on this iPhone. Sign in with your password to turn it on again." };
    });
  },
};

// ------------------------------------------------------------------ stay logged in (the Windows app)
// The sign-in is sealed by Windows (DPAPI) in the native side (stay.rs); Vault then starts with Windows
// and unlocks by itself. Whether it is on is asked of the native side, never remembered here.
export const stay = {
  available: isDesktopApp,
  present: (): Promise<boolean> => (isDesktopApp ? tauri!<boolean>("stay_present").catch(() => false) : Promise.resolve(false)),
  save: (email: string, password: string): Promise<{ ok: boolean; error: string }> =>
    tauri!<void>("stay_save", { email, password }).then(() => ({ ok: true, error: "" }), (e) => ({ ok: false, error: String(e) })),
  open: (): Promise<{ email: string; password: string } | null> =>
    tauri!<{ email: string; password: string } | null>("stay_open").catch(() => null),
  clear: (): Promise<void> => (isDesktopApp ? tauri!<void>("stay_clear").catch(() => {}) : Promise.resolve()),
};

// ------------------------------------------------------------------ Android: stay unlocked until the phone restarts
// The open vault (key, session) is sealed by the phone's keystore with the boot count (BootSession.kt),
// so Android ending Vault in the background doesn't sign it out; a restart, Lock now or signing out does.
export type BootOpen = { email: string; key: string; session: string | null; rev: number };
export const bootSession = {
  available: Boolean(android),
  save: (open: BootOpen) => { try { android?.bootSave(JSON.stringify(open)); } catch { /* an older APK */ } },
  open: (): BootOpen | null => { try { const t = android?.bootOpen(); return t ? (JSON.parse(t) as BootOpen) : null; } catch { return null; } },
  clear: () => { try { android?.bootClear(); } catch { /* an older APK */ } },
};

/** While Vault is unlocked on the PC, the browser extension may open the vault with the same key (stays
 *  in the app's memory; see bridge.rs). Locking or signing out takes it back. */
export const bridge = {
  set: (email: string, key: string, session: string | null) => { if (isDesktopApp) void tauri!("bridge_set", { email, key, session }).catch(() => {}); },
  clear: () => { if (isDesktopApp) void tauri!("bridge_clear").catch(() => {}); },
};
