// The screens. Everything with a file in it is asked of the engine (src/worker.ts); names are only ever set as text.
import { init, toBase64 } from "@marobotic/crypto";
import { appShell } from "../../../packages/ui/app-shell.ts";
import { icon } from "../../../packages/ui/marochy2/icons.js";
import * as account from "../../vault/ui/account.ts";
import * as captcha from "../../vault/ui/captcha.ts";
import { inApp, isIos, isMobile, isWeb } from "../../vault/ui/platform.ts";
import { api, ApiError, Offline } from "../src/api.ts";
import { newKeyRecord, newShare, openBox, openByPassword, openByRecovery, pinOf, recoveryOf, rewrap, sealBox, withPin, type KeyRecord } from "../src/crypto.ts";
import { DEFAULTS, type Engine, type Item, type Settings, type State } from "../src/engine.ts";
import { android, bio, half, ios, passkey, saveOutside, wholeScreen, WrongPin } from "./native.ts";
import { look } from "./thumb.ts";
import { connectMedia, registerService, scheduleBackground, zoomPhoto, type Photo } from "./playback.ts";
import { nativeUploads, upload, type NativeUpload } from "./native-upload.ts";

declare const VF_BASE: string;   // build.mjs; only the phone tests (e2e/phone.mjs) set another
const BASE = isWeb ? location.origin : VF_BASE;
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

function toast(text: string, kind = "error", ms = kind === "error" ? 6000 : 3000) {
  const t = h("div", { class: `m-toast ${kind}` }, text || "Something went wrong.");
  $toasts.append(t);
  setTimeout(() => { t.classList.add("leaving"); setTimeout(() => t.remove(), 250); }, ms);
}
const failed = (e: unknown) => { const m = (e as Error)?.message || String(e); if (m !== "stopped" && m !== "cancelled" && m !== "locked") toast(m); };

// What is on top of the files. The phone's Back, the browser's and Escape all close the top one.
type Layer = { el: HTMLElement; end?: () => void; under?: boolean; folder?: string };   // under: a folder, a step back with nothing on top
const layers: Layer[] = [], covered = () => layers.some((l) => !l.under), stepped: (() => void)[] = [];
/** Returns what closes it again; that resolves once it is gone, so what comes next doesn't get closed in its place. */
function push(el: HTMLElement, end?: () => void, under = false) {
  layers.push({ el, end, under }); history.pushState({ n: layers.length }, "");
  return () => new Promise<void>((r) => { if (layers.at(-1)?.el !== el) return r(); stepped.push(r); history.back(); });
}
function pop() { const l = layers.pop(); l?.el.remove(); if (!covered()) $app.inert = false; l?.end?.(); }
// Each history entry says how many layers it has. Two steps back at once can arrive as one event (Safari), so what counts is
// where the history is now, not how many events came. A step forward has nothing to show again: back to where we were.
history.replaceState({ n: 0 }, "");
addEventListener("popstate", (e) => {
  const n = (e.state as { n?: number } | null)?.n ?? 0;
  if (n > layers.length) return history.go(layers.length - n);
  while (layers.length > n) pop();
  stepped.splice(0).forEach((r) => r());
});
addEventListener("keydown", (e) => { if (e.key === "Escape" && covered()) { e.preventDefault(); e.stopImmediatePropagation(); history.back(); } });
Object.assign(globalThis, { vaultFilesBack: () => { if (!layers.length) return false; history.back(); return true; } });
/** Closes everything without going through the history one by one (locking). */
function popAll() { const n = layers.length; while (layers.length) pop(); if (n) history.go(-n); }

type Row = { icon?: string; label: string; go: () => void; danger?: boolean; on?: boolean } | null;
function menu(at: HTMLElement | { x: number; y: number }, rows: Row[], title?: string) {
  const m = h("div", { class: "m-menu", role: "menu" });
  const back = h("div", { style: "position:fixed;inset:0;z-index:59", oncontextmenu: (e: Event) => e.preventDefault(), onpointerdown: (e: Event) => { if (e.target === back) { e.preventDefault(); void close(); } } }, m);
  if (title) m.append(h("div", { class: "t" }, title));
  for (const r of rows) {
    if (!r) { m.append(h("div", { class: "sep" })); continue; }
    m.append(h("button", { type: "button", role: "menuitem", class: `r ${r.danger ? "danger" : ""}`, onclick: () => void close().then(r.go) }, r.icon && icon(r.icon), h("span", {}, r.label), r.on && (() => { const c = icon("check"); c.classList.add("check"); return c; })()));
  }
  document.body.append(back);
  const close = push(back);
  const a = at instanceof HTMLElement ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y }, w = m.offsetWidth, t = m.offsetHeight;
  const edge = (side: string) => 8 + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue(side)) || 0);   // clear of the phone's clock and the line at the bottom
  m.style.left = `${Math.max(8, Math.min(a.right - w > 8 && a.left + w > innerWidth - 8 ? a.right - w : a.left, innerWidth - w - 8))}px`;
  m.style.top = `${a.bottom + 4 + t > innerHeight - edge("--bottom") ? Math.max(edge("--top"), a.top - t - 4) : a.bottom + 4}px`;
  m.querySelector("button")?.focus({ preventScroll: true });
}
function dialog(title: string, body: Kid[], yes: string, go: () => void | Promise<void>, danger = false) {
  const ok = h("button", { type: "submit", class: `m-btn ${danger ? "danger" : "primary"}` }, yes);
  const form = h("form", { class: "m-modal confirm", role: "dialog", "aria-modal": "true", "aria-label": title, onsubmit: async (e: Event) => {
    e.preventDefault(); ok.disabled = true;
    try { await go(); await close(); } catch (x) { failed(x); ok.disabled = false; }
  } }, h("header", {}, title), h("div", { class: "content" }, ...body), h("footer", {}, btn("Cancel", () => void close(), "ghost"), ok));
  const over = h("div", { class: "m-overlay" }, form);
  document.body.append(over);
  const close = push(over);
  (form.querySelector("input") ?? ok).focus();
}
/** A whole page over the files, with its way back. */
function page(title: string, ...right: Kid[]) {
  const head = h("h1", {}, title), el = h("div", { class: "page over m-enter" });
  el.append(h("div", { class: "bar" }, ibtn("back", "Back", () => history.back()), head, h("span", { class: "push" }), ...right));
  return { el, head, open: (end?: () => void) => { document.body.append(el); $app.inert = true; return push(el, end); } };
}

// ------------------------------------------------------------------ this device
/** `pin`: none when this browser opens only with a passkey. `same`: the account's PIN (as the key record has it) that this
 *  device's lock was made with. `key`: a passkey has opened it here before. */
type Me = { email: string; session: string; device: string; pin?: string; same?: string; bio?: string; key?: boolean };
const ME = "vf.me", SET = "vf.set";
type Sets = Settings & { lock: number; sort: "name" | "added" | "size" | "type"; desc: boolean; rows: boolean; covers: boolean };
const load = <T>(k: string): T | null => { try { return JSON.parse(localStorage.getItem(k) ?? "null"); } catch { return null; } };
let me = load<Me>(ME), sets: Sets = { ...DEFAULTS, lock: 1, sort: "name", desc: false, rows: false, covers: true, ...load<Partial<Sets>>(SET) };
if (me?.bio && !inApp) delete me.bio;   // the first version's Windows Hello, now a passkey
const saveMe = () => localStorage.setItem(ME, JSON.stringify(me));
let session = me?.session ?? "";
const net = api(BASE, () => session);
let box: Uint8Array | null = null, state: State | null = null;

const worker = new Worker("worker.js"), waiting = new Map<number, [(v: any) => void, (e: Error) => void]>();
let calls = 0;
worker.onmessage = ({ data }) => {
  if (data.state) { state = data.state; draw?.(); moves?.(); return; }
  if (data.background) { scheduleBackground(); return; }
  if (data.native) {
    const { call, op, args } = data.native;
    const run = upload[op as keyof typeof upload] as (...args: unknown[]) => ReturnType<NativeUpload>;
    void run(...(args as unknown[])).then((value) => worker.postMessage({ native: { call, value } }), (e) => worker.postMessage({ native: { call, error: String(e) } }));
    return;
  }
  const w = waiting.get(data.id); waiting.delete(data.id);
  if ("error" in data) w?.[1](data.offline ? new Offline() : new Error(data.error)); else w?.[0](data.ok);
};
worker.onerror = (e) => toast(`Vault-Files stopped working: ${e.message || "reload it"}`);
const eng = new Proxy({} as { [K in keyof Engine]: (...a: Parameters<Engine[K]>) => Promise<Awaited<ReturnType<Engine[K]>>> }, {
  get: (_, name: string) => (...args: unknown[]) => new Promise((ok, no) => {
    const id = ++calls; waiting.set(id, [ok, no]);
    worker.postMessage({ id, name, args }, args.filter((a): a is MessagePort => a instanceof MessagePort));
  }),
});
let draw: (() => void) | null = null, moves: (() => void) | null = null, started = false;   // moves: the Transfers page, while it is open
registerService((token, index) => eng.mediaChunk(token, index));
async function start() {
  if (started) return eng.session(session);
  started = true;
  const { cut, alone } = await eng.start({ base: BASE, session, settings: sets, native: nativeUploads });
  if (alone) { lost = Math.max(cut, Number(localStorage.getItem(ADDING)) || 0); localStorage.removeItem(ADDING); }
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
    }, h("div", { class: "stack" }, !create && passkey.supported && keyBtn("Sign in with a passkey"), btn(create ? "I have an account" : "Create an account", () => signInScreen(!create), "subtle"),
      !create && btn("Forgot password", async () => {
        const e = email.i.value.trim(); if (!e) return toast("Enter your email first.");
        try { await account.forgot(e); toast("If that account exists, a link is on its way.", "ok"); } catch (x) { failed(x); }
      }, "subtle"))));
  if (slot) captcha.warm(slot);
  if (!isMobile) (email.i.value ? pw.i : email.i).focus();
}
/** Signs in or opens with a passkey: it proves who it is to marobotic.dev, and only it can open the file key kept there. */
const keyBtn = (label: string, cls = "big") => { const b: HTMLButtonElement = h("button", { type: "button", class: `m-btn ${cls}`, onclick: async () => {
  b.disabled = true; quiet = true;
  try {
    await init();
    const r = await passkey.use(net);
    if (me && me.email !== r.email && started) await eng.forgetAll();
    captcha.drop(); session = r.session;
    const same = me?.email === r.email ? me : null;
    me = { ...same, email: r.email, session, device: same?.device ?? newDevice(), key: true };
    saveMe(); await opened(r.box);
  } catch (e) { if ((e as Error).name !== "NotAllowedError" && (e as Error).name !== "AbortError") failed(e); b.disabled = false; }
  finally { quiet = false; }
} }, icon("key"), label); return b; };
const newDevice = () => toBase64(crypto.getRandomValues(new Uint8Array(12)));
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
  pinStep(email, b, kept.key);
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
      pinStep(email, b, kept.key);
    }, btn("Back", () => signInScreen(), "subtle")));
}

