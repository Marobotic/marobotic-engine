// The screens. Everything with a file in it is asked of the engine (src/worker.ts); names are only ever set as text.
import { init, toBase64 } from "@marobotic/crypto";
import { appShell } from "../../../packages/ui/app-shell.ts";
import { icon } from "../../../packages/ui/marochy2/icons.js";
import * as account from "../../vault/ui/account.ts";
import * as captcha from "../../vault/ui/captcha.ts";
import { inApp, isMobile, isWeb } from "../../vault/ui/platform.ts";
import { api, Offline } from "../src/api.ts";
import { newKeyRecord, newShare, openBox, openByPassword, openByRecovery, recoveryOf, rewrap, sealBox, type KeyRecord } from "../src/crypto.ts";
import { DEFAULTS, type Engine, type Item, type Settings, type State } from "../src/engine.ts";
import { bio, half, ios, saveOutside, WrongPin } from "./native.ts";
import { look } from "./thumb.ts";

const BASE = isWeb ? location.origin : "https://files.marobotic.dev";
const PIN = 6;

// ------------------------------------------------------------------ small tools
type Kid = Node | string | null | undefined | false;
type Props = Record<string, unknown> & { class?: string };
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = v as string;
    else if (k in el && k !== "list" && typeof v !== "string") (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const k of kids) if (k) el.append(k);
  return el;
}
const $app = document.getElementById("app")!, $cover = document.getElementById("cover")!, $toasts = document.getElementById("toasts")!;
const ibtn = (name: string, label: string, onclick: (e: MouseEvent) => void, cls = "") => h("button", { type: "button", class: `m-ibtn ${cls}`, title: label, "aria-label": label, onclick }, icon(name));
const btn = (label: string, onclick: (e: MouseEvent) => void, cls = "") => h("button", { type: "button", class: `m-btn ${cls}`, onclick }, label);
const mb = (n: number) => (n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1e3)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB` : `${(n / 1e9).toFixed(n < 1e10 ? 2 : 1)} GB`);
const lasts = (s: number) => (s < 60 ? "under a minute" : s < 3600 ? `${Math.round(s / 60)} min` : s < 48 * 3600 ? `${(s / 3600).toFixed(s < 36000 ? 1 : 0)} h` : `${Math.round(s / 86400)} days`);
const clock = (s: number) => { const t = Math.round(s), m = Math.floor(t / 60); return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}` : `${m}:${String(t % 60).padStart(2, "0")}`; };
const day = (t: number) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function toast(text: string, kind = "error") {
  const t = h("div", { class: `m-toast ${kind}` }, text);
  $toasts.append(t);
  setTimeout(() => { t.classList.add("leaving"); setTimeout(() => t.remove(), 250); }, kind === "error" ? 6000 : 3000);
}
const failed = (e: unknown) => { const m = (e as Error)?.message ?? String(e); if (m !== "stopped" && m !== "cancelled" && m !== "locked") toast(m); };

// What is on top of the files. The phone's Back, the browser's and Escape all close the top one.
type Layer = { el: HTMLElement; end?: () => void };
const layers: Layer[] = [];
function push(el: HTMLElement, end?: () => void) {
  layers.push({ el, end }); history.pushState({ n: layers.length }, "");
  return () => { if (layers.at(-1)?.el === el) history.back(); };
}
function pop() { const l = layers.pop(); l?.el.remove(); l?.end?.(); if (!layers.length) $app.inert = false; }
addEventListener("popstate", () => pop());
addEventListener("keydown", (e) => { if (e.key === "Escape" && layers.length) { e.preventDefault(); history.back(); } });
Object.assign(globalThis, { vaultFilesBack: () => { if (!layers.length) return false; history.back(); return true; } });
/** Closes everything without going through the history one by one (locking). */
function popAll() { const n = layers.length; while (layers.length) pop(); if (n) history.go(-n); }

