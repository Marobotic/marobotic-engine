// Letterbox in the browser and Windows app: every mailbox the person added (Zoho, Outlook, Proton, Tuta), in one place. The sidebar
// has the combined views (all inboxes, unread, important) and then each mailbox's own folders; the list
// has multi-select; the reader; compose with attachments and a From picker; Settings adds and removes
// mailboxes. Talks to server/server.ts (relative URLs on the web, marobotic.dev/letterbox in the app).
import type { Folder, Summary, Message, Upload, ProviderId as Provider } from "../server/mail.ts";
import { classifyMail, defaultCategories, PRIMARY_TAB, ALL_TAB, type CategoryTab, type UserCategories } from "../server/categories.ts";
import type { SubscriptionService } from "../server/unsubscribe.ts";
import * as platform from "./platform.ts";
import { appShell } from "../../../packages/ui/app-shell.ts";
import { drawIcons, figure, icon, label, mark } from "./icons.ts";
import {
  prefs, savePrefs, REFRESH_CHOICES, signatureOf, signatureBlock, notifyRules, saveNotifyRules, inQuietHours,
} from "./prefs.ts";

type Account = { id: string; email: string; name: string; color: number; provider?: Provider };
type Mail = Summary & { account: string; body?: Message };
type Page = { messages: Mail[]; next: string | null; errors: { account: string; error: string }[] };

drawIcons();
if (platform.inApp) appShell("#r-body, .plain");

const PAGE = 50;
const MAX_FILE = 20 * 1024 * 1024;
const ICONS: Record<string, string> = {
  Inbox: "inbox", Drafts: "edit", Templates: "file-text", Snoozed: "clock", Sent: "send",
  Spam: "ban", Trash: "trash", Outbox: "upload", Archive: "archive",
};
// Each mailbox's colour, by its place in the person's list (the server hands out 0-5).
const COLORS = ["var(--accent)", "var(--teal)", "var(--gold)", "var(--orange)", "#8E6BBF", "var(--grey)"];
// Not real folders: lists drawn from every folder of the mailboxes shown.
const ALL_MAIL: Folder = { id: "all", name: "All mail", type: "All", path: "" };        // every folder but Spam and Trash
const UNREAD: Folder = { id: "unread", name: "Unread", type: "Unread", path: "" };      // every folder but Spam and Trash
const IMPORTANT: Folder = { id: "important", name: "Important", type: "Important", path: "" };
const SEARCH: Folder = { id: "search", name: "Search", type: "Search", path: "" };
const UNSUBSCRIBE: Folder = { id: "unsubscribe", name: "Unsubscribe", type: "Unsubscribe", path: "" };
const MIXED = new Set([ALL_MAIL, UNREAD, IMPORTANT, SEARCH]);   // lists whose mail comes from many folders
const TABBED = new Set([ALL_MAIL, UNREAD]);                     // views that split mail into category tabs
const HIDDEN_FOLDERS = new Set(["Templates", "Snoozed", "Outbox"]);
const MORE_FOLDERS_KEY = "letterbox.moreFolders";
const SENT_LIKE = new Set(["Sent", "Drafts", "Outbox", "Templates"]);
const ALL = "all";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string | null, text?: string | null): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const phoneLayout = window.matchMedia("(max-width: 720px)");
const finePointer = window.matchMedia("(pointer: fine)");
function placeMeButton() {
  const me = $("me");
  (phoneLayout.matches ? $("mobile-me-slot") : document.querySelector(".brand")!).append(me);
  // Compose floats over the list on a phone: inside the sliding drawer it would slide away with it.
  const compose = $("compose");
  if (phoneLayout.matches) $("app").append(compose);
  else document.querySelector(".brand")!.after(compose);
}
// A held row's menu is open under the finger: until it has lifted, and a second longer, nothing a phone sends on its own
// (a leftover click, a blur, a resize, the folders drawn again) may close that menu or the drawer it is in.
let heldUntil = 0;
const held = () => performance.now() < heldUntil;
function closeMobileDrawer() {
  if (held()) return;
  document.querySelector(".m-sidebar")!.classList.remove("drawer-open");
  $("drawer-scrim").hidden = true;
  $("mobile-menu").setAttribute("aria-expanded", "false");
  $("mobile-menu").setAttribute("aria-label", "Open folders");
  closeAccountMenu();
}
function openMobileDrawer() {
  document.querySelector(".m-sidebar")!.classList.add("drawer-open");
  $("drawer-scrim").hidden = false;
  $("mobile-menu").setAttribute("aria-expanded", "true");
  $("mobile-menu").setAttribute("aria-label", "Close folders");
}
placeMeButton();
phoneLayout.addEventListener("change", () => {
  placeMeButton();
  if (!phoneLayout.matches) closeMobileDrawer();
});
$("mobile-menu").onclick = () => {
  document.querySelector(".m-sidebar")!.classList.contains("drawer-open") ? closeMobileDrawer() : openMobileDrawer();
};
$("drawer-scrim").onclick = closeMobileDrawer;

// On a phone the drawer follows the finger: drag right over the mail list to pull it open, drag left over
// it (or its shade) to push it shut. Past 40% of its width, or on a flick, it goes the rest of the way;
// otherwise it springs back. Vertical drags stay scrolls. Every listener is passive, so scrolling never waits
// for this page: touch-action: pan-y (letterbox.css) is what keeps a sideways drag from moving anything else.
(() => {
  const side = document.querySelector<HTMLElement>(".m-sidebar")!;
  const scrim = $("drawer-scrim");
  let x0 = 0, y0 = 0, t0 = 0, lastX = 0, lastT = 0, speed = 0;
  let mode: "" | "wait" | "drag" = "";
  let wasOpen = false, width = 1;
  const isOpen = () => side.classList.contains("drawer-open");
  const shown = (x: number) => Math.min(width, Math.max(0, wasOpen ? width + Math.min(0, x - x0) : x - x0));
  const paint = (px: number) => {
    side.style.transform = `translateX(${px - width}px)`;
    scrim.style.opacity = String(px / width);
  };
  const reset = () => { side.style.transition = side.style.transform = scrim.style.transition = scrim.style.opacity = ""; };
  document.addEventListener("touchstart", (e) => {
    mode = "";
    if (!phoneLayout.matches || e.touches.length !== 1 || $("app").hidden) return;
    const target = e.target as Element;
    wasOpen = isOpen();
    // Closed: only from the mail list or Unsubscribe view (not a letter, Settings or Compose on top). Open: the drawer or its shade.
    const onList = $("listview").contains(target) || $("unsubview").contains(target);
    if (wasOpen ? !(side.contains(target) || target === scrim) : (!onList || !$("reader").hidden || !$("settings").hidden)) return;
    if (!wasOpen && !$("composer").hidden) return;
    const t = e.touches[0]!;
    x0 = lastX = t.clientX; y0 = t.clientY; t0 = lastT = e.timeStamp; speed = 0;
    width = side.getBoundingClientRect().width || 1;
    mode = "wait";
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    if (held()) mode = "";   // held for its menu: the finger drifting isn't a drag
    if (!mode) return;
    const t = e.touches[0]!;
    const dx = t.clientX - x0, dy = t.clientY - y0;
    if (mode === "wait") {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      // Only a sideways drag the right way (right to open, left to close) takes the drawer.
      if (Math.abs(dx) < Math.abs(dy) * 1.2 || (wasOpen ? dx > 0 : dx < 0)) { mode = ""; return; }
      mode = "drag";
      x0 = t.clientX;
      side.style.transition = scrim.style.transition = "none";
      if (!wasOpen) { scrim.hidden = false; paint(0); }
    }
    if (e.timeStamp > lastT) speed = (t.clientX - lastX) / (e.timeStamp - lastT);
    lastX = t.clientX; lastT = e.timeStamp;
    paint(shown(t.clientX));
  }, { passive: true });
  const end = () => {
    if (mode !== "drag") { mode = ""; return; }
    mode = "";
    const px = shown(lastX);
    const flick = Math.abs(speed) > 0.45 ? (speed > 0 ? "open" : "shut") : "";
    const open = flick ? flick === "open" : px > width * (wasOpen ? 0.6 : 0.4);
    side.style.transition = "";
    scrim.style.transition = "opacity 200ms";
    requestAnimationFrame(() => {
      side.style.transform = "";
      scrim.style.opacity = open ? "1" : "0";
      if (open) openMobileDrawer();
      else side.classList.remove("drawer-open");
      window.setTimeout(() => { if (!open) closeMobileDrawer(); reset(); }, 200);
    });
  };
  document.addEventListener("touchend", end, { passive: true });
  document.addEventListener("touchcancel", end, { passive: true });
})();

const state = {
  me: "",
  canAdd: false,
  providers: [] as Provider[],                   // the kinds of account this server can add
  accounts: [] as Account[],
  folders: new Map<string, Folder[]>(),          // each mailbox's own folders
  folderErrors: new Map<string, string>(),
  account: ALL,                                  // the mailbox the current folder is in, or all of them
  current: ALL_MAIL,
  categories: defaultCategories() as UserCategories,
  category: PRIMARY_TAB,
  moreFolders: (() => { try { return localStorage.getItem(MORE_FOLDERS_KEY) === "1"; } catch { return false; } })(),
  unreadList: [] as Mail[],                      // latest unread page for live tab unread badges
  messages: [] as Mail[],
  next: null as string | null,
  loading: false,
  done: false,
  seq: 0,
  selected: new Set<string>(),                   // keyOf() of each picked row
  anchor: -1,                                    // the last row clicked, for shift-click ranges
  open: null as Mail | null,
  query: "",
  before: { account: ALL, folder: ALL_MAIL },    // where a search was started from, for clearing it
  unsub: {
    services: [] as SubscriptionService[],
    errors: [] as { account: string; email: string; error: string }[],
    loading: false,
    loaded: false,
    account: ALL,
    query: "",
    selected: new Set<string>(),
    busy: new Set<string>(),
    manualLinks: [] as { account: string; sender: string; name: string; url: string }[],
  },
};
const keyOf = (m: Pick<Mail, "account" | "id">) => `${m.account}:${m.id}`;
const accountOf = (id: string) => state.accounts.find((a) => a.id === id);
const colorOf = (id: string) => COLORS[(accountOf(id)?.color ?? 0) % COLORS.length]!;
type FolderOperation = { action: "readall" | "empty"; handled: Set<string> };
let folderOperation: FolderOperation | null = null;
const folderLoads = new Set<FolderOperation[]>();

// ---------- server ----------
class HttpError extends Error { constructor(message: string, readonly status: number) { super(message); } }
function reqHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  const sess = platform.getSession();
  if (sess) headers.set("authorization", `Bearer ${sess}`);
  return headers;
}
async function apiResponse(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = reqHeaders(init.headers);
  if (init.method && init.method !== "GET") headers.set("x-letterbox", "1");
  if (typeof init.body === "string") headers.set("content-type", "application/json");
  let r: Response;
  try {
    r = await fetch(platform.apiUrl(path), { ...init, headers, credentials: platform.inApp ? "omit" : "same-origin" });
  } catch {
    throw new HttpError("Can't reach the server", 0);
  }
  if (r.status === 401) { void platform.setSession(""); showGate(); throw new HttpError("Sign in", 401); }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new HttpError(j.error || `HTTP ${r.status}`, r.status);
  }
  return r;
}
async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  return (await apiResponse(path, init)).json().catch(() => ({})) as Promise<T>;
}
// Each category tab's first page as last loaded, shown at once when the tab is opened again while a fresh one comes.
// Any change (read, moved, deleted, new rules) empties it, so a tab never brings back mail that was just dealt with.
const tabPages = new Map<string, { messages: Mail[]; next: string | null }>();
const post = <T = any>(path: string, body: unknown) => {
  tabPages.clear();
  return api<T>(path, { method: "POST", body: JSON.stringify(body) }).finally(() => tabPages.clear());
};
async function postStream<T>(path: string, body: unknown, onEvent: (event: T) => void) {
  tabPages.clear();
  const response = await apiResponse(path, { method: "POST", body: JSON.stringify(body) });
  if (!response.body) throw new Error("The server didn't send a progress stream");
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let pending = "";
  const lines = () => {
    let end: number;
    while ((end = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (line) onEvent(JSON.parse(line) as T);
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      lines();
      if (done) break;
    }
    if (pending.trim()) onEvent(JSON.parse(pending) as T);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();

// ---------- small things ----------
let toastTimer = 0;
// ---------- ask: Letterbox's own yes/no dialog (Marochy), instead of the system's confirm() ----------
let askDone: ((ok: boolean) => void) | null = null;
function ask(o: { title: string; text?: string; ok: string; danger?: boolean }): Promise<boolean> {
  closeAsk(false);
  $("ask-title").textContent = o.title;
  $("ask-text").textContent = o.text ?? "";
  $("ask-text").hidden = !o.text;
  const yes = $<HTMLButtonElement>("ask-yes");
  yes.textContent = o.ok;
  yes.className = `m-btn ${o.danger ? "danger" : "primary"}`;
  $("ask").hidden = false;
  (o.danger ? $("ask-no") : yes).focus();   // Enter on a destructive one cancels unless Delete is picked
  return new Promise((done) => { askDone = done; });
}
function closeAsk(ok: boolean) {
  if ($("ask").hidden) return;
  $("ask").hidden = true;
  const done = askDone;
  askDone = null;
  done?.(ok);
}
$("ask-yes").onclick = () => closeAsk(true);
$("ask-no").onclick = () => closeAsk(false);
$("ask").onclick = (e) => { if (e.target === $("ask")) closeAsk(false); };
// While it is open it owns the keyboard: Escape says no, and no shortcut reaches the page behind it.
document.addEventListener("keydown", (e) => {
  if ($("ask").hidden) return;
  e.stopImmediatePropagation();
  if (e.key === "Escape") { e.preventDefault(); closeAsk(false); }
}, true);

function toast(text: string) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), 2600);
}
function sync(text: string, color: string) {
  $("sync").textContent = text;
  $("sync").style.setProperty("--state", color);
}
const synced = () => sync("Synced " + new Date().toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }), "var(--teal)");
const folderOf = (m: Mail) => state.folders.get(m.account)?.find((f) => f.id === m.folderId);
const typeOf = (m: Mail) => folderOf(m)?.type ?? "";
const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function dayGroup(t: number) {
  const d = new Date(t), now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (t >= start) return "Today";
  if (t >= start - 864e5) return "Yesterday";
  if (t >= start - 6 * 864e5) return "Last 7 days";
  const month = d.toLocaleDateString(undefined, { month: "long" });
  if (d.getFullYear() === now.getFullYear()) return d.getMonth() === now.getMonth() ? `Earlier in ${month}` : month;
  return String(d.getFullYear());
}
function when(t: number) {
  const d = new Date(t), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== now.getFullYear() && { year: "numeric" }) });
}
/** A dot in the mailbox's colour, so mail from different accounts tells apart in the combined lists. */
function dot(account: string) {
  const d = el("span", "dot");
  d.style.background = colorOf(account);
  d.title = accountOf(account)?.email ?? "";
  return d;
}

// ---------- sign-in (the same screen as Hourglass, Jukebox and Vault) ----------
type GateMode = "signin" | "create" | "forgot";
let gateMode: GateMode = "signin";
let seenUnread: Set<string> | null = null;

function showGate(message = "", mode: GateMode = "signin") {
  gateMode = mode;
  seenUnread = null;
  $("app").hidden = true;
  $("composer").hidden = true;
  $("settings").hidden = true;
  $("tab-modal").hidden = true;
  $("gate").hidden = false;
  const create = mode === "create", forgot = mode === "forgot";
  $("gate-switch").hidden = forgot;
  for (const b of $("gate-switch").querySelectorAll<HTMLButtonElement>("button[data-mode]")) {
    b.classList.toggle("on", b.dataset.mode === mode);
  }
  $("gate-lead").hidden = !forgot;
  const em = $<HTMLInputElement>("em"), pw = $<HTMLInputElement>("pw"), pw2 = $<HTMLInputElement>("pw2");
  if (!em.value) em.value = localStorage.getItem("letterbox.email") || "";
  $("pw-lab").hidden = $("pw-in").hidden = forgot;
  pw.autocomplete = create ? "new-password" : "current-password";
  $("pw2-lab").hidden = $("pw2-in").hidden = !create;
  $("toForgot").hidden = create || forgot;
  $("gate-hint").hidden = forgot;
  $("gate-hint").textContent = create ? "At least 8 characters." : "The same account as Hourglass and Jukebox.";
  $("gate-notice").textContent = "";
  $("gate-error").textContent = message;
  $<HTMLButtonElement>("signin").textContent = forgot ? "Send reset link" : create ? "Create account" : "Sign in";
  $("flip-text").textContent = forgot ? "Remembered it? " : create ? "Already have an account? " : "New here? ";
  $("flip").textContent = forgot || create ? "Sign in" : "Create an account";
  (em.value && !forgot ? pw : em).focus();
}
for (const b of $("gate-switch").querySelectorAll<HTMLButtonElement>("button[data-mode]")) {
  b.onclick = () => showGate("", b.dataset.mode as GateMode);
}
// Show or hide what was typed; hidden again whenever the screen changes.
for (const b of document.querySelectorAll<HTMLButtonElement>(".peek")) {
  const field = $<HTMLInputElement>(b.dataset.for!);
  const paint = (show: boolean) => {
    field.type = show ? "text" : "password";
    label(b, show ? "eye-off" : "eye");
    b.title = show ? "Hide password" : "Show password";
    b.setAttribute("aria-label", b.title);
  };
  paint(false);
  b.onclick = () => { paint(field.type === "password"); field.focus(); };
  field.form?.addEventListener("submit", () => paint(false));
}
$("toForgot").onclick = (e) => { e.preventDefault(); showGate("", "forgot"); };
$("flip").onclick = (e) => { e.preventDefault(); showGate("", gateMode === "signin" ? "create" : "signin"); };
for (const id of ["em", "pw", "pw2"]) $(id).addEventListener("input", () => { $("gate-error").textContent = ""; });