// ------------------------------------------------------------------ the PIN
/** Six digits, on the pad or a keyboard. `go` says what was wrong, or nothing when it was right. */
function pinPad(title: string, text: string, go: (pin: string) => Promise<string | void>, below: Kid[] = []) {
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
    h("span"), h("button", { type: "button", onclick: () => key("0") }, "0"), h("button", { type: "button", class: "bare", "aria-label": "Delete", onclick: () => key("del") }, icon("back")));
  gate(mark(), h("h1", {}, title), h("p", {}, text), dots, wrong, pad, ...below);
  onkeydown = (e) => { if (!pad.isConnected || covered()) return; if (/^\d$/.test(e.key)) void key(e.key); else if (e.key === "Backspace") void key("del"); };
}
/** This device's own lock, made with the account's PIN (`same`: as the key record has it). */
async function lockWith(email: string, b: Uint8Array, pin: string, same: string) {
  const mine = me?.email === email ? me : null, device = mine?.device ?? newDevice(), parts = await eng.pinParts(device, pin), share = newShare(), sealed = await sealBox(parts.half, share, b);
  if ((me?.email === email ? me : null) !== mine) throw new Error("stopped");   // signed out meanwhile
  await half.set(net, device, parts.verifier, share);
  me = Object.assign(mine ?? ({} as Me), { email, session, device, pin: sealed, same });
  saveMe();
}
/** The account's PIN from now on, on every device. Needs marobotic.dev. */
async function keepPin(b: Uint8Array, pin: string): Promise<string> {
  for (let i = 0; ; i++) {
    const kept = await net.key();
    if (!kept) throw new Error("Sign in again.");
    const key = withPin(kept.key, b, pin);
    try { await net.putKey(kept.rev, key); return key.pin!; }
    catch (e) { if (i > 2 || !(e instanceof ApiError && e.status === 409)) throw e; }   // another device was quicker: once more on what it left
  }
}
/** Opened here: the account's PIN is this device's as well. One set before PINs belonged to the account becomes the account's,
 *  if it has none (`typed`); otherwise the account's takes its place, as it does after a change on another device. */
async function samePin(b: Uint8Array, typed?: string) {
  const mine = me, key = b.slice();
  try {
    if (!mine?.pin) return;
    const kept = await net.key(), pin = kept && pinOf(kept.key, key);
    if (me !== mine || !kept || (pin && kept.key.pin === mine.same)) return;
    if (!pin) { if (typed) { mine.same = await keepPin(key, typed); saveMe(); } return; }
    if (typed !== pin) { await lockWith(mine.email, key, pin, kept.key.pin!); toast("This device now opens with the same PIN as your others.", "ok", 8000); }
    else { mine.same = kept.key.pin!; saveMe(); }
  } catch (e) { console.warn("Vault-Files: the PIN is looked at again next time:", e); }   // no line: the one here still opens it
  finally { key.fill(0); }
}
/** Signed in with the password: the PIN the account has already, or a first one. `forgot`: on the way to a new one. */
let forgot = false;
function pinStep(email: string, b: Uint8Array, key: KeyRecord) {
  const pin = pinOf(key, b);
  if (!pin || forgot) return choosePin(email, b);
  pinPad("Your PIN", "The one that opens Vault-Files on your other devices.", async (typed) => {
    if (typed !== pin) return "Wrong PIN";
    await lockWith(email, b, pin, key.pin!);
    await opened(b); void offerBio();
  }, [btn("Forgot PIN", () => choosePin(email, b), "subtle")]);
}
function choosePin(email: string, b: Uint8Array, done?: () => void) {
  const first = () => pinPad("Choose a PIN", "Six digits. It opens Vault-Files on all your devices.", async (one) => {
    if (/^(\d)\1+$/.test(one) || "0123456789876543210".includes(one)) return "Choose one that's harder to guess.";
    pinPad("Once more", "Type the same PIN again.", async (two) => {
      if (two !== one) { first(); toast("The two PINs were different."); return; }
      await lockWith(email, b, one, await keepPin(b, one)); forgot = false;
      await opened(b);
      if (done) done(); else void offerBio();
    });
  });
  first();
}
async function offerBio() {
  if (!inApp || me?.bio || !(await bio.available())) return;
  dialog(`Use ${bio.name}?`, [h("p", { style: "margin:0;color:var(--soft)" }, "It opens Vault-Files on this device. The PIN always works too.")], "Turn on", () => setBio(true));
}
async function setBio(on: boolean) {
  if (!me || !box) return;
  if (on) { quiet = true; try { me.bio = await bio.save(me.email, box); } finally { quiet = false; } } else { await bio.clear(); delete me.bio; }
  saveMe();
}

let failedOnce = false, askBio = false;
function lockScreen() {
  if (!me!.pin) return gate(mark(), h("h1", {}, "Vault-Files"), h("p", {}, me!.email), h("div", { class: "stack" }, keyBtn("Open with your passkey", "primary big"), btn("Sign in another way", () => signInScreen(), "subtle")));
  const useBio = async () => {
    if (quiet) return;
    quiet = true;
    try { const b = await bio.open(me!.bio!); await opened(b); void samePin(b); }
    catch (e) {
      const m = (e as Error).message;
      if (m === "gone" || m === "changed" || m === "none") { delete me!.bio; saveMe(); askBio = true; lockScreen(); toast(`${bio.name} was changed on this device. Use your PIN, then turn it on again.`); }
      else if (m !== "cancelled" && (e as Error).name !== "NotAllowedError") toast(m);
    } finally { quiet = false; }
  };
  pinPad("Vault-Files", me!.email, async (pin) => {
    const parts = await eng.pinParts(me!.device, pin);
    let share: string;
    try { share = await half.open(net, me!.device, parts.verifier); }
    catch (e) {
      if (!(e instanceof WrongPin)) return e instanceof Offline ? "Can't reach marobotic.dev to check the PIN." : (e as Error).message;
      if (e.left) {
        // changed on another device, and this one hasn't been opened since
        const kept = await Promise.race([net.key().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
        const old = kept?.key.pin && kept.key.pin !== me!.same ? " This device still has its old one: type that once, or use Forgot PIN." : "";
        return `Wrong PIN${old || e.left <= 5 ? "." : ""}${old}${e.left > 5 ? "" : ` ${e.left} ${e.left === 1 ? "try" : "tries"} left.`}`;
      }
      forgot = true; signInScreen(); toast("Sign in with your password to choose a new PIN. Your files are safe."); return;
    }
    const b = await openBox(parts.half, share, me!.pin!);
    await opened(b); void samePin(b, pin);
    if (askBio) { askBio = false; void offerBio(); }
  }, [h("div", { class: "stack" }, me!.bio && h("button", { type: "button", class: "m-btn", onclick: useBio }, icon("usercheck"), `Use ${bio.name}`), me!.key && passkey.supported && keyBtn("Use a passkey", ""), btn("Forgot PIN", () => { forgot = true; signInScreen(); }, "subtle"))]);
  $app.firstElementChild!.classList.add("lock");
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
  if (unsaved) void unsaved().catch(() => {});
  unsaved = null; clip = null; dragged = []; sel.clear();
  box.fill(0); box = null; popAll(); pics.forEach((u) => u && URL.revokeObjectURL(u)); pics.clear();
  void eng.lock(); failedOnce = false; lockScreen();
}
// Out of sight for as long as Settings says, or left alone that long: locked. Not while the phone's own picker or the
// fingerprint sheet is what covers it, nor while a video plays.
let away = 0, touched = Date.now(), quiet = false, sheet = false;
const playing = () => [...document.querySelectorAll("video, audio")].some((v) => !(v as HTMLMediaElement).paused);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { away = Date.now(); sheet = quiet; if (inApp && box && !quiet) $cover.hidden = false; if (!sets.lock && !quiet) lock(); return; }
  if (away && !quiet && Date.now() - away >= sets.lock * 60_000) lock();
  away = 0; $cover.hidden = true;
  if (session && started) void eng.refresh();
  if (!box && me && inApp && !quiet && document.querySelector(".lock")) { if (!sheet) failedOnce = false; lockScreen(); }
});
for (const n of ["pointerdown", "keydown", "wheel"]) addEventListener(n, () => { touched = Date.now(); }, { passive: true, capture: true });
setInterval(() => {
  if (playing()) touched = Date.now();
  if (box && !quiet && ((away && Date.now() - away >= sets.lock * 60_000) || Date.now() - touched >= Math.max(5, sets.lock) * 60_000)) lock();
  else if (session && started && document.visibilityState === "visible") void eng.refresh();   // what other devices added
}, 15_000);

// ------------------------------------------------------------------ the files
const TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", heic: "image/heic", svg: "image/svg+xml", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", pdf: "application/pdf",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", json: "application/json", xml: "application/xml" };
const PLAIN = new Set("txt md csv tsv html htm css js mjs ts tsx jsx json xml log ini cfg conf env yml yaml toml sh bash bat cmd ps1 py rb php java kt c h cpp hpp cs go rs swift sql lua srt vtt reg gitignore".split(" "));
const extOf = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");
const typeOf = (name: string, given = "") => TYPES[extOf(name)] ?? (given || (PLAIN.has(extOf(name)) ? "text/plain" : "application/octet-stream"));
const isText = (i: Item) => !i.dir && (i.type.startsWith("text/") || PLAIN.has(extOf(i.name)));
const kindOf = (i: Item) => (i.dir ? "folder" : i.type.startsWith("image/") ? "image" : i.type.startsWith("video/") && extOf(i.name) !== "ts" ? "video" : i.type.startsWith("audio/") ? "music" : isText(i) ? "notes" : "file");
let find = "", cwd: string | undefined, anchor = "";
const sel = new Set<string>();
let clip: { ids: string[]; cut: boolean } | null = null;
let dragged: string[] = [];                      // files of the vault, while they are being dragged
const fromOutside = (e: DragEvent) => !dragged.length && !!e.dataTransfer?.types.includes("Files");
const pics = new Map<string, string | null>();   // id -> the small picture's address
const picOf = async (id: string) => {
  if (!pics.has(id)) { const b = await eng.thumb(id).catch(() => null); if (!box || !b) return null; if (!pics.has(id)) pics.set(id, URL.createObjectURL(b)); }
  return pics.get(id)!;
};
const fine = matchMedia("(any-pointer: fine)").matches;
const itemOf = (id: string | undefined) => state?.items.find((i) => i.id === id);
/** The folders from the top down to this one. */
const pathOf = (id: string | undefined) => { const out: Item[] = []; for (let i = itemOf(id); i; i = itemOf(i.in)) out.unshift(i); return out; };
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function goTo(folder: string | undefined) {
  if (find) { find = ""; const input = $app.querySelector<HTMLInputElement>(".m-search input"); if (input) input.value = ""; }
  if (folder === cwd) { draw?.(); return; }
  // The breadcrumb back to a folder already on the stack should unwind that stack.
  const oldDepth = layers.findIndex((l) => l.under && l.folder === folder);
  if (!covered() && (oldDepth >= 0 || folder === undefined && layers.length)) {
    history.go((oldDepth + 1) - layers.length);
    return;
  }
  const was = cwd;
  cwd = folder; sel.clear();
  push(h("i"), () => { cwd = was; sel.clear(); draw?.(); }, true);
  layers.at(-1)!.folder = folder;
  draw?.();
}