type Row = { icon?: string; label: string; go: () => void; danger?: boolean; on?: boolean } | null;
function menu(at: HTMLElement | { x: number; y: number }, rows: Row[], title?: string) {
  const m = h("div", { class: "m-menu", role: "menu" });
  const back = h("div", { style: "position:fixed;inset:0;z-index:59", onpointerdown: (e: Event) => { if (e.target === back) { e.preventDefault(); close(); } } }, m);
  if (title) m.append(h("div", { class: "t" }, title));
  for (const r of rows) {
    if (!r) { m.append(h("div", { class: "sep" })); continue; }
    m.append(h("button", { type: "button", role: "menuitem", class: `r ${r.danger ? "danger" : ""}`, onclick: () => { close(); setTimeout(r.go); } }, r.icon && icon(r.icon), h("span", {}, r.label), r.on && (() => { const c = icon("check"); c.classList.add("check"); return c; })()));
  }
  document.body.append(back);
  const close = push(back);
  const a = at instanceof HTMLElement ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y }, w = m.offsetWidth, t = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(a.right - w > 8 && a.left + w > innerWidth - 8 ? a.right - w : a.left, innerWidth - w - 8))}px`;
  m.style.top = `${a.bottom + 4 + t > innerHeight - 8 ? Math.max(8, a.top - t - 4) : a.bottom + 4}px`;
  m.querySelector("button")?.focus({ preventScroll: true });
}
function dialog(title: string, body: Kid[], yes: string, go: () => void | Promise<void>, danger = false) {
  const ok = h("button", { type: "submit", class: `m-btn ${danger ? "danger" : "primary"}` }, yes);
  const form = h("form", { class: "m-modal confirm", role: "dialog", "aria-modal": "true", "aria-label": title, onsubmit: async (e: Event) => {
    e.preventDefault(); ok.disabled = true;
    try { await go(); close(); } catch (x) { failed(x); ok.disabled = false; }
  } }, h("header", {}, title), h("div", { class: "content" }, ...body), h("footer", {}, btn("Cancel", () => close(), "ghost"), ok));
  const over = h("div", { class: "m-overlay" }, form);
  document.body.append(over);
  const close = push(over);
  (form.querySelector("input") ?? ok).focus();
}
/** A whole page over the files, with its way back. */
function page(title: string, ...right: Kid[]) {
  const head = h("h1", {}, title), el = h("div", { class: "page m-enter", style: "position:fixed;inset:0;z-index:30;background:var(--bg);padding:env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left)" });
  el.append(h("div", { class: "bar" }, ibtn("back", "Back", () => history.back()), head, h("span", { class: "push" }), ...right));
  return { el, head, open: (end?: () => void) => { document.body.append(el); $app.inert = true; return push(el, end); } };
}

// ------------------------------------------------------------------ this device
type Me = { email: string; session: string; device: string; pin: string; bio?: string };
const ME = "vf.me", SET = "vf.set";
type Sets = Settings & { lock: number };
const load = <T>(k: string): T | null => { try { return JSON.parse(localStorage.getItem(k) ?? "null"); } catch { return null; } };
let me = load<Me>(ME), sets: Sets = { ...DEFAULTS, lock: 1, ...load<Partial<Sets>>(SET) };
const saveMe = () => localStorage.setItem(ME, JSON.stringify(me));
let session = me?.session ?? "";
const net = api(BASE, () => session);
let box: Uint8Array | null = null, state: State | null = null;

const worker = new Worker("worker.js"), waiting = new Map<number, [(v: any) => void, (e: Error) => void]>();
let calls = 0;
worker.onmessage = ({ data }) => {
  if (data.state) { state = data.state; draw?.(); return; }
  const w = waiting.get(data.id); waiting.delete(data.id);
  if ("error" in data) w?.[1](data.offline ? new Offline() : new Error(data.error)); else w?.[0](data.ok);
};
worker.onerror = (e) => toast(`Vault-Files stopped working: ${e.message || "reload it"}`);
const eng = new Proxy({} as { [K in keyof Engine]: (...a: Parameters<Engine[K]>) => Promise<Awaited<ReturnType<Engine[K]>>> }, {
  get: (_, name: string) => (...args: unknown[]) => new Promise((ok, no) => { const id = ++calls; waiting.set(id, [ok, no]); worker.postMessage({ id, name, args }); }),
});
let draw: (() => void) | null = null, started = false;
async function start() {
  if (started) return eng.session(session);
  started = true;
  const { cut } = await eng.start({ base: BASE, session, settings: sets });
  if (cut) toast(cut === 1 ? "A file wasn't finished being added when Vault-Files closed. Add it again." : `${cut} files weren't finished being added when Vault-Files closed. Add them again.`);
}
function set(p: Partial<Sets>) { sets = { ...sets, ...p }; localStorage.setItem(SET, JSON.stringify(sets)); void eng.set({ rate: sets.rate, keep: sets.keep, paused: sets.paused }); }

// ------------------------------------------------------------------ signing in
const mark = () => h("img", { class: "mark", src: "icons/icon-180.png", alt: "" });
function gate(...kids: Kid[]) { draw = null; $app.replaceChildren(h("div", { class: "scroll", style: "height:100%" }, h("div", { class: "gate" }, ...kids))); }
/** Runs a form's work: the button waits, the reason a thing didn't work stands under it. */
function form(kids: Kid[], yes: string, go: () => Promise<void>, ...after: Kid[]) {
  const ok = h("button", { type: "submit", class: "m-btn primary big" }, yes), wrong = h("p", { class: "wrong", role: "alert" });
  return h("form", { novalidate: true, onsubmit: async (e: Event) => {
    e.preventDefault(); ok.disabled = true; wrong.textContent = ""; ok.textContent = "One moment…";
    try { await go(); } catch (x) { wrong.textContent = (x as Error).message; ok.disabled = false; ok.textContent = yes; }
  } }, ...kids, ok, wrong, ...after);
}
const field = (label: string, props: Props) => { const i = h("input", { class: "m-field", autocapitalize: "off", spellcheck: "false", ...props }); return { i, el: h("label", { class: "m-label" }, label, i) }; };

