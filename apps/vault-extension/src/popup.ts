/// <reference types="chrome" />
// The toolbar popup: sign in, then everything in Vault (or just what belongs to the open page), each
// item's details, new and edited logins, and the extension's own settings.
import { entryIcon } from "../../vault/ui/widgets.ts";
import { brandOf, countries, digits, expiryOf, groupCard, maskCard, readExpiry, validCard } from "../../vault/src/forms.ts";
import type { AddressItem, CardItem } from "../../vault/src/vault.ts";
import { send, type CodeInput, type Detail, type LoginInput, type Settings, type State, type Summary } from "./messages.ts";

const app = document.getElementById("app")!;
const tabMode = new URLSearchParams(location.search).has("tab");
document.body.classList.toggle("manage", tabMode);
if (tabMode) document.title = "Manage Vault";
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function h<T extends HTMLElement = HTMLElement>(html: string): T { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild as T; }
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = app) => root.querySelector(sel) as T;
const group = (code: string) => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

let toastTimer = 0;
function toast(text: string) {
  const t = document.getElementById("toast")!;
  t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), 1600);
}
async function copy(text: string, what: string, clearAfter = 0) {
  await navigator.clipboard.writeText(text);
  toast(`${what} copied`);
  if (clearAfter) setTimeout(() => void navigator.clipboard.readText().then((t) => { if (t === text) return navigator.clipboard.writeText(""); }).catch(() => {}), clearAfter);
}