type Incoming = { file: File; path: string[] };
const ADDING = "vf.adding";   // how many are still being copied in, for the next start to say so; only the number, names are private
let importing = 0, lost = 0;
function adding(n: number) { importing += n; if (importing) localStorage.setItem(ADDING, String(importing)); else localStorage.removeItem(ADDING); draw?.(); moves?.(); }
addEventListener("beforeunload", (e) => { if (importing) e.preventDefault(); });
/** Adds files, making the folders they came in. */
async function addFiles(list: Incoming[], into = cwd) {
  const made = new Map<string, Promise<string>>();
  const folder = async (path: string[]): Promise<string | undefined> => {
    if (!path.length) return into;
    const k = path.join("/");
    if (!made.has(k)) made.set(k, (async () => { const up = await folder(path.slice(0, -1)), name = path.at(-1)!; return state?.items.find((i) => i.dir && i.in === up && i.name === name)?.id ?? eng.folder(name, up); })());
    return made.get(k);
  };
  adding(list.length);
  const ready = await Promise.allSettled(list.map((x) => folder(x.path)));
  // All are asked for now and sealed one after the other with the key of this moment: a lock in the middle leaves none behind.
  let looks: Promise<unknown> = Promise.resolve();
  await Promise.all(list.map(async ({ file: f }, n) => {
    try {
      const to = ready[n]!, type = typeOf(f.name, f.type);
      if (to.status === "rejected") throw to.reason;
      const photo = /^(image|video)\//.test(type) ? new MessageChannel() : null;
      if (photo) looks = looks.then(() => look(f, type)).then((data) => photo.port1.postMessage(data)).catch(() => {}).finally(() => photo.port1.close());
      await eng.add(f, { name: f.name || "Untitled", type, in: to.value }, null, undefined, photo?.port2);
    } catch (e) { failed(e); }
    finally { adding(-1); }
  }));
}
const plainFiles = (l: Iterable<File>): Incoming[] => [...l].map((file) => ({ file, path: file.webkitRelativePath.split("/").slice(0, -1) }));
/** What was dropped, folders walked through. */
async function dropped(d: DataTransfer): Promise<Incoming[]> {
  const entries = [...d.items].map((i) => i.webkitGetAsEntry?.()).filter((e) => !!e), files = plainFiles(d.files);
  if (!entries.some((e) => e.isDirectory)) return files;
  const out: Incoming[] = [];
  const walk = async (e: FileSystemEntry, path: string[]): Promise<void> => {
    if (e.isFile) return void out.push({ file: await new Promise((ok, no) => (e as FileSystemFileEntry).file(ok, no)), path });
    const r = (e as FileSystemDirectoryEntry).createReader();
    for (;;) { const some = await new Promise<FileSystemEntry[]>((ok, no) => r.readEntries(ok, no)); if (!some.length) return; for (const x of some) await walk(x, [...path, e.name]); }
  };
  for (const e of entries) await walk(e, []);
  return out;
}
function pick(accept?: string, whole = false) {
  const i = h("input", { type: "file", multiple: true, accept, style: "display:none" }), into = cwd;
  if (whole) i.webkitdirectory = true;
  document.body.append(i); quiet = true;
  const end = () => { i.remove(); setTimeout(() => { quiet = false; }, 1000); };
  i.onchange = () => { const f = plainFiles(i.files ?? []); end(); void addFiles(f, into); };
  i.oncancel = end;
  i.click();
}

const SORTS = [["name", "Name"], ["added", "Date"], ["size", "Size"], ["type", "Type"]] as const;
const byName = (a: Item, b: Item) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
function shown() {
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const list = (state?.items ?? []).filter((i) => (words.length > 0 || i.in === cwd) && words.every((w) => i.name.toLowerCase().includes(w)));
  const by = sets.sort, way = sets.desc ? -1 : 1;
  const order = (a: Item, b: Item) => way * (by === "name" ? byName(a, b) : by === "type" ? kindOf(a).localeCompare(kindOf(b)) || extOf(a.name).localeCompare(extOf(b.name)) : a[by] - b[by]) || byName(a, b);
  return list.sort((a, b) => Number(!!b.dir) - Number(!!a.dir) || order(a, b));
}
const status = (i: Item, inside: Map<string | undefined, number>) => {
  if (i.up?.state === "failed") return i.up.error ?? "Not uploaded";
  if (i.dir) return i.up && i.up.state !== "sending" ? "Waiting to upload" : inside.get(i.id) ? plural(inside.get(i.id)!, "item") : "Empty";
  if (i.up?.state === "waiting") return "Waiting to upload";
  if (i.up?.state === "paused") return `Upload paused at ${Math.floor((i.up.got / i.up.size) * 100)}%`;
  if (i.up) return `Uploading ${Math.floor((i.up.got / i.up.size) * 100)}%`;
  if (i.part !== undefined) return `Download paused at ${Math.floor((i.part / i.size) * 100)}%`;
  if (i.down !== undefined) return `Downloading ${Math.floor((i.down / i.size) * 100)}%`;
  return `${mb(i.size)} · ${i.here ? "On this device" : "Online only"}${find && i.in ? ` · ${itemOf(i.in)?.name ?? ""}` : ""}`;
};

// ------------------------------------------------------------------ what is done to them
/** The ones meant: all that are selected when this is one of them, else just this one. */
const meant = (id: string) => (sel.has(id) ? [...sel] : [id]);
function hold(ids: string[], cut: boolean) { clip = { ids, cut }; sel.clear(); draw?.(); }
async function put(ids: string[], cut: boolean, folder: string | undefined) {
  try { await (cut ? eng.move(ids, folder) : eng.copy(ids, folder)); toast(`${plural(ids.length, "item")} ${cut ? "moved" : "copied"}`, "ok"); return true; }
  catch (e) { failed(e); return false; }
}
async function paste() { const c = clip; if (!c) return; if (c.cut) clip = null; sel.clear(); draw?.(); if (!(await put(c.ids, c.cut, cwd)) && c.cut) { clip ??= c; draw?.(); } }
function newFolder() {
  const n = field("Name", { value: "New folder" });
  dialog("New folder", [n.el], "Create", async () => { const v = n.i.value.trim(); if (!v) throw new Error("Type a name."); await eng.folder(v, cwd); });
  n.i.select();
}
function rename(i: Item) {
  const n = field("Name", { value: i.name });
  dialog("Rename", [n.el], "Save", async () => { const v = n.i.value.trim(); if (!v) throw new Error("Type a name."); await eng.rename(i.id, v); });
  n.i.setSelectionRange(0, !i.dir && i.name.lastIndexOf(".") > 0 ? i.name.lastIndexOf(".") : i.name.length);
}
function erase(ids: string[], leave?: () => void) {
  const them = ids.map(itemOf).filter((i) => !!i), one = them.length === 1 ? them[0]! : null;
  if (!them.length) return;
  dialog(one ? (one.dir ? "Delete this folder?" : "Delete this file?") : `Delete ${plural(them.length, "item")}?`,
    [h("p", { style: "margin:0;color:var(--soft);overflow-wrap:anywhere" }, `${one ? one.name : "They"}${one?.dir ? " and everything in it" : them.some((i) => i.dir) && !one ? ", with everything in the folders," : ""} ${one ? "is" : "are"} deleted on every device. This can't be undone.`)],
    "Delete", async () => { await eng.remove(ids); sel.clear(); draw?.(); leave?.(); }, true);
}
function itemMenu(at: HTMLElement | { x: number; y: number }, id: string, leave?: () => void) {
  const i = itemOf(id), ids = meant(id);
  if (!i) return;
  const done = i.up === undefined, many = ids.length > 1;
  const rows: Row[] = many ? [] : i.dir ? [{ icon: "folder", label: "Open", go: () => goTo(id) }] : [
    i.up && i.up.state !== "failed" ? (i.up.state === "paused" ? { icon: "play", label: "Resume upload", go: () => void eng.pause(id, false) } : { icon: "pause", label: "Pause upload", go: () => void eng.pause(id, true) }) : null,
    i.part !== undefined ? { icon: "play", label: "Resume download", go: () => void eng.pause(id, false) } : i.down !== undefined ? { icon: "pause", label: "Pause download", go: () => void eng.pause(id, true) } : null,
    i.up?.state === "failed" ? { icon: "refresh", label: "Try again", go: () => void eng.retry(id) } : null,
    isText(i) && done ? { icon: "edit", label: "Edit", go: () => void writer(i) } : null,
    i.down !== undefined ? { icon: "x", label: "Stop download", go: () => void eng.drop(id) }
      : !done ? null : i.here ? { icon: "cloud", label: "Remove from this device", go: () => { void eng.drop(id); leave?.(); } } : { icon: "download", label: "Keep on this device", go: () => void eng.download(id).catch(failed) },
    { icon: "external", label: "Save outside the app", go: () => outside(i) }];
  const all: Row[] = [...rows.filter((r) => r), null,
    { icon: "move", label: "Cut", go: () => { hold(ids, true); leave?.(); } }, { icon: "copy", label: "Copy", go: () => { hold(ids, false); leave?.(); } },
    many ? null : { icon: "edit", label: "Rename", go: () => rename(i) }, { icon: "trash", label: "Delete", danger: true, go: () => erase(ids, leave) }];
  menu(at, all.filter((r, n) => r || (n && all[n + 1] && n !== all.length - 2)), many ? plural(ids.length, "item") : i.name);
}
function open(i: Item) { if (i.dir) goTo(i.id); else viewer(i.id); }