$("gate-form").onsubmit = async (e) => {
  e.preventDefault();
  const email = $<HTMLInputElement>("em").value.trim().toLowerCase();
  const pw = $<HTMLInputElement>("pw").value;
  const pw2 = $<HTMLInputElement>("pw2").value;
  $("gate-notice").textContent = "";
  $("gate-error").textContent = "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $("gate-error").textContent = "Enter a valid email address."; return; }
  const btn = $<HTMLButtonElement>("signin");
  const label = btn.textContent ?? "Sign in";
  if (gateMode === "forgot") {
    btn.disabled = true;
    btn.textContent = "Sending…";
    try {
      await post("auth/forgot", { email, app: "music" });
      $("gate-notice").textContent = `If ${email} has an account, a reset link is on its way. Open it on any device; it works for one hour.`;
    } catch (err) {
      $("gate-error").textContent = (err as Error).message;
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
    return;
  }
  if (pw.length < 8) { $("gate-error").textContent = "The password needs at least 8 characters."; return; }
  if (gateMode === "create" && pw2 !== pw) { $("gate-error").textContent = "The passwords do not match."; return; }
  btn.disabled = true;
  btn.textContent = gateMode === "create" ? "Creating account…" : "Signing in…";
  try {
    const out = await post<{ ok: boolean; session?: string }>(gateMode === "create" ? "auth/register" : "auth/login", { email, password: pw });
    localStorage.setItem("letterbox.email", email);
    if (out.session) await platform.setSession(out.session);
    $<HTMLInputElement>("pw").value = $<HTMLInputElement>("pw2").value = "";
    $("gate").hidden = true;
    await start();
  } catch (err) {
    $("gate-error").textContent = (err as Error).message;
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
};
async function signOut() {
  await platform.pushSignOut();          // iPhone: no more alerts for this account
  await post("auth/logout", {}).catch(() => {});
  await platform.setSession("");
  if (platform.inApp) {
    closeReader();
    showGate();
  } else {
    location.reload();
  }
}
$("signout").onclick = signOut;

// ---------- mailboxes ----------
/** Who is signed in, their mailboxes and each one's folders. */
async function loadAccounts() {
  const me = await api<{ email: string; accounts: Account[]; canAdd: boolean; providers?: Provider[] }>("api/me");
  state.me = me.email;
  state.accounts = me.accounts;
  state.canAdd = me.canAdd;
  state.providers = me.providers ?? (me.canAdd ? ["zoho"] : []);
  $("email").textContent = me.email;
  const [got, cats] = await Promise.all([
    api<{ account: string; folders?: Folder[]; error?: string }[]>("api/folders"),
    api<UserCategories>("api/categories").catch(() => defaultCategories()),
  ]);
  state.categories = cats;
  if (state.category !== PRIMARY_TAB && state.category !== ALL_TAB && !cats.tabs.some((t) => t.id === state.category)) {
    state.category = PRIMARY_TAB;
  }
  state.folders.clear();
  state.folderErrors.clear();
  for (const f of got) {
    if (f.folders) state.folders.set(f.account, f.folders);
    else state.folderErrors.set(f.account, f.error ?? "Couldn't open it");
  }
  platform.setAccounts(state.accounts.map((a) => ({ id: a.id, email: a.email })));   // Android: its service names them
  renderSettings();
}

// ---------- add account: pick the kind, then its own sign-in ----------
const KINDS: Record<Provider, { name: string; note: string }> = {
  zoho: { name: "Zoho Mail", note: "Any plan, any region" },
  outlook: { name: "Outlook", note: "Outlook.com, Hotmail and Live" },
  proton: { name: "Proton Mail", note: "Email and password" },
  tuta: { name: "Tuta Mail", note: "Email and password" },
};
const providerName = (p: Provider | undefined) => KINDS[p ?? "zoho"].name;
let adding: { provider: "proton" | "tuta" | "outlook"; step: string | null; need: string | null } | null = null;
function openAdder() {
  closeMobileDrawer();
  adding = null;
  $("adder-title").textContent = "Add a mail account";
  $("adder-text").textContent = state.providers.length ? "" : "Adding accounts isn't switched on for this server yet.";
  $("adder-kinds").replaceChildren(...state.providers.map((p) => {
    const b = el("button", "m-btn");
    b.type = "button";
    const t = el("span", "k-text");
    t.append(el("span", "k-name", KINDS[p].name), el("span", "k-note", KINDS[p].note));
    b.append(mark(p), t, icon("right", "k-go"));
    b.onclick = () => {
      if (p === "zoho") { closeAdder(); void addAccount(p); }
      else if (p === "outlook") void addAccount(p);
      else showPasswordStep(p);
    };
    return b;
  }));
  $("adder-kinds").hidden = false;
  $("adder-fields").hidden = $("adder-foot").hidden = true;
  $("adder").hidden = false;
}
const closeAdder = () => { $("adder").hidden = true; adding = null; $<HTMLInputElement>("adder-pw").value = ""; $<HTMLInputElement>("adder-answer").value = ""; };
function adderError(text: string | null) {
  $("adder-error").textContent = text ?? "";
  $("adder-error").hidden = !text;
}
function showPasswordStep(p: "proton" | "tuta") {
  adding = { provider: p, step: null, need: null };
  $("adder-title").textContent = `Add ${KINDS[p].name}`;
  $("adder-text").textContent = "Letterbox's server keeps the session and keys it needs to read this mail. Your password is never stored."
    + (p === "proton" ? " Letterbox is a third-party app, not officially supported by Proton." : "");
  $("adder-kinds").hidden = true;
  $("adder-fields").hidden = $("adder-foot").hidden = false;
  for (const id of ["adder-email-lab", "adder-email", "adder-pw-lab", "adder-pw"]) $(id).hidden = false;
  for (const id of ["adder-answer-lab", "adder-answer", "adder-link"]) $(id).hidden = true;
  $("adder-go").textContent = "Sign in";
  adderError(null);
  $("adder-email").focus();
}
const NEEDS: Record<string, { label: string; text: string }> = {
  totp: { label: "Code", text: "Enter the 6-digit code from your authenticator app." },
  "mailbox-password": { label: "Mailbox password", text: "This account has a second password for its mailbox. Enter it." },
  captcha: { label: "", text: "Proton wants to check you're a person. Open the check, finish it there, then press Continue here." },
  paste: { label: "The address it ended on", text: "Sign in on Microsoft's page and allow Letterbox. It ends on a page that won't load (https://localhost/?code=...): copy that whole address from the address bar and paste it here." },
};
function showAnswerStep(need: string, prompt: string | null, url: string | null) {
  const n = NEEDS[need] ?? { label: "Answer", text: "" };
  $("adder-text").textContent = prompt || n.text;
  for (const id of ["adder-email-lab", "adder-email", "adder-pw-lab", "adder-pw"]) $(id).hidden = true;
  $("adder-answer-lab").textContent = n.label;
  // A CAPTCHA is solved on Proton's own page, which tells Proton itself; Letterbox only needs to hear it's done.
  const typed = need !== "captcha";
  $("adder-answer-lab").hidden = $("adder-answer").hidden = !typed;
  const answer = $<HTMLInputElement>("adder-answer");
  answer.value = "";
  answer.type = need === "mailbox-password" ? "password" : "text";
  answer.inputMode = need === "totp" ? "numeric" : "text";
  answer.autocomplete = need === "totp" ? "one-time-code" : "off";
  const link = $<HTMLAnchorElement>("adder-link");
  link.hidden = !url;
  label(link, "external", need === "paste" ? "Open Microsoft's sign-in" : "Open the check");
  if (url) {
    link.href = url;
    link.onclick = (e) => { if (platform.inApp) { e.preventDefault(); void platform.openUrl(url); } };
  }
  $("adder-go").textContent = need === "paste" ? "Add account" : "Continue";
  (typed && need !== "paste" ? answer : link).focus();
}
/** Outlook: Microsoft's page opens from the link, and the address it ends on is pasted back here. */
function showPasteStep(url: string) {
  adding = { provider: "outlook", step: "paste", need: "paste" };
  $("adder-title").textContent = "Add Outlook";
  $("adder-kinds").hidden = true;
  $("adder-fields").hidden = $("adder-foot").hidden = false;
  adderError(null);
  showAnswerStep("paste", null, url);
  $("adder").hidden = false;
}
type StepReply = { done: true; added: string[] } | { done: false; step: string; need: string; url: string | null; prompt: string | null };
$("adder-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!adding) return;
  const go = $<HTMLButtonElement>("adder-go");
  adderError(null);
  go.disabled = true;
  try {
    let r: StepReply;
    if (adding.provider === "outlook") {
      const pasted = $<HTMLInputElement>("adder-answer").value.trim();
      if (!pasted) { adderError("Paste the address the sign-in ended on"); return; }
      r = await post<StepReply>("api/accounts/connect/finish", { url: pasted });
    } else if (!adding.step) {
      const email = $<HTMLInputElement>("adder-email").value.trim(), password = $<HTMLInputElement>("adder-pw").value;
      if (!email || !password) { adderError("Enter the email and password"); return; }
      r = await post<StepReply>("api/accounts/login", { provider: adding.provider, email, password });
      $<HTMLInputElement>("adder-pw").value = "";
    } else {
      const answer = adding.need === "captcha" ? "done" : $<HTMLInputElement>("adder-answer").value.trim();
      if (!answer) { adderError("Enter it first"); return; }
      r = await post<StepReply>("api/accounts/login/next", { step: adding.step, answer });
    }
    if (r.done) {
      closeAdder();
      toast(`Added ${r.added.join(", ")}`);
      await refreshAll();
      return;
    }
    adding.step = r.step;
    adding.need = r.need;
    showAnswerStep(r.need, r.prompt, r.url);
  } catch (err) {
    const msg = (err as Error).message;
    // A step is good once: after a wrong answer, the sign-in starts over from the password. An Outlook paste
    // with no code in it can be tried again; one Microsoft refused needs Back and a new sign-in.
    if (adding?.provider === "outlook") adderError(msg);
    else if (adding?.step) { showPasswordStep(adding.provider); adderError(`${msg}. Sign in again.`); }
    else adderError(msg);
  } finally { go.disabled = false; }
};
$("adder-close").onclick = closeAdder;
$("adder-back").onclick = () => (adding?.step && adding.provider !== "outlook" ? showPasswordStep(adding.provider) : openAdder());
$("adder").onclick = (e) => { if (e.target === $("adder")) closeAdder(); };
document.addEventListener("keydown", (e) => {
  if ($("adder").hidden) return;
  e.stopImmediatePropagation();
  if (e.key === "Escape") { e.preventDefault(); closeAdder(); }
}, true);

// The Zoho and Microsoft sign-ins: on the web this page goes there and comes back; the app opens the browser for
// it and watches for the new mailbox to turn up.
let watching = 0;
async function addAccount(provider: "zoho" | "outlook") {
  try {
    const { url, paste } = await post<{ url: string; paste?: boolean }>("api/accounts/connect", { app: platform.inApp, provider });
    if (paste) return showPasteStep(url);
    if (!platform.inApp) { location.href = url; return; }
    await platform.openUrl(url);
    toast(`Sign in to ${providerName(provider)} in your browser, then come back here`);
    const had = new Set(state.accounts.map((a) => a.id));
    clearInterval(watching);
    const until = Date.now() + 10 * 60_000;
    watching = window.setInterval(async () => {
      if (Date.now() > until) return clearInterval(watching);
      const me = await api<{ accounts: Account[] }>("api/me").catch(() => null);
      const fresh = me?.accounts.filter((a) => !had.has(a.id)) ?? [];
      if (!fresh.length) return;
      clearInterval(watching);
      toast(`Added ${fresh.map((a) => a.email).join(", ")}`);
      await refreshAll();
    }, 3000);
  } catch (e) {
    toast(`Couldn't start ${providerName(provider)}'s sign-in: ${(e as Error).message}`);
  }
}
async function removeAccount(a: Account) {
  if (!(await ask({ title: `Remove ${a.email}?`, text: `Its mail stays in ${providerName(a.provider)}; you can add it again any time.`, ok: "Remove", danger: true }))) return;
  try {
    await post("api/accounts/remove", { id: a.id });
    toast(`Removed ${a.email}`);
    if (state.account === a.id) { state.account = ALL; state.current = ALL_MAIL; }
    if (state.unsub.account === a.id) state.unsub.account = ALL;
    state.unsub.loaded = false;
    await refreshAll();
  } catch (e) {
    toast(`Couldn't remove it: ${(e as Error).message}`);
  }
}
/** After a mailbox comes or goes: everything that depends on the list of them. */
async function refreshAll() {
  await loadAccounts();
  showMain();
  if (state.current === UNSUBSCRIBE) void openUnsubscribe(true);
  else openFolder(state.current);
  countUnread();
  countImportant();
  void countSpam();
}

// ---------- settings: a page of its own (back or Esc leave it) ----------
function renderSettings() {
  $("s-email").textContent = state.me;
  showMyPicture();
  const list = $("s-accounts");
  list.replaceChildren(...state.accounts.map((a) => {
    const row = el("div", "set");
    const txt = el("div");
    const b = el("b");
    const pic = el("span", "pic");
    void showMailbox(pic, a);
    b.append(document.createTextNode(a.email));
    const err = state.folderErrors.get(a.id);
    txt.append(b, el("span", err ? "bad" : null, err ?? (a.name ? `${a.name} · ${providerName(a.provider)}` : providerName(a.provider))));
    const rm = el("button", "m-btn subtle compact danger", "Remove");
    rm.type = "button";
    rm.onclick = () => void removeAccount(a);
    row.append(pic, txt, rm);
    return row;
  }));
  if (!state.accounts.length) list.append(el("div", "set none", "No mailboxes yet."));
  $<HTMLButtonElement>("s-add").disabled = !state.canAdd;
  $("s-add-note").textContent = state.canAdd
    ? state.providers.map((p) => KINDS[p].name).join(", ")
    : "Adding accounts isn't switched on for this server yet.";
  renderNotifySettings();
  renderPrefs();
}
function openSettings() {
  closeMobileDrawer();
  renderSettings();
  $("settings").hidden = false;
  watchStatus();
}
const closeSettings = () => { $("settings").hidden = true; clearInterval(statusTimer); };

// ---------- settings: the rows ----------
// A row is a title and a note on the left and its control on the right; a "stack" row puts the control below.
function settingRow(title: string, note: string | null, control?: HTMLElement | null, cls = ""): HTMLElement {
  const row = el("div", "set" + (cls ? ` ${cls}` : ""));
  const txt = el("div");
  txt.append(el("b", null, title));
  if (note) txt.append(el("span", null, note));
  row.append(txt);
  if (control) row.append(control);
  return row;
}
function switchControl(on: boolean, label: string, change: (on: boolean) => void): HTMLButtonElement {
  const b = el("button", "m-switch" + (on ? " on" : ""));
  b.type = "button";
  b.setAttribute("role", "switch");
  b.setAttribute("aria-checked", String(on));
  b.setAttribute("aria-label", label);
  b.onclick = () => {
    const next = !b.classList.contains("on");
    b.classList.toggle("on", next);
    b.setAttribute("aria-checked", String(next));
    change(next);
  };
  return b;
}
function selectControl<T extends string | number>(value: T, options: [T, string][], label: string, change: (v: T) => void): HTMLSelectElement {
  const sel = el("select", "m-field");
  sel.setAttribute("aria-label", label);
  for (const [v, text] of options) {
    const o = el("option", null, text);
    o.value = String(v);
    sel.append(o);
  }
  sel.value = String(value);
  sel.onchange = () => change(options.find(([v]) => String(v) === sel.value)![0]);
  return sel;
}
function timeRange(from: string, to: string, change: (from: string, to: string) => void): HTMLElement {
  const make = (value: string, label: string) => {
    const i = el("input", "m-field");
    i.type = "time";
    i.value = value;
    i.setAttribute("aria-label", label);
    return i;
  };
  const a = make(from, "Quiet hours start"), b = make(to, "Quiet hours end");
  const both = () => { if (a.value && b.value) change(a.value, b.value); };
  a.onchange = b.onchange = both;
  const box = el("span", "times");
  box.append(a, el("i", null, "to"), b);
  return box;
}
const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};

// ---------- settings: notifications ----------
// On Android the app owns them: the server pushes when mail lands and the app shows it (this page only edits its settings); in the browser and the Windows
// app notifyNewMail() below shows them, by the rules kept here.
let statusTimer = 0;
let statusBox: HTMLElement | null = null;
function paintStatus() {
  if (!statusBox) return;
  const s = platform.getNotifyStatus();
  const rows: HTMLElement[] = [];
  if (s) {
    const when = platform.onIos()
      ? (s.lastCheck ? `registered ${ago(s.lastCheck)}` : "not registered yet")
      : (s.lastCheck ? `last mail check ${ago(s.lastCheck)}` : "no mail check yet");
    const row = settingRow("Push", `${s.push ? "Connected" : "Not connected"} · ${when}`);
    if (s.lastError) row.firstElementChild!.append(el("span", "bad", s.lastError));
    rows.push(row);
    if (!s.notificationsAllowed) {
      const b = el("button", "m-btn compact", "Allow notifications");
      b.type = "button";
      b.onclick = () => platform.requestNotifications();
      if (platform.onIos()) b.onclick = platform.openNotificationSettings;   // iOS asks only once; after that, Settings
      rows.push(settingRow("Notifications are blocked", `${platform.onIos() ? "Your iPhone" : "Android"} won't show Letterbox's alerts until you allow them.`, b, "warn"));
    }
  }
  statusBox.replaceChildren(...rows);
}
function watchStatus() {
  clearInterval(statusTimer);
  if (!platform.onAndroid()) return;
  paintStatus();
  statusTimer = window.setInterval(() => ($("settings").hidden ? clearInterval(statusTimer) : paintStatus()), 5000);
}
const CONTENT_CHOICES: ["full" | "sender" | "hidden", string][] = [["full", "Sender and subject"], ["sender", "Sender only"], ["hidden", "Nothing"]];

function renderNotifySettings() {
  const box = $("s-notify");
  statusBox = null;
  if (platform.onAndroid()) {
    const cfg = platform.getNotifySettings();
    if (!cfg) { box.replaceChildren(settingRow("Notifications", "This version of the app can't change them here.")); return; }
    const save = () => platform.setNotifySettings(cfg);
    const again = () => { save(); renderNotifySettings(); };
    const rows: HTMLElement[] = [
      settingRow("New mail notifications", "An alert for each new message.", switchControl(cfg.notify, "New mail notifications", (v) => { cfg.notify = v; again(); })),
    ];
    if (cfg.notify) {
      rows.push(
        settingRow("Sound", null, switchControl(cfg.sound, "Sound", (v) => { cfg.sound = v; save(); })),
        ...(platform.onIos() ? [] : [settingRow("Vibrate", null, switchControl(cfg.vibrate, "Vibrate", (v) => { cfg.vibrate = v; save(); }))]),
        settingRow("Show in notification", null, selectControl(cfg.content, CONTENT_CHOICES, "Show in notification", (v) => { cfg.content = v; save(); })),
        settingRow("Quiet hours", "No sound or vibration between these times.", switchControl(cfg.quietOn, "Quiet hours", (v) => { cfg.quietOn = v; again(); })),
      );
      if (cfg.quietOn) rows.push(settingRow("Between", null, timeRange(cfg.quietFrom, cfg.quietTo, (a, b) => { cfg.quietFrom = a; cfg.quietTo = b; save(); })));
      for (const a of state.accounts) {
        rows.push(settingRow(`Notify for ${a.email}`, null, switchControl(!cfg.muted.includes(a.id), `Notify for ${a.email}`, (v) => {
          cfg.muted = v ? cfg.muted.filter((id) => id !== a.id) : [...cfg.muted, a.id];
          save();
        })));
      }
    }
    const test = el("button", "m-btn compact", "Send test notification");
    test.type = "button";
    test.onclick = () => { platform.testNotification(); toast("Test notification sent"); };
    const system = el("button", "m-btn compact", "System notification settings");
    system.type = "button";
    system.onclick = platform.openNotificationSettings;
    const actions = el("div", "set actions");
    actions.append(test, system);
    statusBox = el("div", "status");
    box.replaceChildren(statusBox, ...rows, actions);
    paintStatus();
    return;
  }

  const save = saveNotifyRules;
  const blocked = typeof Notification !== "undefined" && !platform.inApp && Notification.permission === "denied";
  const rows: HTMLElement[] = [
    settingRow("Desktop notifications", blocked
      ? "Blocked for this site in your browser's settings."
      : "An alert when new mail arrives while Letterbox is open.",
    switchControl(notifyRules.on, "Desktop notifications", (v) => {
      notifyRules.on = v;
      save();
      if (v) platform.requestNotifications();
      renderNotifySettings();
    })),
  ];
  if (notifyRules.on) {
    rows.push(settingRow("Quiet hours", "No alerts between these times.", switchControl(notifyRules.quietOn, "Quiet hours", (v) => { notifyRules.quietOn = v; save(); renderNotifySettings(); })));
    if (notifyRules.quietOn) rows.push(settingRow("Between", null, timeRange(notifyRules.quietFrom, notifyRules.quietTo, (a, b) => { notifyRules.quietFrom = a; notifyRules.quietTo = b; save(); })));
    for (const a of state.accounts) {
      rows.push(settingRow(`Notify for ${a.email}`, null, switchControl(!notifyRules.muted.includes(a.id), `Notify for ${a.email}`, (v) => {
        notifyRules.muted = v ? notifyRules.muted.filter((id) => id !== a.id) : [...notifyRules.muted, a.id];
        save();
      })));
    }
  }
  box.replaceChildren(...rows);
}

// ---------- settings: mail and app ----------
/** The preferences that are styles on the page: a class on <body> each. */
function applyPrefs() {
  document.body.classList.toggle("no-previews", !prefs.previews);
  document.body.classList.toggle("compact-list", prefs.compact);
}
let refreshTimer = 0;
function restartRefresh() {
  clearInterval(refreshTimer);
  refreshTimer = window.setInterval(autoRefresh, prefs.refreshSec * 1000);
}
function renderPrefs() {
  const rows: HTMLElement[] = [
    settingRow("Refresh every", "How often an open Letterbox looks for new mail.",
      selectControl(prefs.refreshSec, REFRESH_CHOICES, "Refresh every", (v) => { prefs.refreshSec = v; savePrefs(); restartRefresh(); })),
    settingRow("Message previews in the list", "The first words of each message, after its subject.",
      switchControl(prefs.previews, "Message previews", (v) => { prefs.previews = v; savePrefs(); applyPrefs(); })),
    settingRow("Compact list", "Tighter rows, so more mail fits on the screen.",
      switchControl(prefs.compact, "Compact list", (v) => { prefs.compact = v; savePrefs(); applyPrefs(); })),
    settingRow("Ask before deleting", "Confirm every delete. Deleting for good always asks.",
      switchControl(prefs.confirmDelete, "Ask before deleting", (v) => { prefs.confirmDelete = v; savePrefs(); })),
    settingRow("Load remote images", "Off hides pictures from the web in a letter until you show them for that message.",
      switchControl(prefs.remoteImages, "Load remote images", (v) => { prefs.remoteImages = v; savePrefs(); })),
  ];
  for (const a of state.accounts) {
    const sig = el("textarea", "m-field sig");
    sig.value = prefs.signatures[a.id] ?? "";
    sig.rows = 3;
    sig.placeholder = "Added to the end of new messages, replies and forwards";
    sig.setAttribute("aria-label", `Signature for ${a.email}`);
    sig.setAttribute("dir", "auto");
    sig.oninput = () => {
      if (sig.value.trim()) prefs.signatures[a.id] = sig.value;
      else delete prefs.signatures[a.id];
      savePrefs();
    };
    rows.push(settingRow(state.accounts.length > 1 ? `Signature for ${a.email}` : "Signature", null, sig, "stack"));
  }
  $("s-prefs").replaceChildren(...rows);
}
applyPrefs();
$("open-settings").onclick = openSettings;
$("s-back").onclick = closeSettings;
$("s-add").onclick = () => openAdder();
$("s-signout").onclick = signOut;
$("welcome-add").onclick = () => openAdder();

// ---------- the sidebar: accounts, then one set of folders ----------
// One button per mailbox (or all of them); the folders below are the same list for every mailbox, by path,
// so Inbox is every inbox at once until a mailbox is picked.
const pathFolder = (f: Folder): Folder => ({ ...f, id: `p:${f.path || `/${f.name}`}` });
/** The folders to show: the picked mailbox's own, or every mailbox's merged (the first one's order). */
function visibleFolders(): Folder[] {
  const from = state.account === ALL ? state.accounts.map((a) => a.id) : [state.account];
  const seen = new Map<string, Folder>();
  for (const id of from) {
    for (const f of state.folders.get(id) ?? []) {
      if (HIDDEN_FOLDERS.has(f.type)) continue;
      const pf = pathFolder(f);
      if (!seen.has(pf.id.toLowerCase())) seen.set(pf.id.toLowerCase(), pf);
    }
  }
  return [...seen.values()];
}

// Unread, important and spam, counted per mailbox from one page of up to 200 over all of them (past that, 200+).
type Tally = "unread" | "important" | "spam";
const counts = {
  unread: new Map<string, number>(), unreadCapped: false,
  important: new Map<string, number>(), importantCapped: false,
  spam: new Map<string, number>(), spamCapped: false,
};
let spamUnread = new Set<string>();
let spamCountSeq = 0;
let unreadCountSeq = 0;
function badge(kind: Tally, account = state.account): string | null {
  const by = counts[kind];
  const n = account === ALL ? [...by.values()].reduce((a, b) => a + b, 0) : by.get(account) ?? 0;
  return n ? `${n}${counts[`${kind}Capped`] ? "+" : ""}` : null;
}
function tally(kind: Tally, page: Mail[], capped = page.length === 200) {
  const by = new Map<string, number>();
  for (const m of page) by.set(m.account, (by.get(m.account) ?? 0) + 1);
  counts[kind] = by;
  counts[`${kind}Capped`] = capped;
}
function bump(kind: Tally, list: Pick<Mail, "account" | "id">[], delta: 1 | -1) {
  for (const m of list) counts[kind].set(m.account, Math.max(0, (counts[kind].get(m.account) ?? 0) + delta));
  if (kind === "spam") for (const m of list) delta === 1 ? spamUnread.add(keyOf(m)) : spamUnread.delete(keyOf(m));
  renderFolders();
}

function navRow(f: Folder, pic: string, sub = false, iconCls = "") {
  const row = el("div", "m-nav" + (sub ? " sub" : "") + (f.id.toLowerCase() === state.current.id.toLowerCase() ? " current" : ""));
  row.append(icon(pic, iconCls), el("span", "name", f.name));
  row.onclick = () => {
    closeMobileDrawer();
    if (f === UNSUBSCRIBE) void openUnsubscribe(false);
    else openFolder(f);
  };
  if (f !== IMPORTANT && f !== UNSUBSCRIBE) row.oncontextmenu = (e) => openFolderMenu(e, f, row);
  if (f === UNREAD) dropZone(row, "unread");
  else if (f === IMPORTANT) dropZone(row, "important");
  else if (f.type === "Trash" && !sub) dropZone(row, "delete");
  return row;
}
function accountRow(id: string, label: string) {
  const row = el("div", "m-nav acct" + (state.account === id ? " current" : ""));
  const pic = el("span", "pic");
  if (id === ALL) pic.append(icon("accounts"));
  else void showMailbox(pic, accountOf(id)!);
  row.append(pic, el("span", "name", label));
  const n = badge("unread", id);
  if (n) row.append(el("span", "badge", n));
  row.title = id === ALL ? "Mail from every account" : label;
  row.onclick = () => { closeAccountMenu(); closeMobileDrawer(); pickAccount(id); };
  return row;
}
// The accounts sit behind one button: it shows the one picked (or All accounts) and opens the list.
function accountPicker() {
  const id = state.accounts.length > 1 ? state.account : state.accounts[0]!.id;
  const btn = accountRow(id, id === ALL ? "All accounts" : accountOf(id)!.email);
  btn.classList.remove("current");
  btn.classList.add("picker");
  btn.querySelector(".badge")?.remove();   // Unread right below says it; the name gets the room
  btn.title = "Switch account";
  btn.append(icon("down", "caret"));
  btn.onclick = (e) => { e.stopPropagation(); $("acct-menu").hidden ? openAccountMenu(btn) : closeAccountMenu(); };
  return btn;
}
function openAccountMenu(anchor: HTMLElement) {
  const menu = $("acct-menu");
  menu.replaceChildren(el("div", "t", "Accounts"));
  const picked = state.accounts.length > 1 ? state.account : state.accounts[0]!.id;
  if (state.accounts.length > 1 && picked !== ALL) menu.append(accountRow(ALL, "All accounts"));
  for (const a of state.accounts) if (a.id !== picked) menu.append(accountRow(a.id, a.email));
  const add = el("div", "m-nav acct add");
  const plus = el("span", "pic");
  plus.append(icon("plus"));
  add.append(plus, el("span", "name", "Add account"));
  add.onclick = () => { closeAccountMenu(); openAdder(); };
  menu.append(el("div", "nav-sep"), add);
  const r = anchor.getBoundingClientRect();
  menu.style.left = `${r.left}px`;
  menu.style.top = `${r.bottom + 4}px`;
  menu.style.width = `${Math.max(r.width, 260)}px`;
  menu.hidden = false;
}
const closeAccountMenu = () => { $("acct-menu").hidden = true; };
document.addEventListener("click", (e) => { if (!$("acct-menu").contains(e.target as Node)) closeAccountMenu(); });
window.addEventListener("resize", closeAccountMenu);
function renderFolders() {
  const nav = $("folders");
  nav.replaceChildren();
  if (!state.accounts.length) return;
  nav.append(accountPicker(), el("div", "nav-sep"));
  const allMail = navRow(ALL_MAIL, "inbox");
  const unread = navRow(UNREAD, "mail");
  const u = badge("unread");
  if (u) unread.append(el("span", "badge", u));
  const important = navRow(IMPORTANT, "star", false, "gold fill");
  const i = badge("important");
  if (i) important.append(el("span", "badge gold", i));
  nav.append(allMail, unread, important, el("div", "nav-sep"));

  const unsub = navRow(UNSUBSCRIBE, "bell-off");
  const activeSubs = state.unsub.loaded
    ? state.unsub.services.filter((s) => (state.account === ALL || s.account === state.account) && (!s.unsubscribedAt || s.stillEmailing)).length
    : 0;
  if (activeSubs) unsub.append(el("span", "badge", String(activeSubs)));
  nav.append(unsub);

  const err = state.account !== ALL ? state.folderErrors.get(state.account) : null;
  if (err) {
    const bad = el("div", "acct-err", err);
    bad.onclick = openSettings;
    nav.append(bad);
  }

  const extras = visibleFolders();
  if (extras.length) {
    const inExtra = extras.some((f) => f.id.toLowerCase() === state.current.id.toLowerCase());
    const showExtras = state.moreFolders || inExtra;
    nav.append(el("div", "nav-sep"));
    const toggle = el("button", "m-nav nav-more");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(showExtras));
    toggle.append(icon(showExtras ? "down" : "right"), el("span", "name", showExtras ? "Less" : "More folders"));
    toggle.onclick = () => {
      state.moreFolders = !showExtras;
      try { localStorage.setItem(MORE_FOLDERS_KEY, state.moreFolders ? "1" : "0"); } catch { /* private mode */ }
      renderFolders();
    };
    nav.append(toggle);
    if (showExtras) {
      for (const f of extras) {
        const sub = (f.path || "").split("/").filter(Boolean).length > 1;   // /Inbox/Receipts is a sub folder
        const row = navRow(f, sub ? "folder" : ICONS[f.type] ?? "folder", sub);
        const n = f.type === "Spam" && !sub ? badge("spam") : null;
        if (n) row.append(el("span", "badge", n));
        nav.append(row);
      }
    }
  }
}
/** Shows one mailbox (or all): the same view when available, else All mail. */
function pickAccount(id: string) {
  state.account = id;
  if (state.current === UNSUBSCRIBE) {
    state.unsub.account = id;
    renderFolders();
    renderUnsubscribe();
    return;
  }
  const keep = MIXED.has(state.current) || visibleFolders().some((f) => f.id.toLowerCase() === state.current.id.toLowerCase());
  openFolder(keep ? state.current : ALL_MAIL);
}
function notifyNewMail(all: Mail[]) {
  if (platform.onAndroid()) return;   // the phone apps (Android, iPhone): the server's push shows them there
  if (!notifyRules.on || (notifyRules.quietOn && inQuietHours(notifyRules.quietFrom, notifyRules.quietTo))) return;
  const fresh = all.filter((m) => !notifyRules.muted.includes(m.account)).sort((a, b) => a.time - b.time);
  if (!fresh.length) return;
  // One notification per mail, so a click on any of them opens that mail; past a handful, the rest are one line.
  const SHOW = 4;
  for (const m of fresh.slice(-SHOW)) {
    const from = m.from || m.fromAddress || "New message";
    const subj = m.subject || "(no subject)";
    const to = state.accounts.length > 1 ? ` · ${accountOf(m.account)?.email ?? ""}` : "";
    void platform.notify(from + to, m.summary ? `${subj} — ${m.summary}` : subj, {
      account: m.account, folderId: m.folderId, id: m.id, from, subject: subj,
    });
  }
  if (fresh.length > SHOW) {
    const rest = fresh.slice(0, -SHOW);
    void platform.notify(`${rest.length} more new message${rest.length === 1 ? "" : "s"}`,
      rest.slice(-3).map((m) => `${m.from || m.fromAddress}: ${m.subject || "(no subject)"}`).join("\n"));
  }
}