let st: State;
let view: { tab: "site" | "all"; kind: "all" | Summary["kind"]; q: string } = { tab: "site", kind: "all", q: "" };
try { view = { ...view, ...JSON.parse(localStorage.getItem("view") ?? "{}"), q: "" }; } catch { /* first run */ }
const keepView = () => { try { localStorage.setItem("view", JSON.stringify({ tab: view.tab, kind: view.kind })); } catch { /* fine */ } };
let ticker = 0;
let selected = "";
let dirty = () => false;
let autoApp = true;   // Once per popup load, never immediately after the user presses Lock here.
let codeRefresh: (() => Promise<void>) | null = null;
let screen = 0;
const canLeave = () => !dirty() || confirm("Discard your unsaved changes?");
const backButton = () => `<button class="back" id="back">← Back</button>`;
const tabButton = () => tabMode ? "" : `<button class="icon" data-open-tab title="Open in a tab" aria-label="Open in a tab">&#xf08e;</button>`;
function wireTab() {
  app.querySelectorAll<HTMLElement>("[data-open-tab]").forEach((b) => b.onclick = async () => {
    if (!canLeave()) return;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = new URL(chrome.runtime.getURL("popup.html"));
    url.searchParams.set("tab", "1");
    if (tab?.id !== undefined) url.searchParams.set("source", String(tab.id));
    if (selected) url.searchParams.set("item", selected);
    await chrome.tabs.create({ url: url.href });
  });
}
function mount(...nodes: HTMLElement[]) {
  screen++; dirty = () => false; codeRefresh = null;
  const pane = tabMode ? $("#detail") : null;
  (pane ?? app).replaceChildren(...nodes);
  app.classList.add("detail-open");
  wireTab();
}
function watch(form: HTMLFormElement, save: HTMLButtonElement, extra = () => "") {
  const snapshot = () => JSON.stringify([...form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input,textarea,select")].map((i) => i instanceof HTMLInputElement && i.type === "checkbox" ? i.checked : i.value)) + extra();
  const initial = snapshot();
  dirty = () => snapshot() !== initial;
  const changed = () => { save.disabled = !dirty(); };
  form.oninput = form.onchange = changed;
  form.onsubmit = (e) => { e.preventDefault(); if (!save.disabled) save.click(); };
  changed();
  return changed;
}
async function appOpen() {
  const b = $<HTMLButtonElement>("#fromApp");
  if (b) { b.disabled = true; b.textContent = "Opening with the Vault app…"; }
  const r = await send<{ ok?: boolean; error?: string }>({ t: "fromApp" }).catch(() => ({ ok: false, error: "Couldn't reach Vault. Try opening the popup again." }));
  if (r.ok) return void start();
  signInScreen(r.error ?? "Couldn't open with the Vault app.");
}

async function start() {
  st = await send<State>({ t: "state" });
  const tryApp = autoApp; autoApp = false;
  if (st.state !== "open") {
    signInScreen();
    if (tryApp && st.app?.unlocked) await appOpen();
    return;
  }
  await listScreen();
  const id = new URLSearchParams(location.search).get("item");
  if (id) { history.replaceState(null, "", location.href.replace(/&item=[^&]*/, "")); void detailScreen(id); }
}

// ------------------------------------------------------------------ sign in
function signInScreen(error = "", mode: "" | "new" | "join" = "", again: { email: string; password: string } | null = null) {
  clearInterval(ticker);
  if (mode !== "join" && (mode === "new" || st.local)) return ownVaultScreen(error, mode === "new");
  screen++; dirty = () => false; codeRefresh = null; selected = "";
  const locked = st.state === "locked" && mode !== "join";
  const master = !!again || (locked && st.master);
  app.replaceChildren(h(`
    <div class="bar"><span class="title">Vault</span>${tabButton()}</div>`), h(`<form class="gate">
      <div class="logo">&#xf023;</div>
      <h1>${mode === "join" ? "Sync with an account" : locked ? "Unlock Vault" : "Sign in to Vault"}</h1>
      <p>${again ? "This vault has a master password of its own. It stays in this browser." : mode === "join" ? "Sign in with your marobotic account to have this vault on your other devices too. It keeps its master password." : locked ? `Your vault (${esc(st.email ?? "")}) is locked.` : "Your marobotic account, the same one as the Vault app. Your vault opens here in the browser; the server only ever has the sealed copy."}</p>
      <input id="em" type="email" placeholder="Email" autocomplete="username" required value="${esc(again?.email ?? (mode === "join" ? "" : st.email ?? ""))}" ${locked || again ? "hidden" : ""}>
      <input id="pw" type="password" placeholder="Password" autocomplete="current-password" required ${again ? `hidden value="${esc(again.password)}"` : ""}>
      ${master ? `<input id="mp" type="password" placeholder="Master password" autocomplete="off" required>` : ""}
      <div class="err">${esc(error)}</div>
      ${st.app?.unlocked && mode !== "join" ? `<button class="primary app-open" type="button" id="fromApp">Open with the Vault app${st.app.email ? ` (${esc(st.app.email)})` : ""}</button>` : ""}
      <button class="${st.app?.unlocked ? "" : "primary"}" type="submit">${locked ? "Unlock" : "Sign in"}</button>
      ${locked ? `<button type="button" id="other">Use another account</button>` : ""}
      ${mode === "join" || again ? `<button type="button" id="cancel">Back</button>` : ""}
      ${st.state === "signedOut" && !again ? `<button type="button" id="own">Use Vault without an account</button>` : ""}
    </form>`));
  wireTab();
  $("#fromApp")?.addEventListener("click", () => void appOpen());
  $("#own")?.addEventListener("click", () => signInScreen("", "new"));
  $("#cancel")?.addEventListener("click", () => void start());
  $<HTMLInputElement>(again ? "#mp" : mode !== "join" && (locked || st.email) ? "#pw" : "#em").focus();
  $("#other")?.addEventListener("click", async () => { await send({ t: "signOut" }); void start(); });
  $<HTMLFormElement>("form").onsubmit = async (e) => {
    e.preventDefault();
    const b = $<HTMLButtonElement>("button[type=submit]");
    b.disabled = true; b.textContent = "Opening…";
    const login = { email: $<HTMLInputElement>("#em").value, password: $<HTMLInputElement>("#pw").value };
    const mp = $<HTMLInputElement>("#mp")?.value;
    const r = await send<{ ok?: boolean; error?: string; needMaster?: boolean }>({ t: "signIn", ...login, ...(mp ? { master: mp } : {}) });
    if (r.ok) return void start();
    signInScreen(r.error ?? "Couldn't sign in.", mode, r.needMaster ? login : null);
  };
}

/** This browser's own vault, without an account: opened with its master password, or made. */
function ownVaultScreen(error: string, create: boolean) {
  screen++; dirty = () => false; codeRefresh = null; selected = "";
  app.replaceChildren(h(`<div class="bar"><span class="title">Vault</span>${tabButton()}</div>`), h(`<form class="gate">
      <div class="logo">&#xf023;</div>
      <h1>${create ? "Vault without an account" : "Unlock Vault"}</h1>
      <p>${create ? "Your vault stays in this browser and is sent nowhere. If you remove the extension or lose this browser, it is gone, unless you sync it with an account later in Settings." : "This vault is only in this browser."}</p>
      <input id="pw" type="password" placeholder="Master password" autocomplete="off" required ${create ? 'minlength="10"' : ""}>
      ${create ? `<input id="pw2" type="password" placeholder="Master password again" autocomplete="off" required>` : ""}
      <div class="err">${esc(error)}</div>
      <button class="primary" type="submit">${create ? "Create vault" : "Unlock"}</button>
      ${create ? `<button type="button" id="cancel">Back</button>` : `<button type="button" id="kitOpen">Use my recovery kit</button>`}
    </form>`));
  wireTab();
  $<HTMLInputElement>("#pw").focus();
  $("#cancel")?.addEventListener("click", () => signInScreen());
  $("#kitOpen")?.addEventListener("click", () => kitScreen());
  $<HTMLFormElement>("form").onsubmit = async (e) => {
    e.preventDefault();
    const password = $<HTMLInputElement>("#pw").value;
    if (create && password !== $<HTMLInputElement>("#pw2").value) { $(".err").textContent = "The passwords do not match."; return; }
    const b = $<HTMLButtonElement>("button[type=submit]");
    b.disabled = true; b.textContent = create ? "Creating…" : "Opening…";
    const r = await send<{ ok?: boolean; error?: string; recovery?: string }>(create ? { t: "createLocal", password } : { t: "unlockLocal", password });
    if (!r.ok) return ownVaultScreen(r.error ?? "Couldn't open the vault.", create);
    if (r.recovery) return recoveryScreen(r.recovery);
    void start();
  };
}
const DELETE_OWN = "Delete the vault in this browser? Every password, code and passkey in it is gone for good.";

function recoveryScreen(code: string) {
  app.replaceChildren(h(`<div class="bar"><span class="title">Vault</span></div>`), h(`<form class="gate">
      <h1>Your recovery kit</h1>
      <p>Write this down and keep it somewhere safe. It is the only way back into this vault if you forget the master password. It is shown once.</p>
      <div class="kit">${esc(code)}</div>
      <button type="button" id="copyKit">Copy</button>
      <button class="primary" type="submit">I have written it down</button>
    </form>`));
  $("#copyKit").onclick = () => void copy(code, "Recovery kit");
  $<HTMLFormElement>("form").onsubmit = (e) => { e.preventDefault(); void start(); };
}

/** The master password of this browser's own vault is forgotten: the recovery kit, or starting again. */
function kitScreen(error = "", code = "") {
  screen++; dirty = () => false;
  app.replaceChildren(h(`<div class="bar"><span class="title">Vault</span>${tabButton()}</div>`), h(`<form class="gate">
      <h1>Use your recovery kit</h1>
      <p>Type the 52 letters from your recovery kit and choose a new master password. Nobody else can open this vault for you.</p>
      <input id="code" placeholder="Recovery kit" autocomplete="off" required value="${esc(code)}">
      <input id="mp" type="password" placeholder="New master password" autocomplete="off" minlength="10" required>
      <div class="err">${esc(error)}</div>
      <button class="primary" type="submit">Open my vault</button>
      <button type="button" id="cancel">Back</button>
      <button type="button" class="danger" id="wipe">Delete this vault and start again</button>
    </form>`));
  wireTab();
  $("#cancel").onclick = () => signInScreen();
  $("#wipe").onclick = async () => { if (confirm(DELETE_OWN)) { await send({ t: "signOut" }); void start(); } };
  $<HTMLFormElement>("form").onsubmit = async (e) => {
    e.preventDefault();
    const typed = $<HTMLInputElement>("#code").value;
    const r = await send<{ ok?: boolean; error?: string }>({ t: "recoverLocal", code: typed, next: $<HTMLInputElement>("#mp").value });
    if (r.ok) return void start();
    kitScreen(r.error ?? "Couldn't open the vault.", typed);
  };
}

function changeMasterScreen(error = "") {
  screen++; dirty = () => false; codeRefresh = null;
  app.classList.remove("detail-open");
  app.replaceChildren(h(`<div class="bar">${backButton()}<span class="title">Master password</span></div>`), h(`<form class="gate">
      <p>Your other devices ask for the new one the next time they open the vault.</p>
      <input id="cur" type="password" placeholder="Current master password" autocomplete="off" required>
      <input id="mp" type="password" placeholder="New master password" autocomplete="off" minlength="10" required>
      <input id="mp2" type="password" placeholder="Again" autocomplete="off" required>
      <div class="err">${esc(error)}</div>
      <button class="primary" type="submit">Change it</button>
    </form>`));
  $("#back").onclick = () => void settingsScreen();
  $<HTMLInputElement>("#cur").focus();
  $<HTMLFormElement>("form").onsubmit = async (e) => {
    e.preventDefault();
    const next = $<HTMLInputElement>("#mp").value;
    if (next !== $<HTMLInputElement>("#mp2").value) { $(".err").textContent = "The passwords do not match."; return; }
    const r = await send<{ ok?: boolean; error?: string; locked?: boolean }>({ t: "setMaster", current: $<HTMLInputElement>("#cur").value, next });
    if (r.locked) return void start();
    if (!r.ok) return changeMasterScreen(r.error ?? "Couldn't change it.");
    toast("Master password changed"); void settingsScreen();
  };
}

// ------------------------------------------------------------------ the lists
function foot(): HTMLElement {
  const color = st.local || st.synced === "synced" ? "var(--teal)" : "var(--orange)";
  const label = st.local ? "" : st.synced === "synced" ? "Synced" : st.synced === "signedOut" ? "Sign in again to sync" : "Offline";
  const f = h(`<div class="foot"><span class="dot" style="--st:${color}">●</span><span class="who">${st.local ? "Only in this browser" : `${esc(st.email ?? "")} · ${label}`}</span>
    <button class="icon" id="lock" title="Lock">&#xf023;</button></div>`);
  $("#lock", f).onclick = async () => { await send({ t: "lock" }); void start(); };
  return f;
}

async function listScreen() {
  clearInterval(ticker);
  screen++; selected = ""; dirty = () => false; codeRefresh = null;
  app.classList.remove("detail-open");
  const kinds = { all: "All", login: "Logins", totp: "2FA", passkey: "Passkeys", card: "Cards", address: "Addresses" } as const;
  const pane = h(`<section class="list-pane"></section>`);
  pane.replaceChildren(
    h(`<div class="top">
      <span class="logo">&#xf023;</span>
      <input id="q" placeholder="Search Vault" value="${esc(view.q)}" autocomplete="off">
      <button class="icon" id="new" title="Add a login, card or address">&#xf067;</button>
      <button class="icon" id="settings" title="Settings">&#xf013;</button>
      ${tabButton()}
    </div>`),
    h(`<div class="tabs"><button data-tab="site"><span id="siteName">This site</span></button><button data-tab="all">All items</button></div>`),
    h(`<div class="chips" ${view.tab === "all" ? "" : "hidden"}>${(Object.keys(kinds) as (keyof typeof kinds)[]).map((k) => `<button data-kind="${k}" class="${view.kind === k ? "on" : ""}">${kinds[k]}</button>`).join("")}</div>`),
    h(`<div class="scroll" id="list"></div>`), foot());
  app.replaceChildren(h(`<div class="workspace"></div>`));
  $(".workspace").append(pane);
  if (tabMode) $(".workspace").append(h(`<section id="detail" class="detail-pane"></section>`));
  wireTab();
  app.querySelectorAll<HTMLElement>("[data-tab]").forEach((b) => {
    b.classList.toggle("on", b.dataset.tab === view.tab);
    b.onclick = () => { if (!canLeave()) return; view.tab = b.dataset.tab as "site" | "all"; keepView(); void listScreen(); };
  });
  app.querySelectorAll<HTMLElement>("[data-kind]").forEach((b) => (b.onclick = () => { if (!canLeave()) return; view.kind = b.dataset.kind as typeof view.kind; keepView(); void listScreen(); }));
  const q = $<HTMLInputElement>("#q");
  let t = 0;
  q.oninput = () => { view.q = q.value; clearTimeout(t); t = window.setTimeout(() => void fill(), 120); };
  q.focus();
  $("#new").onclick = () => {
    if (!canLeave()) return;
    if (view.tab === "all" && (view.kind === "card" || view.kind === "address")) return formScreen(view.kind);
    newScreen();
  };
  $("#settings").onclick = () => { if (canLeave()) void settingsScreen(); };
  await fill();
}

async function fill() {
  const searching = view.q.trim().length > 0;
  const onSite = view.tab === "site" && !searching;
  const version = screen, query = view.q;
  const r = await send<{ items?: Summary[]; site?: string; locked?: boolean }>({ t: "list", q: query, site: onSite });
  if (version !== screen || query !== view.q) return;
  if (r.locked) { st.state = "locked"; return signInScreen(); }
  if (r.site && $("#siteName")) $("#siteName").textContent = r.site;
  let items = r.items ?? [];
  if (view.tab === "all" && view.kind !== "all") items = items.filter((i) => i.kind === view.kind || (view.kind === "totp" && i.code));
  const list = $("#list");
  if (!list) return;
  if (!items.length) {
    list.replaceChildren(h(`<div class="msg">${searching ? "Nothing matches." : onSite ? `Nothing saved for ${esc(r.site || "this page")} yet.<br>Sign in there and Vault offers to save it.` : "Nothing here yet."}
      ${onSite && r.site ? `<button class="primary" id="add">&#xf067; New login for this site</button>` : ""}</div>`));
    $("#add")?.addEventListener("click", () => { if (canLeave()) void editScreen(null); });
    return;
  }
  const out: HTMLElement[] = [];
  for (const [k, label] of [["login", "Logins"], ["totp", "2FA codes"], ["passkey", "Passkeys"], ["card", "Cards"], ["address", "Addresses"]] as const) {
    const of = items.filter((i) => (view.tab === "all" && view.kind === "totp" ? k === "totp" : i.kind === k));
    if (!of.length) continue;
    if (onSite || view.kind === "all") out.push(h(`<div class="group">${label}</div>`));
    for (const i of of) out.push(rowOf(i, onSite));
  }
  list.replaceChildren(...out);
  clearInterval(ticker);
  ticker = window.setInterval(tick, 1000);
}

function rowOf(i: Summary, onSite: boolean): HTMLElement {
  const low = (i.remaining ?? 99) <= 5 ? "low" : "";
  const row = h(`<div class="row ${selected === i.id ? "selected" : ""}" data-id="${esc(i.id)}" title="${i.kind === "totp" ? "Copy the code" : "Details"}">
      <span class="tileslot"></span>
      <div class="txt"><b>${i.favorite ? `<span class="pin">&#xf08d;</span>` : ""}${esc(i.title)}</b><span>${esc(i.sub || " ")}</span></div>
      ${i.code ? `<span class="otp ${low}" data-otp title="Copy the code">${esc(group(i.code!))}</span><span class="ring ${low}" data-left="${i.remaining}" data-period="${i.period}" style="--p:${(i.remaining! / i.period!) * 100}"></span>` : ""}
      ${i.kind === "passkey" ? `<span class="kind passkey">PASSKEY</span>` : ""}
      ${i.kind === "login" && onSite ? `<button data-fill>Fill</button>` : ""}
      ${i.kind === "login" ? `<button class="icon" data-copy title="Copy password">&#xf0c5;</button>` : ""}
      ${i.kind === "totp" ? `<button class="icon" data-more title="Details and edit">&#xf054;</button>` : ""}
    </div>`);
  row.querySelector(".tileslot")!.replaceWith(entryIcon(i.title, i.site));
  row.onclick = (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    if (i.kind === "totp" || (e.target as HTMLElement).closest("[data-otp]")) return void copy(i.code!, "Code");
    if (canLeave()) void detailScreen(i.id);
  };
  row.querySelector<HTMLElement>("[data-more]")?.addEventListener("click", () => { if (canLeave()) void detailScreen(i.id); });
  row.querySelector<HTMLElement>("[data-fill]")?.addEventListener("click", async () => {
    const r = await send<{ ok?: boolean; error?: string }>({ t: "fillTab", id: i.id });
    r.ok ? (tabMode ? toast("Filled") : window.close()) : toast(r.error ?? "Couldn't fill");
  });
  row.querySelector<HTMLElement>("[data-copy]")?.addEventListener("click", async () => {
    const d = await send<Detail>({ t: "item", id: i.id });
    if (d.kind === "login") await copy(d.password, "Password", 30_000);
  });
  return row;
}

/** Codes count down every second; when one runs out, the list is fetched again. */
function tick() {
  let expired = false;
  app.querySelectorAll<HTMLElement>("[data-left]").forEach((r) => {
    const left = Number(r.dataset.left) - 1, period = Number(r.dataset.period);
    r.dataset.left = String(left);
    r.style.setProperty("--p", String((left / period) * 100));
    r.classList.toggle("low", left <= 5);
    r.previousElementSibling?.classList.toggle("low", left <= 5);
    if (left <= 0) expired = true;
  });
  if (expired) { if ($("#list")) void fill(); void codeRefresh?.(); }
}

// ------------------------------------------------------------------ one item
function field(label: string, value: string, opts: { secret?: boolean; copy?: string; html?: boolean } = {}) {
  const dots = "•".repeat(Math.min(16, value.length || 8));
  const f = h(`<div class="field"><div class="txt"><span>${esc(label)}</span><b class="${opts.secret ? "secret" : ""}">${opts.html ? value : esc(opts.secret ? dots : value)}</b></div>
    ${opts.secret ? `<button class="icon" data-eye title="Show">&#xf06e;</button>` : ""}${opts.copy !== undefined ? `<button class="icon" data-c title="Copy">&#xf0c5;</button>` : ""}</div>`);
  let shown = false;
  f.querySelector<HTMLElement>("[data-eye]")?.addEventListener("click", () => { shown = !shown; f.querySelector("b")!.textContent = shown ? value : dots; });
  f.querySelector<HTMLElement>("[data-c]")?.addEventListener("click", () => void copy(opts.copy ?? value, label, opts.secret ? 30_000 : 0));
  return f;
}

function codeField(code: string, remaining: number, period: number) {
  const f = h(`<div class="field"><div class="txt"><span>2FA code</span><b class="otp">${esc(group(code))}</b></div>
    <span class="ring" data-left="${remaining}" data-period="${period}" style="--p:${(remaining / period) * 100}"></span><button type="button" class="icon" title="Copy">&#xf0c5;</button></div>`);
  f.querySelector("button")!.onclick = () => void copy(code, "Code");
  return f;
}

async function detailScreen(id: string) {
  const version = screen;
  const d = await send<Detail | { error?: string; locked?: boolean }>({ t: "item", id });
  if (version !== screen) return;
  if (!("kind" in d)) return void start();
  selected = id;
  app.querySelectorAll<HTMLElement>("[data-id]").forEach((r) => r.classList.toggle("selected", r.dataset.id === id));
  if (d.kind === "login") return editScreen(d);
  if (d.kind === "totp") return codeEditScreen(d);
  if (d.kind === "card" || d.kind === "address") return formScreen(d.kind, d);
  const title = d.rpName;
  const bar = itemBar(title, d);
  const body = h(`<div class="scroll"></div>`);
  body.append(field("Website", d.rpId, { copy: d.rpId }), field("Username", d.username, { copy: d.username }), field("Display name", d.displayName, { copy: d.displayName }));
  if (d.created) body.append(field("Created", new Date(d.created).toLocaleString()));
  mount(bar, body, actions(d));
}

function itemBar(title: string, d?: Detail) {
  const fav = d?.kind !== "passkey" && d?.favorite;
  const bar = h(`<div class="bar">${backButton()}<span class="title">${esc(title)}</span>
    ${d && d.kind !== "passkey" ? `<button class="icon" id="pin" title="${fav ? "Unpin" : "Pin to top"}" style="${fav ? "color:var(--gold)" : ""}">&#xf08d;</button>` : ""}${tabButton()}</div>`);
  $("#back", bar).onclick = () => { if (canLeave()) void listScreen(); };
  $("#pin", bar)?.addEventListener("click", async () => {
    const r = await send<{ ok?: boolean; error?: string }>({ t: "pin", id: d!.id });
    if (!r.ok) return toast(r.error ?? "Couldn't pin.");
    const b = $("#pin", bar), pinned = b.title !== "Unpin";
    b.title = pinned ? "Unpin" : "Pin to top"; b.style.color = pinned ? "var(--gold)" : "";
    if ($("#list")) await fill();   // Keep the editor and its unsaved changes mounted.
  });
  return bar;
}
function actions(d?: Detail, add = "Add login") {
  const acts = h(`<div class="actions">${d ? `<button class="danger" id="del">&#xf1f8; Delete</button>` : ""}<span class="grow"></span>
    ${d?.kind === "login" ? `<button id="fill">Fill</button>` : ""}
    ${d?.kind !== "passkey" ? `<button class="primary" id="save" ${d ? "disabled" : ""}>${d ? "Save" : add}</button>` : ""}</div>`);
  $("#del", acts)?.addEventListener("click", async () => {
    if (!confirm(`Delete ${d!.kind === "login" ? d!.name : d!.kind === "totp" ? d!.issuer : d!.kind === "passkey" ? d!.rpName : d!.kind === "card" ? d!.item.name || maskCard(d!.item) : d!.item.name || d!.item.line1}? It's removed from every device.`)) return;
    const r = await send<{ ok?: boolean; error?: string }>({ t: "delete", id: d!.id });
    if (!r.ok) return toast(r.error ?? "Couldn't delete.");
    dirty = () => false; void listScreen();
  });
  $("#fill", acts)?.addEventListener("click", async () => {
    const r = await send<{ ok?: boolean; error?: string }>({ t: "fillTab", id: d!.id });
    r.ok ? (tabMode ? toast("Filled") : window.close()) : toast(r.error ?? "Couldn't fill");
  });
  return acts;
}
function liveCode(d: Detail) {
  if ((d.kind !== "login" && d.kind !== "totp") || !d.code) return;
  const slot = h(`<div class="live-code"></div>`);
  $("form.edit").prepend(slot);
  const render = (c: NonNullable<Extract<Detail, { kind: "login" }>["code"]>) => slot.replaceChildren(codeField(c.code, c.remaining, c.period));
  render(d.code);
  const version = screen;
  let refreshing = false;
  codeRefresh = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const r = await send<Detail>({ t: "item", id: d.id });
      if (screen !== version) return;
      if (!("kind" in r)) return void start();
      if ((r.kind === "login" || r.kind === "totp") && r.code) render(r.code);
    } finally { refreshing = false; }
  };
}
function wireCopies() {
  app.querySelectorAll<HTMLElement>("[data-copy-input]").forEach((b) => b.onclick = () => {
    const i = $<HTMLInputElement>(`#${b.dataset.copyInput}`);
    void copy(i.value, b.title.replace("Copy ", ""), i.id === "pass" ? 30_000 : 0);
  });
}

// ------------------------------------------------------------------ new / edit login (the password generator lives here)
async function editScreen(d: Extract<Detail, { kind: "login" }> | null) {
  const version = screen;
  const source = new URLSearchParams(location.search).get("source");
  const tab = tabMode && source ? await chrome.tabs.get(Number(source)).catch(() => undefined) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (version !== screen) return;
  let host = "";
  try { host = tab?.url && /^https?:/.test(tab.url) ? new URL(tab.url).hostname.replace(/^www\./, "") : ""; } catch { /* not a web page */ }
  const guess = host.split(".").slice(-2, -1)[0] ?? "";
  const name = d?.name ?? guess.replace(/^./, (c) => c.toUpperCase());
  selected = d?.id ?? "";
  mount(
    itemBar(d?.name ?? "New login", d ?? undefined),
    h(`<div class="scroll"><form class="edit">
      <label for="name">Name</label><input id="name" value="${esc(name)}">
      <label for="email">Email</label><div class="pwrow"><input id="email" type="email" value="${esc(d?.email ?? "")}" autocomplete="off"><button type="button" class="icon" data-copy-input="email" title="Copy email">&#xf0c5;</button></div>
      <label for="user">Username</label><div class="pwrow"><input id="user" value="${esc(d?.username ?? "")}" autocomplete="off"><button type="button" class="icon" data-copy-input="user" title="Copy username">&#xf0c5;</button></div>
      <label for="pass">Password</label>
      <div class="pwrow"><input id="pass" type="password" value="${esc(d?.password ?? "")}" autocomplete="new-password"><button type="button" class="icon" data-copy-input="pass" title="Copy password">&#xf0c5;</button><button type="button" class="icon" id="eye" title="Show password">&#xf06e;</button><button type="button" class="icon" id="gen" title="Generate a strong password">&#xf021;</button></div>
      <label>One-time code (2FA)</label>
      ${d?.code ? `<div class="pwrow"><input value="${esc(`${d.code.issuer} · ${d.code.account}`)}" disabled><button type="button" id="rmOtp">Remove</button></div>` : ""}
      <input id="otpKey" placeholder="${d?.code ? "Replace with a new setup key or link" : "Setup key (GHBE AHFH ...) or otpauth:// link"}" autocomplete="off" spellcheck="false">
      <label for="url">Websites</label><div class="pwrow"><textarea id="url" placeholder="example.com">${esc(d?.urls.join("\n") ?? host)}</textarea><button type="button" class="icon" data-copy-input="url" title="Copy websites">&#xf0c5;</button></div>
      <div class="url-links"></div>
      <label class="chk"><input id="auto" type="checkbox" ${d?.autoSignIn ? "checked" : ""}> Sign in automatically when the site's login page opens</label>
      <label for="notes">Notes</label><div class="pwrow"><textarea id="notes">${esc(d?.notes ?? "")}</textarea><button type="button" class="icon" data-copy-input="notes" title="Copy notes">&#xf0c5;</button></div>
      <div class="err" id="err" role="alert"></div>
    </form></div>`),
    actions(d ?? undefined));
  const pass = $<HTMLInputElement>("#pass");
  let removeOtp = false;
  const save = $<HTMLButtonElement>("#save"), form = $<HTMLFormElement>("form.edit");
  const changed = d ? watch(form, save, () => String(removeOtp)) : () => {};
  form.onsubmit = (e) => { e.preventDefault(); if (!save.disabled) save.click(); };
  $("#eye").onclick = () => { pass.type = pass.type === "password" ? "text" : "password"; $("#eye").title = pass.type === "password" ? "Show password" : "Hide password"; };
  $("#gen").onclick = async () => {
    const version = screen, r = await send<{ password: string }>({ t: "generate" });
    if (version !== screen) return;
    pass.value = r.password; pass.type = "text"; $("#eye").title = "Hide password"; changed();
  };
  if (!d) $<HTMLInputElement>("#name").focus();
  $("#rmOtp")?.addEventListener("click", (e) => { removeOtp = true; (e.currentTarget as HTMLElement).parentElement!.remove(); $(".live-code")?.remove(); codeRefresh = null; changed(); });
  wireCopies();
  const urls = $<HTMLTextAreaElement>("#url"), links = $(".url-links");
  const showLinks = () => {
    links.replaceChildren(...urls.value.split(/[\s,]+/).filter(Boolean).map((url) => {
      const a = h<HTMLAnchorElement>(`<a href="#">${esc(url)} &#xf08e;</a>`);
      a.onclick = (e) => { e.preventDefault(); void chrome.tabs.create({ url: /^https?:\/\//i.test(url) ? url : `https://${url}` }); };
      return a;
    }));
  };
  urls.addEventListener("input", showLinks); showLinks();
  if (d) liveCode(d);
  clearInterval(ticker); ticker = window.setInterval(tick, 1000);
  save.onclick = async () => {
    const version = screen;
    const login: LoginInput = {
      ...(d ? { id: d.id } : {}), name: $<HTMLInputElement>("#name").value, username: $<HTMLInputElement>("#user").value, email: $<HTMLInputElement>("#email").value, password: pass.value,
      urls: $<HTMLTextAreaElement>("#url").value.split(/[\s,]+/).filter(Boolean), notes: $<HTMLTextAreaElement>("#notes").value,
      otpKey: $<HTMLInputElement>("#otpKey").value, removeOtp, autoSignIn: $<HTMLInputElement>("#auto").checked,
    };
    if (!login.name.trim() && !login.urls.length) return void ($("#err").textContent = "Give it a title or a website.");
    save.disabled = true;
    const r = await send<{ ok?: boolean; error?: string; locked?: boolean }>({ t: "saveLogin", login });
    if (version !== screen) return;
    if (r.locked) return void start();
    if (!r.ok) { $("#err").textContent = r.error ?? "Couldn't save."; changed(); save.disabled = false; return; }
    dirty = () => false;
    toast(d ? "Saved" : "Login added");
    if (d) { await detailScreen(d.id); if ($("#list")) await fill(); }
    else await listScreen();
  };
}

// ------------------------------------------------------------------ cards and addresses
function newScreen() {
  selected = "";
  mount(itemBar("Add to Vault"), h(`<div class="scroll"><div class="pick">
      <button data-n="login">&#xf084; Login</button><button data-n="card">&#xf09d; Card</button><button data-n="address">&#xf041; Address</button></div></div>`));
  app.querySelectorAll<HTMLElement>("[data-n]").forEach((b) => b.onclick = () => (b.dataset.n === "login" ? void editScreen(null) : formScreen(b.dataset.n as "card" | "address")));
}

function formScreen(kind: "card" | "address", d?: Extract<Detail, { kind: "card" | "address" }>) {
  clearInterval(ticker);
  selected = d?.id ?? "";
  const row = (id: string, label: string, value: string, attrs = "", title = label.toLowerCase()) =>
    `<label for="${id}">${label}</label><div class="pwrow"><input id="${id}" value="${esc(value)}" autocomplete="off" ${attrs}>${d ? `<button type="button" class="icon" data-copy-input="${id}" title="Copy ${title}">&#xf0c5;</button>` : ""}</div>`;
  const c = d?.kind === "card" ? d.item : null, a = d?.kind === "address" ? d.item : null;
  const here = (navigator.language.split("-")[1] ?? "").toUpperCase(), country = a?.country || (/^[A-Z]{2}$/.test(here) ? here : "");
  const title = d ? d.item.name || (c ? maskCard(c) : a!.line1) : kind === "card" ? "New card" : "New address";
  mount(itemBar(title, d), h(`<div class="scroll"><form class="edit">${kind === "card" ? `
      <label for="number">Card number <span id="brand"></span></label>
      <div class="pwrow"><input id="number" value="${esc(c ? maskCard(c) : "")}" ${c ? "disabled" : ""} inputmode="numeric" autocomplete="off">${c ? `<button type="button" class="icon" id="copyNumber" title="Copy card number">&#xf0c5;</button><button type="button" class="icon" id="eye" title="Show card number">&#xf06e;</button>` : ""}</div>
      ${row("holder", "Name on card", c?.holder ?? "")}
      <div class="two"><div>${row("exp", "Expires", c ? expiryOf(c) : "", 'placeholder="MM/YY" inputmode="numeric" maxlength="7"', "expiry date")}</div><div>${row("cvc", "Security code", c?.cvc ?? "", 'type="password" inputmode="numeric" maxlength="4" placeholder="Optional"')}</div></div>
      ${row("name", "Name in Vault", c?.name ?? "", 'placeholder="e.g. Everyday card"', "name")}` : `
      <div class="two"><div>${row("first", "First name", a?.first ?? "")}</div><div>${row("last", "Last name", a?.last ?? "")}</div></div>
      ${row("line1", "Street address", a?.line1 ?? "")}${row("line2", "Apartment, floor, building", a?.line2 ?? "", 'placeholder="Optional"', "apartment")}
      <div class="two"><div>${row("city", "City", a?.city ?? "")}</div><div>${row("state", "State or governorate", a?.state ?? "")}</div></div>
      <div class="two"><div>${row("zip", "Postal code", a?.zip ?? "")}</div><div><label for="country">Country</label><select id="country"><option value=""></option>${countries().map(([k, n]) => `<option value="${k}" ${k === country ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></div></div>
      ${row("phone", "Phone", a?.phone ?? "", 'type="tel"')}${row("email", "Email", a?.email ?? "", 'type="email"')}${row("company", "Company", a?.company ?? "", 'placeholder="Optional"')}
      ${row("name", "Name in Vault", a?.name ?? "", 'placeholder="e.g. Home"', "name")}`}
      <label for="notes">Notes</label><textarea id="notes">${esc(d?.item.notes ?? "")}</textarea>
      <div class="err" id="err" role="alert"></div>
    </form></div>`), actions(d, kind === "card" ? "Add card" : "Add address"));
  const v = (id: string) => $<HTMLInputElement>(`#${id}`).value.trim();
  const save = $<HTMLButtonElement>("#save"), form = $<HTMLFormElement>("form.edit");
  const changed = d ? watch(form, save) : () => {};
  form.onsubmit = (e) => { e.preventDefault(); if (!save.disabled) save.click(); };
  wireCopies();
  if (kind === "card") {
    const n = $<HTMLInputElement>("#number"), exp = $<HTMLInputElement>("#exp"), brand = () => { $("#brand").textContent = c ? "" : digits(n.value).length > 3 ? `· ${brandOf(n.value)}` : ""; };
    n.oninput = () => { n.value = groupCard(n.value.slice(0, 23)); brand(); };
    exp.oninput = (e) => { const x = digits(exp.value); if ((e as InputEvent).inputType !== "deleteContentBackward" && x.length >= 2 && !exp.value.includes("/")) exp.value = `${x.slice(0, 2)}/${x.slice(2)}`; changed(); };
    $("#eye")?.addEventListener("click", () => { const shown = n.value === groupCard(c!.number); n.value = shown ? maskCard(c!) : groupCard(c!.number); $("#eye").title = shown ? "Show card number" : "Hide card number"; });
    $("#copyNumber")?.addEventListener("click", () => void copy(digits(c!.number), "Card number", 30_000));
  }
  if (!d) $<HTMLInputElement>(kind === "card" ? "#number" : "#first").focus();
  save.onclick = async () => {
    const version = screen, err = (t: string) => { $("#err").textContent = t; };
    let item: CardItem | AddressItem;
    if (kind === "card") {
      const number = c?.number ?? digits(v("number")), e = v("exp") ? readExpiry(v("exp")) : null;
      if (!validCard(number)) return err("That card number isn't right: check the digits.");
      if (v("exp") && !e) return err("Write the expiry date as MM/YY.");
      item = { type: "card", name: v("name"), holder: v("holder"), number, month: e?.month, year: e?.year, cvc: v("cvc") || undefined, notes: v("notes") };
    } else {
      item = { type: "address", name: v("name"), first: v("first"), last: v("last"), company: v("company"), line1: v("line1"), line2: v("line2"), city: v("city"), state: v("state"), zip: v("zip"), country: v("country"), phone: v("phone"), email: v("email"), notes: v("notes") };
    }
    save.disabled = true;
    const r = await send<{ ok?: boolean; error?: string; locked?: boolean }>({ t: "saveForm", ...(d ? { id: d.id } : {}), item });
    if (version !== screen) return;
    if (r.locked) return void start();
    if (!r.ok) { err(r.error ?? "Couldn't save."); save.disabled = false; changed(); return; }
    dirty = () => false;
    toast(d ? "Saved" : kind === "card" ? "Card added" : "Address added");
    if (d) { await detailScreen(d.id); if ($("#list")) await fill(); } else { view.tab = "all"; view.kind = kind; keepView(); await listScreen(); }
  };
}

// ------------------------------------------------------------------ edit a 2FA code
function codeEditScreen(d: Extract<Detail, { kind: "totp" }>) {
  clearInterval(ticker);
  const sel = (id: string, values: (string | number)[], cur: string | number, label = (v: string | number) => String(v)) =>
    `<select id="${id}">${values.map((v) => `<option value="${v}" ${v === cur ? "selected" : ""}>${label(v)}</option>`).join("")}</select>`;
  mount(
    itemBar(d.issuer, d),
    h(`<div class="scroll"><form class="edit">
      <label>Name</label><input id="name" value="${esc(d.name)}" placeholder="${esc(d.service || "e.g. Discord")}">
      <label>Service</label><input id="issuer" value="${esc(d.service)}" placeholder="e.g. Discord">
      <label>Account</label><div class="pwrow"><input id="account" value="${esc(d.account)}" autocomplete="off"><button type="button" class="icon" data-copy-input="account" title="Copy account">&#xf0c5;</button></div>
      <label>New setup key</label><input id="secret" placeholder="Empty keeps the current key" autocomplete="off" spellcheck="false">
      <label>Digits</label>${sel("digits", [6, 7, 8], d.digits)}
      <label>New code every</label>${sel("period", [30, 60], d.period, (v) => `${v} seconds`)}
      <label>Algorithm</label>${sel("algorithm", ["SHA1", "SHA256", "SHA512"], d.algorithm)}
      <label>Notes</label><textarea id="notes">${esc(d.notes)}</textarea>
      <div class="err" id="err"></div>
    </form></div>`),
    actions(d));
  const v = (id: string) => $<HTMLInputElement>(`#${id}`).value;
  const save = $<HTMLButtonElement>("#save");
  const changed = watch($<HTMLFormElement>("form.edit"), save);
  liveCode(d); wireCopies();
  ticker = window.setInterval(tick, 1000);
  save.onclick = async () => {
    const version = screen;
    const code: CodeInput = { id: d.id, name: v("name"), issuer: v("issuer"), account: v("account"), secret: v("secret"),
      digits: Number(v("digits")), period: Number(v("period")), algorithm: v("algorithm") as CodeInput["algorithm"], notes: $<HTMLTextAreaElement>("#notes").value };
    save.disabled = true;
    const r = await send<{ ok?: boolean; error?: string; locked?: boolean }>({ t: "saveCode", code });
    if (version !== screen) return;
    if (r.locked) return void start();
    if (!r.ok) { $("#err").textContent = r.error ?? "Couldn't save."; changed(); return; }
    dirty = () => false;
    toast("Saved");
    await detailScreen(d.id); if ($("#list")) await fill();
  };
}

// ------------------------------------------------------------------ settings
async function settingsScreen() {
  clearInterval(ticker);
  const returnTo = selected;
  st = await send<State>({ t: "state" });
  const s = st.settings;
  const sw = (key: keyof Settings, title: string, sub: string) =>
    `<div class="set"><div><b>${title}</b><span>${sub}</span></div><span class="sw ${s[key] ? "on" : ""}" data-key="${key}" role="switch" tabindex="0"></span></div>`;
  const { sites } = await send<{ sites: string[] }>({ t: "never" });
  const locks: [number, string][] = [[0, "Never"], [5, "5 min"], [15, "15 min"], [60, "1 hour"], [240, "4 hours"]];
  app.replaceChildren(
    h(`<div class="bar">${backButton()}<span class="title">Settings</span>${tabButton()}</div>`),
    h(`<div class="scroll">
      <div class="group">Account</div>
      ${st.local ? `<div class="set"><div><b>Only in this browser</b><span>This vault has no account and is sent nowhere. Sign in to have it on your other devices too.</span></div><button id="join">Sync with an account</button></div>`
        : `<div class="set"><div><b>${esc(st.email ?? "")}</b><span>${st.synced === "synced" ? "Synced with marobotic.dev, on its own: the Vault app doesn't need to be open." : st.synced === "signedOut" ? "Signed out of the server: lock and sign in again to sync." : "Offline: changes sync when you're back online."}</span></div><button id="sync">&#xf021; Sync</button></div>`}
      ${st.master ? `<div class="set"><div><b>Master password</b><span>This vault opens only with its own password, which never leaves your devices.</span></div><button id="master">Change</button></div>` : ""}
      ${sw("stayUnlocked", "Stay unlocked", "Vault opens by itself when the browser starts again. After Lock, use your password or reopen the popup with the Vault app unlocked.")}
      <div class="set"><div><b>Lock automatically</b><span>After this long without using Vault in this browser.</span></div>
        <select id="lockAfter">${locks.map(([v, l]) => `<option value="${v}" ${s.lockAfter === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
      ${st.local ? `<div class="set"><div><b>Lock or delete</b><span>Deleting removes this vault for good.</span></div><button id="lockNow">Lock</button><button class="danger" id="out">Delete</button></div>`
        : `<div class="set"><div><b>Lock or sign out</b><span>Signing out also removes the sealed copy from this browser.</span></div><button id="lockNow">Lock</button><button class="danger" id="out">Sign out</button></div>`}
      <div class="group">Autofill</div>
      ${sw("suggest", "Suggest logins", "Under username and password fields on sites you have logins for.")}
      ${sw("suggestCodes", "Suggest 2FA codes", "Under 2FA code fields, with the code for that site.")}
      ${sw("mailCodes", "Codes and links from your email", "When a site emails you a sign-in code or a verification link, Vault offers it on that site. Reads the last 15 minutes of your Letterbox inbox.")}
      ${sw("suggestPasswords", "Suggest strong passwords", "Under new-password fields when you sign up or change a password.")}
      ${sw("forms", "Cards and addresses", "Under payment and address fields. A page sees a card only after you pick it. Turns up on encrypted pages only.")}
      ${sw("offerSave", "Offer to save", "After you sign in with a login Vault doesn't have yet or a changed password, and after you pay or order with a new card or address.")}
      ${sw("passkeys", "Passkeys in Vault", "Save new passkeys in Vault and sign in with them, on every device. Off: the browser handles passkeys.")}
      <div class="group">Browser</div>
      ${sw("takeover", "Replace the browser's password manager", "Turns off the browser's own \"Save password?\" and its form autofill (typed names, addresses, cards). Passwords the browser saved before: export them as a .csv, import them in the Vault app, then delete them from the browser.")}
      <div class="set"><div><b>Keyboard shortcut</b><span>Ctrl+Shift+L fills the best login, or the 2FA code in a code field.</span></div><button id="keys">Change</button></div>
      ${sites.length ? `<div class="group">Never save on</div>${sites.map((x) => `<div class="site"><span>${esc(x)}</span><button class="icon" data-unnever="${esc(x)}" title="Ask again">&#xf00d;</button></div>`).join("")}` : ""}
      <div class="group">About</div>
      <div class="site"><span>Vault for browsers ${esc(chrome.runtime.getManifest().version)}</span></div>
    </div>`));
  $("#back").onclick = async () => { await listScreen(); if (returnTo) await detailScreen(returnTo); };
  screen++; dirty = () => false; codeRefresh = null; wireTab();
  app.querySelectorAll<HTMLElement>("[data-key]").forEach((el) => (el.onclick = async () => {
    el.classList.toggle("on");
    await send({ t: "setSettings", settings: { [el.dataset.key as keyof Settings]: el.classList.contains("on") } });
  }));
  $<HTMLSelectElement>("#lockAfter").onchange = (e) => void send({ t: "setSettings", settings: { lockAfter: Number((e.target as HTMLSelectElement).value) } });
  $("#join")?.addEventListener("click", () => signInScreen("", "join"));
  $("#master")?.addEventListener("click", () => changeMasterScreen());
  if ($("#sync")) $("#sync").onclick = async () => { const r = await send<{ synced: string }>({ t: "sync" }); toast(r.synced === "synced" ? "Synced" : "Couldn't sync"); void settingsScreen(); };
  $("#lockNow").onclick = async () => { await send({ t: "lock" }); void start(); };
  $("#out").onclick = async () => { if (!confirm(st.local ? DELETE_OWN : "Sign out of Vault in this browser?")) return; await send({ t: "signOut" }); void start(); };
  $("#keys").onclick = () => void chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
  app.querySelectorAll<HTMLElement>("[data-unnever]").forEach((b) => (b.onclick = async () => { await send({ t: "unnever", site: b.dataset.unnever! }); void settingsScreen(); }));
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("#back")) { e.preventDefault(); $("#back").click(); }
});
window.addEventListener("beforeunload", (e) => { if (tabMode && dirty()) e.preventDefault(); });
void start();