function library() {
  const grid = h("div", { class: "grid", role: "list" }), empty = h("div", { class: "m-empty" }), moving = h("div", { class: "moving", hidden: true }), note = h("div", { class: "note", hidden: true }), held = h("div", { class: "note", hidden: true }), crumbs = h("nav", { class: "crumbs", "aria-label": "Folder" });
  const search = h("input", { class: "m-field", type: "search", placeholder: "Search", "aria-label": "Search", value: find, oninput: () => { find = search.value; sel.clear(); update(); } });
  const add = h("button", { type: "button", class: "m-btn primary add", "aria-label": "Add", onclick: () => menu(add, [
    { icon: "image", label: "Pictures and videos", go: () => pick("image/*,video/*") }, { icon: "file", label: "Files", go: () => pick() },
    ...(inApp || isMobile ? [] : [{ icon: "upload", label: "A whole folder", go: () => pick(undefined, true) }]), null,
    { icon: "folder", label: "New folder", go: newFolder }, { icon: "notes", label: "New text file", go: () => void writer() }]) }, icon("plus"), h("span", {}, "Add"));
  const sorter = ibtn("sliders", "Sort", () => menu(sorter, [...SORTS.map(([k, label]) => ({ label, on: sets.sort === k, go: () => { set({ sort: k, desc: k === "added" || k === "size" }); update(); } })), null,
    { label: sets.sort === "name" || sets.sort === "type" ? "A to Z" : "Smallest or oldest first", on: !sets.desc, go: () => { set({ desc: false }); update(); } }, { label: sets.sort === "name" || sets.sort === "type" ? "Z to A" : "Biggest or newest first", on: sets.desc, go: () => { set({ desc: true }); update(); } }], "Sort by"));
  const view = ibtn(sets.rows ? "grid" : "list", sets.rows ? "Show as tiles" : "Show as a list", () => { set({ rows: !sets.rows }); library(); });
  const tools = h("div", { class: "tools" }, crumbs, h("span", { class: "push" }), sorter, view, add), count = h("b"), picked = h("div", { class: "tools picked", hidden: true }, ibtn("x", "Select nothing", () => { sel.clear(); update(); }), count, h("span", { class: "push" }),
    ...([["move", "Cut", () => hold([...sel], true)], ["copy", "Copy", () => hold([...sel], false)], ["trash", "Delete", () => erase([...sel])]] as const).map(([i, label, go]) => h("button", { type: "button", class: "m-btn subtle", "aria-label": label, onclick: go }, icon(i), h("span", {}, label))));
  const pause = ibtn("pause", "Pause uploads", () => { set({ paused: !sets.paused }); update(); });
  const saving = h("div", { class: "note", role: "status", hidden: true });
  const rate = h("button", { type: "button", class: "m-btn compact ghost", onclick: () => rateMenu(rate) });
  const line = h("button", { type: "button", class: "line", title: "Transfers", onclick: transfersPage }, h("b"), h("small"));
  moving.append(line, rate, pause);
  const scroll = h("div", { class: "scroll", onclick: (e: Event) => { if ((e.target === scroll || e.target === grid) && sel.size) { sel.clear(); update(); } } }, grid, empty);
  grid.classList.toggle("rows", sets.rows);
  $app.replaceChildren(h("div", { class: "page" },
    h("div", { class: "bar main" }, h("h1", {}, "Vault-Files"), h("div", { class: "m-search" }, icon("search"), search), ibtn("upload", "Transfers", transfersPage), ibtn("lock", "Lock", lock), ibtn("gear", "Settings", settingsPage)),
    tools, picked, saving, note, held, scroll, moving));

  // dragging onto a folder, or onto one in the path
  const takes = (el: HTMLElement, id: string | undefined) => {
    const ok = (e: DragEvent) => fromOutside(e) || (dragged.length > 0 && !dragged.includes(id ?? ""));
    el.addEventListener("dragover", (e) => { if (!ok(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = e.ctrlKey || !dragged.length ? "copy" : "move"; el.classList.add("over"); });
    el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget as Node | null)) el.classList.remove("over"); });
    el.addEventListener("drop", (e) => {
      el.classList.remove("over"); if (!ok(e)) return;
      e.preventDefault(); e.stopPropagation();
      if (!dragged.length) return void dropped(e.dataTransfer!).then((l) => addFiles(l, id)).catch(failed);
      const ids = dragged; dragged = []; sel.clear(); void put(ids, !e.ctrlKey, id);
    });
  };
  /** What hangs on the pointer: the file's picture and name, or how many there are. The browser's own would be the picture alone, squeezed. */
  function ghost(e: DragEvent, i: Item) {
    const g = h("div", { class: "drag-tile" }, pics.get(i.id) ? h("img", { src: pics.get(i.id)!, alt: "" }) : icon(kindOf(i)), h("b", {}, dragged.length > 1 ? plural(dragged.length, "item") : i.name));
    document.body.append(g); e.dataTransfer!.setDragImage(g, 20, 20); setTimeout(() => g.remove());
  }

  const seen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { seen.unobserve(e.target); void picture(e.target as HTMLElement); } }, { rootMargin: "400px" });
  /** The picture of a file; of a folder, up to four from inside it. */
  async function picture(el: HTMLElement) {
    const ids = el.dataset.pics!, urls = (await Promise.all(ids.split(" ").filter(Boolean).map(picOf)));
    if (!box || el.dataset.pics !== ids) return;
    if (urls.includes(null)) setTimeout(() => el.isConnected && seen.observe(el), 5000);   // not reachable just now
    const got = urls.filter((u) => u !== null), pic = el.querySelector(".pic")!;
    pic.querySelector(".shots")?.remove(); pic.classList.toggle("has", got.length > 0);
    if (got.length) pic.prepend(h("div", { class: `shots n${got.length}` }, ...got.map((src) => h("img", { src, alt: "", draggable: "false" }))));
  }
  const show = (el: HTMLElement, ids: string) => { if ((el.dataset.pics ?? "") === ids) return; el.dataset.pics = ids; seen.unobserve(el); seen.observe(el); };
  const cards = new Map<string, HTMLElement>();
  let touch = false, longPress = 0, pressed = false;
  const toggle = (id: string) => { if (!sel.delete(id)) sel.add(id); anchor = id; update(); };
  function choose(e: MouseEvent, id: string) {
    if (e.shiftKey && anchor) {
      const ids = shown().map((i) => i.id), [a, b] = [ids.indexOf(anchor), ids.indexOf(id)].sort((x, y) => x - y) as [number, number];
      if (a >= 0) { if (!e.ctrlKey && !e.metaKey) sel.clear(); ids.slice(a, b + 1).forEach((x) => sel.add(x)); return update(); }
    }
    if (e.ctrlKey || e.metaKey) return toggle(id);
    sel.clear(); sel.add(id); anchor = id; update();
  }
  function card(i: Item) {
    const id = i.id, now = () => itemOf(id);
    const el = h("div", { class: `file ${i.dir ? "dir" : ""}`, tabindex: "0", role: "listitem", "data-id": id, draggable: fine ? "true" : undefined,
      onpointerdown: (e: PointerEvent) => { touch = e.pointerType !== "mouse"; pressed = false; clearTimeout(longPress); if (touch && !(e.target as Element).closest("button")) longPress = setTimeout(() => { pressed = true; toggle(id); }, 450) as unknown as number; },
      onpointerup: () => clearTimeout(longPress), onpointercancel: () => clearTimeout(longPress), onpointermove: (e: PointerEvent) => { if (Math.abs(e.movementX) + Math.abs(e.movementY) > 6) clearTimeout(longPress); },
      onclick: (e: MouseEvent) => {
        if ((e.target as Element).closest(".m-ibtn")) return;
        if ((e.target as Element).closest(".tick")) return toggle(id);
        if (!touch) return choose(e, id);   // a mouse selects, and opens with a double click, as on a computer
        if (pressed) { pressed = false; return; }
        if (sel.size) toggle(id); else open(now()!);
      },
      ondblclick: (e: MouseEvent) => { if (!touch && !(e.target as Element).closest("button")) { sel.clear(); open(now()!); } },
      onkeydown: (e: KeyboardEvent) => { if (e.target !== el) return; if (e.key === "Enter") { e.preventDefault(); sel.clear(); open(now()!); } if (e.key === " ") { e.preventDefault(); toggle(id); } },
      oncontextmenu: (e: MouseEvent) => { e.preventDefault(); if (touch) return; if (!sel.has(id)) { sel.clear(); sel.add(id); anchor = id; update(); } itemMenu({ x: e.clientX, y: e.clientY }, id); },
      ondragstart: (e: DragEvent) => { if (touch) return e.preventDefault(); dragged = meant(id); e.dataTransfer!.clearData(); e.dataTransfer!.setData("application/x-vault-files", "1"); e.dataTransfer!.effectAllowed = "copyMove"; ghost(e, now()!); }, ondragend: () => { dragged = []; } },
      h("div", { class: "pic" }, icon(kindOf(i)), i.secs !== undefined && h("span", { class: "secs" }, clock(i.secs)), h("div", { class: "m-prog", hidden: true }, h("i"))),
      h("button", { type: "button", class: "tick", tabindex: "-1", "aria-label": "Select" }, icon("check")),
      h("div", { class: "say" }, h("div", {}, h("b"), h("small")), h("span", { class: "when" }, day(i.added)), ibtn("more", "More", (e) => itemMenu(e.currentTarget as HTMLElement, id), "compact")));
    if (i.dir) takes(el, id);
    cards.set(id, el);
    return el;
  }
  let trail = "?";
  function update() {
    if (!state || !box || !grid.isConnected) return;
    if (cwd && !itemOf(cwd)?.dir) cwd = undefined;      // deleted on another device
    const list = shown(), keep = new Set(list.map((i) => i.id)), inside = new Map<string | undefined, number>(), kids = new Map<string | undefined, Item[]>();
    for (const i of state.items) { inside.set(i.in, (inside.get(i.in) ?? 0) + 1); if (sets.covers) { const k = kids.get(i.in); if (k) k.push(i); else kids.set(i.in, [i]); } }
    /** The newest pictures and videos in a folder, then in the folders in it. */
    const cover = (id: string) => {
      const out: string[] = [], next = [id];
      for (let f; out.length < 4 && (f = next.shift());) for (const i of kids.get(f) ?? []) { if (i.dir) next.push(i.id); else if (i.thumb && out.length < 4) out.push(i.id); }
      return out.join(" ");
    };
    for (const id of sel) if (!keep.has(id)) sel.delete(id);
    if (clip && !clip.ids.some(itemOf)) clip = null;
    for (const [id, el] of cards) if (!keep.has(id)) { seen.unobserve(el); el.remove(); cards.delete(id); }
    let at: Element | null = grid.firstElementChild;
    for (const i of list) {
      const el = cards.get(i.id) ?? card(i);
      if (el === at) at = at.nextElementSibling; else grid.insertBefore(el, at);
      const part = i.dir ? null : i.up ? (i.up.state === "sending" || i.up.got ? i.up.got / i.up.size : null) : i.down !== undefined ? i.down / i.size : null;
      const b = el.querySelector("b")!, s = el.querySelector("small")!, p = el.querySelector<HTMLElement>(".m-prog")!, say = status(i, inside);
      if (b.textContent !== i.name) { b.textContent = i.name; el.title = i.name; }
      if (s.textContent !== say) s.textContent = say;
      p.hidden = part === null; if (part !== null) p.style.setProperty("--v", `${part * 100}%`);
      show(el, i.dir ? cover(i.id) : i.thumb ? i.id : "");
      el.classList.toggle("failed", i.up?.state === "failed"); el.classList.toggle("sel", sel.has(i.id)); el.classList.toggle("cut", !!clip?.cut && clip.ids.includes(i.id));
    }
    grid.classList.toggle("choosing", sel.size > 0);
    empty.hidden = list.length > 0;
    if (!list.length) empty.replaceChildren(...(find ? [h("h2", {}, "Nothing found")] : cwd ? [h("h2", {}, "This folder is empty")] : [h("h2", {}, "Nothing here yet"), h("span", {}, "What you add is encrypted on this device before it is uploaded.")]));
    // the path, only inside a folder
    const path = pathOf(cwd), mark = JSON.stringify(path.map((i) => [i.id, i.name]));
    if (mark !== trail) {
      trail = mark;
      const back = ibtn("back", "Up one folder", () => goTo(itemOf(cwd)?.in));
      crumbs.replaceChildren(path.length ? back : "", ...[undefined, ...path].flatMap((i, n) => {
        const b = h("button", { type: "button", "aria-current": n === path.length ? "page" : undefined, onclick: () => goTo(i?.id) }, i ? i.name : "All files");
        takes(b, i?.id); return n ? [icon("right"), b] : [b];
      }));
      crumbs.scrollLeft = crumbs.scrollWidth;
      scroll.scrollTop = 0;
    }
    tools.hidden = sel.size > 0; picked.hidden = !sel.size; count.textContent = `${sel.size} selected`;
    saving.hidden = !importing && !lost;
    const label = importing ? `Encrypting ${plural(importing, "file")} on this device. Uploading begins after that. Keep the originals until ${importing === 1 ? "it shows" : "they show"} here.`
      : `${plural(lost, "file")} ${lost === 1 ? "wasn't" : "weren't"} finished being added when Vault-Files closed. Add ${lost === 1 ? "it" : "them"} again.`;
    if (!saving.hidden && saving.dataset.say !== label) { saving.dataset.say = label; saving.replaceChildren(h("span", {}, label), ...(importing ? [] : [ibtn("x", "Close", () => { lost = 0; update(); }, "compact")])); }
    held.hidden = !clip;
    if (clip) held.replaceChildren(h("span", {}, `${plural(clip.ids.length, "item")} to ${clip.cut ? "move" : "copy"}. Open the folder ${clip.ids.length === 1 ? "it goes" : "they go"} in.`), btn(clip.cut ? "Move here" : "Copy here", () => void paste(), "compact primary"), ibtn("x", "Cancel", () => { clip = null; update(); }, "compact"));

    const up = state.items.filter((i) => i.up && i.up.state !== "failed" && i.up.state !== "paused" && !i.dir), now = up.find((i) => i.up!.state === "sending");
    moving.hidden = !up.length;
    if (up.length) {
      const pace = state.speed || (state.mobile ? 0 : sets.rate * 125);   // what the limit allows, until the real speed is known
      line.firstElementChild!.textContent = sets.paused ? "Uploads paused" : now ? `Uploading ${now.name}` : "Waiting to upload";
      line.lastElementChild!.textContent = [up.length > 1 && `${up.length} files`, `${mb(state.left)} left`, !sets.paused && now && state.speed > 0 && `${Math.round((state.speed * 8) / 1000)} kbps`, !sets.paused && pace > 0 && lasts(state.left / pace)].filter(Boolean).join(" · ");
      rate.textContent = state.mobile ? "Mobile data, no limit" : rateName(sets.rate);
      const p = sets.paused ? "play" : "pause";
      if (pause.dataset.p !== p) { pause.dataset.p = p; pause.replaceChildren(icon(p)); pause.title = p === "play" ? "Carry on" : "Pause uploads"; pause.setAttribute("aria-label", pause.title); }
    }
    note.hidden = !(state.signedOut || state.offline);
    const why = state.signedOut ? "Sign in again to go on uploading." : "marobotic.dev can't be reached. Vault-Files keeps trying.";
    if (!note.hidden && note.dataset.why !== why) { note.dataset.why = why; note.replaceChildren(h("span", {}, why), ...(state.signedOut ? [btn("Sign in", () => { lock(); signInScreen(); }, "compact")] : [])); }
  }
  draw = update; update();
}
/** What is going up and down, each with its own pause. Rows stay the same elements, so a button can be pressed while the numbers run. */
function transfersPage() {
  const all = btn("Pause all", () => { set({ paused: !sets.paused }); render(); }, "compact"), p = page("Transfers", all), rows = new Map<string, HTMLElement>();
  const note = h("div", { class: "note", role: "status", hidden: true }), ups = h("section", {}), downs = h("section", {}), none = h("div", { class: "empty" }), body = h("div", { class: "sets" }, ups, downs, none);
  p.el.append(note, h("div", { class: "scroll" }, body));
  const row = (i: Item) => {
    const u = i.up, held = u?.state === "paused" || i.part !== undefined, bad = u?.state === "failed", got = u ? u.got : i.down ?? i.part ?? 0, size = u ? u.size : i.size;
    let el = rows.get(i.id);
    if (!el) {
      const go = ibtn("pause", "Pause", () => { const n = itemOf(i.id); if (n?.up?.state === "failed") void eng.retry(i.id); else if (n) void eng.pause(i.id, !(n.up?.state === "paused" || n.part !== undefined)).catch(failed); });
      el = h("div", { class: "set move" }, icon(kindOf(i)), h("div", {}, h("b"), h("small"), h("div", { class: "m-prog" }, h("i"))), go); rows.set(i.id, el);
    }
    const how = bad ? u!.error ?? "Not uploaded" : held ? "Paused" : u && sets.paused ? "Uploads are paused" : u?.state === "waiting" ? "Waiting" : u && state!.speed > 0 ? `${Math.round((state!.speed * 8) / 1000)} kbps` : "";
    el.querySelector("b")!.textContent = i.name; el.querySelector("small")!.textContent = [`${mb(got)} of ${mb(size)}`, how].filter(Boolean).join(" · ");
    el.querySelector<HTMLElement>(".m-prog")!.style.setProperty("--v", `${size ? (got / size) * 100 : 0}%`);
    const b = el.querySelector("button")!, [ic, label] = bad ? ["refresh", "Try again"] : held ? ["play", "Resume"] : ["pause", "Pause"];
    if (b.dataset.p !== ic) { b.dataset.p = ic; b.replaceChildren(icon(ic!)); b.title = label!; }
    b.setAttribute("aria-label", `${label} ${i.name}`);
    return el;
  };
  const SHOWN = 100;
  const fill = (at: HTMLElement, title: string, list: Item[]) => {
    at.hidden = !list.length;
    const want = [h("div", { class: "m-section" }, `${title}, ${plural(list.length, "file")}`), ...list.slice(0, SHOWN).map(row), ...(list.length > SHOWN ? [h("small", {}, `And ${list.length - SHOWN} more`)] : [])];
    // only what changed place: a row put back where it was would lose the press on its button
    if (at.children.length === want.length && want.slice(1).every((x, n) => at.children[n + 1] === x || !x.matches(".move"))) at.firstElementChild!.replaceWith(want[0]!); else at.replaceChildren(...want);
  };
  function render() {
    if (!state) return;
    const rank = { sending: 0, waiting: 1, paused: 2, failed: 3 }, up = state.items.filter((i) => i.up && !i.dir).sort((a, b) => rank[a.up!.state] - rank[b.up!.state] || a.added - b.added), down = state.items.filter((i) => i.down !== undefined || i.part !== undefined);
    fill(ups, "Uploading", up); fill(downs, "Downloading", down);
    for (const id of rows.keys()) if (!up.some((i) => i.id === id) && !down.some((i) => i.id === id)) rows.delete(id);
    all.textContent = sets.paused ? "Resume all" : "Pause all"; all.hidden = !up.length && !sets.paused;
    note.hidden = !importing && !state.halves;
    note.textContent = importing ? `Saving ${plural(importing, "file")} on this device first. Uploading begins after that.` : `${plural(state.halves, "file")} ${state.halves === 1 ? "was" : "were"} only half saved when Vault-Files closed. What there is of ${state.halves === 1 ? "it" : "them"} is kept on this device.`;
    none.hidden = up.length + down.length > 0 || importing > 0;
    if (!none.hidden && !none.firstChild) none.append(h("h2", {}, "Everything is uploaded"), h("span", {}, "Uploads and downloads show here while they run."));
  }
  moves = render; render(); p.open(() => { moves = null; });
}
// the keys a file explorer has
addEventListener("keydown", (e) => {
  if (!box || covered() || (e.target as Element).closest?.("input, textarea")) return;
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase(), one = sel.size === 1 ? itemOf([...sel][0]) : undefined;
  if (mod && k === "a") shown().forEach((i) => sel.add(i.id));
  else if (mod && (k === "c" || k === "x") && sel.size) return e.preventDefault(), hold([...sel], k === "x");
  else if (mod && k === "v" && clip) return e.preventDefault(), void paste();
  else if (e.key === "Delete" && sel.size) erase([...sel]);
  else if (e.key === "F2" && one) rename(one);
  else if (e.key === "Backspace" && cwd) goTo(itemOf(cwd)?.in);
  else if (e.key === "Escape" && (sel.size || clip)) { if (sel.size) sel.clear(); else clip = null; }
  else return;
  e.preventDefault(); draw?.();
});
const RATES = [250, 500, 1000, 1500, 3000, 6000, 0];
const rateName = (r: number) => (r ? `${r} kbps` : "No limit");
const rateMenu = (at: HTMLElement, then?: () => void) => menu(at, RATES.map((r) => ({ label: r ? `${r} kbps, 1 GB in ${lasts(8e6 / r)}` : "No limit", on: r === sets.rate, go: () => { set({ rate: r }); draw?.(); then?.(); } })), "Upload limit");