async function countUnread(refreshList = true) {
  if (!state.accounts.length || folderOperation) return;
  const seq = ++unreadCountSeq;
  try {
    const page = (await api<Page>(`api/messages?${qs({ account: ALL, folder: "unread", limit: "200" })}`)).messages;
    if (folderOperation || seq !== unreadCountSeq) return;
    state.unreadList = page;
    tally("unread", page);
    renderFolders();
    renderCategoryTabs();
    platform.setBadge(page.length);
    if (seenUnread === null) {
      seenUnread = new Set(page.map(keyOf));
      return;
    }
    const fresh = page.filter((m) => !seenUnread!.has(keyOf(m)));
    for (const m of page) seenUnread.add(keyOf(m));
    if (fresh.length) {
      notifyNewMail(fresh);
      if (refreshList && $("reader").hidden && $("unsubview").hidden && !state.selected.size && !state.loading && state.current !== SEARCH && state.messages.length <= PAGE && $("list").scrollTop <= 40) {
        load(true, true);
      }
    }
  } catch { /* the badges stay as they were */ }
}
async function countImportant() {
  if (!state.accounts.length) return;
  try {
    tally("important", (await api<Page>(`api/messages?${qs({ account: ALL, folder: "important", limit: "200" })}`)).messages);
    renderFolders();
  } catch { /* the badges stay as they were */ }
}

/** Unread mail in Spam (Zoho's folder list carries no counts, so it is counted from a page like Unread). */
async function countSpam() {
  const path = [...state.folders.values()].flat().find((f) => f.type === "Spam")?.path;
  if (!state.accounts.length || !path || folderOperation) return;
  const seq = ++spamCountSeq;
  try {
    const unread = (await api<Page>(`api/messages?${qs({ account: ALL, folder: `p:${path}`, limit: "200" })}`)).messages.filter((m) => m.unread);
    if (folderOperation || seq !== spamCountSeq) return;
    spamUnread = new Set(unread.map(keyOf));
    tally("spam", unread, unread.length === 200);
    renderFolders();
  } catch { /* the badges stay as they were */ }
}

function openFolder(f: Folder) {
  // A mailbox that is gone (removed in Settings) takes its folders with it.
  if (state.account !== ALL && !accountOf(state.account)) state.account = ALL;
  state.current = f;
  state.selected.clear();
  $("unsubview").hidden = true;
  if (f !== SEARCH) { state.query = ""; $<HTMLInputElement>("q").value = ""; }
  $("q-clear").hidden = f !== SEARCH;
  const where = state.account !== ALL && state.accounts.length > 1 ? accountOf(state.account)?.email ?? "" : "";
  for (const id of ["title", "mobile-title"]) $(id).replaceChildren(f.name, ...(where ? [el("span", "detail", where)] : []));
  closeContextMenu();
  closeReader();
  renderFolders();
  renderCategoryTabs();
  load(true);
}

// ---------- category tabs: Primary, April, GitHub, Promotions, custom tabs, All ----------
function tabLabel(id: string): string {
  if (id === PRIMARY_TAB) return "Primary";
  if (id === ALL_TAB) return "All";
  return state.categories.tabs.find((t) => t.id === id)?.name ?? id;
}

function categoryUnreadCounts(): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of state.unreadList) {
    if (state.account !== ALL && m.account !== state.account) continue;
    const cat = classifyMail(m, state.categories);
    out.set(cat, (out.get(cat) ?? 0) + 1);
  }
  return out;
}

function renderCategoryTabs() {
  const bar = $("cat-tabs");
  const show = state.accounts.length > 0 && TABBED.has(state.current);
  bar.hidden = !show;
  if (!show) return;
  const unreadByTab = categoryUnreadCounts();
  const totalUnread = [...unreadByTab.values()].reduce((a, b) => a + b, 0);
  const items: { id: string; name: string; count: number; editable: boolean }[] = [
    { id: PRIMARY_TAB, name: "Primary", count: unreadByTab.get(PRIMARY_TAB) ?? 0, editable: false },
    ...state.categories.tabs.map((t) => ({ id: t.id, name: t.name, count: unreadByTab.get(t.id) ?? 0, editable: true })),
    { id: ALL_TAB, name: "All", count: totalUnread, editable: false },
  ];
  const nodes: HTMLElement[] = items.map((item) => {
    const active = state.category === item.id;
    const btn = el("button", "cat-tab" + (active ? " on" : ""));
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(active));
    btn.append(el("span", null, item.name));
    if (item.count > 0 && item.id !== ALL_TAB) btn.append(el("span", "tab-count", String(item.count)));
    btn.onclick = () => {
      if (state.category === item.id) return;
      state.category = item.id;
      state.selected.clear();
      $("list").scrollTop = 0;
      renderCategoryTabs();
      load(true);
    };
    if (item.editable) {
      btn.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropContextMenu();
        const menu = $("ctx");
        menu.replaceChildren(
          el("div", "t", item.name),
          ctxItem("edit", `Edit "${item.name}"`, () => openTabModal(item.id)),
          el("div", "sep"),
          ctxItem("trash", `Delete "${item.name}"`, () => void deleteCategoryTab(item.id, item.name), "danger"),
        );
        placeMenu(menu, e);
      };
    }
    return btn;
  });
  const add = el("button", "cat-tab-add");
  add.type = "button";
  add.append(icon("plus"));
  add.title = "Add or edit category tabs";
  add.setAttribute("aria-label", "Add or edit category tabs");
  add.onclick = () => openTabModal();
  nodes.push(add);
  bar.replaceChildren(...nodes);
}

async function deleteCategoryTab(id: string, name: string) {
  if (!(await ask({ title: `Delete "${name}" tab?`, text: "Its messages stay in your mail and move back to Primary or the next matching tab.", ok: "Delete tab", danger: true }))) return;
  try {
    const next: UserCategories = {
      tabs: state.categories.tabs.filter((t) => t.id !== id),
      primarySenders: [...state.categories.primarySenders],
    };
    state.categories = await post<UserCategories>("api/categories", next);
    if (state.category === id) state.category = PRIMARY_TAB;
    renderCategoryTabs();
    if (TABBED.has(state.current)) load(true);
    toast(`Deleted "${name}" tab`);
  } catch (e) {
    toast(`Couldn't delete tab: ${(e as Error).message}`);
  }
}

async function moveSendersToTab(senders: string[], targetTabId: string) {
  const unique = [...new Set(senders.map((s) => s.trim().toLowerCase()).filter(Boolean))];
  if (!unique.length) return;
  try {
    for (const sender of unique) {
      state.categories = await post<UserCategories>("api/categories", { action: "move", sender, tab: targetTabId });
    }
    const targetName = tabLabel(targetTabId);
    renderCategoryTabs();
    if (TABBED.has(state.current) && state.category !== ALL_TAB && state.category !== targetTabId) {
      const moved = new Set(unique);
      state.messages = state.messages.filter((m) => !moved.has((m.fromAddress || "").trim().toLowerCase()));
      renderList();
    } else if (TABBED.has(state.current)) {
      load(true, true);
    }
    toast(unique.length === 1 ? `Moved ${unique[0]} to ${targetName}` : `Moved ${unique.length} senders to ${targetName}`);
  } catch (e) {
    toast(`Couldn't update tab rules: ${(e as Error).message}`);
  }
}

// ---------- category tab editor modal ----------
let tabDraft: UserCategories = defaultCategories();
let editingTabIdx = 0; // -1 means adding a new tab
const splitRuleList = (s: string) => s.split(/[\n,]/).map((x) => x.trim().toLowerCase()).filter(Boolean);