function signInScreen(create = false) {
  const email = field("Email", { type: "email", autocomplete: "username", value: me?.email ?? "" }), pw = field("Password", { type: "password", autocomplete: create ? "new-password" : "current-password" });
  const slot = isWeb ? h("div", { class: "captcha", hidden: true }, h("div", { class: "cap-row" }, h("span", { class: "cap-status" }), h("button", { type: "button", class: "m-btn subtle compact cap-retry", hidden: true }, "Retry"))) : null;
  gate(mark(), h("h1", {}, "Vault-Files"), h("p", {}, create ? "One marobotic account for all the apps." : "Sign in with your marobotic account."),
    form([email.el, pw.el, slot], create ? "Create account" : "Sign in", async () => {
      const e = email.i.value.trim().toLowerCase(), p = pw.i.value;
      if (!e || !p) throw new Error("Enter your email and password.");
      if (create && p.length < 8) throw new Error("Choose a password of at least 8 characters.");
      await init();
      const r = await account.start(e, p, create);
      if ("ticket" in r) codeScreen(e, p, r.ticket); else await keyStep(e, p, r.session);
    }, h("div", { class: "stack" }, btn(create ? "I have an account" : "Create an account", () => signInScreen(!create), "subtle"),
      !create && btn("Forgot password", async () => {
        const e = email.i.value.trim(); if (!e) return toast("Enter your email first.");
        try { await account.forgot(e); toast("If that account exists, a link is on its way.", "ok"); } catch (x) { failed(x); }
      }, "subtle"))));
  if (slot) captcha.warm(slot);
  if (!isMobile) (email.i.value ? pw.i : email.i).focus();
}
function codeScreen(email: string, password: string, ticket: string) {
  captcha.drop();
  const c = field("Code", { inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6" });
  gate(mark(), h("h1", {}, "Check your mail"), h("p", {}, `This browser is new. Type the 6-digit code sent to ${email}.`),
    form([c.el], "Continue", async () => {
      try { await keyStep(email, password, await account.confirmCode(ticket, c.i.value.trim(), true)); }
      catch (e) { if ((e as { expired?: boolean }).expired) signInScreen(); throw e; }
    }, btn("Back", () => signInScreen(), "subtle")));
  c.i.focus();
}
/** Signed in: the account's file key is opened with the password, or made the first time. */
async function keyStep(email: string, password: string, s: string) {
  if (me && me.email !== email && started) await eng.forgetAll();
  captcha.drop(); session = s;
  const wrap = await eng.wrapKey(email, password), kept = await net.key();
  if (!kept) {
    const made = newKeyRecord(wrap);
    await net.putKey(0, made.record);
    return recoveryScreen(made.code, () => choosePin(email, made.box));
  }
  let b: Uint8Array;
  try { b = openByPassword(kept.key, wrap); } catch { return recoverScreen(email, wrap, kept); }
  choosePin(email, b);
}
function recoveryScreen(code: string, next: () => void) {
  gate(mark(), h("h1", {}, "Keep this code"), h("p", {}, "If you ever reset your password, only this code opens your files again. Nobody else has it, marobotic.dev included."),
    h("div", { class: "stack" }, h("div", { class: "code copyable" }, ...code.split("-").map((c) => h("span", {}, c))), btn("Copy", () => navigator.clipboard.writeText(code).then(() => toast("Copied", "ok"), failed)), btn("I saved it", next, "primary big")));
}
function recoverScreen(email: string, wrap: Uint8Array, kept: { rev: number; key: KeyRecord }) {
  const c = field("Recovery code", { autocomplete: "off" });
  gate(mark(), h("h1", {}, "Your password changed"), h("p", {}, "Type your recovery code once to open your files with the new password."),
    form([c.el], "Open my files", async () => {
      let b: Uint8Array;
      try { b = openByRecovery(kept.key, c.i.value); } catch { throw new Error("That code doesn't open these files."); }
      await net.putKey(kept.rev, rewrap(kept.key, b, wrap));
      choosePin(email, b);
    }, btn("Back", () => signInScreen(), "subtle")));
}

// ------------------------------------------------------------------ the PIN
/** Six digits, on the pad or a keyboard. `go` says what was wrong, or nothing when it was right. */
function pinPad(title: string, text: string, go: (pin: string) => Promise<string | void>, below: Kid[] = [], corner?: Kid) {
  let pin = "", busy = false;
  const dots = h("div", { class: "dots" }, ...Array.from({ length: PIN }, () => h("i"))), wrong = h("p", { class: "wrong", role: "alert" });
  const show = () => [...dots.children].forEach((d, i) => d.classList.toggle("on", i < pin.length));
  async function key(k: string) {
    if (busy) return;
    pin = k === "del" ? pin.slice(0, -1) : (pin + k).slice(0, PIN);
    if (k !== "del") wrong.textContent = "";
    show();
    if (pin.length < PIN) return;
    busy = true; dots.classList.add("busy");
    let bad: string | void;
    try { bad = await go(pin); } catch (e) { bad = (e as Error).message; }
    busy = false; pin = ""; dots.classList.remove("busy");
    if (!bad) return;
    show(); wrong.textContent = bad; dots.classList.remove("no"); void dots.offsetWidth; dots.classList.add("no");
  }
  const pad = h("div", { class: "pad" }, ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => h("button", { type: "button", onclick: () => key(String(n)) }, String(n))),
    corner || h("span"), h("button", { type: "button", onclick: () => key("0") }, "0"), h("button", { type: "button", class: "bare", "aria-label": "Delete", onclick: () => key("del") }, icon("back")));
  gate(mark(), h("h1", {}, title), h("p", {}, text), dots, wrong, pad, ...below);
  onkeydown = (e) => { if (!pad.isConnected || layers.length) return; if (/^\d$/.test(e.key)) void key(e.key); else if (e.key === "Backspace") void key("del"); };
}
function choosePin(email: string, b: Uint8Array, done?: () => void) {
  const first = () => pinPad("Choose a PIN", "Six digits. It opens Vault-Files on this device.", async (one) => {
    if (/^(\d)\1+$/.test(one) || "0123456789876543210".includes(one)) return "Choose one that's harder to guess.";
    pinPad("Once more", "Type the same PIN again.", async (two) => {
      if (two !== one) { first(); toast("The two PINs were different."); return; }
      const device = me?.email === email ? me.device : toBase64(crypto.getRandomValues(new Uint8Array(12)));
      const parts = await eng.pinParts(device, one), share = newShare();
      await half.set(net, device, parts.verifier, share);
      me = { ...(me?.email === email ? me : {}), email, session, device, pin: await sealBox(parts.half, share, b) };
      saveMe();
      await opened(b);
      if (done) done(); else void offerBio();
    });
  });
  first();
}
async function offerBio() {
  if (me?.bio || !(await bio.available())) return;
  dialog(`Use ${bio.name}?`, [h("p", { style: "margin:0;color:var(--soft)" }, "It opens Vault-Files on this device. The PIN always works too.")], "Turn on", () => setBio(true));
}
async function setBio(on: boolean) {
  if (!me || !box) return;
  if (on) { quiet = true; try { me.bio = await bio.save(me.email, box); } finally { quiet = false; } } else { await bio.clear(); delete me.bio; }
  saveMe();
}

let failedOnce = false;
function lockScreen() {
  const useBio = async () => {
    quiet = true;
    try { await opened(await bio.open(me!.bio!)); }
    catch (e) {
      const m = (e as Error).message;
      if (m === "gone" || m === "changed" || m === "none") { delete me!.bio; saveMe(); lockScreen(); toast(`${bio.name} was changed on this device. Use your PIN, then turn it on again in Settings.`); }
      else if (m !== "cancelled" && (e as Error).name !== "NotAllowedError") toast(m);
    } finally { quiet = false; }
  };
  pinPad("Vault-Files", me!.email, async (pin) => {
    const parts = await eng.pinParts(me!.device, pin);
    let share: string;
    try { share = await half.open(net, me!.device, parts.verifier); }
    catch (e) {
      if (!(e instanceof WrongPin)) return e instanceof Offline ? "Can't reach marobotic.dev to check the PIN." : (e as Error).message;
      if (e.left) return e.left > 5 ? "Wrong PIN" : `Wrong PIN. ${e.left} ${e.left === 1 ? "try" : "tries"} left.`;
      signInScreen(); toast("Sign in with your password to choose a new PIN. Your files are safe."); return;
    }
    await opened(await openBox(parts.half, share, me!.pin));
  }, [btn("Forgot PIN", () => signInScreen(), "subtle")], me!.bio ? h("button", { type: "button", class: "bare", title: bio.name, "aria-label": bio.name, onclick: useBio }, icon("usercheck")) : undefined);
  // By itself once, as phones do; a browser wants a click first.
  if (me!.bio && inApp && !failedOnce && document.visibilityState === "visible") { failedOnce = true; setTimeout(() => { if (!box) void useBio(); }, 350); }
}
async function opened(b: Uint8Array) {
  box = b; onkeydown = null; touched = Date.now();
  await start(); await eng.unlock(b);
  library();
}
function lock() {
  if (!box) return;
  box.fill(0); box = null; popAll(); pics.forEach((u) => u && URL.revokeObjectURL(u)); pics.clear();
  void eng.lock(); failedOnce = false; lockScreen();
}
// Out of sight for as long as Settings says, or left alone that long: locked. Not while the phone's own picker or the
// fingerprint sheet is what covers it, nor while a video plays.
let away = 0, touched = Date.now(), quiet = false;
const playing = () => [...document.querySelectorAll("video, audio")].some((v) => !(v as HTMLMediaElement).paused);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { away = Date.now(); if (inApp && box && !quiet) $cover.hidden = false; if (!sets.lock && !quiet) lock(); return; }
  if (away && !quiet && Date.now() - away >= sets.lock * 60_000) lock();
  away = 0; $cover.hidden = true;
  if (session && started) void eng.refresh();
  if (!box && me && inApp) lockScreen();
});
for (const n of ["pointerdown", "keydown", "wheel"]) addEventListener(n, () => { touched = Date.now(); }, { passive: true, capture: true });
setInterval(() => {
  if (playing()) touched = Date.now();
  if (box && !quiet && ((away && Date.now() - away >= sets.lock * 60_000) || Date.now() - touched >= Math.max(5, sets.lock) * 60_000)) lock();
  else if (session && started && document.visibilityState === "visible") void eng.refresh();   // what other devices added
}, 15_000);