function outside(i: Item) {
  dialog("Save outside the app?", [h("p", { style: "margin:0;color:var(--soft)" }, "That copy isn't encrypted, and other apps can open it.")], "Save", async () => {
    const b = await eng.view(i.id);
    try {
      if (!ios) { const said = await saveOutside(b, i.name); if (said) toast(said, "ok"); return; }
      // The iPhone opens its share sheet only straight after a tap, and a big file takes longer than that.
      setTimeout(() => dialog("Ready", [h("p", { style: "margin:0;overflow-wrap:anywhere" }, i.name)], "Choose where", async () => { quiet = true; try { await saveOutside(b, i.name); } finally { quiet = false; void eng.close(i.id); } }), 300);
    } finally { if (!ios) setTimeout(() => void eng.close(i.id), 60_000); }
  });
}

// ------------------------------------------------------------------ one file
class Broken extends Error {}
type Film = { url: string; token: string; v: HTMLVideoElement; close: () => void };
/** A photo or a video got ready. Of a photo the file is open, and `is` is a drawing of it as big as the screen: three of a
 *  camera's own size would be hundreds of megabytes. `film`: null when it can't be played from pieces here. */
type Near = { img?: Promise<Photo>; is?: HTMLCanvasElement; drawn?: Promise<void>; film?: Promise<Film | null>; free: () => void };
function viewer(id: string) {
  let cur = id, end: (() => void) | null = null, turn = 0;
  const more = ibtn("more", "More", (e) => itemMenu(e.currentTarget as HTMLElement, cur, () => setTimeout(() => { if (layers.at(-1)?.el === p.el) history.back(); }, 80)));
  const edit = btn("Edit", () => { const i = itemOf(cur); if (i) { history.back(); setTimeout(() => void writer(i), 80); } }, "compact");
  const p = page("", edit, more), stage = h("div", { class: "stage" });
  p.el.append(stage);
  // A photo or a video has the whole screen, with the controls over it: one tap hides them, the next shows them.
  const isBare = () => p.el.classList.contains("bare"), bare = (on: boolean) => { p.el.classList.toggle("bare", on); wholeScreen(p.el.classList.contains("media"), on); };
  const beside = (d: number) => { const r = shown().filter((i) => ["image", "video"].includes(kindOf(i))), n = r.findIndex((i) => i.id === cur); return n < 0 ? undefined : r[n + d]; };

  // ---- ready before they are asked for: once the open one is fully here, the one after it and then the one before
  const near = new Map<string, Near>();
  let way = 1;
  async function pieces(id: string) {
    let preview: Awaited<ReturnType<Engine["openMedia"]>> | undefined, source: Awaited<ReturnType<typeof connectMedia>> = null;
    try { preview = await eng.openMedia(id); source = await connectMedia(preview); } catch (e) { console.warn("Vault-Files opens it whole:", e); }
    const close = () => { source?.close(); if (preview) void eng.closeMedia(preview.token).catch(() => {}); };
    if (source && preview) return { url: source.url, token: preview.token, close };
    close(); return null;
  }
  function load(i: Item): Near {
    const had = near.get(i.id); if (had) return had;
    let gone = false, drop = () => {};
    const n: Near = { free: () => { gone = true; drop(); drop = () => {}; } }, left = (close: () => void) => { if (gone || !box) { close(); throw new Error("stopped"); } drop = close; };
    near.set(i.id, n);
    if (kindOf(i) === "image") n.img = (async () => {
      const file = await eng.view(i.id), src = URL.createObjectURL(file), image = h("img", {});
      left(() => { URL.revokeObjectURL(src); void eng.close(i.id); });
      await new Promise<void>((ok, no) => { image.onload = () => ok(); image.onerror = () => no(new Broken()); image.src = src; });
      const width = image.naturalWidth || stage.clientWidth, height = image.naturalHeight || stage.clientHeight;
      n.drawn = (async () => {
        const fine = Math.min(3, devicePixelRatio), w = stage.clientWidth * fine, high = stage.clientHeight * fine, k = Math.min(1, w / width, high / height), c = h("canvas", {});
        try { const small = await eng.fit(file, w, high); c.width = small.width; c.height = small.height; c.getContext("bitmaprenderer")!.transferFromImageBitmap(small); }
        catch {   // a kind only the page can draw
          await image.decode(); c.width = Math.ceil(width * k); c.height = Math.ceil(height * k); c.getContext("2d")!.drawImage(image, 0, 0, c.width, c.height);
        }
        if (!gone) n.is = c;
      })().catch(() => {});
      return { src, alt: i.name, width, height };
    })();
    else n.film = (async () => {
      const got = await pieces(i.id); if (!got) return null;
      const v = h("video", { preload: "metadata", playsinline: true, src: got.url });
      left(() => { v.removeAttribute("src"); v.load(); got.close(); });
      void picOf(i.id).then((u) => { if (u && !gone) v.poster = u; });
      return { ...got, v };
    })();
    (n.img ?? n.film)!.catch(() => { n.free(); if (near.get(i.id) === n) near.delete(i.id); });
    return n;
  }
  function trim(all = false) {
    const keep = all ? [] : [cur, beside(1)?.id, beside(-1)?.id];
    for (const [id, n] of near) if (!keep.includes(id)) { near.delete(id); n.free(); }
  }
  async function hot() {
    const mine = turn;
    for (const d of [way, -way]) {
      const i = mine === turn && box ? beside(d) : undefined; if (!i) continue;
      const n = load(i); await n.img?.catch(() => {}); await n.drawn;
      const film = await n.film?.catch(() => null);   // of a film the first 3 MB, so that it begins at once and no more is used
      if (film) for (let k = 0; k < 3 && k * 1048576 < i.size && mine === turn; k++) await eng.mediaChunk(film.token, k).catch(() => {});
    }
  }

  // ---- a swipe: the picture goes with the finger and the next one comes in beside it. `cover`: that one, once it is in the
  // middle, until what it stands for is drawn.
  const GAP = 24;
  let cover: HTMLElement | null = null, next: { d: number; i: Item; el: HTMLElement } | null = null, landing: (() => void) | null = null, photo: ReturnType<typeof zoomPhoto> | null = null;
  const uncover = () => { cover?.remove(); cover = null; }, shift = (x: number) => { stage.classList.add("moving"); stage.style.setProperty("--dx", `${x}px`); };
  const still = () => { stage.classList.remove("moving", "gliding"); stage.style.removeProperty("--dx"); next?.el.remove(); next = null; };
  function bring(d: number) {
    if (next?.d === d) return;
    next?.el.remove(); next = null;
    const i = beside(d); if (!i) return;
    const el = h("div", { class: "beside", style: `left: calc(${d} * (100% + ${GAP}px))` }, icon(kindOf(i))), whole = near.get(i.id)?.is;
    if (whole) el.replaceChildren(whole); else void picOf(i.id).then((u) => { if (u) el.replaceChildren(h("img", { src: u, alt: "" })); });
    stage.append(el); next = { d, i, el };
  }
  function glide(to: number, then: () => void) {
    const ms = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 260;
    stage.classList.add("gliding"); shift(to);
    const t = setTimeout(() => landing?.(), ms);
    landing = () => { clearTimeout(t); landing = null; then(); };
  }
  const back = () => glide(0, still);
  const over = () => {
    const { d, i, el } = next!;
    glide(-d * (stage.clientWidth + GAP), () => { next = null; still(); uncover(); cover = el; el.style.left = "0"; way = d; void show(i.id); });
  };
  const step = (d: number) => { landing?.(); bring(d); if (!next) return; void stage.offsetWidth; over(); };
  let touch: { x: number; y: number; at: number; on: boolean; dx: number; was: [number, number][] } | null = null;
  stage.addEventListener("touchstart", (e) => {
    const t = e.touches[0]!;
    if (e.touches.length > 1) { if (touch?.on) back(); touch = null; return; }
    if (!p.el.classList.contains("media") || stage.classList.contains("near") || (e.target as Element).closest(".media-tools")) return;
    landing?.(); touch = { x: t.clientX, y: t.clientY, at: e.timeStamp, on: false, dx: 0, was: [] };
  }, { passive: true });
  stage.addEventListener("touchmove", (e) => {
    if (!touch || e.touches.length !== 1) return;
    const t = e.touches[0]!, dx = t.clientX - touch.x, dy = t.clientY - touch.y;
    if (!touch.on) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dx) <= Math.abs(dy)) { touch = null; return; }
      touch.on = true; touch.was = [[touch.at, touch.x]]; touch.x += Math.sign(dx) * 8;
    }
    follow(touch, e.timeStamp, t.clientX);
    if (e.cancelable) e.preventDefault();   // ours: nothing else is made of it
  }, { passive: false });
  const follow = (t: NonNullable<typeof touch>, at: number, x: number) => {
    t.dx = x - t.x; t.was = [...t.was.slice(-5), [at, x]];
    bring(t.dx < 0 ? 1 : -1); shift(next ? t.dx : t.dx / 3);   // at the end of the row it gives a little
  };
  const lift = (e: TouchEvent) => {
    const t = touch, end = e.changedTouches[0]; touch = null;
    if (!t) return;
    // A busy phone tells of the last of the way, or of all of it, only as the finger leaves.
    if (e.type === "touchend" && end) {
      const dx = end.clientX - t.x;
      if (!t.on && Math.abs(dx) > 30 && Math.abs(dx) > 2 * Math.abs(end.clientY - t.y)) { t.on = true; t.was = [[t.at, t.x]]; }
      if (t.on && end.clientX !== t.was.at(-1)![1]) follow(t, e.timeStamp, end.clientX);
    }
    if (!t.on) return;
    // how fast it went at last; nothing when it stood still before it left
    const last = t.was.at(-1)!, from = t.was.find(([at]) => last[0] - at < 120)!, fast = e.timeStamp - last[0] < 100 && last[0] > from[0] ? (last[1] - from[1]) / (last[0] - from[0]) : 0;
    // far enough, or a quick one. A phone that is busy may cut the touch off: far enough counts then too
    if (next && (Math.abs(t.dx) > stage.clientWidth / 4 ? fast * t.dx >= 0 || Math.abs(fast) < 0.3 : e.type === "touchend" && Math.abs(fast) > 0.25 && fast * t.dx > 0)) over(); else back();
  };
  stage.addEventListener("touchend", lift); stage.addEventListener("touchcancel", lift);
  // A second finger makes it a pinch, from where the first has taken the picture. Before PhotoSwipe hears of it.
  stage.addEventListener("pointerdown", (e) => { if (e.pointerType !== "touch" || !touch?.on || !photo) return; const { dx } = touch; touch = null; still(); photo.carry(dx); }, true);

  async function show(which: string, stream = true) {
    const mine = ++turn, i = itemOf(which);
    end?.(); end = null; photo = null; cur = which; stage.className = "stage"; trim();
    if (!i) return history.back();
    p.head.textContent = i.name; edit.hidden = !isText(i) || !!i.up;
    const kind = kindOf(i), moving = kind === "video" || kind === "music";
    p.el.classList.toggle("media", kind === "image" || kind === "video"); bare(kind !== "music" && isBare());
    const put = (...kids: HTMLElement[]) => stage.replaceChildren(...kids, ...(cover ? [cover] : []));
    const say = (...kids: Kid[]) => { if (mine !== turn) return; bare(false); uncover(); put(h("div", { class: "wait" }, ...kids)); arrows(); };
    const again = () => btn("Try again", () => void show(which)), cant = () => say(icon(kind), "This device can't play or display this file.", again(), btn("Save outside the app", () => outside(i)));
    const arrows = () => {
      if (kind !== "image" && kind !== "video") return;
      if (beside(-1)) stage.append(ibtn("left", "Previous", () => step(-1), "side l"));
      if (beside(1)) stage.append(ibtn("right", "Next", () => step(1), "side r"));
    };
    if (moving && stream) {
      put(h("div", { class: "wait", role: "status" }, "Opening…"));
      // Where it can't be played from pieces it is opened whole, unless this device doesn't know the format at all.
      const whole = () => { if (mine !== turn) return; if (document.createElement("video").canPlayType(i.type)) void show(which, false); else cant(); };
      if (kind === "music") {
        const got = await pieces(which);
        if (mine !== turn || !box) return got?.close();
        if (got) end = player(stage, i, got.url, got.close, whole, true, bare); else whole();
        return;
      }
      const early = near.has(which), n = load(i), film = await n.film!.catch(() => null);
      if (mine !== turn || !box) return;
      if (!film) return whole();
      near.delete(which);   // the player's now
      film.v.preload = "auto";
      const { v } = film, on = cover, drawn = () => { if (cover === on) uncover(); };
      end = player(stage, i, film.url, n.free, early ? () => { if (mine === turn) void show(which); } : whole, true, bare, { v, cover, full: () => void hot() });
      if (v.readyState >= 2) requestAnimationFrame(drawn); else { v.addEventListener("loadeddata", drawn, { once: true }); setTimeout(drawn, 400); }
      arrows();
      return;
    }
    const prog = h("div", { class: "m-prog" }, h("i")), text = h("span", {}, i.here ? "Opening…" : "Downloading…"), wait = h("div", { class: "wait", role: "status" }, text, prog);
    put(); const later = setTimeout(() => { if (mine === turn) stage.append(wait); }, 150);
    const tick = setInterval(() => { const n = itemOf(which); prog.hidden = n?.down === undefined; if (n?.down !== undefined) { prog.style.setProperty("--v", `${(n.down / n.size) * 100}%`); text.textContent = `Downloading, ${mb(n.down)} of ${mb(n.size)}`; } else text.textContent = "Opening…"; }, 200);
    let b: Blob | Photo;
    try { b = await (kind === "image" ? load(i).img! : eng.view(which)); }
    catch (e) { if (mine === turn && box) { if (e instanceof Broken) cant(); else say((e as Error).message, again()); } return; }
    finally { clearInterval(tick); clearTimeout(later); }
    if (mine !== turn || !box) { if (b instanceof Blob) void eng.close(which); return; }
    if (!(b instanceof Blob)) {
      const zin = ibtn("plus", "Zoom in", () => {}), zout = ibtn("minus", "Zoom out", () => {}), fit = btn("Fit", () => {}, "subtle compact");
      fit.title = "Fit to the screen";
      put(h("div", { class: "media-tools", role: "group", "aria-label": "Photo zoom" }, zout, fit, zin));
      photo = zoomPhoto(stage, b, zin, zout, fit, () => bare(!isBare()), () => { if (mine === turn) { uncover(); void hot(); } });
      end = photo.stop; arrows();
      return;
    }
    const url = URL.createObjectURL(b), drop = () => { URL.revokeObjectURL(url); void eng.close(which); };
    end = drop; uncover();
    if (moving) { end = player(stage, i, url, drop, cant, false, bare, { full: () => void hot() }); if (kind === "video") arrows(); }
    else if (kind === "notes") { const text = await b.text(); if (mine === turn) put(h("pre", { class: "copyable" }, text)); }
    else if (i.type === "application/pdf") {
      const where = h("div", { class: "pdf" }); put(where);
      try { const stop = await (await import(new URL("pdf.js", location.href).href) as typeof import("./pdf.ts")).show(b, where); if (mine !== turn) stop(); else end = () => { stop(); drop(); }; } catch { cant(); }
    } else cant();
  }
  const keys = (e: KeyboardEvent) => { if (layers.at(-1)?.el !== p.el) return; if (e.key === "Tab") bare(false); if (stage.querySelector(".player")) return; if (e.key === "ArrowLeft") step(-1); if (e.key === "ArrowRight") step(1); };
  addEventListener("keydown", keys);
  p.open(() => { turn++; landing = null; end?.(); trim(true); removeEventListener("keydown", keys); wholeScreen(false, false); });
  void show(id);
}

