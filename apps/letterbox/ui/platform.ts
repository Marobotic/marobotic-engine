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

/** Proton's own mail site: a window of its own in the Linux app, elsewhere a browser tab. */
export async function openProton(): Promise<void> {
  if (tauri) {
    try { return await tauri<void>("open_proton"); } catch { /* only the Linux app has it */ }
  }
  await openUrl("https://mail.proton.me/");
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
  (globalThis as { LetterboxAndroid?: AndroidBridge }).LetterboxAndroid ?? iosBridge();

/** The phone apps (Android, iPhone): there the server pushes new mail and the phone shows it, so the page doesn't. */
export const onAndroid = (): boolean => Boolean(android());
export const onIos = (): boolean => Boolean(iosBridge());

// ---------- iPhone ----------
// Apple shows the alerts itself (the server sends one per new mail, push.ts), so the phone's settings live on the
// server with its push token. Swift (ios/LetterboxPush.swift) gets the token and hands back the mail a tapped
// alert was about; the commands are in src-tauri/src/lib.rs (ios_push_*).
const isIos = Boolean(tauri) && /iPhone|iPad|iPod/.test(navigator.userAgent);
type IosState = { token: string; env: "sandbox" | "production"; topic: string; allowed: boolean; asked: boolean };
const IOS_SETTINGS = "letterbox.iosNotify";
let iosState: IosState | null = null;
let iosRegistered = "";       // "<session>|<token>|<settings>" last sent to the server
let iosLastError = "";
let iosLastSent = 0;
let iosBridgeObj: AndroidBridge | undefined;

function iosSettings(): AndroidSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(IOS_SETTINGS) || "null") as Partial<AndroidSettings> | null;
    if (raw) return { ...NO_SETTINGS, ...raw, muted: Array.isArray(raw.muted) ? raw.muted : [] };
  } catch { /* the defaults */ }
  return { ...NO_SETTINGS };
}

async function iosRefresh(): Promise<IosState | null> {
  try { iosState = JSON.parse(await tauri!<string>("ios_push_state")) as IosState; }
  catch { /* an app build without push */ }
  return iosState;
}

/** Hands this iPhone's token, with its settings, to the server (again whenever either changes). */
async function iosRegister(force = false): Promise<void> {
  if (!sessionToken) return;
  let s = await iosRefresh();
  for (let i = 0; i < 20 && s && s.allowed && !s.token; i++) {   // Apple takes a moment to hand out a token
    await new Promise((r) => setTimeout(r, 500));
    s = await iosRefresh();
  }
  if (!s?.token) return;
  const settings = { ...iosSettings(), tz: new Date().getTimezoneOffset() };
  const key = `${sessionToken}|${s.token}|${JSON.stringify(settings)}`;
  if (!force && key === iosRegistered) return;
  try {
    const r = await fetch(apiUrl("api/push/register"), {
      method: "POST", credentials: "omit",
      headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json", "x-letterbox": "1" },
      body: JSON.stringify({ token: s.token, platform: "ios", env: s.env, topic: s.topic, settings }),
    });
    if (!r.ok) throw new Error(`The server answered ${r.status}`);
    iosRegistered = key;
    iosLastError = "";
    iosLastSent = Date.now();
  } catch (e) {
    iosLastError = (e as Error).message || "No connection to the server";
  }
}

/** Signing out: the server stops sending to this iPhone (while the old session still works). */
export async function pushSignOut(): Promise<void> {
  if (!isIos || !sessionToken || !iosState?.token) return;
  await fetch(apiUrl("api/push/unregister"), {
    method: "POST", credentials: "omit",
    headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json", "x-letterbox": "1" },
    body: JSON.stringify({ token: iosState.token }),
  }).catch(() => {});
  iosRegistered = "";
}

/** The mail the tapped alert was about (JSON), once; null when the app wasn't opened from one. */
export async function takeOpenedMail(): Promise<string | null> {
  if (!isIos) return null;
  try { return (await tauri!<string>("ios_push_take")) || null; } catch { return null; }
}

/** The app icon's badge: the unread count, as the page knows it. */
export function setBadge(n: number): void {
  if (isIos) void tauri!<void>("ios_push_badge", { count: Math.max(0, Math.min(99999, n)) }).catch(() => {});
}

function iosBridge(): AndroidBridge | undefined {
  if (!isIos) return undefined;
  if (iosBridgeObj) return iosBridgeObj;
  const call = (cmd: string, args?: Record<string, unknown>) => void tauri!<unknown>(cmd, args).catch(() => {});
  iosBridgeObj = {
    notify: () => {},                    // the server's push shows it
    requestNotifications: () => { void tauri!<void>("ios_push_request").then(() => iosRegister()).catch(() => {}); },
    takeMail: () => "",                  // async on iPhone: takeOpenedMail()
    saveSession: () => { void iosRegister(); },
    getSettings: () => JSON.stringify(iosSettings()),
    setSettings: (json: string) => { localStorage.setItem(IOS_SETTINGS, json); void iosRegister(); },
    status: () => {
      void iosRefresh();
      return JSON.stringify({
        push: Boolean(sessionToken && iosState?.token) && iosRegistered.startsWith(`${sessionToken}|${iosState!.token}|`),
        notificationsAllowed: iosState ? iosState.allowed || !iosState.asked : true,
        lastCheck: iosLastSent, lastError: iosLastError, phone: "ios",
      });
    },
    openNotificationSettings: () => call("ios_push_settings"),
    testNotification: () => {
      if (!iosState?.token || !sessionToken) return;
      void fetch(apiUrl("api/push/test"), {
        method: "POST", credentials: "omit",
        headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json", "x-letterbox": "1" },
        body: JSON.stringify({ token: iosState.token }),
      }).catch(() => {});
    },
    setAccounts: () => {},
  };
  return iosBridgeObj;
}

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
      // The mail's own tag: the same mail never shows twice.
      const n = new Notification(title, { body, tag: mail ? `letterbox-${mail.account}-${mail.id}` : `letterbox-${Date.now()}` });
      n.onclick = () => { window.focus(); n.close(); if (mail) clicked?.(mail); };
    } catch { /* ignore */ }
  }
}
let clicked: ((m: NotifyMail) => void) | undefined;
/** What a click on a browser notification does with its mail (opens it). */
export function onNotificationClick(cb: (m: NotifyMail) => void): void { clicked = cb; }