// ------------------------------------------------------------------ the files
const kindOf = (i: { type: string }) => (i.type.startsWith("image/") ? "image" : i.type.startsWith("video/") ? "video" : i.type.startsWith("audio/") ? "music" : i.type.startsWith("text/") ? "notes" : "file");
const TABS = [["All", ""], ["Pictures", "image"], ["Videos", "video"], ["Text", "notes"], ["Files", "file"]] as const;
let tab = "", find = "";
const pics = new Map<string, string | null>();   // id -> the small picture's address
const TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", heic: "image/heic", svg: "image/svg+xml", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", log: "text/plain", json: "text/plain" };
const typeOf = (f: File) => f.type || TYPES[f.name.split(".").pop()!.toLowerCase()] || "application/octet-stream";

async function addFiles(list: Iterable<File>) {
  const fs = [...list];
  for (const f of fs) {
    if (!box) return;
    const type = typeOf(f), { thumb, ...info } = await look(f, type);
    try { await eng.add(f, { name: f.name || "Untitled", type, ...info }, thumb); } catch (e) { failed(e); }
  }
}
function pick(accept?: string) {
  const i = h("input", { type: "file", multiple: true, accept, style: "display:none" });
  document.body.append(i); quiet = true;
  const end = () => { i.remove(); setTimeout(() => { quiet = false; }, 1000); };
  i.onchange = () => { const f = [...(i.files ?? [])]; end(); void addFiles(f); };
  i.oncancel = end;
  i.click();
}
const shown = () => {
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  return (state?.items ?? []).filter((i) => { const k = kindOf(i); return (!tab || k === tab || (tab === "file" && k === "music")) && words.every((w) => i.name.toLowerCase().includes(w)); });
};
const status = (i: Item) => {
  if (i.up?.state === "failed") return i.up.error ?? "Not uploaded";
  if (i.up?.state === "sealing") return "Encrypting";
  if (i.up?.state === "waiting") return "Waiting to upload";
  if (i.up) return `Uploading ${Math.floor((i.up.got / i.up.size) * 100)}%`;
  if (i.down !== undefined) return `Downloading ${Math.floor((i.down / i.size) * 100)}%`;
  return `${mb(i.size)} · ${i.here ? "On this device" : "Online only"}`;
};