/** Plays a video or music, from the start as soon as three seconds of it are here. Arrow keys move through it. `got.v`: made
 *  and loading already; `got.full`: told once, when all of it is here or the browser has as much as it wants. */
function player(stage: HTMLElement, i: Item, url: string, close: () => void, cant: () => void, stream: boolean, bare: (on: boolean) => void, got: { v?: HTMLVideoElement; cover?: HTMLElement | null; full?: () => void } = {}) {
  const music = kindOf(i) === "music", v = got.v ?? h(music ? "audio" : "video", { playsinline: true, preload: "auto" });
  v.setAttribute("aria-label", i.name);
  const screen = stage.closest<HTMLElement>(".page")!, known = () => Number.isFinite(v.duration) && v.duration > 0;
  const skip = (secs: number) => { v.currentTime = Math.max(0, Math.min(known() ? v.duration : Infinity, v.currentTime + secs)); wake(); };
  const toggle = () => { first = false; if (v.paused) void v.play().catch(() => {}); else v.pause(); wake(); };
  const ten = (by: number) => h("button", { type: "button", class: "m-btn subtle compact", title: by < 0 ? "Back 10 seconds" : "Forward 10 seconds", "aria-label": by < 0 ? "Back 10 seconds" : "Forward 10 seconds", onclick: () => skip(by) }, icon(by < 0 ? "undo" : "redo"), "10");
  const range = (label: string, cls: string, max: number, step: string, go: (n: number) => void) => { const r: HTMLInputElement = h("input", { type: "range", class: `m-range ${cls}`, "aria-label": label, min: "0", max: String(max), step, oninput: () => { go(Number(r.value)); wake(); } }); return r; };
  const play = ibtn("play", "Play", toggle), time = h("span", { class: "time" }, "0:00");
  const seek = range("Place in the video", "seek", 1000, "1", (n) => { if (known()) v.currentTime = (n / 1000) * v.duration; });
  if (music) seek.setAttribute("aria-label", "Place in the music");
  const loud = range("Volume", "loud", 1, "0.05", (n) => { v.volume = n; v.muted = n === 0; }), mute = ibtn("volume", "Mute", () => { v.muted = !v.muted; wake(); });
  const speed = btn("1×", () => menu(speed, [0.5, 0.75, 1, 1.25, 1.5, 2].map((n) => ({ label: `${n}×`, on: v.playbackRate === n, go: () => { v.playbackRate = n; speed.textContent = `${n}×`; } })), "Speed"), "subtle compact");
  speed.setAttribute("aria-label", "Speed");
  const small = !music && document.pictureInPictureEnabled && ibtn("external", "Small window", () => void (document.pictureInPictureElement ? document.exitPictureInPicture() : (v as HTMLVideoElement).requestPictureInPicture()).catch(failed));
  const wide = (on: boolean) => { screen.classList.toggle("wide", on); if (full) full.classList.toggle("on", on); };
  const full = !android && ibtn("expand", "Full screen", () => {
    const iphone = (v as { webkitEnterFullscreen?: () => void }).webkitEnterFullscreen, on = !screen.classList.contains("wide");
    if (!document.fullscreenEnabled && iphone) return iphone.call(v);
    wide(on);
    if (document.fullscreenEnabled) void (on ? document.documentElement.requestFullscreen() : document.exitFullscreen()).catch(() => {});
  });
  const left = () => { if (!document.fullscreenElement) wide(false); };
  const message = h("div", { class: "wait", role: "status" }, "Buffering…");
  const bar = h("div", { class: "media-tools", role: "group", "aria-label": "Playback" }, seek, play, ten(-10), ten(10), time, h("span", { class: "push" }), speed, !isMobile && mute, !isMobile && loud, small, !music && full);
  const box = h("div", { class: `player ${music ? "music" : ""}` }, music && icon("music"), v, got.cover, message, bar);
  stage.replaceChildren(box);

  // The controls go while a video plays and nothing moves. A tap shows or hides them, two at the side skip, as on phones everywhere.
  const over = new AbortController();
  let first = true, closed = false, idle = 0, tapped = 0, tapAt = 0;
  const rest = () => { clearTimeout(idle); if (!music) idle = setTimeout(() => { if (!v.paused && layers.at(-1)?.el === screen && !screen.matches(":has(:focus-visible)")) bare(true); }, 2800) as unknown as number; };
  const wake = () => { if (!music) bare(false); rest(); };
  v.addEventListener("click", (e) => {
    const m = e as PointerEvent;
    if (m.pointerType === "mouse") return toggle();
    const r = v.getBoundingClientRect(), side = (m.clientX - r.left) / r.width, now = Date.now(), twice = now - tapped < 320 && Math.abs(m.clientX - tapAt) < 60;
    tapped = now; tapAt = m.clientX;
    if (twice && (side < 0.35 || side > 0.65)) return skip(side < 0.5 ? -10 : 10);
    if (screen.classList.contains("bare")) wake(); else bare(true);
  });
  v.addEventListener("dblclick", () => { if (!isMobile && !music && full) full.click(); });
  screen.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") wake(); else rest(); }, { signal: over.signal });

  const show = () => {
    const at = v.currentTime, ends = known() ? v.duration : 0;
    let to = at;
    for (let n = 0; n < v.buffered.length; n++) if (v.buffered.start(n) <= at + 0.1 && v.buffered.end(n) > to) to = v.buffered.end(n);
    seek.disabled = !ends; seek.value = String(ends ? (at / ends) * 1000 : 0);
    seek.style.setProperty("--v", `${ends ? (at / ends) * 100 : 0}%`); seek.style.setProperty("--b", `${ends ? (to / ends) * 100 : 0}%`);
    if (got.full && !first && ends && (to >= ends - 0.1 || to - at > 30 || (v.networkState === 1 && v.readyState === 4))) { got.full(); got.full = undefined; }
    const say = ends ? `${clock(at)} / ${clock(ends)}` : clock(at);
    if (time.textContent !== say) { time.textContent = say; seek.setAttribute("aria-valuetext", say); }
    // Three seconds are here, or all there is, or the browser says it has enough. An iPhone fetches nothing past the length
    // of it until it is told to play, and waits for enough by itself.
    if (first && (isIos ? v.readyState >= 1 : v.readyState >= 3) && (isIos || !stream || to - at >= 3 || (ends && to >= ends - 0.1) || v.readyState === 4 || v.networkState === 1)) { first = false; void v.play().catch(() => {}); }
    message.hidden = !(first || (!v.paused && v.readyState < 3));
  };
  const state = () => { const p = v.paused ? "play" : "pause"; if (play.dataset.p !== p) { play.dataset.p = p; play.replaceChildren(icon(p)); play.title = p === "play" ? "Play" : "Pause"; play.setAttribute("aria-label", play.title); } loud.value = String(v.muted ? 0 : v.volume); loud.style.setProperty("--v", `${v.muted ? 0 : v.volume * 100}%`); mute.classList.toggle("off", v.muted); if (v.ended) wake(); else rest(); show(); };
  for (const n of ["play", "pause", "volumechange", "ended"]) v.addEventListener(n, state);
  for (const n of ["timeupdate", "progress", "loadedmetadata", "canplay", "canplaythrough", "suspend", "waiting", "playing", "seeking", "seeked", "durationchange"]) v.addEventListener(n, show);
  v.addEventListener("error", () => { if (!closed) { console.warn("Vault-Files couldn't play it:", v.error?.code, v.error?.message); stop(); cant(); } });
  const keys = (e: KeyboardEvent) => {
    if (layers.at(-1)?.el !== screen || e.ctrlKey || e.metaKey || e.altKey) return;
    const at = e.target as Element, k = e.key.toLowerCase();
    if (k === " " && at.closest?.("button") || k.startsWith("arrow") && at.closest?.(".loud")) return;
    if (k === " " || k === "k") toggle(); else if (k === "arrowleft" || k === "j") skip(-10); else if (k === "arrowright" || k === "l") skip(10);
    else if (k === "arrowup" || k === "arrowdown") { v.volume = Math.max(0, Math.min(1, v.volume + (k === "arrowup" ? 0.1 : -0.1))); v.muted = false; }
    else if (k === "m") v.muted = !v.muted; else if (k === "f" && !music && full) full.click(); else return;
    e.preventDefault();
  };
  addEventListener("keydown", keys); document.addEventListener("fullscreenchange", left);
  if (!got.v) v.src = url; else if (v.error) setTimeout(() => v.dispatchEvent(new Event("error")));
  state();
  function stop() {
    if (closed) return;
    closed = true; clearTimeout(idle); over.abort(); removeEventListener("keydown", keys); document.removeEventListener("fullscreenchange", left); wide(false);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    v.pause(); v.removeAttribute("src"); v.load(); close();
  }
  return stop;
}