function syncEditorFromInputs(): boolean {
  const name = $<HTMLInputElement>("tab-name").value.trim();
  const senders = splitRuleList($<HTMLTextAreaElement>("tab-senders").value);
  const subjects = splitRuleList($<HTMLTextAreaElement>("tab-subjects").value);
  const promo = $("tab-promo").classList.contains("on");
  if (editingTabIdx === -1) {
    if (!name) return false;
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `tab-${Date.now()}`;
    tabDraft.tabs.push({ id, name, senders, subjects, ...(promo ? { promo: true } : {}) });
    editingTabIdx = tabDraft.tabs.length - 1;
    return true;
  }
  const cur = tabDraft.tabs[editingTabIdx];
  if (!cur) return true;
  if (!name) return false;
  cur.name = name;
  cur.senders = senders;
  cur.subjects = subjects;
  if (promo) cur.promo = true;
  else delete cur.promo;
  return true;
}

function renderTabEditor() {
  const pick = $("tab-pick");
  const btns: HTMLElement[] = tabDraft.tabs.map((t, idx) => {
    const b = el("button", idx === editingTabIdx ? "on" : null, t.name);
    b.type = "button";
    b.onclick = () => {
      if (editingTabIdx >= 0) syncEditorFromInputs();
      editingTabIdx = idx;
      renderTabEditor();
    };
    return b;
  });
  const add = el("button", editingTabIdx === -1 ? "on" : null);
  add.type = "button";
  add.append(icon("plus"), document.createTextNode("New tab"));
  add.onclick = () => {
    if (editingTabIdx >= 0) syncEditorFromInputs();
    editingTabIdx = -1;
    renderTabEditor();
    $("tab-name").focus();
  };
  btns.push(add);
  pick.replaceChildren(...btns);

  const cur: CategoryTab | null = editingTabIdx >= 0 ? (tabDraft.tabs[editingTabIdx] ?? null) : null;
  $<HTMLInputElement>("tab-name").value = cur?.name ?? "";
  $<HTMLTextAreaElement>("tab-senders").value = cur ? cur.senders.join(", ") : "";
  $<HTMLTextAreaElement>("tab-subjects").value = cur ? cur.subjects.join(", ") : "";
  const promoOn = Boolean(cur?.promo);
  const sw = $("tab-promo");
  sw.classList.toggle("on", promoOn);
  sw.setAttribute("aria-checked", String(promoOn));
  $("tab-del").hidden = !cur;
  $("tab-error").hidden = true;

  const pBox = $("tab-primary-box");
  pBox.hidden = !tabDraft.primarySenders.length;
  $("tab-primary-chips").replaceChildren(...tabDraft.primarySenders.map((addr) => {
    const chip = el("span", "m-chip", addr);
    const x = el("button", null);
    x.type = "button";
    x.append(icon("x"));
    x.title = `Remove ${addr} from Primary override`;
    x.setAttribute("aria-label", x.title);
    x.onclick = () => {
      tabDraft.primarySenders = tabDraft.primarySenders.filter((s) => s !== addr);
      renderTabEditor();
    };
    chip.append(x);
    return chip;
  }));
}

function openTabModal(focusId?: string) {
  dropContextMenu();
  tabDraft = {
    tabs: state.categories.tabs.map((t) => ({ ...t, senders: [...t.senders], subjects: [...t.subjects] })),
    primarySenders: [...state.categories.primarySenders],
  };
  const idx = focusId ? tabDraft.tabs.findIndex((t) => t.id === focusId) : -1;
  editingTabIdx = idx >= 0 ? idx : (tabDraft.tabs.length ? 0 : -1);
  renderTabEditor();
  $("tab-modal").hidden = false;
  $("tab-name").focus();
}
const closeTabModal = () => { $("tab-modal").hidden = true; };

$("tab-promo").onclick = () => {
  const sw = $("tab-promo");
  const next = !sw.classList.contains("on");
  sw.classList.toggle("on", next);
  sw.setAttribute("aria-checked", String(next));
};
$("tab-close").onclick = closeTabModal;
$("tab-cancel").onclick = closeTabModal;
$("tab-modal").onclick = (e) => { if (e.target === $("tab-modal")) closeTabModal(); };
$("tab-del").onclick = () => {
  if (editingTabIdx < 0) return;
  tabDraft.tabs.splice(editingTabIdx, 1);
  editingTabIdx = tabDraft.tabs.length ? Math.min(editingTabIdx, tabDraft.tabs.length - 1) : -1;
  renderTabEditor();
};
$("tab-reset").onclick = async () => {
  if (!(await ask({ title: "Reset tabs to defaults?", text: "Restores April, GitHub and Promotions tabs and clears custom rules.", ok: "Reset" }))) return;
  try {
    state.categories = await post<UserCategories>("api/categories", { action: "reset" });
    state.category = PRIMARY_TAB;
    closeTabModal();
    renderCategoryTabs();
    if (TABBED.has(state.current)) load(true);
    toast("Reset tabs to defaults");
  } catch (e) {
    $("tab-error").textContent = (e as Error).message;
    $("tab-error").hidden = false;
  }
};
$("tab-form").onsubmit = async (e) => {
  e.preventDefault();
  $("tab-error").hidden = true;
  if (editingTabIdx === -1 && !$<HTMLInputElement>("tab-name").value.trim() && tabDraft.tabs.length) {
    // Allow saving after deleting a tab without adding a blank new one.
  } else if (!syncEditorFromInputs()) {
    $("tab-error").textContent = "Enter a tab name.";
    $("tab-error").hidden = false;
    $("tab-name").focus();
    return;
  }
  const btn = $<HTMLButtonElement>("tab-save");
  btn.disabled = true;
  btn.textContent = "Saving…";
  try {
    state.categories = await post<UserCategories>("api/categories", tabDraft);
    if (state.category !== PRIMARY_TAB && state.category !== ALL_TAB && !state.categories.tabs.some((t) => t.id === state.category)) {
      state.category = PRIMARY_TAB;
    }
    closeTabModal();
    renderCategoryTabs();
    if (TABBED.has(state.current)) load(true);
    toast("Category tabs saved");
  } catch (err) {
    $("tab-error").textContent = (err as Error).message;
    $("tab-error").hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Save";
  }
};
document.addEventListener("keydown", (e) => {
  if ($("tab-modal").hidden) return;
  e.stopImmediatePropagation();
  if (e.key === "Escape") { e.preventDefault(); closeTabModal(); }
}, true);

// ---------- unsubscribe view: per-email list of subscribed services ----------
const unsubKey = (s: Pick<SubscriptionService, "account" | "sender">) => `${s.account}:${s.sender}`;
const isServiceActive = (s: SubscriptionService) => !s.unsubscribedAt || Boolean(s.stillEmailing);

function visibleSubscriptions(): SubscriptionService[] {
  const q = state.unsub.query.trim().toLowerCase();
  return state.unsub.services.filter((s) => {
    if (state.unsub.account !== ALL && s.account !== state.unsub.account) return false;
    if (!q) return true;
    return s.name.toLowerCase().includes(q)
      || s.sender.toLowerCase().includes(q)
      || s.domain.toLowerCase().includes(q)
      || s.latestSubject.toLowerCase().includes(q);
  });
}

async function openUnsubscribe(forceRefresh = false) {
  if (state.account !== ALL && !accountOf(state.account)) state.account = ALL;
  state.current = UNSUBSCRIBE;
  state.unsub.account = state.account;
  closeContextMenu();
  closeLightbox();
  state.open = null;
  $("reader").hidden = true;
  $("listview").hidden = true;
  $("unsubview").hidden = false;
  renderFolders();
  renderUnsubscribe();
  if (forceRefresh || !state.unsub.loaded) await loadSubscriptions(forceRefresh);
}

async function loadSubscriptions(refresh = false) {
  if (!state.accounts.length || state.unsub.loading) return;
  state.unsub.loading = true;
  renderUnsubscribe();
  sync("Scanning subscriptions…", "var(--faint)");
  try {
    const r = await api<{ services: SubscriptionService[]; errors: { account: string; email: string; error: string }[] }>(
      `api/subscriptions?${qs({ account: ALL, ...(refresh ? { refresh: "1" } : {}) })}`,
    );
    state.unsub.services = r.services;
    state.unsub.errors = r.errors;
    state.unsub.loaded = true;
    const validKeys = new Set(r.services.filter(isServiceActive).map(unsubKey));
    for (const k of state.unsub.selected) if (!validKeys.has(k)) state.unsub.selected.delete(k);
    synced();
  } catch (e) {
    sync("Offline", "var(--orange)");
    state.unsub.errors = [{ account: "", email: "", error: (e as Error).message }];
  } finally {
    state.unsub.loading = false;
    renderFolders();
    renderUnsubscribe();
  }
}

function renderUnsubAccounts() {
  const bar = $("u-accounts");
  const show = state.accounts.length > 1;
  bar.hidden = !show;
  if (!show) return;
  const activeCount = (acctId: string) => state.unsub.services.filter((s) => (acctId === ALL || s.account === acctId) && isServiceActive(s)).length;
  const makeTab = (id: string, text: string, useDot: boolean) => {
    const on = state.unsub.account === id;
    const btn = el("button", "cat-tab" + (on ? " on" : ""));
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(on));
    if (useDot) btn.append(dot(id));
    btn.append(el("span", null, text));
    const n = activeCount(id);
    if (n > 0) btn.append(el("span", "tab-count", String(n)));
    btn.onclick = () => {
      state.unsub.account = id;
      renderUnsubscribe();
    };
    return btn;
  };
  bar.replaceChildren(
    makeTab(ALL, "All accounts", false),
    ...state.accounts.map((a) => makeTab(a.id, a.email, true)),
  );
}

function renderUnsubManual() {
  const box = $("u-manual");
  const links = state.unsub.manualLinks;
  box.hidden = !links.length;
  if (!links.length) return;
  const head = el("div", "u-manual-head");
  head.append(el("span", null, `Finish in browser (${links.length})`), el("span", "grow"));
  const dismiss = el("button", "m-btn subtle compact", "Dismiss");
  dismiss.type = "button";
  dismiss.onclick = () => { state.unsub.manualLinks = []; renderUnsubManual(); };
  head.append(dismiss);
  const list = el("div", "u-manual-list");
  for (const item of links) {
    const btn = el("button", "m-btn compact");
    btn.type = "button";
    btn.append(icon("external"), document.createTextNode(item.name));
    btn.title = `${item.sender} — open unsubscribe page`;
    btn.onclick = async () => {
      void platform.openUrl(item.url);
      await post("api/unsubscribe", {
        items: [{ account: item.account, sender: item.sender, name: item.name, url: item.url }],
        markUrlOpened: true,
      }).catch(() => {});
      const svc = state.unsub.services.find((s) => s.account === item.account && s.sender === item.sender);
      if (svc) { svc.unsubscribedAt = Date.now(); svc.unsubscribedMethod = "url"; svc.stillEmailing = false; }
      state.unsub.manualLinks = state.unsub.manualLinks.filter((x) => !(x.account === item.account && x.sender === item.sender));
      renderFolders();
      renderUnsubscribe();
    };
    list.append(btn);
  }
  box.replaceChildren(head, list);
}

function unsubRow(s: SubscriptionService): HTMLElement {
  const key = unsubKey(s);
  const active = isServiceActive(s);
  const busy = state.unsub.busy.has(key);
  const picked = state.unsub.selected.has(key);
  const row = el("div", "unsub-row" + (!active ? " done" : "") + (picked ? " selected" : ""));

  const box = el("label", "check pick");
  box.title = active ? "Select service" : "Already unsubscribed";
  const cb = el("input");
  cb.type = "checkbox";
  cb.checked = picked;
  cb.disabled = !active || busy;
  box.append(cb, el("span"));
  cb.onchange = () => {
    if (cb.checked) state.unsub.selected.add(key);
    else state.unsub.selected.delete(key);
    renderUnsubscribe();
  };

  const info = el("div", "u-info");
  const head = el("div", "u-head");
  head.append(el("span", "u-name", s.name));
  if (s.unsubscribedAt && !s.stillEmailing) {
    head.append(el("span", "m-chip u-chip-done", "Unsubscribed"));
  } else {
    if (s.stillEmailing) head.append(el("span", "m-chip u-chip-warn", "Still emailing"));
    const mCls = s.method === "one-click" ? "u-chip-auto" : s.method === "mailto" ? "u-chip-mail" : "u-chip-web";
    const mTxt = s.method === "one-click" ? "One-click" : s.method === "mailto" ? "Email" : "Web link";
    head.append(el("span", `m-chip ${mCls}`, mTxt));
  }
  const meta = el("div", "u-meta", `${s.sender} · ${s.count} ${s.count === 1 ? "email" : "emails"} · Last ${when(s.latestTime)}`);
  const subj = el("div", "u-subj", s.latestSubject);
  info.append(head, meta, subj);

  const acts = el("div", "u-acts");
  const view = el("button", "m-ibtn compact");
  view.type = "button";
  view.append(icon("search"));
  view.title = `View emails from ${s.sender}`;
  view.setAttribute("aria-label", view.title);
  view.onclick = () => {
    state.before = { account: state.account, folder: UNSUBSCRIBE };
    state.account = s.account;
    state.query = `from:${s.sender}`;
    $<HTMLInputElement>("q").value = state.query;
    openFolder(SEARCH);
  };
  acts.append(view);

  if (s.messageIds.length) {
    const trash = el("button", "m-btn subtle compact danger");
    trash.type = "button";
    trash.append(icon("trash"));
    trash.title = `Move ${s.messageIds.length} recent email${s.messageIds.length === 1 ? "" : "s"} to Trash`;
    trash.setAttribute("aria-label", trash.title);
    trash.disabled = busy;
    trash.onclick = () => void trashSenderMail(s);
    acts.append(trash);
  }

  const btn = el("button", active ? (s.method === "url" ? "m-btn compact" : "m-btn primary compact") : "m-btn subtle compact");
  btn.type = "button";
  btn.disabled = busy || !active;
  if (busy) btn.textContent = "Working…";
  else if (!active) btn.textContent = "Unsubscribed";
  else if (s.stillEmailing) btn.textContent = "Unsubscribe again";
  else if (s.method === "url") btn.append(icon("external"), document.createTextNode("Unsubscribe"));
  else btn.textContent = "Unsubscribe";
  btn.onclick = () => void unsubscribeServices([s], false, true);
  acts.append(btn);

  row.append(box, info, acts);
  return row;
}

function renderUnsubscribe() {
  if ($("unsubview").hidden) return;
  const where = state.unsub.account !== ALL && state.accounts.length > 1 ? accountOf(state.unsub.account)?.email ?? "" : "";
  for (const id of ["u-title", "mobile-title"]) $(id).replaceChildren("Unsubscribe", ...(where ? [el("span", "detail", where)] : []));
  renderUnsubAccounts();
  renderUnsubManual();

  const items = visibleSubscriptions();
  const active = items.filter(isServiceActive);
  const doneCount = items.length - active.length;
  const selectedActive = active.filter((s) => state.unsub.selected.has(unsubKey(s)));

  const allCb = $<HTMLInputElement>("u-all");
  allCb.disabled = !active.length;
  allCb.checked = active.length > 0 && selectedActive.length === active.length;
  allCb.indeterminate = selectedActive.length > 0 && selectedActive.length < active.length;

  const bar = $("u-bar");
  bar.hidden = !items.length;
  if (items.length) {
    bar.replaceChildren();
    if (selectedActive.length) {
      bar.append(el("span", "u-stat", `${selectedActive.length} selected`));
      const go = el("button", "m-btn primary compact", `Unsubscribe (${selectedActive.length})`);
      go.type = "button";
      go.onclick = () => void unsubscribeServices(selectedActive, false, false);
      const goTrash = el("button", "m-btn danger compact", "Unsubscribe & Trash");
      goTrash.type = "button";
      goTrash.onclick = () => void unsubscribeServices(selectedActive, true, false);
      const clear = el("button", "m-ibtn compact");
      clear.type = "button";
      clear.append(icon("x"));
      clear.title = "Clear selection";
      clear.setAttribute("aria-label", "Clear selection");
      clear.onclick = () => { state.unsub.selected.clear(); renderUnsubscribe(); };
      bar.append(go, goTrash, el("span", "grow"), clear);
    } else {
      const stat = el("span", "u-stat");
      stat.append(el("b", null, String(active.length)), document.createTextNode(` active${doneCount ? ` · ${doneCount} unsubscribed` : ""}`));
      bar.append(stat, el("span", "grow"));
      if (active.length) {
        const allBtn = el("button", "m-btn danger compact", `Unsubscribe all (${active.length})`);
        allBtn.type = "button";
        allBtn.onclick = () => void unsubscribeServices(active, false, false);
        bar.append(allBtn);
      }
    }
  }

  const list = $("u-list");
  list.replaceChildren();
  if (state.unsub.loading && !state.unsub.loaded) {
    list.append(el("div", "empty", "Scanning your mailboxes for subscribed services…"));
    return;
  }
  for (const err of state.unsub.errors) {
    list.append(el("div", "error", err.email ? `${err.email}: ${err.error}` : `Couldn't scan subscriptions: ${err.error}`));
  }
  if (!items.length) {
    list.append(el("div", "empty", state.unsub.query.trim()
      ? `No services match "${state.unsub.query.trim()}".`
      : "No subscribed services found in recent mail."));
    return;
  }

  const grouped = state.unsub.account === ALL && state.accounts.length > 1;
  if (!grouped) {
    for (const s of items) list.append(unsubRow(s));
    return;
  }
  const byAccount = new Map<string, SubscriptionService[]>();
  for (const s of items) byAccount.set(s.account, [...(byAccount.get(s.account) ?? []), s]);
  for (const a of state.accounts) {
    const group = byAccount.get(a.id);
    if (!group?.length) continue;
    const groupActive = group.filter(isServiceActive);
    const header = el("div", "u-acct-head");
    const title = el("div", "m-section");
    title.append(dot(a.id), el("span", null, `${a.email} · ${groupActive.length} active`));
    header.append(title);
    if (groupActive.length) {
      const btn = el("button", "m-btn subtle compact danger", `Unsubscribe all (${groupActive.length})`);
      btn.type = "button";
      btn.onclick = () => void unsubscribeServices(groupActive, false, false);
      header.append(btn);
    }
    list.append(header);
    for (const s of group) list.append(unsubRow(s));
  }
}