function library() {
  const grid = h("div", { class: "grid" }), empty = h("div", { class: "m-empty" }), moving = h("div", { class: "moving", hidden: true }), note = h("div", { class: "note", hidden: true });
  const tabs = h("div", { class: "m-tabs", role: "tablist" }, ...TABS.map(([name, k]) => h("button", { type: "button", role: "tab", class: tab === k ? "on" : "", onclick: (e: Event) => { tab = k; for (const b of tabs.children) b.classList.toggle("on", b === e.currentTarget); update(); } }, name)));
  const search = h("input", { class: "m-field", type: "search", placeholder: "Search", "aria-label": "Search", value: find, oninput: () => { find = search.value; update(); } });
  const add = h("button", { type: "button", class: "m-btn primary add", "aria-label": "Add", onclick: () => menu(add, [
    { icon: "image", label: "Pictures and videos", go: () => pick("image/*,video/*") }, { icon: "file", label: "Files", go: () => pick() }, { icon: "notes", label: "Write text", go: () => writer() }]) }, icon("plus"), h("span", {}, "Add"));
  const pause = ibtn("pause", "Pause uploads", () => set({ paused: !sets.paused }));
  const rate = h("button", { type: "button", class: "m-btn compact ghost", onclick: () => rateMenu(rate) });
  const line = h("div", {}, h("b"), h("small"));
  moving.append(line, rate, pause);
  $app.replaceChildren(h("div", { class: "page" },
    h("div", { class: "bar main" }, h("h1", {}, "Vault-Files"), h("div", { class: "m-search" }, icon("search"), search), ibtn("lock", "Lock", lock), ibtn("gear", "Settings", settingsPage)),
    h("div", { class: "tools" }, tabs, add), note, h("div", { class: "scroll" }, grid, empty), moving));

  const seen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { seen.unobserve(e.target); void picture(e.target as HTMLElement); } }, { rootMargin: "400px" });
  async function picture(el: HTMLElement) {
    const id = el.dataset.id!;
    if (!pics.has(id)) { const b = await eng.thumb(id).catch(() => null); if (!box) return; if (!b) return void setTimeout(() => el.isConnected && seen.observe(el), 5000); pics.set(id, URL.createObjectURL(b)); }
    const img = h("img", { src: pics.get(id)!, alt: "", draggable: false }), pic = el.querySelector(".pic")!;
    pic.querySelector("img")?.remove(); pic.prepend(img);
  }
  const cards = new Map<string, HTMLElement>();
  function card(i: Item) {
    const el = h("div", { class: "file", tabindex: "0", role: "button", "data-id": i.id,
      onclick: (e: Event) => { if (!(e.target as Element).closest(".m-ibtn")) viewer(i.id); },
      onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter" && e.target === el) viewer(i.id); },
      oncontextmenu: (e: MouseEvent) => { e.preventDefault(); itemMenu({ x: e.clientX, y: e.clientY }, i.id); } },
      h("div", { class: "pic" }, icon(kindOf(i)), i.secs !== undefined && h("span", { class: "secs" }, clock(i.secs)), h("div", { class: "m-prog", hidden: true }, h("i"))),
      h("div", { class: "say" }, h("div", {}, h("b"), h("small")), ibtn("more", "More", (e) => itemMenu(e.currentTarget as HTMLElement, i.id), "compact")));
    if (i.thumb) seen.observe(el);
    cards.set(i.id, el);
    return el;
  }
  function update() {
    if (!state || !box || !grid.isConnected) return;
    const list = shown(), keep = new Set(list.map((i) => i.id));
    for (const [id, el] of cards) if (!keep.has(id)) { seen.unobserve(el); el.remove(); cards.delete(id); }
    let at: Element | null = grid.firstElementChild;
    for (const i of list) {
      const el = cards.get(i.id) ?? card(i);
      if (el === at) at = at.nextElementSibling; else grid.insertBefore(el, at);
      const part = i.up ? (i.up.state === "sending" || i.up.got ? i.up.got / i.up.size : null) : i.down !== undefined ? i.down / i.size : null;
      const b = el.querySelector("b")!, s = el.querySelector("small")!, p = el.querySelector<HTMLElement>(".m-prog")!, say = status(i);
      if (b.textContent !== i.name) { b.textContent = i.name; el.title = i.name; }
      if (s.textContent !== say) s.textContent = say;
      p.hidden = part === null; if (part !== null) p.style.setProperty("--v", `${part * 100}%`);
      el.classList.toggle("failed", i.up?.state === "failed");
    }
    empty.hidden = list.length > 0;
    if (!list.length) empty.replaceChildren(...(state.items.length ? [h("h2", {}, "Nothing found")] : [h("h2", {}, "Nothing here yet"), h("span", {}, "What you add is encrypted on this device before it is uploaded.")]));
    const up = state.items.filter((i) => i.up && i.up.state !== "failed"), now = up.find((i) => i.up!.state === "sending");
    moving.hidden = !up.length;
    if (up.length) {
      const bits = sets.rate * 125;   // what the limit allows, until the real speed is known
      const pace = state.speed || bits;
      line.firstElementChild!.textContent = sets.paused ? "Uploads paused" : now ? `Uploading ${now.name}` : "Waiting to upload";
      line.lastElementChild!.textContent = [up.length > 1 && `${up.length} files`, `${mb(state.left)} left`, !sets.paused && now && state.speed > 0 && `${Math.round((state.speed * 8) / 1000)} kbps`, !sets.paused && pace > 0 && lasts(state.left / pace)].filter(Boolean).join(" · ");
      rate.textContent = rateName(sets.rate);
      const p = sets.paused ? "play" : "pause";
      if (pause.dataset.p !== p) { pause.dataset.p = p; pause.replaceChildren(icon(p)); pause.title = p === "play" ? "Carry on" : "Pause uploads"; pause.setAttribute("aria-label", pause.title); }
    }
    note.hidden = !(state.signedOut || state.offline);
    const why = state.signedOut ? "Sign in again to go on uploading." : "marobotic.dev can't be reached. Vault-Files keeps trying.";
    if (!note.hidden && note.dataset.why !== why) { note.dataset.why = why; note.replaceChildren(h("span", {}, why), ...(state.signedOut ? [btn("Sign in", () => { lock(); signInScreen(); }, "compact")] : [])); }
  }
  draw = update; update();
}
const RATES = [250, 500, 1000, 1500, 3000, 6000, 0];
const rateName = (r: number) => (r ? `${r} kbps` : "No limit");
const rateMenu = (at: HTMLElement, then?: () => void) => menu(at, RATES.map((r) => ({ label: r ? `${r} kbps, 1 GB in ${lasts(8e6 / r)}` : "No limit", on: r === sets.rate, go: () => { set({ rate: r }); draw?.(); then?.(); } })), "Upload limit");
const itemOf = (id: string) => state?.items.find((i) => i.id === id);