/** What is being written and not saved yet; locking saves it instead of losing it. */
let unsaved: (() => Promise<unknown>) | null = null;
/** Any plain text file, as it is: its ending, its line breaks and its byte order mark stay. */
async function writer(old?: Item) {
  let was = "", bom = "", crlf = false;
  if (old) {
    if (old.size > 5e6) return toast("This file is too big to edit here.");
    try {
      const raw = await (await eng.view(old.id)).arrayBuffer();
      try { was = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); } catch { return toast("This file isn't plain text in UTF-8, so editing it here would damage it."); }
      if (was.includes("\0")) return toast("This isn't a text file.");
    } catch (e) { return failed(e); }
    if (was.startsWith("\uFEFF")) { bom = "\uFEFF"; was = was.slice(1); }
    crlf = /\r\n/.test(was) && !/[^\r]\n|^\n/.test(was);
    was = was.replace(/\r\n?/g, "\n");
  }
  const into = old ? old.in : cwd, first = old?.name ?? "New text.txt";
  const name = h("input", { class: "m-field", placeholder: "Name", "aria-label": "Name", spellcheck: "false", value: first }), text = h("textarea", { "aria-label": "Text", placeholder: "Write here" });
  const look = () => { const code = !["txt", "md", ""].includes(extOf(name.value.trim())); text.classList.toggle("code", code); text.spellcheck = !code; };
  text.value = was; look(); name.oninput = look;
  const dirty = () => text.value !== was || (!!old && name.value.trim() !== first);
  const keep = () => {
    let n = name.value.trim() || "New text"; if (!extOf(n)) n += ".txt";
    const body = bom + (crlf ? text.value.replace(/\n/g, "\r\n") : text.value);
    return eng.add(new Blob([body]), { name: n, type: typeOf(n), in: into }, null, old?.id);
  };
  let done = false;
  const save = h("button", { type: "button", class: "m-btn primary", onclick: async () => {
    if (done) return;
    done = true; save.disabled = true;
    try { await keep(); unsaved = null; close(); } catch (e) { failed(e); done = false; save.disabled = false; }
  } }, "Save");
  const p = page(old ? "Edit" : "New text file", save);
  p.el.append(h("div", { class: "write" }, name, text));
  p.el.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); save.click(); } });
  unsaved = () => (dirty() && !done ? keep() : Promise.resolve());
  const close = p.open(() => {
    unsaved = null;
    if (done || !box || !dirty()) return;
    dialog("Save what you wrote?", [h("p", { style: "margin:0;color:var(--soft);overflow-wrap:anywhere" }, name.value)], "Save", async () => { await keep(); });
  });
  if (old) text.focus(); else { name.focus(); name.setSelectionRange(0, first.lastIndexOf(".")); }
}