async function unsubscribeServices(list: SubscriptionService[], trashExisting: boolean, single: boolean) {
  if (!list.length) return;
  const autoCount = list.filter((s) => s.method === "one-click" || s.method === "mailto").length;
  const webCount = list.length - autoCount;
  if (!single || trashExisting) {
    const details: string[] = [];
    if (autoCount) details.push(`${autoCount} will unsubscribe automatically.`);
    if (webCount) details.push(`${webCount} need a browser link to finish.`);
    if (trashExisting) details.push("Recent emails from automatically unsubscribed senders will move to Trash.");
    if (!(await ask({
      title: list.length === 1 ? `Unsubscribe from ${list[0]!.name}?` : `Unsubscribe from ${list.length} services?`,
      text: details.join(" "),
      ok: trashExisting ? "Unsubscribe & Trash" : list.length === 1 ? "Unsubscribe" : `Unsubscribe (${list.length})`,
      danger: trashExisting || list.length > 1,
    }))) return;
  }

  for (const s of list) state.unsub.busy.add(unsubKey(s));
  renderUnsubscribe();
  sync("Unsubscribing…", "var(--faint)");
  try {
    const r = await post<{
      results: { account: string; sender: string; status: "unsubscribed" | "open" | "failed"; method?: "one-click" | "mailto" | "url"; url?: string; error?: string; trashed?: number }[];
    }>("api/unsubscribe", {
      items: list.map((s) => ({
        account: s.account,
        sender: s.sender,
        name: s.name,
        sampleId: s.sampleId,
        sampleFolderId: s.sampleFolderId,
        oneClick: s.oneClick,
        url: s.url,
        mailto: s.mailto,
        messageIds: s.messageIds,
      })),
      trashExisting,
      markUrlOpened: single,
    });
    let done = 0, failed = 0, trashed = 0;
    const manual: { account: string; sender: string; name: string; url: string }[] = [];
    for (const res of r.results) {
      const svc = state.unsub.services.find((s) => s.account === res.account && s.sender === res.sender);
      const k = unsubKey(res);
      if (res.status === "unsubscribed") {
        done++;
        trashed += res.trashed ?? 0;
        if (svc) { svc.unsubscribedAt = Date.now(); svc.unsubscribedMethod = res.method ?? "one-click"; svc.stillEmailing = false; }
        state.unsub.selected.delete(k);
      } else if (res.status === "open" && res.url) {
        if (single) {
          void platform.openUrl(res.url);
          if (svc) { svc.unsubscribedAt = Date.now(); svc.unsubscribedMethod = "url"; svc.stillEmailing = false; }
          state.unsub.selected.delete(k);
          done++;
        } else {
          manual.push({ account: res.account, sender: res.sender, name: svc?.name ?? res.sender, url: res.url });
        }
      } else {
        failed++;
      }
    }
    if (manual.length) {
      const seen = new Set(state.unsub.manualLinks.map((x) => `${x.account}:${x.sender}`));
      for (const m of manual) if (!seen.has(`${m.account}:${m.sender}`)) state.unsub.manualLinks.push(m);
    }
    synced();
    const parts: string[] = [];
    if (done) parts.push(single && list[0]!.method === "url" ? `Opened ${list[0]!.name}'s unsubscribe page` : `Unsubscribed from ${done} ${done === 1 ? "service" : "services"}`);
    if (trashed) parts.push(`trashed ${trashed} mail${trashed === 1 ? "" : "s"}`);
    if (manual.length) parts.push(`${manual.length} need browser confirmation`);
    if (failed) parts.push(`${failed} failed`);
    toast(parts.join(" · ") || "Nothing changed");
    if (trashed) void countUnread(false);
  } catch (e) {
    sync("Offline", "var(--orange)");
    toast(`Couldn't unsubscribe: ${(e as Error).message}`);
  } finally {
    for (const s of list) state.unsub.busy.delete(unsubKey(s));
    renderFolders();
    renderUnsubscribe();
  }
}

async function trashSenderMail(s: SubscriptionService) {
  const n = s.messageIds.length;
  if (!n) return;
  if (!(await ask({
    title: `Trash ${n} email${n === 1 ? "" : "s"} from ${s.name}?`,
    text: "They move to Trash.",
    ok: "Move to Trash",
    danger: true,
  }))) return;
  const key = unsubKey(s);
  state.unsub.busy.add(key);
  renderUnsubscribe();
  try {
    await post("api/actions", {
      action: "delete",
      items: s.messageIds.map((m) => ({ account: s.account, id: m.id, folder: m.folderId })),
    });
    s.messageIds = [];
    s.count = 0;
    toast(`Moved ${n} email${n === 1 ? "" : "s"} from ${s.name} to Trash`);
    void countUnread(false);
  } catch (e) {
    toast(`Couldn't trash emails: ${(e as Error).message}`);
  } finally {
    state.unsub.busy.delete(key);
    renderUnsubscribe();
  }
}

$<HTMLInputElement>("u-all").onchange = (e) => {
  const on = (e.target as HTMLInputElement).checked;
  for (const s of visibleSubscriptions().filter(isServiceActive)) {
    if (on) state.unsub.selected.add(unsubKey(s));
    else state.unsub.selected.delete(unsubKey(s));
  }
  renderUnsubscribe();
};
$("u-refresh").onclick = () => void loadSubscriptions(true);
$<HTMLInputElement>("u-q").oninput = () => {
  state.unsub.query = $<HTMLInputElement>("u-q").value;
  $("u-q-clear").hidden = !state.unsub.query;
  renderUnsubscribe();
};
$("u-q-clear").onclick = () => {
  state.unsub.query = "";
  $<HTMLInputElement>("u-q").value = "";
  $("u-q-clear").hidden = true;
  renderUnsubscribe();
};

// ---------- pictures: the marobotic account's own (set here, in Vault or at marobotic.dev/dashboard) ----------
const CACHE = "https://marobotic.dev/cache";
const pictures = new Map<string, Promise<string | null>>();
/** The picture's address for an email (found by its sha256, like Gravatar), or null when there is none. */
function pictureOf(email: string, fresh = false): Promise<string | null> {
  const key = email.trim().toLowerCase();
  if (!fresh && pictures.has(key)) return pictures.get(key)!;
  const p = (async () => {
    if (!key || !crypto.subtle) return null;
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const url = `${CACHE}/avatar/${[...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")}?t=${fresh ? Date.now() : Date.now() >> 16}`;
    return new Promise<string | null>((done) => { const i = new Image(); i.onload = () => done(url); i.onerror = () => done(null); i.src = url; });
  })();
  pictures.set(key, p);
  return p;
}
/** The picture in `node`, or `none` until, or unless, there is one. */
async function showPicture(node: HTMLElement, email: string, none: Element = figure()): Promise<boolean> {
  node.replaceChildren(none);
  const url = await pictureOf(email);
  if (!url) return false;
  const img = new Image();
  img.alt = "";
  img.src = url;
  node.replaceChildren(img);
  return true;
}
/** A mailbox: its picture, or its provider's logo. */
const showMailbox = (node: HTMLElement, a: Account) => showPicture(node, a.email, mark(a.provider ?? "zoho"));
async function setPicture(image: Blob | null) {
  try {
    await api("api/avatar", { method: image ? "POST" : "DELETE", ...(image ? { body: image, headers: { "content-type": image.type || "application/octet-stream" } } : {}) });
    await pictureOf(state.me, true);
    showMyPicture();
    renderFolders();
    toast(image ? "Picture saved; the other apps show it within a few minutes" : "Picture removed");
  } catch (e) {
    toast((e as Error).message);
  }
}
function showMyPicture() {
  void showPicture($("me"), state.me);
  void showPicture($("s-pic"), state.me).then((has) => { $("s-pic-del").hidden = !has; });
}
$("me").onclick = () => openSettings();
$("s-pic-set").onclick = () => $("s-pic-file").click();
$<HTMLInputElement>("s-pic-file").onchange = (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = "";
  if (f) void setPicture(f);
};
$("s-pic-del").onclick = () => void setPicture(null);

// ---------- the list ----------
const moreBox = $("more").parentElement!;
function renderList() {
  closeContextMenu();
  const list = $("list");
  list.replaceChildren();
  if (!state.messages.length) {
    const tabName = TABBED.has(state.current) && state.category !== ALL_TAB ? tabLabel(state.category) : "";
    const none = state.current === UNREAD ? (tabName ? `No unread mail in ${tabName}.` : "You're all caught up.")
      : state.current === ALL_MAIL ? (tabName ? `No recent mail in ${tabName}.` : "No mail yet.")
      : state.current === IMPORTANT ? "Nothing marked important yet."
      : state.current === SEARCH ? `Nothing matches "${state.query}".`
      : "Nothing in this folder.";
    const empty = el("div", "empty", state.loading ? "Loading…" : none);
    if (!state.loading && !state.done && state.next) {
      const moreBtn = el("button", "m-btn compact", "Check older mail");
      moreBtn.type = "button";
      moreBtn.style.marginTop = "12px";
      moreBtn.onclick = () => void load(false);
      empty.append(document.createElement("br"), moreBtn);
    }
    list.append(empty);
  }
  let group: string | null = null;
  state.messages.forEach((m) => {
    const g = dayGroup(m.time);
    if (g !== group) list.append(el("div", "m-section group", (group = g)));
    list.append(row(m));
  });
  list.append(moreBox);   // "Loading more" ends the list while there is more to come
  renderBulk();
}
// The next page comes in before the bottom does: once the end is within a screen and a half.
function nearBottom() {
  const list = $("list");
  return list.scrollHeight - list.scrollTop - list.clientHeight < Math.max(900, list.clientHeight * 1.5);
}
function loadMoreIfNear() {
  if (!state.done && !state.loading && state.messages.length && nearBottom()) load(false);
}
$("list").addEventListener("scroll", loadMoreIfNear, { passive: true });

const flipping = new Set<string>();
function row(m: Mail) {
  const key = keyOf(m);
  const r = el("div", "mail" + (m.unread ? " unread" : "") + (state.selected.has(key) ? " selected" : ""));
  r.dataset.key = key;
  r.title = `${m.fromAddress}
${new Date(m.time).toLocaleString()}${state.accounts.length > 1 ? `\nTo ${accountOf(m.account)?.email ?? ""}` : ""}`;
  // The checkbox sits in a cell as tall as the row: a click anywhere in it selects, never opens.
  const box = el("label", "check pick");
  box.title = "Select";
  const cb = el("input");
  cb.type = "checkbox";
  cb.checked = state.selected.has(key);
  box.append(cb, el("span"));
  box.onclick = (e) => e.stopPropagation();
  cb.onclick = (e) => {
    const index = state.messages.indexOf(m);
    // Shift-click selects (or clears) everything between the last clicked row and this one.
    if (e.shiftKey && state.anchor >= 0) {
      const [a, b] = [Math.min(state.anchor, index), Math.max(state.anchor, index)];
      for (const x of state.messages.slice(a, b + 1)) cb.checked ? state.selected.add(keyOf(x)) : state.selected.delete(keyOf(x));
    } else cb.checked ? state.selected.add(key) : state.selected.delete(key);
    state.anchor = index;
    renderList();
  };
  // Closed envelope = unread, open = read; a click flips it, like Zoho's.
  const env = el("button", "env");
  env.append(icon(m.unread ? "mail" : "mail-open"));
  env.type = "button";
  env.title = m.unread ? "Mark as read" : "Mark as unread";
  env.setAttribute("aria-label", env.title);
  env.onclick = async (e) => {
    e.stopPropagation();
    if (flipping.has(key)) return;            // a second click before the provider answers would undo the first
    flipping.add(key);
    try { await act(m.unread ? "read" : "unread", [m], true); } finally { flipping.delete(key); }
  };

  const who = SENT_LIKE.has(typeOf(m)) && m.to ? m.to.replace(/<[^>]*>/g, "").trim() || m.to : m.from;
  const text = el("div", "text");
  if (m.flagged) {
    const star = el("button", "star");
    star.append(icon("star", "fill"));
    star.type = "button";
    star.title = "Remove from Important";
    star.setAttribute("aria-label", star.title);
    star.onclick = async (e) => {
      e.stopPropagation();
      if (flipping.has(key)) return;
      flipping.add(key);
      try { await act("unimportant", [m], true); } finally { flipping.delete(key); }
    };
    text.append(star);
  }
  const subject = el("span", "subject", m.subject || "(no subject)");
  const summary = el("span", "summary", m.summary ? "  " + m.summary : "");
  subject.dir = summary.dir = "auto";
  text.append(subject, summary);
  const info = el("div", "side-info");
  if (MIXED.has(state.current)) {
    const f = folderOf(m);
    if (f && (state.current !== ALL_MAIL || f.type !== "Inbox")) info.append(el("span", "m-chip", f.name));
  }
  if (m.threadCount > 1) info.append(el("span", "count", `(${m.threadCount})`));
  if (m.attachment) info.append(icon("clip"));
  info.append(el("span", null, when(m.time)));
  const from = el("span", "from");
  if (state.accounts.length > 1 && state.account === ALL) from.append(dot(m.account));
  from.append(document.createTextNode(who));
  from.dir = "auto";
  r.append(box, env, from, text, info);
  r.onclick = () => openMessage(m);
  r.oncontextmenu = (e) => openContextMenu(e, m, r);
  r.draggable = finePointer.matches; // on a touch screen a held row opens its menu instead of lifting
  r.ondragstart = (e) => startDrag(e, m, r);
  r.ondragend = endDrag;
  return r;
}

// ---------- drag and drop ----------
// A mail (or the selection it belongs to) dragged onto Unread, Important or Trash in the sidebar, or onto the
// bin that shows over the list while dragging.
let dragged: Mail[] = [];
const DRAG_TYPE = "application/x-letterbox-mail";
function startDrag(e: DragEvent, m: Mail, rowEl: HTMLElement) {
  closeContextMenu();
  dragged = state.selected.has(keyOf(m)) && state.selected.size > 1
    ? state.messages.filter((x) => state.selected.has(keyOf(x)))
    : [m];
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(DRAG_TYPE, String(dragged.length));
    e.dataTransfer.setData("text/plain", dragged.map((x) => x.subject || "(no subject)").join("\n"));
    if (dragged.length > 1) {
      const ghost = el("div", "drag-ghost", `${dragged.length} messages`);
      document.body.append(ghost);
      e.dataTransfer.setDragImage(ghost, 16, 16);
      setTimeout(() => ghost.remove(), 0);
    }
  }
  rowEl.classList.add("dragging");
  const bin = $("drop-trash"), list = $("list").getBoundingClientRect();
  bin.style.left = `${list.left + list.width / 2}px`;
  bin.querySelector(".lbl")!.textContent = dragged.some((x) => ["Trash", "Spam"].includes(typeOf(x))) ? "Delete forever" : "Move to Trash";
  bin.hidden = false;
  document.body.classList.add("dragging-mail");
}
function endDrag() {
  dragged = [];
  $("drop-trash").hidden = true;
  document.body.classList.remove("dragging-mail");
  for (const n of document.querySelectorAll(".dragging, .drop-over")) n.classList.remove("dragging", "drop-over");
}
/** Makes `target` take dropped mail and run `action` on it. */
function dropZone(target: HTMLElement, action: Act) {
  const ours = (e: DragEvent) => dragged.length > 0 && Boolean(e.dataTransfer?.types.includes(DRAG_TYPE));
  target.addEventListener("dragover", (e) => {
    if (!ours(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    target.classList.add("drop-over");
  });
  target.addEventListener("dragleave", (e) => {
    if (!target.contains(e.relatedTarget as Node | null)) target.classList.remove("drop-over");
  });
  target.addEventListener("drop", (e) => {
    if (!ours(e)) return;
    e.preventDefault();
    const list = dragged;
    endDrag();
    void act(action, list);
  });
}
dropZone($("drop-trash"), "delete");

// ---------- context menu ----------
let ctxRow: HTMLElement | null = null;
function closeContextMenu() { if (!held()) dropContextMenu(); }
function dropContextMenu() {
  const menu = $("ctx");
  if (!menu.hidden) menu.hidden = true;
  if (ctxRow) { ctxRow.classList.remove("ctx-open"); ctxRow = null; }
}
function ctxItem(pic: string, text: string, run: () => void, cls = "") {
  const b = el("button", "r" + (cls ? ` ${cls}` : ""));
  b.type = "button";
  b.setAttribute("role", "menuitem");
  b.append(icon(pic, cls === "gold" ? "fill" : ""), el("span", null, text));
  b.onclick = (e) => {
    e.stopPropagation();
    heldUntil = 0;
    dropContextMenu();
    run();
  };
  return b;
}
function openContextMenu(e: MouseEvent, m: Mail, rowEl: HTMLElement) {
  e.preventDefault();
  e.stopPropagation();
  dropContextMenu();
  ctxRow = rowEl;
  rowEl.classList.add("ctx-open");
  const targets = state.selected.has(keyOf(m)) && state.selected.size > 1
    ? state.messages.filter((x) => state.selected.has(keyOf(x)))
    : [m];
  const menu = $("ctx");
  menu.replaceChildren();
  const head = el("div", "t", targets.length > 1 ? `${targets.length} selected` : (m.from || m.fromAddress || m.subject || "Message"));
  menu.append(head);
  if (targets.length === 1) {
    menu.append(
      ctxItem("reply", "Reply", () => void replyMessage(m)),
      ctxItem("forward", "Forward", () => void forwardMessage(m)),
      el("div", "sep"),
    );
  }
  const allImportant = targets.every((x) => x.flagged);
  menu.append(
    allImportant
      ? ctxItem("star", "Remove from Important", () => void act("unimportant", targets))
      : ctxItem("star", "Set as Important", () => void act("important", targets), "gold"),
  );
  if (targets.some((x) => x.unread)) menu.append(ctxItem("mail-open", "Mark as read", () => void act("read", targets)));
  if (targets.some((x) => !x.unread)) menu.append(ctxItem("mail", "Mark as unread", () => void act("unread", targets)));
  const t = typeOf(targets[0]!);
  const inSpam = t === "Spam";
  const senders = targets.map((x) => x.fromAddress).filter(Boolean);
  const currentTab = classifyMail(m, state.categories);
  const openMoveSubmenu = () => {
    menu.replaceChildren(el("div", "t", "Move sender to tab"));
    const back = el("button", "r");
    back.type = "button";
    back.setAttribute("role", "menuitem");
    back.append(icon("left"), el("span", null, "Back"));
    back.onclick = (ev) => { ev.stopPropagation(); openContextMenu(e, m, rowEl); };
    menu.append(back, el("div", "sep"));
    const choices = [{ id: PRIMARY_TAB, name: "Primary" }, ...state.categories.tabs.map((tab) => ({ id: tab.id, name: tab.name }))];
    for (const c of choices) {
      menu.append(ctxItem(c.id === currentTab ? "check" : "tag", c.name, () => void moveSendersToTab(senders, c.id)));
    }
  };
  menu.append(
    ...(senders.length ? (() => {
      const row = el("button", "r");
      row.type = "button";
      row.setAttribute("role", "menuitem");
      row.append(icon("tag"), el("span", null, "Move to tab"), icon("right", "end"));
      row.onclick = (ev) => { ev.stopPropagation(); openMoveSubmenu(); };
      return [row];
    })() : []),
    inSpam
      ? ctxItem("check", "Not spam", () => void act("notspam", targets))
      : ctxItem("ban", "Move to Spam", () => void act("spam", targets)),
    el("div", "sep"),
    ctxItem("trash", t === "Trash" || inSpam ? "Delete forever" : "Delete", () => void act("delete", targets), "danger"),
  );
  placeMenu(menu, e);
}
/** Shows the menu at the pointer, kept inside the window. */
function placeMenu(menu: HTMLElement, e: MouseEvent) {
  menu.style.left = "0px";
  menu.style.top = "0px";
  menu.hidden = false;
  // offsetWidth, not its rectangle: it is still growing into place
  const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8));
  const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
}

// A folder's own menu: mark everything in it read, and empty Spam or Trash.
function openFolderMenu(e: MouseEvent, f: Folder, rowEl: HTMLElement) {
  e.preventDefault();
  e.stopPropagation();
  dropContextMenu();
  ctxRow = rowEl;
  rowEl.classList.add("ctx-open");
  const menu = $("ctx");
  menu.replaceChildren(el("div", "t", f.name));
  menu.append(ctxItem("mail-open", "Mark all as read", () => void folderAction("readall", f)));
  if (f.type === "Spam") menu.append(el("div", "sep"), ctxItem("trash", "Delete all spam", () => void folderAction("empty", f), "danger"));
  if (f.type === "Trash") menu.append(el("div", "sep"), ctxItem("trash", "Empty trash", () => void folderAction("empty", f), "danger"));
  placeMenu(menu, e);
}
type FolderItem = { account: string; id: string };
type FolderCount = { marked: number } | { deleted: number };
type FolderEvent = { type: "counting" } | { type: "start"; total: number }
  | ({ type: "progress"; total: number; items: FolderItem[] } & FolderCount)
  | ({ type: "done"; failed: string[] } & FolderCount)
  | ({ type: "error"; error: string } & FolderCount);

function setReadState(items: FolderItem[], unread: boolean) {
  const keys = new Set(items.map(keyOf));
  for (const m of state.messages) if (keys.has(keyOf(m))) m.unread = unread;
  if (state.open && keys.has(keyOf(state.open))) state.open.unread = unread;
  for (const item of items) seenUnread?.add(keyOf(item));
  for (const row of $("list").querySelectorAll<HTMLElement>(".mail")) {
    if (!keys.has(row.dataset.key ?? "")) continue;
    row.classList.toggle("unread", unread);
    const env = row.querySelector<HTMLButtonElement>(".env")!;
    label(env, unread ? "mail" : "mail-open");
    env.title = unread ? "Mark as read" : "Mark as unread";
    env.setAttribute("aria-label", env.title);
  }
}