function itemMenu(at: HTMLElement | { x: number; y: number }, id: string, leave?: () => void) {
  const i = itemOf(id);
  if (!i) return;
  menu(at, [
    i.up?.state === "failed" ? { icon: "refresh", label: "Try again", go: () => void eng.retry(id) } : null,
    kindOf(i) === "notes" && !i.up ? { icon: "edit", label: "Edit", go: () => void writer(i) } : null,
    i.down !== undefined ? { icon: "x", label: "Stop download", go: () => void eng.drop(id) }
      : i.up ? null : i.here ? { icon: "cloud", label: "Remove from this device", go: () => { void eng.drop(id); leave?.(); } } : { icon: "download", label: "Keep on this device", go: () => void eng.download(id).catch(failed) },
    { icon: "edit", label: "Rename", go: () => {
      const n = field("Name", { value: i.name });
      dialog("Rename", [n.el], "Save", async () => { const v = n.i.value.trim(); if (!v) throw new Error("Type a name."); await eng.rename(id, v); });
      n.i.setSelectionRange(0, i.name.lastIndexOf(".") > 0 ? i.name.lastIndexOf(".") : i.name.length);
    } },
    { icon: "external", label: "Save outside the app", go: () => outside(i) },
    { icon: "trash", label: "Delete", danger: true, go: () => dialog("Delete this file?", [h("p", { style: "margin:0;color:var(--soft);overflow-wrap:anywhere" }, `${i.name} is deleted on every device. This can't be undone.`)], "Delete", async () => { await eng.remove(id); leave?.(); }, true) },
  ].filter((r, n, a) => r || (n && a[n - 1])) as Row[], i.name);
}
function outside(i: Item) {
  dialog("Save outside the app?", [h("p", { style: "margin:0;color:var(--soft)" }, "That copy isn't encrypted, and other apps can open it.")], "Save", async () => {
    const b = await eng.view(i.id);
    try {
      if (!ios) { const said = await saveOutside(b, i.name); if (said) toast(said, "ok"); return; }
      // The iPhone opens its share sheet only straight after a tap, and a big file takes longer than that.
      setTimeout(() => dialog("Ready", [h("p", { style: "margin:0;overflow-wrap:anywhere" }, i.name)], "Choose where", async () => { quiet = true; try { await saveOutside(b, i.name); } finally { quiet = false; void eng.close(i.id); } }), 50);
    } finally { if (!ios) setTimeout(() => void eng.close(i.id), 60_000); }
  });
}