// ------------------------------------------------------------------ settings
async function settingsPage() {
  const p = page("Settings"), body = h("div", { class: "sets" }), hasBio = inApp && await bio.available();
  let keys: { id: string; name: string; made: number }[] | null = null;
  const reload = async () => { if (passkey.supported) { keys = await net.passkeys().catch(() => null); render(); } };
  const addKey = async () => {
    quiet = true;
    try { await passkey.make(net, me!.email, box!, (keys ?? []).map((k) => k.id)); me!.key = true; saveMe(); toast("Passkey added", "ok"); await reload(); }
    catch (e) { const n = (e as Error).name; if (n === "InvalidStateError") toast("There is a passkey for Vault-Files in there already."); else if (n !== "NotAllowedError" && n !== "AbortError") failed(e); }
    finally { quiet = false; }
  };
  const dropPin = () => dialog("Open only with a passkey?", [h("p", { style: "margin:0;color:var(--soft)" }, "The PIN is erased from this browser. You are asked for your passkey now, to be sure it works.")], "Continue", async () => {
    quiet = true;
    try { if ((await passkey.use(net)).email !== me!.email) throw new Error("That passkey is for another account."); }
    catch (e) { throw (e as Error).name === "NotAllowedError" ? new Error("The passkey didn't work, so the PIN stays.") : e; }
    finally { quiet = false; }
    await half.clear(net, me!.device); delete me!.pin; delete me!.same; me!.key = true; saveMe(); render();
  });
  p.el.append(h("div", { class: "scroll" }, body));
  const row = (title: string, sub: string, ...end: Kid[]) => h("div", { class: "set" }, h("div", {}, h("b", {}, title), sub && h("small", {}, sub)), ...end);
  const sw = (label: string, on: boolean, go: (on: boolean) => void | Promise<void>) => h("button", { type: "button", role: "switch", "aria-label": label, "aria-checked": String(on), class: `m-switch ${on ? "on" : ""}`, onclick: async () => { try { await go(!on); } catch (e) { failed(e); } render(); } });
  const pickBtn = (label: string, go: (at: HTMLElement) => void) => { const b: HTMLButtonElement = btn(label, () => go(b)); return b; };
  const LOCKS: [number, string][] = [[0, "Right away"], [1, "After 1 minute"], [5, "After 5 minutes"], [30, "After 30 minutes"]];
  function render() {
    if (!me) return;
    if (!state) return void setTimeout(render, 50);   // just unlocked: the engine's first word is on its way
    const waits = state.items.filter((i) => i.up).length + state.halves;
    body.replaceChildren(
      h("section", {}, h("div", { class: "m-section" }, "Uploads"),
        row("Upload limit on Wi-Fi", "Your other traffic keeps the rest of the line. Mobile data has no limit.", pickBtn(rateName(sets.rate), (at) => rateMenu(at, render))),
        row("Keep a copy after uploading", "Off: files you add here are only online once uploaded.", sw("Keep a copy after uploading", sets.keep, (keep) => set({ keep })))),
      h("section", {}, h("div", { class: "m-section" }, "Folders"),
        row("Thumbnails on folders", "Pictures from inside a folder, on the folder.", sw("Thumbnails on folders", sets.covers, (covers) => { set({ covers }); draw?.(); }))),
      h("section", {}, h("div", { class: "m-section" }, "Lock"),
        row("Lock when you leave", "", pickBtn(LOCKS.find(([n]) => n === sets.lock)?.[1] ?? "", (at) => menu(at, LOCKS.map(([n, label]) => ({ label, on: n === sets.lock, go: () => { set({ lock: n }); render(); } }))))),
        hasBio && row(bio.name, "", sw(bio.name, !!me.bio, setBio)),
        row("PIN", me.pin ? "The same on all your devices." : "Off: this browser opens only with a passkey.", !!me.pin && !!keys?.length && btn("Remove", dropPin), btn(me.pin ? "Change" : "Set", async () => {
          const b = box!.slice(), kept = me!.pin ? null : await net.key().catch(() => null); if (!me || !box) return;
          popAll(); if (kept) pinStep(me.email, b, kept.key); else choosePin(me.email, b, () => toast("PIN changed on all your devices", "ok")); })),
        ...(passkey.supported ? [row("Passkeys", "Sign in and open Vault-Files without the password or PIN.", h("button", { type: "button", class: "m-btn", "aria-label": "Add a passkey", onclick: addKey }, "Add")), ...(keys ?? []).map((k) => row(k.name, `Added ${day(k.made)}`, btn("Remove", () => dialog("Remove this passkey?", [h("p", { style: "margin:0;color:var(--soft)" }, "It no longer opens Vault-Files anywhere. Browsers that opened with it have to sign in again.")], "Remove", async () => { if (!me!.pin && keys!.length === 1) throw new Error("Set a PIN first: this is the only passkey."); await net.passkeyRemove(k.id); await reload(); }, true), "subtle")))] : []),
        row("Recovery code", "Opens your files after a password reset.", btn("Show", async () => {
          try { const k = await net.key(); if (k && box) { const code = recoveryOf(k.key, box); popAll(); recoveryScreen(code, library); } } catch (e) { failed(e); } }))),
      h("section", {}, h("div", { class: "m-section" }, "Storage"),
        row("On marobotic.dev", `${mb(state.used)}${state.limit ? ` of ${mb(state.limit)}` : ""}`),
        row("On this device", mb(state.onDevice), btn("Remove copies", () => dialog("Remove the copies on this device?", [h("p", { style: "margin:0;color:var(--soft)" }, "Everything stays online. Files still waiting to upload stay here.")], "Remove", async () => { await eng.dropAll(); setTimeout(render, 200); })))),
      h("section", {}, h("div", { class: "m-section" }, "Account"),
        row(me.email, "", btn("Sign out", () => dialog("Sign out?", [h("p", { style: "margin:0;color:var(--soft)" }, waits ? `${waits} ${waits === 1 ? "file isn't" : "files aren't"} uploaded yet and would be lost.` : "The copies on this device are removed. Everything stays online.")], "Sign out", signOut, true), "danger"))));
  }
  render(); p.open(); void reload();
}
async function signOut() {
  const { device } = me!;
  me = null;   // nothing that is still under way writes it down again
  await half.clear(net, device).catch(() => {});
  await bio.clear().catch(() => {});
  await eng.forgetAll();
  localStorage.removeItem(ME); location.replace(location.pathname);
  await new Promise(() => {});   // the page is going: nothing after this may touch the history
}

// ------------------------------------------------------------------ go
appShell(".copyable");
// "Drop to add" is only for files from outside, and leaves the folders in sight: they take a drop too. It goes when the drag
// has been quiet for a moment, since not every browser says that one ended.
const drag = h("div", { class: "drop", hidden: true }, h("b", {}, "Drop to add"));
document.body.append(drag);
let quietDrag = 0;
const dragOver = () => { clearTimeout(quietDrag); drag.hidden = true; document.querySelectorAll(".over").forEach((x) => x.classList.remove("over")); };
for (const n of ["dragenter", "dragover"] as const) addEventListener(n, (e) => { e.preventDefault(); if (!box || covered() || !fromOutside(e)) return; drag.hidden = false; clearTimeout(quietDrag); quietDrag = setTimeout(dragOver, 700) as unknown as number; });
for (const n of ["drop", "dragend"] as const) addEventListener(n, () => setTimeout(dragOver), true);
addEventListener("drop", (e) => { e.preventDefault(); if (box && !covered() && !dragged.length && e.dataTransfer?.files.length) void dropped(e.dataTransfer).then((l) => addFiles(l)).catch(failed); dragged = []; });
addEventListener("paste", (e) => { if (box && !covered() && e.clipboardData?.files.length) void addFiles(plainFiles(e.clipboardData.files)); });
void init().then(async () => {
  const room = navigator.locks && await navigator.storage?.getDirectory?.().catch(() => null);   // Safari refuses it in a private window
  if (!room) return gate(mark(), h("h1", {}, "Vault-Files"), h("p", {}, "This browser can't keep files safely (or this is a private window). Use an up-to-date Chrome, Edge, Firefox or Safari."));
  if (!me) return signInScreen();
  lockScreen();
  await start().catch(failed);   // uploads go on behind the PIN
});