function removeEmptyRows(items: { account: string; id: string }[]) {
  const gone = new Set(items.map(keyOf));
  state.messages = state.messages.filter((m) => !gone.has(keyOf(m)));
  for (const key of gone) state.selected.delete(key);
  state.anchor = -1;
  if (state.open && gone.has(keyOf(state.open))) closeReader();
  const animations: Promise<unknown>[] = [];
  for (const row of $("list").querySelectorAll<HTMLElement>(".mail")) {
    if (!gone.has(row.dataset.key ?? "")) continue;
    row.classList.add("removing");
    const animation = row.animate([
      { height: `${row.getBoundingClientRect().height}px`, opacity: 1 },
      { height: "0px", minHeight: "0px", opacity: 0, borderBottomWidth: "0px" },
    ], { duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 180, easing: "ease-out", fill: "forwards" });
    animations.push(animation.finished.catch(() => {}).then(() => row.remove()));
  }
  renderBulk();
  return animations;
}

function folderProgress(counting: string, verb: string) {
  const progress = el("div", "m-toast folder-progress");
  const label = el("div"), bar = el("progress");
  label.setAttribute("role", "status");
  bar.setAttribute("aria-label", verb);
  progress.append(label, bar);
  document.body.append(progress);
  const paint = (completed?: number, total = 0) => {
    label.textContent = completed === undefined ? `Counting ${counting}...` : `${verb}: ${completed} of ${total}`;
    if (completed === undefined) bar.removeAttribute("value");
    else { bar.max = Math.max(1, total, completed); bar.value = completed; }
  };
  paint();
  return { paint, remove: () => progress.remove() };
}

async function streamFolder(action: "readall" | "empty", f: Folder, account: string) {
  if (folderOperation) { toast("A folder action is already in progress"); return; }
  const operation = { action, handled: new Set<string>() };
  folderOperation = operation;
  for (const operations of folderLoads) operations.push(operation);
  spamCountSeq++;
  unreadCountSeq++;
  const reading = action === "readall", name = f.type === "Spam" ? "spam" : "trash";
  const progress = folderProgress(reading ? "unread" : name, reading ? "Marking read" : `Deleting ${name}`);
  const { paint } = progress;
  let completed = 0, finished = false;
  const animations: Promise<unknown>[] = [];
  try {
    await postStream<FolderEvent>("api/folder", { action, account, folder: f.id, stream: true }, (event) => {
      if (event.type === "counting") paint();
      else if (event.type === "start") paint(0, event.total);
      else if (event.type === "progress") {
        completed = "marked" in event ? event.marked : event.deleted;
        paint(completed, event.total);
        const items = event.items.filter((m) => !operation.handled.has(keyOf(m)));
        const visible = state.messages.filter((m) => items.some((i) => keyOf(i) === keyOf(m)));
        if (reading) {
          // Every streamed id was unread, including mail outside the currently loaded page.
          const spam = items.filter((m) => f.type === "Spam" || spamUnread.has(keyOf(m))
            || visible.some((v) => keyOf(v) === keyOf(m) && typeOf(v) === "Spam"));
          const spamKeys = new Set(spam.map(keyOf));
          bump("spam", spam, -1);
          bump("unread", items.filter((m) => !spamKeys.has(keyOf(m)) && f.type !== "Trash"
            && !visible.some((v) => keyOf(v) === keyOf(m) && typeOf(v) === "Trash")), -1);
          setReadState(items, false);
        } else {
          if (f.type === "Spam") {
            bump("spam", items.filter((m) => spamUnread.has(keyOf(m)) || visible.some((v) => keyOf(v) === keyOf(m) && v.unread)), -1);
          }
          bump("important", visible.filter((m) => m.flagged), -1);
          animations.push(...removeEmptyRows(items));
        }
        for (const m of items) operation.handled.add(keyOf(m));
      } else if (event.type === "error") {
        completed = "marked" in event ? event.marked : event.deleted;
        throw new Error(event.error);
      } else {
        completed = "marked" in event ? event.marked : event.deleted;
        if (event.failed.length) throw new Error(`${event.failed.length} folders could not be ${reading ? "marked read" : "emptied"}`);
        finished = true;
      }
    });
    if (!finished) throw new Error("The progress stream ended before the folder action finished. Check the folder before trying again.");
    synced();
    toast(reading ? (completed ? `${f.name}: ${completed} marked read` : `Nothing unread in ${f.name}`)
      : f.type === "Spam" ? `${completed} spam mails deleted` : "Trash emptied");
  } catch (err) {
    sync(reading ? "Marking read stopped" : "Deletion stopped", "var(--orange)");
    toast(`${reading ? `${f.name}: ${completed} marked read` : `${completed} ${name} mails deleted`}; stopped: ${(err as Error).message}`);
  } finally {
    await Promise.allSettled(animations);
    progress.remove();
    folderOperation = null;
    if (!reading) renderList();
  }
}