// ------------------------------------------------------------------ one file
function viewer(id: string) {
  let cur = id, end: (() => void) | null = null, turn = 0;
  const more = ibtn("more", "More", (e) => itemMenu(e.currentTarget as HTMLElement, cur, () => setTimeout(() => { if (layers.at(-1)?.el === p.el) history.back(); }, 80)));
  const p = page("", more), stage = h("div", { class: "stage" });
  p.el.append(stage);
  const row = () => shown().filter((i) => ["image", "video"].includes(kindOf(i)));
  const step = (d: number) => { const r = row(), n = r.findIndex((i) => i.id === cur), to = n < 0 ? undefined : r[n + d]; if (to) void show(to.id); };
  async function show(which: string) {
    const mine = ++turn, i = itemOf(which);
    end?.(); end = null; cur = which; stage.className = "stage";
    if (!i) return history.back();
    p.head.textContent = i.name;
    const prog = h("div", { class: "m-prog" }, h("i")), say = h("span", {}, i.here ? "Opening…" : "Downloading…"), wait = h("div", { class: "wait" }, say, prog);
    stage.replaceChildren(); const later = setTimeout(() => { if (mine === turn) stage.append(wait); }, 150);
    const tick = setInterval(() => { const n = itemOf(which); prog.hidden = n?.down === undefined; if (n?.down !== undefined) { prog.style.setProperty("--v", `${(n.down / n.size) * 100}%`); say.textContent = `Downloading, ${mb(n.down)} of ${mb(n.size)}`; } else say.textContent = "Opening…"; }, 200);
    let b: Blob;
    try { b = await eng.view(which); }
    catch (e) { if (mine === turn && box) { stage.replaceChildren(h("div", { class: "wait" }, (e as Error).message, btn("Try again", () => void show(which)))); } return; }
    finally { clearInterval(tick); clearTimeout(later); }
    if (mine !== turn || !box) return void eng.close(which);
    const kind = kindOf(i), url = URL.createObjectURL(b);
    const drop = () => { URL.revokeObjectURL(url); void eng.close(which); };
    end = drop;
    const cant = () => { if (mine === turn) stage.replaceChildren(h("div", { class: "wait" }, icon(kind), "This device can't show this kind of file.", btn("Save outside the app", () => outside(i)))); };
    if (kind === "image") stage.replaceChildren(h("img", { src: url, alt: i.name, onerror: cant, ondblclick: (e: MouseEvent) => {
      const at = [e.clientX / innerWidth, e.clientY / innerHeight]; stage.classList.toggle("near"); stage.scrollTo((stage.scrollWidth - stage.clientWidth) * at[0]!, (stage.scrollHeight - stage.clientHeight) * at[1]!); } }));
    else if (kind === "video" || kind === "music") {
      const v = h("video", { src: url, controls: true, playsinline: true, autoplay: true, controlslist: "nodownload noremoteplayback", onerror: cant });
      stage.replaceChildren(v); end = () => { v.pause(); v.removeAttribute("src"); v.load(); drop(); };
    } else if (kind === "notes") { stage.replaceChildren(h("pre", { class: "copyable" }, await b.text())); if (!i.up) stage.append(h("span")); }
    else if (i.type === "application/pdf") {
      const where = h("div", { class: "pdf" }); stage.replaceChildren(where);
      try { const stop = await (await import(new URL("pdf.js", location.href).href) as typeof import("./pdf.ts")).show(b, where); if (mine !== turn) stop(); else end = () => { stop(); drop(); }; } catch { cant(); }
    } else cant();
    if ((kind === "image" || kind === "video") && mine === turn) {
      const r = row(), n = r.findIndex((x) => x.id === which);
      if (n > 0) stage.append(ibtn("left", "Previous", () => step(-1), "side l"));
      if (n >= 0 && n < r.length - 1) stage.append(ibtn("right", "Next", () => step(1), "side r"));
    }
  }
  const keys = (e: KeyboardEvent) => { if (layers.at(-1)?.el !== p.el || (e.target as Element).closest?.("video")) return; if (e.key === "ArrowLeft") step(-1); if (e.key === "ArrowRight") step(1); };
  let x0 = 0, y0 = 0;
  stage.addEventListener("touchstart", (e) => { x0 = e.touches.length === 1 ? e.touches[0]!.clientX : NaN; y0 = e.touches[0]!.clientY; }, { passive: true });
  stage.addEventListener("touchend", (e) => { const t = e.changedTouches[0]!, dx = t.clientX - x0; if (!stage.classList.contains("near") && Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(t.clientY - y0) && !(e.target as Element).closest(".pdf, pre")) step(dx > 0 ? -1 : 1); });
  addEventListener("keydown", keys);
  p.open(() => { turn++; end?.(); removeEventListener("keydown", keys); });
  void show(id);
}

async function writer(old?: Item) {
  let was = "";
  if (old) try { was = await (await eng.view(old.id)).text(); } catch (e) { return failed(e); }
  const name = h("input", { class: "m-field", placeholder: "Title", "aria-label": "Title", value: old?.name.replace(/\.txt$/, "") ?? "" }), text = h("textarea", { "aria-label": "Text", placeholder: "Write here" });
  text.value = was;
  let saved = false;
  const save = h("button", { type: "button", class: "m-btn primary", onclick: async () => {
    save.disabled = true;
    const n = (name.value.trim() || text.value.trim().split("\n")[0]!.slice(0, 60) || "Text").replace(/\.txt$/, "");
    const keep = old && /\.\w+$/.test(old.name) && !old.name.endsWith(".txt");   // an edited .md stays one
    try { await eng.add(new Blob([text.value], { type: "text/plain" }), { name: keep ? n : `${n}.txt`, type: old?.type ?? "text/plain" }, null, old?.id); saved = true; close(); }
    catch (e) { failed(e); save.disabled = false; }
  } }, "Save");
  const p = page(old ? "Edit" : "New text", save);
  p.el.append(h("div", { class: "write" }, name, text));
  const close = p.open(() => { if (!saved && box && text.value !== was) { const t = text.value, n = name.value; dialog("Keep what you wrote?", [], "Save", async () => { await eng.add(new Blob([t], { type: "text/plain" }), { name: `${(n.trim() || "Text").replace(/\.txt$/, "")}.txt`, type: "text/plain" }, null, old?.id); }); } });
  (old ? text : name).focus();
}

