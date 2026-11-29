// What Letterbox needs from the device. Inside the Windows app (Tauri) it talks to
// marobotic.dev/letterbox with a saved session; in a browser it uses relative URLs and cookies.
type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
const T = (globalThis as { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__;
const tauri = T?.core?.invoke;

export const inApp = Boolean(tauri);

let sessionToken = "";

export function serverBase(): string {
  if (!inApp) return "";
  const custom = localStorage.getItem("letterbox.server");
  return (custom || "https://marobotic.dev/letterbox").replace(/\/+$/, "") + "/";
}

export function apiUrl(path: string): string {
  return serverBase() + path.replace(/^\/+/, "");
}

export function getSession(): string {
  return sessionToken;
}

export async function initSession(): Promise<string> {
  if (!tauri) return "";
  try {
    sessionToken = (await tauri<string | null>("load_session")) || "";
  } catch {
    sessionToken = "";
  }
  const bridge = android();
  if (bridge && sessionToken) {
    // So the background check works without signing in again after an update.
    try { bridge.saveSession(sessionToken, serverBase()); } catch { /* ignore */ }
  }
  return sessionToken;
}

export async function setSession(token: string): Promise<void> {
  sessionToken = token;
  const bridge = android();
  if (bridge) {
    // The background check (MailWorker) reads the session from here while the app is closed.
    try { bridge.saveSession(token, serverBase()); } catch { /* ignore */ }
  }
  if (!tauri) return;
  try {
    await tauri<void>("save_session", { session: token });
  } catch { /* ignore */ }
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** In the Windows app, save an attachment to the user's Downloads folder and return its filename. */
export async function saveAttachment(url: string, name: string): Promise<string> {
  const headers = new Headers();
  if (sessionToken) headers.set("authorization", `Bearer ${sessionToken}`);
  const r = await fetch(url, { headers, credentials: inApp ? "omit" : "same-origin" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (!tauri) return name;
  return tauri<string>("save_attachment", { name, dataB64: bytesToBase64(bytes) });
}

/** Open an http/https link in the user's default browser. */
export async function openUrl(url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) return;
  // Android has no xdg-open for the Rust command to call: the activity opens it instead.
  const bridge = android();
  if (bridge?.openUrl) {
    try { if (bridge.openUrl(url)) return; } catch { /* fall through */ }
  }
  if (tauri) {
    try {
      await tauri<void>("open_url", { url });
      return;
    } catch { /* fall through */ }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/** Android's side of things, from MainActivity.kt; undefined on every other platform. */
type AndroidBridge = {
  notify: (title: string, body: string, mail: string | null) => void;
  requestNotifications: () => void;
  takeMail: () => string;
  saveSession: (token: string, server: string) => void;
  openUrl?: (url: string) => boolean;
  // The native notification service's settings (JSON strings, synchronous). Missing on an older app build.
  getSettings?: () => string;
  setSettings?: (json: string) => void;
  status?: () => string;
  openNotificationSettings?: () => void;
  testNotification?: () => void;
  setAccounts?: (json: string) => void;
};
const android = (): AndroidBridge | undefined =>
  (globalThis as { LetterboxAndroid?: AndroidBridge }).LetterboxAndroid;

export const onAndroid = (): boolean => Boolean(android());

/** What the Android app does with new mail; the page shows it in Settings and sends the whole object back. */
export type AndroidSettings = {
  notify: boolean; sound: boolean; vibrate: boolean;
  content: "full" | "sender" | "hidden";
  quietOn: boolean; quietFrom: string; quietTo: string;
  muted: string[];                       // mailbox ids that don't notify
};
export type AndroidStatus = {
  push: boolean;                         // the server has this phone's push token
  notificationsAllowed: boolean;
  lastCheck: number;                     // epoch ms, 0 = never
  lastError: string;
};
const NO_SETTINGS: AndroidSettings = {
  notify: true, sound: true, vibrate: true, content: "full",
  quietOn: false, quietFrom: "22:00", quietTo: "07:00", muted: [],
};
function fromBridge<T>(read: ((b: AndroidBridge) => string | undefined) | undefined): Partial<T> | null {
  const bridge = android();
  if (!bridge || !read) return null;
  try {
    const raw = read(bridge);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function toBridge(call: (b: AndroidBridge) => void) {
  const bridge = android();
  if (!bridge) return;
  try { call(bridge); } catch { /* an older app build without it */ }
}

export function getNotifySettings(): AndroidSettings | null {
  const got = fromBridge<AndroidSettings>((b) => b.getSettings?.());
  return got ? { ...NO_SETTINGS, ...got, muted: Array.isArray(got.muted) ? got.muted : [] } : null;
}
export const setNotifySettings = (s: AndroidSettings) => toBridge((b) => b.setSettings?.(JSON.stringify(s)));
export const getNotifyStatus = () => fromBridge<AndroidStatus>((b) => b.status?.()) as AndroidStatus | null;
export const openNotificationSettings = () => toBridge((b) => b.openNotificationSettings?.());
export const testNotification = () => toBridge((b) => b.testNotification?.());
/** The mailboxes, so the service can name them and let each one be muted. */
export const setAccounts = (accounts: { id: string; email: string }[]) => toBridge((b) => b.setAccounts?.(JSON.stringify(accounts)));

/** Ask for notification permission once the user is signed in (Windows shows toasts without asking). */
export function requestNotifications(): void {
  const bridge = android();
  if (bridge) {
    try { bridge.requestNotifications(); } catch { /* ignore */ }
    return;
  }
  if (tauri) return;
  if (typeof Notification !== "undefined" && Notification.permission === "default") {
    void Notification.requestPermission().catch(() => {});
  }
}

/** The mail a notification is about, so clicking the notification opens it. */
export type NotifyMail = { account: string; folderId: string; id: string; from?: string; subject?: string };

/** Show a device notification for newly arrived mail. */
export async function notify(title: string, body: string, mail?: NotifyMail): Promise<void> {
  const bridge = android();
  if (bridge) {
    try { bridge.notify(title, body, mail ? JSON.stringify(mail) : null); } catch { /* ignore */ }
    return;
  }
  if (tauri) {
    try {
      await tauri<void>("notify", { title, body, mail });
    } catch { /* ignore */ }
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    try {
      const n = new Notification(title, { body, tag: `letterbox-${Date.now()}` });
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* ignore */ }
  }
}