async function folderAction(action: "readall" | "empty", f: Folder) {
  if (folderOperation) { toast("A folder action is already in progress"); return; }
  const account = state.account;
  const every = state.account === ALL && state.accounts.length > 1 ? " in every account" : "";
  if (action === "empty" && !(await ask({
    title: f.type === "Spam" ? "Delete all spam?" : "Empty trash?",
    text: `Everything in ${f.name}${every} is deleted for good. This can't be undone.`,
    ok: f.type === "Spam" ? "Delete all spam" : "Empty trash",
    danger: true,
  }))) return;
  await streamFolder(action, f, account);
  // Reconcile badges after the sweep without replacing the rows already updated in place.
  void countUnread(false);
  void countSpam();
}
document.addEventListener("click", (e) => {
  if (!$("ctx").hidden && !$("ctx").contains(e.target as Node)) closeContextMenu();
});
document.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (target.closest(".mail") || target.closest("#ctx")) return;
  if (target.closest("input, textarea, [contenteditable]")) return;
  closeContextMenu();
  e.preventDefault();
});
// Press and hold = right-click. iOS Safari never sends contextmenu for a held finger, so after 450 ms without
// moving, whatever row has a menu (oncontextmenu) gets one at the finger, and lifting the finger doesn't also
// click it. Where the browser sends its own (Android), the first one wins and the other is swallowed.
(() => {
  const HOLD = 450, SLOP = 10, AFTER = 1000, LEFTOVER = 350;
  let timer = 0, x = 0, y = 0, fired = 0, lifted = 0, down = false, fresh = false;
  const cancel = () => { clearTimeout(timer); timer = 0; };
  const owner = (n: EventTarget | null) => {
    for (let e = n instanceof HTMLElement ? n : null; e; e = e.parentElement) if (e.oncontextmenu) return e;
    return null;
  };
  const hold = () => { fired = Date.now(); fresh = false; heldUntil = Infinity; };
  const lift = () => {
    cancel();
    down = false;
    if (heldUntil === Infinity) { lifted = performance.now(); heldUntil = lifted + AFTER; }
  };
  document.addEventListener("touchstart", (e) => {
    cancel();
    lift();           // whatever was held has lifted, also when its own end never got here
    if (performance.now() - lifted > LEFTOVER) heldUntil = 0;   // a touch of its own, not what was left of the last one
    fired = 0;
    fresh = down = true;
    // The row may be drawn again meanwhile: its lift then only reaches the row itself.
    e.target?.addEventListener("touchend", lift, { once: true });
    e.target?.addEventListener("touchcancel", lift, { once: true });
    const target = owner(e.target);
    if (!target || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    x = t.clientX; y = t.clientY;
    timer = window.setTimeout(() => {
      timer = 0;
      hold();
      target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }, HOLD);
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    const t = e.touches[0];
    if (timer && t && Math.hypot(t.clientX - x, t.clientY - y) > SLOP) cancel();
  }, { passive: true });
  document.addEventListener("touchend", (e) => {
    lift();
    if (fired && e.cancelable) e.preventDefault(); // no click on the row underneath
  }, { passive: false });
  document.addEventListener("touchcancel", lift);
  // The click a phone still sends for the finger that held, whatever it calls itself. Only a new touch may press a line of
  // the menu: it opens under the finger, so the leftover click could land on one.
  addEventListener("click", (e) => {
    if (!held() || !e.isTrusted || (fresh && $("ctx").contains(e.target as Node))) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  document.addEventListener("contextmenu", (e) => {
    if (!e.isTrusted) return;
    if (timer) { cancel(); if (down) hold(); } // the browser's own came first
    else if (fired && Date.now() - fired < 1500) { e.preventDefault(); e.stopPropagation(); }
  }, true);
})();
$("list").addEventListener("scroll", closeContextMenu, { passive: true });
window.addEventListener("resize", closeContextMenu);
window.addEventListener("blur", closeContextMenu);

function renderBulk() {
  const n = state.selected.size;
  $("bulk").hidden = n === 0;
  $("count").textContent = `${n} selected`;
  const all = $<HTMLInputElement>("all");
  all.checked = n > 0 && state.messages.every((m) => state.selected.has(keyOf(m)));
  all.indeterminate = n > 0 && !all.checked;
  const picked = state.messages.filter((m) => state.selected.has(keyOf(m)));
  const allFlagged = picked.length > 0 && picked.every((m) => m.flagged);
  ($("bulk").querySelector('[data-act="important"]') as HTMLElement).hidden = allFlagged;
  ($("bulk").querySelector('[data-act="unimportant"]') as HTMLElement).hidden = !allFlagged;
  const t = picked[0] ? typeOf(picked[0]) : state.current.type;
  const inSpam = t === "Spam";
  ($("bulk").querySelector('[data-act="spam"]') as HTMLElement).hidden = inSpam;
  ($("bulk").querySelector('[data-act="notspam"]') as HTMLElement).hidden = !inSpam;
  $("delete-label").textContent = t === "Trash" || inSpam ? " Delete forever" : " Delete";
}
$<HTMLInputElement>("all").onchange = (e) => {
  const on = (e.target as HTMLInputElement).checked;
  state.selected.clear();
  if (on) for (const m of state.messages) state.selected.add(keyOf(m));
  renderList();
};
$("clear").onclick = () => { state.selected.clear(); renderList(); };
for (const b of $("bulk").querySelectorAll<HTMLButtonElement>("[data-act]")) {
  b.onclick = () => act(b.dataset.act as Act, state.messages.filter((m) => state.selected.has(keyOf(m))));
}

async function load(reset: boolean, quiet = false) {
  if (!state.accounts.length) return;
  if (!reset && (state.loading || state.done)) return;
  const seq = ++state.seq;                       // a newer load (folder switch, refresh) makes this one stale
  // Loads already in flight when a stream starts must also retain its confirmed updates.
  const operations = folderOperation ? [folderOperation] : [];
  folderLoads.add(operations);
  state.loading = true;
  const tabKey = TABBED.has(state.current) ? [state.account, state.current.id, state.category].join(" ") : "";
  if (reset && !quiet) {
    const kept = tabPages.get(tabKey);
    state.messages = kept?.messages ?? [];
    state.next = kept?.next ?? null;
    state.done = false;
    $("more").hidden = true;
    renderList();
  }
  sync("Syncing", "var(--faint)");
  try {
    const params: Record<string, string> = { account: state.account, limit: String(PAGE) };
    if (!reset && state.next) params.cursor = state.next;
    if (TABBED.has(state.current) && state.category !== ALL_TAB) params.category = state.category;
    const page = await api<Page>(state.current === SEARCH
      ? `api/search?${qs({ ...params, q: state.query })}`
      : `api/messages?${qs({ ...params, folder: state.current.id })}`);
    if (seq !== state.seq) return;
    let messages = page.messages;
    for (const operation of operations) {
      if (operation.action === "empty") messages = messages.filter((m) => !operation.handled.has(keyOf(m)));
      else for (const m of messages) if (operation.handled.has(keyOf(m))) m.unread = false;
    }
    state.messages = reset ? messages : state.messages.concat(messages);
    state.next = page.next;
    state.done = !page.next;
    if (reset && tabKey) tabPages.set(tabKey, { messages, next: page.next });
    // Rows that left the folder can't stay selected.
    const here = new Set(state.messages.map(keyOf));
    for (const k of state.selected) if (!here.has(k)) state.selected.delete(k);
    if (page.errors.length && !quiet) {
      toast(page.errors.map((x) => `${accountOf(x.account)?.email ?? "A mailbox"}: ${x.error}`).join(" · "));
    }
    synced();
  } catch (e) {
    if (seq !== state.seq) return;
    sync("Offline", "var(--orange)");
    if (!state.messages.length) $("list").replaceChildren(el("div", "error", `Couldn't load mail: ${(e as Error).message}`));
    return;
  } finally {
    folderLoads.delete(operations);
    if (seq === state.seq) state.loading = false;
  }
  renderList();
  $("more").hidden = state.done;
  requestAnimationFrame(loadMoreIfNear);   // a page that doesn't fill the list asks for the next
}
// Refresh is also the way back when the first load never finished (see start() below).
$("refresh").onclick = () => {
  if (!state.accounts.length) { retryWait = RETRY_FIRST_MS; return void start(); }
  load(true);
  countUnread();
  countImportant();
  void countSpam();
};

// Pull down at the very top of the list to refresh: the arrow follows the finger, turns as it comes, and
// spins until the mail is in. Short of the line it slides back without refreshing. Passive like the drawer:
// at the top a downward drag has nothing to scroll (overscroll-behavior: none), so nothing needs stopping.
(() => {
  const list = $("list");
  // The square only slides; the arrow inside it turns (one element doing both swung it round in a loop).
  const pull = el("div", "pull");
  const arrow = el("span", "pull-ico");
  arrow.append(icon("refresh"));
  pull.append(arrow);
  pull.setAttribute("aria-hidden", "true");
  list.before(pull);
  const LINE = 70, MAX = 110;
  let y0 = 0, x0 = 0, dist = 0;
  let mode: "" | "wait" | "pull" | "busy" = "";
  const paint = (d: number) => {
    pull.style.transform = `translateY(${d - 44}px)`;
    arrow.style.transform = `rotate(${d * 3}deg)`;
    pull.style.opacity = String(Math.min(1, d / LINE));
    pull.classList.toggle("ready", d >= LINE);
  };
  list.addEventListener("touchstart", (e) => {
    if (mode === "busy" || e.touches.length !== 1 || list.scrollTop > 0) return;
    y0 = e.touches[0]!.clientY; x0 = e.touches[0]!.clientX; dist = 0;
    mode = "wait";
  }, { passive: true });
  list.addEventListener("touchmove", (e) => {
    if (mode !== "wait" && mode !== "pull") return;
    const dy = e.touches[0]!.clientY - y0, dx = e.touches[0]!.clientX - x0;
    if (mode === "wait") {
      if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
      if (dy <= 0 || Math.abs(dx) > dy || list.scrollTop > 0) { mode = ""; return; }
      mode = "pull";
      pull.style.transition = "none";
    }
    dist = Math.min(MAX, Math.max(0, dy * 0.5));
    paint(dist);
  }, { passive: true });
  const end = async () => {
    if (mode !== "pull") { if (mode === "wait") mode = ""; return; }
    pull.style.transition = "";
    if (dist < LINE) { mode = ""; paint(0); return; }
    mode = "busy";
    pull.classList.add("spin");
    pull.style.transform = `translateY(${LINE - 44}px)`;
    arrow.style.transform = "";
    try {
      if (!state.accounts.length) { retryWait = RETRY_FIRST_MS; await start(); }
      else await Promise.all([load(true, true), countUnread(), countImportant(), countSpam()]);
    } finally {
      pull.classList.remove("spin", "ready");
      paint(0);
      mode = "";
    }
  };
  list.addEventListener("touchend", () => void end(), { passive: true });
  list.addEventListener("touchcancel", () => void end(), { passive: true });
})();

// ---------- search: every mailbox at once ----------
$("search").onsubmit = (e) => {
  e.preventDefault();
  const q = $<HTMLInputElement>("q").value.trim();
  if (!q) return clearSearch();
  if (state.current !== SEARCH) state.before = { account: state.account, folder: state.current };
  state.query = q;
  openFolder(SEARCH);
};
function clearSearch() {
  if (state.current === SEARCH) {
    state.account = state.before.account;
    if (state.before.folder === UNSUBSCRIBE) void openUnsubscribe(false);
    else openFolder(state.before.folder);
  } else $<HTMLInputElement>("q").value = "";
}
$("q-clear").onclick = clearSearch;
$("q").onkeydown = (e) => {
  if (e.key !== "Escape") return;
  e.stopPropagation();
  clearSearch();
  $("q").blur();
};
// An emptied box (the field's own clear button too) goes back to the folder.
$("q").oninput = () => { if (!$<HTMLInputElement>("q").value && state.current === SEARCH) clearSearch(); };

// Check for new mail in the background too; refresh the visible list when on page 1 with nothing selected.
function autoRefresh() {
  if ($("app").hidden || folderOperation) return;
  if (!state.accounts.length) return void start();   // still offline from the first load
  countUnread();
  if (document.hidden || !$("reader").hidden || !$("unsubview").hidden || state.selected.size || state.loading || state.current === SEARCH) return;
  if (state.messages.length > PAGE || $("list").scrollTop > 40) return;
  load(true, true);
}
restartRefresh();   // every prefs.refreshSec; Settings restarts it when that changes

// ---------- actions ----------
type Act = "read" | "unread" | "spam" | "notspam" | "important" | "unimportant" | "delete";
const DONE: Record<Act, string> = {
  read: "Marked read", unread: "Marked unread",
  spam: "Moved to Spam", notspam: "Moved to Inbox",
  important: "Set as Important", unimportant: "Removed from Important",
  delete: "Deleted",
};

async function act(action: Act, list: Mail[], quiet = false) {
  if (!list.length) return;
  const forever = action === "delete" && list.some((m) => ["Trash", "Spam"].includes(typeOf(m)));
  const these = list.length === 1 ? "this message" : `${list.length} messages`;
  if (forever && !(await ask({ title: `Delete ${these} for good?`, text: "This can't be undone.", ok: "Delete forever", danger: true }))) return;
  if (!forever && action === "delete" && prefs.confirmDelete && !(await ask({ title: `Delete ${these}?`, text: "It goes to Trash.", ok: "Delete", danger: true }))) return;
  sync("Working", "var(--faint)");
  try {
    const r = await post<{ done: number; failed?: string[] }>("api/actions", { action, items: list.map((m) => ({ account: m.account, id: m.id, folder: m.folderId })) });
    const failed = new Set(r.failed ?? []);
    const ok = list.filter((m) => !failed.has(m.id));
    if (action === "read" || action === "unread") {
      const unread = action === "unread";
      bump("unread", ok.filter((m) => m.unread !== unread), unread ? 1 : -1);
      bump("spam", ok.filter((m) => m.unread !== unread && typeOf(m) === "Spam"), unread ? 1 : -1);
      const okKeys = new Set(ok.map(keyOf));
      if (!unread) state.unreadList = state.unreadList.filter((m) => !okKeys.has(keyOf(m)));
      else for (const m of ok) if (!state.unreadList.some((x) => keyOf(x) === keyOf(m))) state.unreadList.push(m);
      setReadState(ok, unread);
      renderCategoryTabs();
    } else if (action === "important" || action === "unimportant") {
      const flagged = action === "important";
      bump("important", ok.filter((m) => m.flagged !== flagged), flagged ? 1 : -1);
      for (const m of ok) m.flagged = flagged;
      if (!flagged && state.current === IMPORTANT) {
        const gone = new Set(ok.map(keyOf));
        state.messages = state.messages.filter((m) => !gone.has(keyOf(m)));
      }
      if (state.open && ok.some((m) => keyOf(m) === keyOf(state.open!))) {
        state.open.flagged = flagged;
        syncReaderStar();
      }
    } else {
      // Spam, not spam and delete take the mail out of this folder.
      bump("unread", ok.filter((m) => m.unread), -1);
      bump("important", ok.filter((m) => m.flagged), -1);
      if (action === "spam") bump("spam", ok.filter((m) => m.unread && typeOf(m) !== "Spam"), 1);
      else bump("spam", ok.filter((m) => m.unread && typeOf(m) === "Spam"), -1);
      const gone = new Set(ok.map(keyOf));
      state.messages = state.messages.filter((m) => !gone.has(keyOf(m)));
      state.unreadList = state.unreadList.filter((m) => !gone.has(keyOf(m)));
      renderCategoryTabs();
    }
    for (const m of ok) state.selected.delete(keyOf(m));
    renderList();
    synced();
    if (failed.size) toast(`${DONE[action]}: ${ok.length}, ${failed.size} failed`);
    else if (!quiet) toast(`${DONE[action]}${ok.length > 1 ? ` · ${ok.length}` : ""}`);
    return true;
  } catch (e) {
    sync("Offline", "var(--orange)");
    toast(`Couldn't do that: ${(e as Error).message}`);
    return false;
  }
}

// ---------- the reader ----------
// The details under the subject (who, to, when, pictures) fold away. Until the person picks, a phone starts
// folded (the letter needs the room) and a desktop open; after that their choice sticks.
const DETAILS_KEY = "letterbox.readerDetails";
function detailsOpen(): boolean {
  let saved: string | null = null;
  try { saved = localStorage.getItem(DETAILS_KEY); } catch { /* private mode */ }
  return saved ? saved === "open" : !phoneLayout.matches;
}
function paintDetails() {
  const open = detailsOpen();
  $("rhead").classList.toggle("open", open);
  const btn = $("r-toggle");
  label(btn, open ? "up" : "down");
  btn.title = open ? "Hide details" : "Show details";
  btn.setAttribute("aria-expanded", String(open));
}
function toggleDetails() {
  try { localStorage.setItem(DETAILS_KEY, detailsOpen() ? "closed" : "open"); } catch { /* lasts until the page closes */ }
  paintDetails();
}
$("r-toggle").onclick = toggleDetails;
$("r-line").onclick = toggleDetails;
phoneLayout.addEventListener("change", paintDetails);
paintDetails();

const REMOTE = /^\s*(https?:)?\/\//i;
/** The letter without its web pictures (their src is dropped); `hidden` says whether it had any. */
function withoutRemoteImages(html: string): { html: string; hidden: boolean } {
  const t = document.createElement("template");   // inert: nothing in it loads
  t.innerHTML = html;
  let hidden = false;
  for (const img of Array.from(t.content.querySelectorAll("img, input[type=image]"))) {
    if (!REMOTE.test(img.getAttribute("src") ?? "")) continue;
    img.removeAttribute("src");
    img.removeAttribute("srcset");
    hidden = true;
  }
  for (const s of Array.from(t.content.querySelectorAll("source[srcset], img[srcset]"))) { s.removeAttribute("srcset"); hidden = true; }
  for (const e of Array.from(t.content.querySelectorAll("[background]"))) {
    if (!REMOTE.test(e.getAttribute("background") ?? "")) continue;
    e.removeAttribute("background");
    hidden = true;
  }
  // Pictures set in CSS are held back by the frame's own policy; this only says there were some.
  if (/url\(\s*["']?\s*(https?:)?\/\//i.test(html)) hidden = true;
  return { html: t.innerHTML, hidden };
}
const LETTER_FONT = [400, 700].flatMap((w) => [["latin-ext", "U+0100-02BA,U+1E00-1EFF"], ["latin", "U+0000-00FF,U+2000-206F,U+20AC,U+2122"]].map(([set, range]) =>
  `@font-face{font-family:"Reddit Sans";font-weight:${w};font-display:swap;src:url(${new URL(`fonts/rs-${set}-${w}.woff2`, document.baseURI).href}) format("woff2");unicode-range:${range}}`)).join("");
function letter(html: string, images = true) {
  // The message runs in a sandbox with no scripts; links open in a new tab.
  // break-word, not anywhere: anywhere lets table cells shrink to one letter wide, so a mail's layout table
  // wrapped "Status" a letter per line. A letter wider than the frame is shrunk to fit by fitFrame instead.
  // text-size-adjust off: iOS Safari's text autosizing blew a mail's small text up past its fixed px
  // line-height, so the lines piled on each other (a Steam sale mail).
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${images ? "https: http: data:" : "data:"}; style-src 'unsafe-inline' https:; font-src https: data: ${location.origin}; media-src https: data:">
<base target="_blank"><style>${LETTER_FONT}html{touch-action:pan-x pan-y}*{-webkit-text-size-adjust:100%!important;text-size-adjust:100%!important}a,img{-webkit-touch-callout:none}body{margin:18px;font:15px/1.6 "Reddit Sans",system-ui,sans-serif;color:#1d1d1d;background:#fff;overflow-wrap:break-word}img{max-width:100%;height:auto}pre{white-space:pre-wrap}blockquote{margin:0 0 0 .6em;padding-left:.8em;border-left:3px solid #ccc;color:#555}</style>
</head><body>${html}</body></html>`;
}

const wiredDocs = new WeakSet<Document>();
function wireFrameLinks(frame: HTMLIFrameElement) {
  const onLink = (ev: MouseEvent) => {
    if (ev.type === "auxclick" && ev.button !== 1) return;
    const a = (ev.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a) return;
    const raw = a.getAttribute("href")?.trim() || "";
    if (!raw || raw.startsWith("#")) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (/^mailto:/i.test(raw)) {
      const addr = decodeURIComponent(raw.replace(/^mailto:/i, "").split("?")[0] || "").trim();
      openCompose({ to: addr, account: state.open?.account });
      return;
    }
    if (/^https?:\/\//i.test(a.href)) {
      void platform.openUrl(a.href);
    }
  };
  const attach = () => {
    const doc = frame.contentDocument;
    if (!doc || wiredDocs.has(doc) || !doc.body) return;
    wiredDocs.add(doc);
    doc.addEventListener("click", onLink, true);
    doc.addEventListener("auxclick", onLink, true);
  };
  frame.addEventListener("load", attach);
  requestAnimationFrame(attach);
  window.setTimeout(attach, 60);
}

// The letter's zoom: fitted to the frame (fitFrame) times what a pinch asks for (pinchFrame). The app itself
// never zooms (index.html, letterbox.css); only the letter does, and zoomed in it scrolls both ways.
const letterZoom = new WeakMap<HTMLIFrameElement, { fit: number; user: number }>();
const zoomOf = (frame: HTMLIFrameElement) => {
  let z = letterZoom.get(frame);
  if (!z) letterZoom.set(frame, (z = { fit: 1, user: 1 }));
  return z;
};
function applyZoom(frame: HTMLIFrameElement) {
  const root = frame.contentDocument?.documentElement;
  if (!root) return;
  const z = zoomOf(frame);
  root.style.zoom = z.fit * z.user === 1 ? "" : String(z.fit * z.user);
  // Pinched in, the letter keeps its fitted layout and grows past the frame instead of rewrapping.
  root.style.width = z.user > 1 ? `${frame.clientWidth / z.fit}px` : "";
}

// A letter laid out wider than the frame (a fixed-width table, a big logo) is cut off at the right on a
// phone: shrink the whole letter to the frame's width instead of leaving it to scroll sideways.
function fitFrame(frame: HTMLIFrameElement) {
  const fit = () => {
    const root = frame.contentDocument?.documentElement;
    const z = zoomOf(frame);
    if (!root || z.user !== 1) return;   // not while someone is zoomed in
    root.style.zoom = "";
    root.style.width = "";
    const room = frame.clientWidth;
    const wide = root.scrollWidth;
    z.fit = room > 0 && wide > room + 2 ? Math.max(0.35, (room / wide) * 0.995) : 1;
    applyZoom(frame);
  };
  frame.addEventListener("load", fit);
  for (const ms of [60, 400, 1200]) window.setTimeout(fit, ms);
}

// Two fingers zoom the letter (1x to 5x) around the point between them; back near 1x it snaps home.
const pinchDocs = new WeakSet<Document>();
function pinchFrame(frame: HTMLIFrameElement) {
  let start = 0, from = 1;
  const gap = (t: TouchList) => Math.hypot(t[0]!.clientX - t[1]!.clientX, t[0]!.clientY - t[1]!.clientY);
  const attach = () => {
    const doc = frame.contentDocument;
    if (!doc || pinchDocs.has(doc) || !doc.body) return;
    pinchDocs.add(doc);
    doc.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) { start = gap(e.touches); from = zoomOf(frame).user; }
    }, { passive: true });
    doc.addEventListener("touchmove", (e) => {
      if (e.touches.length !== 2 || !start) return;
      const z = zoomOf(frame);
      const next = Math.min(5, Math.max(1, (from * gap(e.touches)) / start));
      if (Math.abs(next - z.user) < 0.01) return;
      const se = doc.scrollingElement ?? doc.documentElement;
      const mx = (e.touches[0]!.clientX + e.touches[1]!.clientX) / 2;
      const my = (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2;
      const r = next / z.user;
      const x = (se.scrollLeft + mx) * r - mx, y = (se.scrollTop + my) * r - my;
      z.user = next;
      applyZoom(frame);
      se.scrollLeft = x;
      se.scrollTop = y;
    }, { passive: true });   // the letter's html is pan-only, so there is no browser pinch to stop
    doc.addEventListener("touchend", (e) => {
      if (e.touches.length >= 2) return;
      start = 0;
      const z = zoomOf(frame);
      if (z.user !== 1 && z.user < 1.08) { z.user = 1; applyZoom(frame); }
    }, { passive: true });
  };
  frame.addEventListener("load", attach);
  requestAnimationFrame(attach);
  window.setTimeout(attach, 60);
}

// Each letter gets a new frame, built before it goes into the page. Loading a second document into
// the same sandboxed frame left it blank in Chrome and Brave: the mail arrived but never painted.
function showLetter(html: string | null, images = true) {
  $("r-images").hidden = true;
  if (html !== null && !images) {
    const clean = withoutRemoteImages(html);
    html = clean.html;
    $("r-images").hidden = !clean.hidden;   // the bar offers them back (see below)
  }
  const frame = document.createElement("iframe");
  frame.id = "r-body";
  frame.title = "Message";
  // Same origin (still no scripts in it) so this page can fit and pinch-zoom the letter.
  frame.setAttribute("sandbox", "allow-same-origin allow-popups allow-popups-to-escape-sandbox");
  frame.referrerPolicy = "no-referrer";
  if (html !== null) frame.srcdoc = letter(html, images);
  $("r-body").replaceWith(frame);
  if (html !== null) {
    if (platform.inApp) wireFrameLinks(frame);
    zoomFrameImages(frame);
    fitFrame(frame);
    pinchFrame(frame);
  }
}

function syncReaderStar() {
  const on = Boolean(state.open?.flagged);
  const star = $("r-star");
  label(star, "star");
  star.classList.toggle("on", on);
  star.title = on ? "Remove from Important" : "Set as Important";
  const btn = $("r-important");
  btn.classList.toggle("on", on);
  $("r-important-label").textContent = on ? "Important" : "Set as Important";
}

// ---------- lightbox ----------
// A picture in the letter, or an attached one, opens over the page fitted to the screen. Clicking a picture
// bigger than that shows it at its real size (scroll to see it all). The arrows, the arrow keys or a swipe
// step through the other pictures from the same place; Escape, the close button or the dark around it close it.
type Shot = { src: string; name: string; save?: () => void; open?: string };
let shots: Shot[] = [];
let shotAt = 0;
const lbImg = $("lb-img") as HTMLImageElement;
function showShot(i: number) {
  shotAt = (i + shots.length) % shots.length;
  const s = shots[shotAt]!;
  $("lightbox").classList.remove("actual", "big");
  lbImg.src = s.src;
  lbImg.alt = s.name;
  $("lb-name").textContent = s.name;
  $("lb-count").textContent = shots.length > 1 ? `${shotAt + 1} / ${shots.length}` : "";
  $("lb-prev").hidden = $("lb-next").hidden = shots.length < 2;
  $("lb-save").hidden = !s.save;
  $("lb-open").hidden = !s.open;
}
function openLightbox(list: Shot[], at: number) {
  if (!list.length) return;
  shots = list;
  showShot(Math.max(0, at));
  $("lightbox").hidden = false;
  $("lb-close").focus();   // also takes the keyboard back from the letter's frame
}
function closeLightbox() {
  if ($("lightbox").hidden) return;
  $("lightbox").hidden = true;
  lbImg.removeAttribute("src");
  shots = [];
}
// Only a picture the screen shrank can grow to its real size.
lbImg.onload = () => {
  const stage = $("lb-stage");
  $("lightbox").classList.toggle("big", lbImg.naturalWidth > stage.clientWidth || lbImg.naturalHeight > stage.clientHeight);
};
lbImg.onclick = () => {
  const box = $("lightbox");
  if (box.classList.contains("big")) box.classList.toggle("actual");
};
$("lb-stage").onclick = (e) => { if (e.target === $("lb-stage")) closeLightbox(); };
$("lb-close").onclick = closeLightbox;
$("lb-prev").onclick = () => showShot(shotAt - 1);
$("lb-next").onclick = () => showShot(shotAt + 1);
$("lb-save").onclick = () => shots[shotAt]?.save?.();
$("lb-open").onclick = () => { const url = shots[shotAt]?.open; if (url) void platform.openUrl(url); };
{
  let x0 = 0, y0 = 0;
  $("lb-stage").addEventListener("touchstart", (e) => {
    if (e.touches.length === 1) { x0 = e.touches[0]!.clientX; y0 = e.touches[0]!.clientY; }
  }, { passive: true });
  $("lb-stage").addEventListener("touchend", (e) => {
    const t = e.changedTouches[0];
    if (!t || shots.length < 2 || $("lightbox").classList.contains("actual")) return;
    const dx = t.clientX - x0, dy = t.clientY - y0;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) showShot(shotAt + (dx < 0 ? 1 : -1));
  }, { passive: true });
}
// While it is open it owns the keyboard, so Escape closes it and not the message behind it.
document.addEventListener("keydown", (e) => {
  if ($("lightbox").hidden) return;
  e.stopImmediatePropagation();
  const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
  if (e.key === "Escape") { e.preventDefault(); closeLightbox(); }
  else if (step && shots.length > 1) { e.preventDefault(); showShot(shotAt + step); }
}, true);

/** Saves a picture from the letter (a data: URL) to Downloads in the app, or as a download in the browser. */
async function savePicture(src: string, name: string) {
  if (!platform.inApp) {
    const a = document.createElement("a");
    a.href = src;
    a.download = name;
    a.click();
    return;
  }
  toast(`Saving ${name}…`);
  try {
    toast(`Saved ${await platform.saveAttachment(src, name)} to Downloads`);
  } catch (err) {
    toast(`Couldn't save ${name}: ${(err as Error).message}`);
  }
}

// Pictures in the letter open in the lightbox, except one that is a link (the link wins) and the small ones
// (spacers, tracking pixels, icons). Inline pictures arrive as data: URLs (each provider in server/) and can be saved;
// a picture from the web can be opened in the browser instead.
const MIN_SHOT = 48;
const shotWorthy = (img: HTMLImageElement) => !img.closest("a[href]") && img.naturalWidth >= MIN_SHOT && img.naturalHeight >= MIN_SHOT;
function letterShot(img: HTMLImageElement, i: number): Shot {
  const src = img.currentSrc || img.src;
  const data = /^data:image\/([a-z0-9.+-]+)/i.exec(src);
  const file = data ? "" : decodeURIComponent(src.split(/[?#]/)[0]!.split("/").pop() || "");
  const name = img.alt.trim() || file || `Picture ${i + 1}`;
  if (!data) return { src, name, ...(/^https?:/i.test(src) ? { open: src } : {}) };
  const ext = data[1]!.toLowerCase().replace("jpeg", "jpg").replace(/\+xml$/, "");
  const fileName = new RegExp(`\\.${ext}$`, "i").test(name) ? name : `${name}.${ext}`;
  return { src, name, save: () => void savePicture(src, fileName) };
}
const shotDocs = new WeakSet<Document>();
function zoomFrameImages(frame: HTMLIFrameElement) {
  const attach = () => {
    const doc = frame.contentDocument;
    if (!doc || shotDocs.has(doc) || !doc.body) return;
    shotDocs.add(doc);
    const mark = (img: HTMLImageElement) => { if (shotWorthy(img)) img.style.cursor = "zoom-in"; };
    for (const img of Array.from(doc.images)) if (img.complete) mark(img);
    doc.addEventListener("load", (e) => { if ((e.target as Element).tagName === "IMG") mark(e.target as HTMLImageElement); }, true);
    doc.addEventListener("click", (e) => {
      const img = (e.target as Element | null)?.closest?.("img") as HTMLImageElement | null;
      if (!img || !shotWorthy(img)) return;
      e.preventDefault();
      const list = Array.from(doc.images).filter(shotWorthy);
      openLightbox(list.map(letterShot), list.indexOf(img));
    });
  };
  frame.addEventListener("load", attach);
  requestAnimationFrame(attach);
  window.setTimeout(attach, 60);
}

// Attached pictures (a form's signature.png, a photo) show under the chips. The server sends files as
// octet-stream behind the session, so the picture is fetched here and shown as a data: URL (the page CSP
// allows data:, not blob:). Clicking one opens it in the lightbox, which can save it the way its chip does.
// They stay in the order of the chips, however the downloads finish.
const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const IMAGE_TYPE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" };
const previewShots = new WeakMap<Element, Shot>();
async function preview(m: Mail, url: string, name: string, chip: HTMLAnchorElement, order: number) {
  try {
    const r = await fetch(url, { headers: reqHeaders(), credentials: platform.inApp ? "omit" : "same-origin" });
    if (!r.ok) return;
    const type = IMAGE_TYPE[name.split(".").pop()!.toLowerCase()];
    const blob = new Blob([await r.arrayBuffer()], { type });
    const src = await new Promise<string>((done, fail) => {
      const fr = new FileReader();
      fr.onload = () => done(String(fr.result));
      fr.onerror = () => fail(fr.error);
      fr.readAsDataURL(blob);
    });
    if (state.open !== m) return;
    const img = document.createElement("img");
    img.src = src;
    img.alt = name;
    const box = el("button", null);
    box.type = "button";
    box.title = name;
    box.dataset.order = String(order);
    box.append(img);
    previewShots.set(box, { src, name, save: () => chip.click() });
    box.onclick = () => {
      const boxes = Array.from($("r-previews").children);
      openLightbox(boxes.map((b) => previewShots.get(b)!), boxes.indexOf(box));
    };
    const after = Array.from($("r-previews").children).find((b) => Number((b as HTMLElement).dataset.order) > order);
    $("r-previews").insertBefore(box, after ?? null);
  } catch {
    // No preview; the chip still downloads it.
  }
}

const messageUrl = (m: Mail) => `api/message?${qs({ account: m.account, folder: m.folderId, id: m.id })}`;
async function openMessage(m: Mail) {
  closeContextMenu();
  closeLightbox();
  state.open = m;
  $("listview").hidden = true;
  $("unsubview").hidden = true;
  $("reader").hidden = false;
  $("r-subject").textContent = m.subject || "(no subject)";
  $("r-line").textContent = `${m.from || m.fromAddress} · ${when(m.time)}`;
  paintDetails();
  $("r-from").textContent = m.from;
  $("r-addr").textContent = m.fromAddress && m.fromAddress !== m.from ? `<${m.fromAddress}>` : "";
  $("r-to").textContent = m.to ? `To ${m.to}` : "";
  $("r-when").textContent = new Date(m.time).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });
  const acct = accountOf(m.account);
  $("r-account").replaceChildren(...(acct && state.accounts.length > 1 ? [dot(acct.id), document.createTextNode(`In ${acct.email}`)] : []));
  $("r-files").replaceChildren();
  $("r-previews").replaceChildren();
  syncReaderStar();
  const spam = typeOf(m) === "Spam";
  $("r-spam").hidden = spam;
  $("r-notspam").hidden = !spam;
  showLetter('<p style="color:#888">Loading…</p>');
  try {
    const body = await api<Message>(messageUrl(m));
    if (state.open !== m) return;
    m.body = body;
    if (body.cc) $("r-to").textContent = `To ${body.to}  ·  Cc ${body.cc}`;
    showLetter(body.html || '<p style="color:#888">(This message has no text.)</p>', prefs.remoteImages);
    $("r-files").replaceChildren(...body.attachments.map((a, i) => {
      const link = el("a", "file");
      link.append(icon("clip"), el("span", "ell", a.name), el("span", "faint", size(a.size)));
      const url = platform.apiUrl(`api/attachment?${qs({ account: m.account, folder: m.folderId, id: m.id, att: a.id, name: a.name })}`);
      link.href = url;
      link.setAttribute("download", a.name);
      if (platform.inApp) {
        link.onclick = async (ev) => {
          ev.preventDefault();
          toast(`Saving ${a.name}…`);
          try {
            const saved = await platform.saveAttachment(url, a.name);
            toast(`Saved ${saved} to Downloads`);
          } catch (err) {
            toast(`Couldn't save ${a.name}: ${(err as Error).message}`);
          }
        };
      }
      if (IMAGE.test(a.name) && a.size <= 10 * 1024 * 1024) void preview(m, url, a.name, link, i);
      return link;
    }));
    // Opening a message marks it read.
    if (m.unread) {
      m.unread = false;
      post("api/actions", { action: "read", items: [{ account: m.account, id: m.id, folder: m.folderId }] })
        .then(() => {
          state.unreadList = state.unreadList.filter((x) => keyOf(x) !== keyOf(m));
          bump("unread", [m], -1);
          renderCategoryTabs();
        }, () => { m.unread = true; toast("Couldn't mark it read"); });
    }
  } catch (e) {
    if (state.open === m) showLetter(`<p style="color:#b14242">Couldn't open this message: ${String((e as Error).message).replace(/[<&]/g, "")}</p>`);
  }
}
// "Images hidden · Show": this one message again, with its pictures.
$("r-images-show").onclick = () => {
  const html = state.open?.body?.html;
  if (html) showLetter(html);
};
function closeReader() {
  closeLightbox();
  state.open = null;
  $("reader").hidden = true;
  $("listview").hidden = state.current === UNSUBSCRIBE;
  $("unsubview").hidden = state.current !== UNSUBSCRIBE;
  showLetter(null);
  if (state.current === UNSUBSCRIBE) renderUnsubscribe();
  else renderList();
}
$("back").onclick = closeReader;
async function readerAct(action: Act) {
  const m = state.open;
  if (m && (await act(action, [m]))) closeReader();
}
async function toggleReaderImportant() {
  const m = state.open;
  if (!m) return;
  await act(m.flagged ? "unimportant" : "important", [m]);
}
$("r-star").onclick = toggleReaderImportant;
$("r-important").onclick = toggleReaderImportant;
$("r-unread").onclick = () => readerAct("unread");
$("r-spam").onclick = () => readerAct("spam");
$("r-notspam").onclick = () => readerAct("notspam");
$("r-delete").onclick = () => readerAct("delete");

async function ensureBody(m: Mail): Promise<Message | null> {
  if (m.body) return m.body;
  try {
    m.body = await api<Message>(messageUrl(m));
    return m.body;
  } catch {
    return null;
  }
}
function htmlToText(html: string): string {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  // A page nobody shows has no lines of its own (innerText gives one run, styles and all): put them where blocks end.
  for (const e of body.querySelectorAll("style, script, title")) e.remove();
  for (const e of body.querySelectorAll("br")) e.replaceWith("\n");
  for (const e of body.querySelectorAll("p, h1, h2, h3, h4, ul, ol, table, blockquote")) e.append("\n\n");
  for (const e of body.querySelectorAll("div, li, tr")) e.append("\n");
  return (body.textContent ?? "").replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
async function replyMessage(m: Mail) {
  const body = await ensureBody(m);
  const quoted = body ? htmlToText(body.html) : m.summary;
  const head = `On ${new Date(m.time).toLocaleString()}, ${m.from}${m.fromAddress ? ` <${m.fromAddress}>` : ""} wrote:`;
  openCompose({
    to: m.fromAddress,
    subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`,
    text: `\n\n${head}\n${quoted.split("\n").map((l) => `> ${l}`).join("\n")}`,
    replyTo: m.id,
    account: m.account,
  });
}
async function forwardMessage(m: Mail) {
  const body = await ensureBody(m);
  const plainText = body ? htmlToText(body.html) : m.summary;
  const lines = [
    "---------- Forwarded message ----------",
    `From: ${m.from}${m.fromAddress && m.fromAddress !== m.from ? ` <${m.fromAddress}>` : ""}`,
    `Date: ${new Date(m.time).toLocaleString()}`,
    `Subject: ${m.subject || "(no subject)"}`,
    ...(body?.to || m.to ? [`To: ${body?.to || m.to}`] : []),
  ];
  openCompose({
    to: "",
    subject: /^fwd?:/i.test(m.subject) ? m.subject : `Fwd: ${m.subject}`,
    text: `\n\n${lines.join("\n")}\n\n${plainText}`,
    modeTitle: "Forward",
    account: m.account,
  });
}
$("r-reply").onclick = () => { if (state.open) void replyMessage(state.open); };
$("r-forward").onclick = () => { if (state.open) void forwardMessage(state.open); };

// ---------- compose ----------
// An attachment goes up to the mailbox it is sent from; picking another From sends it up again there.
type Pending = { file: File; name: string; size: number; account: string; ref?: Upload; error?: string; uploading: Promise<void> };
let draft: { replyTo?: string; forwarded?: boolean; files: Pending[]; sig?: string } = { files: [] };   // sig: the signature now at the end of the text
const fromAccount = () => $<HTMLSelectElement>("c-from").value;

function openCompose(p: { to?: string; subject?: string; text?: string; replyTo?: string; modeTitle?: string; account?: string } = {}) {
  if (!state.accounts.length) { toast("Add a mail account in Settings first"); return; }
  draft = { files: [], ...(p.replyTo ? { replyTo: p.replyTo } : {}), ...(p.modeTitle === "Forward" ? { forwarded: true } : {}) };
  $("c-title").textContent = p.modeTitle ?? (p.replyTo ? "Reply" : "New message");
  const from = $<HTMLSelectElement>("c-from");
  from.replaceChildren(...state.accounts.map((a) => { const o = el("option", null, a.email); o.value = a.id; return o; }));
  from.value = p.account ?? (state.account !== ALL ? state.account : state.accounts[0]!.id);
  // A reply goes out from the mailbox it came to.
  from.disabled = Boolean(p.replyTo);
  $("c-fromline").hidden = state.accounts.length < 2;
  $<HTMLInputElement>("c-to").value = p.to ?? "";
  $<HTMLInputElement>("c-cc").value = $<HTMLInputElement>("c-bcc").value = "";
  $("c-ccline").hidden = $("c-bccline").hidden = true;
  $<HTMLInputElement>("c-subject").value = p.subject ?? "";
  const t = $<HTMLTextAreaElement>("c-text");
  draft.sig = signatureOf(from.value);
  t.value = (p.text ?? "") + (draft.sig ? signatureBlock(draft.sig) : "");
  $("c-error").hidden = true;
  renderFiles();
  $("composer").hidden = false;
  if (p.to) { t.focus(); t.setSelectionRange(0, 0); t.scrollTop = 0; } else $("c-to").focus();
}
function dirty() {
  return Boolean($<HTMLInputElement>("c-to").value.trim() || draft.files.length ||
    ($<HTMLInputElement>("c-subject").value.trim() && !draft.replyTo && !draft.forwarded) ||
    (typedText().trim() && !draft.replyTo && !draft.forwarded));
}
/** What is in the message box without the signature that was put there. */
function typedText() {
  const v = $<HTMLTextAreaElement>("c-text").value;
  const block = draft.sig ? signatureBlock(draft.sig) : "";
  return block && v.endsWith(block) ? v.slice(0, -block.length) : v;
}
async function closeCompose(force = false) {
  if (!force && dirty() && !(await ask({ title: "Discard this message?", ok: "Discard", danger: true }))) return;
  $("composer").hidden = true;
}
$("compose").onclick = () => openCompose();
$("c-close").onclick = () => closeCompose();
$("composer").onclick = (e) => { if (e.target === $("composer")) closeCompose(); };
$("c-ccbtn").onclick = () => { $("c-ccline").hidden = $("c-bccline").hidden = false; $("c-cc").focus(); };
$("c-from").onchange = () => {
  // Another mailbox signs differently: swap the signature, unless it was edited or deleted.
  const next = signatureOf(fromAccount());
  if (next !== (draft.sig ?? "")) {
    const t = $<HTMLTextAreaElement>("c-text");
    const old = draft.sig ? signatureBlock(draft.sig) : "";
    if (!old || t.value.endsWith(old)) {
      t.value = (old ? t.value.slice(0, -old.length) : t.value) + (next ? signatureBlock(next) : "");
      draft.sig = next;
    }
  }
  for (const f of draft.files) if (!f.error?.startsWith("over") && f.account !== fromAccount()) upload(f);
  renderFiles();
};

function renderFiles() {
  $("c-files").replaceChildren(...draft.files.map((f) => {
    const chip = el("span", "file" + (f.error ? " bad" : ""));
    chip.append(icon("clip"), el("span", "ell", f.name), el("span", "faint", f.error ?? (f.ref ? size(f.size) : "Uploading…")));
    const x = el("button", "x");
    x.append(icon("x"));
    x.setAttribute("aria-label", `Remove ${f.name}`);
    x.type = "button";
    x.title = "Remove";
    x.onclick = () => { draft.files = draft.files.filter((g) => g !== f); renderFiles(); };
    chip.append(x);
    return chip;
  }));
}
function upload(p: Pending) {
  const account = (p.account = fromAccount());
  delete p.ref;
  delete p.error;
  p.uploading = fetch(platform.apiUrl(`api/upload?${qs({ account, name: p.name })}`), {
    method: "POST",
    body: p.file,
    headers: reqHeaders({ "x-letterbox": "1" }),
    credentials: platform.inApp ? "omit" : "same-origin",
  })
    .then(async (r) => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      if (p.account === account) p.ref = j as Upload;   // From changed while it went up: the newer upload wins
    })
    .catch((e) => { if (p.account === account) p.error = `failed: ${(e as Error).message}`; })
    .finally(renderFiles);
}
function addFiles(files: Iterable<File>) {
  for (const file of files) {
    const p: Pending = { file, name: file.name, size: file.size, account: fromAccount(), uploading: Promise.resolve() };
    if (file.size > MAX_FILE) p.error = "over 20 MB";
    else upload(p);
    draft.files.push(p);
  }
  renderFiles();
}
$("c-attach").onclick = () => $("c-file").click();
$<HTMLInputElement>("c-file").onchange = (e) => {
  const input = e.target as HTMLInputElement;
  if (input.files) addFiles(input.files);
  input.value = "";
};
const form = $("compose-form");
form.ondragover = (e) => { e.preventDefault(); form.classList.add("dropping"); };
form.ondragleave = () => form.classList.remove("dropping");
form.ondrop = (e) => {
  e.preventDefault();
  form.classList.remove("dropping");
  if (e.dataTransfer?.files.length) addFiles(e.dataTransfer.files);
};

form.onsubmit = async (e) => {
  e.preventDefault();
  const err = $("c-error");
  err.hidden = true;
  const to = $<HTMLInputElement>("c-to").value.trim();
  if (!to) { err.textContent = "Who is it to?"; err.hidden = false; return $("c-to").focus(); }
  const btn = $<HTMLButtonElement>("c-send");
  btn.disabled = true;
  btn.textContent = "Sending…";
  try {
    // An upload that started before a From change ends with the newer one, so wait until they settle.
    while (draft.files.some((f) => !f.ref && !f.error)) await Promise.all(draft.files.map((f) => f.uploading));
    const bad = draft.files.find((f) => f.error);
    if (bad) throw new Error(`${bad.name}: ${bad.error}. Remove it or attach it again.`);
    const subject = $<HTMLInputElement>("c-subject").value.trim();
    if (!subject && !(await ask({ title: "Send without a subject?", ok: "Send" }))) return;
    await post("api/send", {
      account: fromAccount(),
      to, cc: $<HTMLInputElement>("c-cc").value, bcc: $<HTMLInputElement>("c-bcc").value, subject,
      text: $<HTMLTextAreaElement>("c-text").value, attachments: draft.files.map((f) => f.ref), replyTo: draft.replyTo,
    });
    closeCompose(true);
    toast("Sent");
    if (state.current.type === "Sent") load(true, true);
  } catch (x) {
    err.textContent = `Not sent: ${(x as Error).message}`;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    label(btn, "send", "Send");
  }
};

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (document.querySelector(".m-sidebar")!.classList.contains("drawer-open")) closeMobileDrawer();
  else if (!$("acct-menu").hidden) closeAccountMenu();
  else if (!$("ctx").hidden) closeContextMenu();
  else if (!$("composer").hidden) closeCompose();
  else if (!$("tab-modal").hidden) closeTabModal();
  else if (!$("settings").hidden) closeSettings();
  else if (!$("reader").hidden) closeReader();
  else if (state.selected.size) { state.selected.clear(); renderList(); }
  else if (state.current === SEARCH) clearSearch();
});

// ---------- start ----------
/** The mail, or the welcome that asks for a first mailbox. */
function showMain() {
  const none = !state.accounts.length;
  $("welcome").hidden = !none;
  $("listview").hidden = none || state.current === UNSUBSCRIBE;
  $("unsubview").hidden = none || state.current !== UNSUBSCRIBE;
  if (none) { $("reader").hidden = true; renderFolders(); sync("No mailboxes yet", "var(--faint)"); }
}
// The first load can fail for a moment: the server restarting, the laptop waking, or the app's own
// webview coming up before the machine has a network. That used to leave the window dead on "Offline"
// for good: no mailbox list meant nothing for the 30-second check or Refresh to fetch, and only
// restarting the app helped. Now the start keeps trying, with a pause that grows to half a minute, and
// takes the window over the moment the server answers.
const RETRY_FIRST_MS = 2_000;
const RETRY_MAX_MS = 30_000;
let retryTimer = 0;
let retryWait = RETRY_FIRST_MS;
let starting = false;

function showRetrying(message: string) {
  $("app").hidden = false;
  sync("Offline · retrying", "var(--orange)");
  $("list").replaceChildren(el("div", "error", `${message} Trying again…`));
}
function retryLater() {
  clearTimeout(retryTimer);
  retryTimer = window.setTimeout(() => { retryTimer = 0; void start(); }, retryWait);
  retryWait = Math.min(retryWait * 2, RETRY_MAX_MS);
}

/** Load the accounts and their folders, then show the mail. Safe to call again while it is retrying. */
async function start() {
  if (starting) return;
  starting = true;
  try {
    if (platform.inApp && !platform.getSession()) {
      const saved = await platform.initSession();
      if (!saved) return showGate();
    }
    try {
      await loadAccounts();
    } catch (e) {
      const err = e as HttpError;
      if (err.status === 401) return;                 // api() has put the sign-in page up
      if (err.status === 403) return showGate(err.message);
      showRetrying(`Couldn't reach the mailbox: ${err.message}.`);
      retryLater();
      return;
    }
    retryWait = RETRY_FIRST_MS;
    clearTimeout(retryTimer);
    retryTimer = 0;
    $("gate").hidden = true;
    $("app").hidden = false;
    platform.requestNotifications();
    showMain();
    takeAndroidMail();   // the app may have been opened from a notification
    // Back from Zoho or Microsoft sign-in on the web: say what came in, and drop it from the address.
    const added = new URLSearchParams(location.search).get("added");
    if (added) {
      toast(`Added ${added}`);
      history.replaceState(null, "", location.pathname);
    }
    if (!state.accounts.length) return;
    openFolder(ALL_MAIL);
    countUnread();
    countImportant();
    void countSpam();
  } finally {
    starting = false;
  }
}
// Windows can say the network is back before the retry timer notices.
window.addEventListener("online", () => {
  if (!state.accounts.length) { retryWait = RETRY_FIRST_MS; void start(); }
});

// A click on a new-mail notification the Windows app showed brings back the mail it was about.
type ToastMail = { account: string; folderId: string; id: string; from?: string; subject?: string };
function openFromToast(m: ToastMail) {
  if (!$("gate").hidden) return;                 // signed out: nothing to open
  $("app").hidden = false;
  const mail: Mail = {
    id: m.id, threadId: null, threadCount: 1, folderId: m.folderId,
    from: m.from ?? "", fromAddress: "", to: "", subject: m.subject ?? "", summary: "",
    time: Date.now(), unread: true, attachment: false, flagged: false, account: m.account,
  };
  void openMessage(mail);
}
const events = (globalThis as {
  __TAURI__?: { event?: { listen?: <T>(name: string, cb: (e: { payload: T }) => void) => Promise<() => void> } };
}).__TAURI__?.event;
void events?.listen?.<string>("open-mail", (e) => {
  try { openFromToast(JSON.parse(e.payload) as ToastMail); } catch { /* not ours */ }
});
// Android keeps the mail a tapped notification was about until the page collects it (MainActivity
// says when); a page that is still loading asks again on `letterbox-mail-ready`.
const android = (globalThis as { LetterboxAndroid?: { takeMail?: () => string } }).LetterboxAndroid;
function takeAndroidMail() {
  try {
    const raw = android?.takeMail?.();
    if (raw) openFromToast(JSON.parse(raw) as ToastMail);
  } catch { /* not ours */ }
  // iPhone: Swift keeps the tapped alert's mail until it is taken (ios_push_take), and says when one comes in
  void platform.takeOpenedMail().then((raw) => {
    try { if (raw) openFromToast(JSON.parse(raw) as ToastMail); } catch { /* not ours */ }
  });
}
window.addEventListener("letterbox-mail-ready", takeAndroidMail);
void events?.listen?.<string>("ios-mail", () => takeAndroidMail());
// iPhone: a mail alert arrived while Letterbox is open: the list and badges catch up now, not at the next timer.
void events?.listen?.<null>("ios-mail-new", () => void countUnread());
// A mail address tapped in a letter (lib.rs letter_links).
void events?.listen?.<string>("ios-mailto", (e) => openCompose({ to: decodeURIComponent(String(e.payload)), account: state.open?.account }));
// A click on a browser notification opens its mail too.
platform.onNotificationClick((m) => openFromToast(m));

// Android's back button (MainActivity): close what is open on top; false lets the app go to the
// background, back to the app before it.
(window as unknown as { letterboxBack?: () => boolean }).letterboxBack = () => {
  if (!$("ask").hidden) closeAsk(false);
  else if (!$("lightbox").hidden) closeLightbox();
  else if (document.querySelector(".m-sidebar")!.classList.contains("drawer-open")) closeMobileDrawer();
  else if (!$("acct-menu").hidden) closeAccountMenu();
  else if (!$("ctx").hidden) closeContextMenu();
  else if (!$("composer").hidden) closeCompose();
  else if (!$("tab-modal").hidden) closeTabModal();
  else if (!$("settings").hidden) closeSettings();
  else if (!$("reader").hidden) closeReader();
  else if (state.selected.size) { state.selected.clear(); renderList(); }
  else if (state.current === SEARCH) clearSearch();
  else return false;
  return true;
};
start();