// ------------------------------------------------------------------ settings
async function settingsPage() {
  const p = page("Settings"), body = h("div", { class: "sets" }), hasBio = await bio.available();
  p.el.append(h("div", { class: "scroll" }, body));
  const row = (title: string, sub: string, ...end: Kid[]) => h("div", { class: "set" }, h("div", {}, h("b", {}, title), sub && h("small", {}, sub)), ...end);
  const sw = (label: string, on: boolean, go: (on: boolean) => void | Promise<void>) => h("button", { type: "button", role: "switch", "aria-label": label, "aria-checked": String(on), class: `m-switch ${on ? "on" : ""}`, onclick: async () => { try { await go(!on); } catch (e) { failed(e); } render(); } });
  const pickBtn = (label: string, go: (at: HTMLElement) => void) => { const b: HTMLButtonElement = btn(label, () => go(b)); return b; };
  const LOCKS: [number, string][] = [[0, "Right away"], [1, "After 1 minute"], [5, "After 5 minutes"], [30, "After 30 minutes"]];
  function render() {
    if (!state || !me) return;
    const waits = state.items.filter((i) => i.up).length;
    body.replaceChildren(
      h("section", {}, h("div", { class: "m-section" }, "Uploads"),
        row("Upload limit", "Your other traffic keeps the rest of the line.", pickBtn(rateName(sets.rate), (at) => rateMenu(at, render))),
        row("Keep a copy after uploading", "Off: files you add here are only online once uploaded.", sw("Keep a copy after uploading", sets.keep, (keep) => set({ keep })))),
      h("section", {}, h("div", { class: "m-section" }, "Lock"),
        row("Lock when you leave", "", pickBtn(LOCKS.find(([n]) => n === sets.lock)?.[1] ?? "", (at) => menu(at, LOCKS.map(([n, label]) => ({ label, on: n === sets.lock, go: () => { set({ lock: n }); render(); } }))))),
        hasBio && row(bio.name, "", sw(bio.name, !!me.bio, setBio)),
        row("PIN", "", btn("Change", () => { const b = box!.slice(); popAll(); choosePin(me!.email, b, () => toast("PIN changed", "ok")); })),
        row("Recovery code", "Opens your files after a password reset.", btn("Show", async () => {
          try { const k = await net.key(); if (k && box) { const code = recoveryOf(k.key, box); popAll(); recoveryScreen(code, library); } } catch (e) { failed(e); } }))),
      h("section", {}, h("div", { class: "m-section" }, "Storage"),
        row("On marobotic.dev", `${mb(state.used)}${state.limit ? ` of ${mb(state.limit)}` : ""}`),
        row("On this device", mb(state.onDevice), btn("Remove copies", () => dialog("Remove the copies on this device?", [h("p", { style: "margin:0;color:var(--soft)" }, "Everything stays online. Files still waiting to upload stay here.")], "Remove", async () => { await eng.dropAll(); setTimeout(render, 200); })))),
      h("section", {}, h("div", { class: "m-section" }, "Account"),
        row(me.email, "", btn("Sign out", () => dialog("Sign out?", [h("p", { style: "margin:0;color:var(--soft)" }, waits ? `${waits} ${waits === 1 ? "file isn't" : "files aren't"} uploaded yet and would be lost.` : "The copies on this device are removed. Everything stays online.")], "Sign out", signOut, true), "danger"))));
  }
  render(); p.open();
}
async function signOut() {
  await half.clear(net, me!.device).catch(() => {});
  await bio.clear().catch(() => {});
  await eng.forgetAll();
  localStorage.removeItem(ME); location.reload();
}

// ------------------------------------------------------------------ go
appShell(".copyable");
let over = 0;
const drag = h("div", { class: "drop", hidden: true }, "Drop to add");
document.body.append(drag);
addEventListener("dragenter", (e) => { if (box && e.dataTransfer?.types.includes("Files")) { over++; drag.hidden = false; } });
addEventListener("dragleave", () => { if (over && !--over) drag.hidden = true; });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => { e.preventDefault(); over = 0; drag.hidden = true; if (box && e.dataTransfer?.files.length) void addFiles(e.dataTransfer.files); });
addEventListener("paste", (e) => { if (box && !layers.length && e.clipboardData?.files.length) void addFiles(e.clipboardData.files); });
void init().then(async () => {
  const room = navigator.locks && await navigator.storage?.getDirectory?.().catch(() => null);   // Safari refuses it in a private window
  if (!room) return gate(mark(), h("h1", {}, "Vault-Files"), h("p", {}, "This browser can't keep files safely (or this is a private window). Use an up-to-date Chrome, Edge, Firefox or Safari."));
  if (!me) return signInScreen();
  lockScreen();
  await start().catch(failed);   // uploads go on behind the PIN
});
