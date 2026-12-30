/// <reference types="chrome" />
// Vault in the browser, on its own: it signs in to the marobotic account, keeps the sealed vault from
// marobotic.dev, and opens it here, the same way the Vault app does on the PC and the phone. Each one
// syncs with the server by itself; the extension doesn't need the app to be running.
//
// The vault key lives in memory and in session storage (memory only, gone when the browser closes, so
// the worker can be restarted without asking again). With "Stay unlocked" (the default) it is also kept
// across browser restarts, sealed with a key the browser holds non-extractable in IndexedDB; Lock
// forgets it. The sealed copy is kept in local storage so the extension still opens offline.
import { init, fromBase64, toBase64 } from "@marobotic/crypto";
import { totp, normalizeEntry, base32Decode, type OtpEntry } from "@marobotic/otp";
import { importText } from "@marobotic/importers";
import { LOCAL, OtherKey, Vault, type VaultFile, type Item, type LoginItem, type TotpItem, type PasskeyItem, type CardItem, type AddressItem } from "../../vault/src/vault.ts";
import { addressLine, cardExpired, digits, expiryOf, fullName, maskCard, sameAddress, validCard } from "../../vault/src/forms.ts";
import { codesFor, fillableUrl, loginsFor, siteKey } from "../../vault/src/domains.ts";
import { generatePassword, hostOf, matchTotp } from "../../vault/src/passwords.ts";
import { siteOf } from "../../vault/src/icons.ts";
import { createPasskey, passkeysFor, prf, rpIdFor, sameDomain, signIn as passkeySignIn, b64url, fromB64url } from "../../vault/src/passkeys.ts";
import { allCodes, mergeCodesIntoLogins } from "../../vault/src/merge.ts";
import { recordUse, useCounts } from "../../vault/src/usage.ts";
import { editCode } from "../../vault/src/codes.ts";
import * as account from "../../vault/ui/account.ts";
import { fetchMailCodes, learn, mailFor, markMailUsed, matchedFor, ownMail, type MailCode, type Pairs } from "../../vault/src/mailcodes.ts";
import { classify, pendingStore, PENDING_TTL, type PendingSave } from "./pending.ts";
import { askApp, decide as decideBridge, type AppState } from "./bridge.ts";
import { DEFAULTS, type CodeHit, type Detail, type FrameList, type LoginInput, type Msg, type PkCreate, type PkGet, type Prf, type Settings, type State, type Summary } from "./messages.ts";

type LoginRow = Item & { data: LoginItem };
type TotpRow = Item & { data: TotpItem };
type PasskeyRow = Item & { data: PasskeyItem };

let vault: Vault | null = null;
let session: string | null = null;      // the account session for syncing; null = offline / signed out of the server
let rev = 0;
let synced: State["synced"] = "offline";
let syncing: Promise<void> | null = null;

const local = {
  async get<T>(key: string, fallback: T): Promise<T> { return ((await chrome.storage.local.get(key))[key] ?? fallback) as T; },
  set: (o: Record<string, unknown>) => chrome.storage.local.set(o),
};
const mem = {
  async get<T>(key: string): Promise<T | undefined> { return (await chrome.storage.session.get(key))[key] as T | undefined; },
  set: (o: Record<string, unknown>) => chrome.storage.session.set(o),
  del: (key: string | string[]) => chrome.storage.session.remove(key),
};
const settings = async (): Promise<Settings> => {
  const saved = await local.get<Partial<Settings>>("settings", {});
  // Only supported keys: old autoSubmit preferences must not reach pages anymore.
  return Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, saved[k as keyof Settings] ?? v])) as Settings;
};

// ------------------------------------------------------------------ open, lock, sync
/** After a restart of this worker: the vault opens again from session storage, if it was open. */
const restored = (async () => {
  await init();
  const s = await mem.get<{ key: string; session: string | null; rev: number }>("open");
  const file = await local.get<VaultFile | null>("file", null);
  const open = s ?? (file && (await settings()).stayUnlocked ? await unkeep() : null);
  if (open && file) {
    try { vault = Vault.withKey(file, fromBase64(open.key)); session = open.session; rev = open.rev; synced = session ? "synced" : "offline"; }
    catch { await mem.del("open"); await forget(); return; }
    if (!s) { await remember(); void sync(); }
  }
})();

async function remember() {
  if (!vault) return;
  const open = { key: toBase64(vault.keyBytes()), session, rev };
  await mem.set({ open, active: Date.now() });
  if ((await settings()).stayUnlocked) await keep(open);
}

// ------------------------------------------------------------------ staying unlocked across restarts
type Open = { key: string; session: string | null; rev: number };
function keyStore(): Promise<IDBDatabase> {
  return new Promise((ok, fail) => {
    const r = indexedDB.open("vault-keep", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("k");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}
/** This browser's own sealing key: made once, never readable (extractable: false). */
async function sealKey(make: boolean): Promise<CryptoKey | null> {
  const db = await keyStore();
  const get = <T>(req: IDBRequest<T>) => new Promise<T>((ok, fail) => { req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error); });
  let k = (await get(db.transaction("k").objectStore("k").get("seal"))) as CryptoKey | undefined;
  if (!k && make) {
    k = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await get(db.transaction("k", "readwrite").objectStore("k").put(k, "seal"));
  }
  db.close();
  return k ?? null;
}
async function keep(open: Open) {
  try {
    const k = await sealKey(true);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k!, new TextEncoder().encode(JSON.stringify(open))));
    await local.set({ kept: { iv: toBase64(iv), ct: toBase64(ct) } });
  } catch { /* no IndexedDB here: it locks when the browser closes, as before */ }
}
async function unkeep(): Promise<Open | null> {
  try {
    const kept = await local.get<{ iv: string; ct: string } | null>("kept", null);
    const k = kept && (await sealKey(false));
    if (!kept || !k) return null;
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(kept.iv) as BufferSource }, k, fromBase64(kept.ct) as BufferSource))) as Open;
  } catch { return null; }
}
function forget() { return chrome.storage.local.remove("kept"); }

/** Pages showing "Vault is locked" (or logins) ask again at once. */
async function tellTabs(t: "unlocked" | "locked") {
  for (const tab of await chrome.tabs.query({})) if (tab.id !== undefined) chrome.tabs.sendMessage(tab.id, { t }).catch(() => {});
}

/** The vault has a master password of its own, and it wasn't given (or it is wrong). */
class NeedMaster extends Error {}
function openFile(f: VaultFile, password: string, master: string | undefined, changed: string): Vault {
  if (!f.master) { try { return Vault.unlock(f, password); } catch { throw new Error(changed); } }
  if (!master) throw new NeedMaster("");
  try { return Vault.unlock(f, master); } catch { throw new NeedMaster("That isn't this vault's master password."); }
}
const tryOpen = (f: VaultFile, ...passwords: (string | undefined)[]) => {
  for (const p of passwords) if (p) { try { return Vault.unlock(f, p); } catch { /* the next one */ } }
  return null;
};

async function signIn(email: string, password: string, master?: string): Promise<void> {
  email = email.trim().toLowerCase();
  const file = await local.get<VaultFile | null>("file", null);
  // A vault that is only in this browser is never replaced: it has to be open, and joins the account.
  const joining = file?.email === LOCAL ? vault : null;
  if (file?.email === LOCAL && !joining) throw new Error("Unlock the vault in this browser first, then sync it with an account in Settings.");
  const mine = file && file.email === email ? file : null;
  let got: string;
  try {
    got = await account.signIn(email, password);
  } catch (e) {
    if (e instanceof account.Offline && mine) {
      vault = openFile(mine, password, master, "That password doesn't open the copy in this browser.");
      session = null; synced = "offline";
      return void (await opened(email));
    }
    throw e instanceof account.Offline ? new Error(`${e.message}. Vault needs to sign in once while online.`) : e;
  }
  const remote = await account.fetchVault(got);
  if (remote) {
    const v = openFile(remote.file, password, master, "Your password changed since the vault was sealed. Open it once in the Vault app with your recovery kit.");
    const here = mine && tryOpen(mine, master, password);   // changes made here, also from before the master password
    if (here) v.takeFrom(here);
    if (joining) v.takeFrom(joining);
    vault = v;
    rev = remote.rev;
  } else if (joining) {
    joining.joinAccount(email);
    rev = 0;
  } else throw new Error("This account has no vault yet. Set it up in the Vault app first (it shows your recovery kit).");
  session = got;
  synced = "synced";
  await opened(email);
  if (mine || joining) void sync();
}


/** A vault without an account, only in this browser. Returns its recovery code, to show once. */
async function createLocal(password: string): Promise<string> {
  if (await local.get<VaultFile | null>("file", null)) throw new Error("There is already a vault in this browser.");   // never over another one
  if (password.length < 10) throw new Error("The master password needs at least 10 characters.");
  const made = Vault.create(LOCAL, password, { master: true });
  vault = made.vault; session = null; rev = 0; synced = "offline";
  await opened(LOCAL);
  return made.recoveryCode;
}
async function unlockLocal(open: (file: VaultFile) => Vault | null) {
  const file = await local.get<VaultFile | null>("file", null);
  const v = file?.email === LOCAL ? open(file) : null;
  if (!v) throw new Error("That password doesn't open this vault.");
  vault = v; session = null; rev = 0; synced = "offline";
  await opened(LOCAL);
}

async function opened(email: string) {
  if (mergeCodesIntoLogins(vault!).size) void sync();   // one entry per account: codes join their logins
  await local.set({ file: vault!.toFile(), email });
  await remember();
  void tellTabs("unlocked");
}

async function lock() {
  vault = null; session = null;
  await chrome.storage.local.remove("viaApp");
  await mem.del(["open", "active"]);
  await forget();
  void tellTabs("locked");
}

// ------------------------------------------------------------------ the Vault app on this PC
// While the app is unlocked the extension opens by itself with the app's key (bridge.ts); when the app
// locks, signs out or quits, a vault the app opened locks too. Locking by hand here keeps it locked
// until the user opens the popup and asks to open with the app again.
let lastFollow = 0;
let appStatus: State["app"] = { unlocked: false };
async function readApp() {
  const app = await askApp();
  appStatus = { unlocked: !!(app?.app && app.unlocked && !app.error), email: app?.email };
  return app;   // Cache status only: a manual lock must not leave the app's key in memory.
}
let bridgeWork: Promise<unknown> = Promise.resolve();
// Manual locks and app adoption share a queue: a slow fetch must never undo a later Lock.
function bridgeTask<T>(work: () => Promise<T>): Promise<T> {
  const next = bridgeWork.then(work, work);
  bridgeWork = next.catch(() => {});
  return next;
}
function followApp(force = false) { return bridgeTask(async () => {
  await restored;
  if (!force && Date.now() - lastFollow < 4000) return;
  lastFollow = Date.now();
  const app = await readApp();
  if ((await local.get<VaultFile | null>("file", null))?.email === LOCAL) return;   // this browser's own vault: the app's never replaces it
  let suppressed = (await mem.get<boolean>("handLocked")) ?? false;
  // The app locked since: its next unlock opens the extension again, as before.
  if (suppressed && app && !app.error && !app.unlocked) { await mem.del("handLocked"); suppressed = false; }
  const act = decideBridge(app, { open: !!vault, viaApp: await local.get("viaApp", false), email: vault?.email ?? "", suppressed });
  if (act === "lock") await lock();
  else if (act === "adopt" && app) await adopt(app);
}); }

async function adopt(app: AppState | null): Promise<{ ok: true } | { error: string }> {
  if (!app) return { error: "Can't reach the Vault app. Open it and check that its browser bridge is installed." };
  if (app.error) return { error: `The Vault app couldn't open the browser vault: ${app.error}` };
  if (!app.app) return { error: "The Vault app isn't running. Open it, then try again." };
  if (!app.unlocked) return { error: "Unlock the Vault app first, then try again." };
  if (!app.key || !app.email) return { error: "The Vault app didn't provide a vault key. Lock and unlock it, then try again." };
  let key: Uint8Array;
  try { key = fromBase64(app.key); } catch { return { error: "The Vault app provided an invalid key. Lock and unlock it, then try again." }; }
  if (key.length !== 32) return { error: "The Vault app provided an invalid key. Lock and unlock it, then try again." };
  const email = app.email!.trim().toLowerCase();
  const saved = await local.get<VaultFile | null>("file", null);
  if (saved?.email === LOCAL) return { error: "This browser has a vault of its own. Open it, then sync it with your account in Settings." };
  const mine = saved && saved.email === email ? saved : null;
  let from: VaultFile | null = mine;
  let adoptedSession: string | null = null;
  let adoptedRev = 0;
  let reason = app.session ? "This account has no vault on the server yet. Sync it in the Vault app first." : "There's no copy in this browser and the Vault app is offline. Sign in and sync in the app first.";
  if (app.session) {
    try {
      const remote = await account.fetchVault(app.session);
      if (remote) { from = remote.file; adoptedSession = app.session; adoptedRev = remote.rev; }
    } catch (e) {
      reason = e instanceof account.SignInError ? "The Vault app's server session expired. Sign in again in the app, then retry." : "Couldn't download the vault. Check your connection and sync in the Vault app, then retry.";
    }
  }
  if (!from) return { error: reason };
  let opened_: Vault;
  try { opened_ = Vault.withKey(from, key); } catch { return { error: "The Vault app's key doesn't open this copy. Sync and reopen the vault in the app, then retry." }; }
  if (mine && from !== mine) { try { opened_.merge(Vault.withKey(mine, key).toFile().items); } catch { /* an old copy: the server's wins */ } }
  vault = opened_; session = adoptedSession; rev = adoptedRev; synced = session ? "synced" : "offline";
  await local.set({ viaApp: true });
  await opened(email);
  if (mine && session) void sync();
  return { ok: true };
}

/** Saved here, then sent to the server; another device's newer changes are merged in first. */
async function save() {
  if (!vault) return;
  await local.set({ file: vault.toFile() });
  await remember();
  void sync();
}

function sync(): Promise<void> {
  if (!vault || !session) return Promise.resolve();
  return (syncing ??= (async () => {
    try {
      const remote = await account.fetchVault(session!);
      if (remote && remote.rev !== rev && vault) { vault.absorb(remote.file); rev = remote.rev; mergeCodesIntoLogins(vault); }
      for (let i = 0; i < 3 && vault && session; i++) {
        const sent = vault.toFile();
        const r = await account.pushVault(session, rev, sent);
        if ("rev" in r) { rev = r.rev; vault?.sent(sent); synced = "synced"; break; }
        vault.absorb(r.conflict.file);
        rev = r.conflict.rev;
      }
      if (vault) { await local.set({ file: vault.toFile() }); await remember(); }
    } catch (e) {
      if (e instanceof OtherKey) { await lock(); return; }   // a master password was set elsewhere: sign in again (this copy's changes join then)
      synced = e instanceof account.SignInError ? "signedOut" : "offline";
      if (e instanceof account.SignInError) { session = null; await remember(); }
    } finally {
      syncing = null;
    }
  })());
}

// Every minute: the auto-lock is checked, and every few minutes other devices' changes come in.
chrome.alarms.create("tick", { periodInMinutes: 1 });
chrome.alarms.create("bridge", { periodInMinutes: 0.5 });
void followApp(true);   // whenever the worker wakes: open at once if the app is unlocked
chrome.alarms.onAlarm.addListener(async (alarm) => {
  await restored;
  if (alarm.name === "bridge") return void followApp(true);
  await dropOldForms();
  if (!vault) return;
  const { lockAfter } = await settings();
  const active = (await mem.get<number>("active")) ?? Date.now();
  if (lockAfter && Date.now() - active > lockAfter * 60_000) return void (await lock());
  const last = (await mem.get<number>("pulled")) ?? 0;
  if (Date.now() - last > 4 * 60_000) { await mem.set({ pulled: Date.now() }); void sync(); }
});
const touch = () => mem.set({ active: Date.now() });

// ------------------------------------------------------------------ the browser's own password manager
/** While Vault is the password manager, the browser's own "Save password?" and its form autofill
 *  (typed names and emails, addresses, cards) are off, so only Vault suggests anything in a field. */
async function applyTakeover() {
  const { takeover } = await settings();
  const s = chrome.privacy.services;
  for (const setting of [s.passwordSavingEnabled, s.autofillAddressEnabled, s.autofillCreditCardEnabled]) {
    try { await setting.set({ value: !takeover }); } catch { /* missing in this browser, or managed by policy */ }
  }
}
chrome.runtime.onInstalled.addListener(() => void applyTakeover());
chrome.runtime.onStartup.addListener(() => { void applyTakeover(); void injectOpenTabs(); });

/** Declarative content scripts don't run in tabs that were already open during install/update. */
async function injectOpenTabs() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(async (tab) => {
    if (tab.id === undefined || !/^https?:\/\//i.test(tab.url ?? "")) return;
    try {
      const response = await chrome.tabs.sendMessage(tab.id, { t: "vaultPing" }, { frameId: 0 });
      if (response?.ok) return;
    } catch { /* no content script in this tab yet */ }
    const target = { tabId: tab.id, allFrames: true };
    try { await chrome.scripting.executeScript({ target, files: ["inject.js"], world: "MAIN" }); } catch { /* restricted frame or tab closed */ }
    try { await chrome.scripting.executeScript({ target, files: ["content.js"] }); } catch { /* restricted frame or tab closed */ }
  }));
}
chrome.runtime.onInstalled.addListener(() => void injectOpenTabs());

// ------------------------------------------------------------------ reading the vault
const logins = () => (vault?.list("login") ?? []) as LoginRow[];
/** Every one-time code: 2FA entries and each login's own code (a row with the login's id). */
const codes = () => (vault ? allCodes(vault) : []) as TotpRow[];
const standaloneCodes = () => (vault?.list("totp") ?? []) as TotpRow[];
const passkeys = () => (vault?.list("passkey") ?? []) as PasskeyRow[];
const codeName = (c: TotpRow) => c.data.label || c.data.otp.issuer || "2FA";
const passkeyOn = (host: string) => (p: PasskeyRow) => sameDomain(host, p.data.rpId);

/** A code with at least 3 seconds left: one about to expire is swapped for the next. */
async function fresh(otp: OtpEntry) {
  const now = Date.now();
  let r = await totp(otp, now);
  if (r.remaining < 3) r = await totp(otp, now + r.remaining * 1000);
  return r;
}
const codeHit = async (c: TotpRow): Promise<CodeHit> => ({ id: c.id, issuer: codeName(c), account: c.data.otp.account, period: c.data.otp.period, ...(await fresh(c.data.otp)) });
const linkedCode = (l: LoginRow) => codes().find((c) => c.id === l.id)
  ?? (l.data.totpId ? codes().find((c) => c.id === l.data.totpId) : undefined) ?? matchTotp(l.data, standaloneCodes().map((c) => ({ otp: c.data.otp, c })))?.c;
const loginSite = (l: LoginItem) => siteOf({ urls: l.urls, name: l.name });

/** How often each login was picked (all devices): the most picked is suggested first. */
const uses = () => (vault ? useCounts(vault) : new Map<string, number>());
/** A login picked here: +1 in this browser's own count, synced. */
async function used(id: string) {
  if (!vault) return;
  const mine = await local.get("usageId", "");
  const now = recordUse(vault, mine, [id]);
  if (now !== mine) await local.set({ usageId: now });
  await save();
}

// ------------------------------------------------------------------ cards and addresses
type FormRow = Item & { data: CardItem | AddressItem };
const formItems = (kind: "card" | "address") => (vault?.list(kind) ?? []) as FormRow[];
/** Cards only on an encrypted page (or this computer's own); addresses wherever Vault fills. */
const formUrl = (kind: "card" | "address", url: string) => fillableUrl(url) && (kind === "address" || /^(https:|http:\/\/(localhost|127\.0\.0\.1)([:/]|$))/.test(url));
/** Where a card or address may go: the frame that asks, and the page around it, are both allowed. A sandboxed frame has no
 *  site of its own ("null"), whatever its address says. */
const formFrom = (kind: "card" | "address", s: chrome.runtime.MessageSender) => s.origin !== "null" && formUrl(kind, s.url ?? "") && (!s.frameId || formUrl(kind, s.tab?.url ?? ""));
const formTitle = (d: CardItem | AddressItem) => (d.type === "card" ? maskCard(d) : fullName(d) || d.name);
const formSub = (d: CardItem | AddressItem) => (d.type === "card" ? [d.name, expiryOf(d) && `expires ${expiryOf(d)}`] : [d.name, addressLine(d)]).filter(Boolean).join(" · ");
async function formHits(kind: "card" | "address", s: chrome.runtime.MessageSender) {
  if (!formFrom(kind, s) || !(await settings()).forms) return { hits: [] };
  if (!vault) return { locked: true, hits: [] };
  const n = uses(), late = (d: CardItem | AddressItem) => d.type === "card" && cardExpired(d);
  return { hits: formItems(kind).sort((a, b) => Number(late(a.data)) - Number(late(b.data)) || Number(!!b.data.favorite) - Number(!!a.data.favorite) || (n.get(b.id) ?? 0) - (n.get(a.id) ?? 0))
    .map((i) => ({ id: i.id, title: formTitle(i.data), sub: formSub(i.data), ...(late(i.data) ? { expired: true } : {}) })) };
}
/** Picked on a page: the whole card or address, for that frame, and for the frames beside it from the same site (Stripe
 *  draws the number, the date and the code each in a frame of its own). */
async function formPick(id: string, s: chrome.runtime.MessageSender) {
  const it = vault?.get(id), tab = s.tab?.id;
  if (!it || (it.data.type !== "card" && it.data.type !== "address") || !formFrom(it.data.type, s)) return { error: "not for this page" };
  // The documents as they are now, not the frames: one that went to another page since it asked gets nothing. (Not waiting for frames that never finish loading.)
  const docs = s.frameId && tab !== undefined ? await chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, injectImmediately: true, func: () => self.origin }).catch(() => []) : [];
  const origin = s.origin ?? new URL(s.url!).origin;
  void used(id);
  const { notes: _notes, ...item } = it.data, data = item.type === "card" ? { card: item } : { address: item };
  for (const d of docs) if (d.frameId !== 0 && d.documentId !== s.documentId && d.result === origin) void chrome.tabs.sendMessage(tab!, { t: "formFill", ...data }, { documentId: d.documentId }).catch(() => {});
  return data;
}
/** A frame can be too low to hold a list (Stripe's card box is 40 px, Proton's username 60): the page around it shows it. */
async function listAround(s: chrome.runtime.MessageSender, list: FrameList | null, sel?: number) {
  if (s.tab?.id === undefined || !s.frameId) return {};
  const site = siteKey(s.url ?? "") === siteKey(s.tab.url ?? "") ? "" : new URL(s.url ?? "about:blank").hostname;   // named when it is somebody else's
  await chrome.tabs.sendMessage(s.tab.id, { t: "listAt", doc: s.documentId, site, list, ...(sel === undefined ? {} : { sel }) }, { frameId: 0 }).catch(() => {});
  return {};
}
/** Picked there: the document that asked does it, with its own rights. One that went to another page since is gone. */
async function listPicked(s: chrome.runtime.MessageSender, m: { doc: string; no: number; i: number }) {
  if (s.tab?.id === undefined || s.frameId !== 0) return { error: "frame" };
  await chrome.tabs.sendMessage(s.tab.id, { t: "listPicked", no: m.no, i: m.i }, { documentId: m.doc }).catch(() => {});
  return {};
}
/** What a sent form means for what is saved: nothing to ask, something new, or a card with a new date. */
function formNews(d: CardItem | AddressItem): { state: "new" | "changed"; row?: FormRow } | null {
  if (d.type === "card") {
    if (!validCard(d.number)) return null;
    const row = formItems("card").find((c) => c.data.type === "card" && digits(c.data.number) === digits(d.number));
    if (!row) return { state: "new" };
    const old = row.data as CardItem;
    return d.month && d.year && (old.month !== d.month || old.year !== d.year) && !cardExpired(d) ? { state: "changed", row } : null;
  }
  return formItems("address").some((a) => a.data.type === "address" && sameAddress(a.data, d)) ? null : { state: "new" };
}
type PendingForm = { id: string; url: string; data: CardItem | AddressItem; at: number; dismissed?: boolean };
const formKeyOf = (tabId: number) => `form:${tabId}`;
/** Something new was sent: asked about, or already was. The site is the shop's, not its payment frame's ("Never here" on one shop isn't every shop with Stripe). */
async function formSent(tabId: number, s: chrome.runtime.MessageSender, data: CardItem | AddressItem | undefined): Promise<boolean> {
  if (!vault || !data || tabId < 0 || !formFrom(data.type, s) || !(await settings()).forms || !(await settings()).offerSave || !formNews(data)) return false;
  const url = (s.frameId ? s.tab?.url : s.url) ?? "";
  if ((await local.get<string[]>("never", [])).includes(siteOfUrl(url))) return false;
  const old = await mem.get<PendingForm>(formKeyOf(tabId));
  if (old && Date.now() - old.at < PENDING_TTL && (data.type === "card" ? old.data.type === "card" && old.data.number === data.number && (old.dismissed || JSON.stringify(old.data) === JSON.stringify(data)) : old.data.type === "address" && sameAddress(old.data, data))) return true;   // sent again on the way out of the page
  await mem.set({ [formKeyOf(tabId)]: { id: crypto.randomUUID(), url, data, at: Date.now() } satisfies PendingForm });   // memory only, like the vault's key
  setTimeout(async () => { const o = await pendingForm(tabId); if (o) await chrome.tabs.sendMessage(tabId, { t: "offerSave", ...o }, { frameId: 0 }).catch(() => {}); }, 1200);
  return true;
}
/** What to ask in this tab, on whatever page the shop went on to. */
async function pendingForm(tabId: number) {
  const p = await mem.get<PendingForm>(formKeyOf(tabId));
  if (!p) return null;
  if (Date.now() - p.at >= PENDING_TTL) { await mem.del(formKeyOf(tabId)); return null; }
  if (p.dismissed || !vault) return null;   // locked: it can still be saved after unlocking
  const news = formNews(p.data);
  if (!news) { await mem.del(formKeyOf(tabId)); return null; }
  return { id: p.id, site: siteOfUrl(p.url), username: formTitle(p.data), sub: p.data.type === "card" ? "The security code isn't saved" : addressLine(p.data), form: p.data.type, state: news.state, until: p.at + PENDING_TTL };
}
async function decideForm(tabId: number, id: string, decision: "save" | "never" | "dismiss") {
  const p = await mem.get<PendingForm>(formKeyOf(tabId));
  if (!p || p.id !== id || p.dismissed || Date.now() - p.at >= PENDING_TTL) return null;
  if (decision === "save" && !vault) return { locked: true };
  if (decision === "dismiss") { await mem.set({ [formKeyOf(tabId)]: { ...p, dismissed: true } }); return { ok: true }; }   // not asked again on the next page
  await mem.del(formKeyOf(tabId));
  if (decision === "never") await local.set({ never: [...new Set([...(await local.get<string[]>("never", [])), siteOfUrl(p.url)])] });
  if (decision !== "save") return { ok: true };
  const news = formNews(p.data);
  if (news?.row && p.data.type === "card") vault!.update(news.row.id, { ...(news.row.data as CardItem), month: p.data.month, year: p.data.year });
  else if (news) vault!.add(p.data);
  await save();
  return { saved: "ok" };
}
/** Typed cards and addresses nobody answered for are forgotten, also in a tab that stays on its page. */
async function dropOldForms() {
  const old = Object.entries(await chrome.storage.session.get(null)).filter(([k, p]) => k.startsWith("form:") && Date.now() - (p as PendingForm).at >= PENDING_TTL).map(([k]) => k);
  if (old.length) await mem.del(old);
}
/** From the popup's editor. */
async function saveForm(id: string | undefined, item: CardItem | AddressItem) {
  if (item.type === "card") {
    if (!validCard(item.number)) return { error: "That card number isn't right: check the digits." };
    item = { ...item, number: digits(item.number), cvc: digits(item.cvc ?? "") || undefined, month: item.month, year: item.year };   // a cleared date is left out of the message: clear it here
  } else if (!item.line1.trim() && !item.first.trim() && !item.last.trim()) return { error: "Give it a name or a street." };
  const old = id ? vault!.get(id) : undefined;
  if (id && old?.data.type !== item.type) return { error: "It's gone from the vault." };
  const kept = old ? vault!.update(old.id, { ...old.data, ...item } as typeof item) : vault!.add(item);
  await save();
  return { ok: true, id: kept.id };
}

async function matches(url: string) {
  if (!fillableUrl(url)) return { logins: [], codes: [], passkeys: [] };
  const s = await settings();
  return {
    logins: s.suggest ? loginsFor(url, logins(), uses()).map((l) => ({ id: l.id, name: l.data.name, username: l.data.username, email: l.data.email ?? "", site: loginSite(l.data) })) : [],
    codes: s.suggestCodes ? await Promise.all(codesFor(url, codes(), logins(), uses()).map(codeHit)) : [],
    passkeys: s.passkeys ? passkeys().filter(passkeyOn(hostOf(url))).map((p) => ({ id: p.id, rpId: p.data.rpId, username: p.data.username, displayName: p.data.displayName ?? "" })) : [],
  };
}

// ------------------------------------------------------------------ codes and links from new mail (Letterbox)
// Asked for only while a page waits for one (a code field, or "check your email"), at most every few seconds.
let mailList: { at: number; list: MailCode[] } | null = null;
let mailAsk: Promise<MailCode[]> | null = null;
async function recentMail(): Promise<MailCode[]> {
  if (!vault || !session) return [];
  if (mailList && Date.now() - mailList.at < 3000) return mailList.list;
  const s = session;
  mailAsk ??= fetchMailCodes(s).then((list) => { mailList = { at: Date.now(), list }; return list; }).finally(() => { mailAsk = null; });
  return mailAsk;
}
async function mailUse(url: string, tab: chrome.tabs.Tab | undefined, key: string, what: "code" | "link") {
  const m = (await recentMail()).find((x) => x.key === key);
  if (!m || !session) return { error: "gone" };
  const pairs = await local.get<Pairs>("mailPairs", {});
  if (what === "link") {
    if (!m.link || !ownMail(url, m) || !m.link.startsWith("https://")) return { error: "not for this site" };
    await chrome.tabs.create({ url: m.link, ...(tab?.id !== undefined ? { openerTabId: tab.id, index: tab.index + 1, windowId: tab.windowId } : {}) });
  } else if (!m.code) return { error: "no code" };
  else if (!matchedFor(url, m, pairs)) await local.set({ mailPairs: learn(pairs, url, m) });
  void markMailUsed(session, key);
  if (mailList) mailList.list = mailList.list.filter((x) => x.key !== key);
  return what === "code" ? { code: m.code } : { ok: true };
}

async function summaries(q: string, siteUrl: string | null): Promise<Summary[]> {
  const needle = q.trim().toLowerCase();
  const hit = (s: string) => !needle || s.toLowerCase().includes(needle);
  const counts = uses();
  const ls = siteUrl ? loginsFor(siteUrl, logins(), counts) : logins();
  const cs = (siteUrl ? codesFor(siteUrl, codes(), logins(), counts) : codes()).filter((c) => !c.data.inLogin);
  const ps = siteUrl ? passkeys().filter(passkeyOn(hostOf(siteUrl))) : passkeys();
  const out: Summary[] = [];
  for (const l of ls) if (hit(`${l.data.name} ${l.data.email ?? ""} ${l.data.username} ${l.data.urls.join(" ")}`)) {
    const c = l.data.otp ? await fresh(l.data.otp) : undefined;
    out.push({ id: l.id, kind: "login", title: l.data.name, sub: l.data.email || l.data.username, site: loginSite(l.data), favorite: l.data.favorite,
      ...(c ? { code: c.code, remaining: c.remaining, period: l.data.otp!.period } : {}) });
  }
  for (const c of cs) if (hit(`${codeName(c)} ${c.data.otp.account}`)) {
    const r = await fresh(c.data.otp);
    out.push({ id: c.id, kind: "totp", title: codeName(c), sub: c.data.otp.account, site: siteOf({ issuer: c.data.otp.issuer, name: c.data.label }), favorite: c.data.favorite, code: r.code, remaining: r.remaining, period: c.data.otp.period });
  }
  for (const p of ps) if (hit(`${p.data.rpName ?? ""} ${p.data.rpId} ${p.data.username}`))
    out.push({ id: p.id, kind: "passkey", title: p.data.rpName || p.data.rpId, sub: p.data.username, site: siteKey(p.data.rpId), favorite: p.data.favorite });
  if (!siteUrl) for (const kind of ["card", "address"] as const) for (const i of formItems(kind)) if (hit(`${formTitle(i.data)} ${formSub(i.data)} ${i.data.type === "card" ? i.data.holder : ""}`))
    out.push({ id: i.id, kind, title: i.data.name || formTitle(i.data), sub: i.data.type === "card" ? [i.data.name && i.data.name !== maskCard(i.data) ? maskCard(i.data) : i.data.holder, expiryOf(i.data)].filter(Boolean).join(" · ") : `${fullName(i.data)} · ${addressLine(i.data)}`, site: "", favorite: i.data.favorite });
  // This site: the most picked first. All items: by name, the most picked first among the same name.
  const n = (x: Summary) => counts.get(x.id) ?? 0;
  return out.sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || (siteUrl ? n(b) - n(a) : 0) || a.title.localeCompare(b.title) || n(b) - n(a));
}

async function detail(id: string): Promise<Detail | { error: string }> {
  const it = vault?.get(id);
  if (!it) return { error: "not found" };
  if (it.data.type === "login") {
    const l = it as LoginRow, c = linkedCode(l);
    return { kind: "login", id, name: l.data.name, username: l.data.username, email: l.data.email ?? "", password: l.data.password, urls: l.data.urls, notes: l.data.notes ?? "", site: loginSite(l.data), favorite: l.data.favorite, autoSignIn: !!l.data.autoSignIn, ...(c ? { code: await codeHit(c) } : {}) };
  }
  if (it.data.type === "totp") {
    const c = it as TotpRow, o = c.data.otp;
    return { kind: "totp", id, issuer: codeName(c), account: o.account, site: siteOf({ issuer: o.issuer }), code: await codeHit(c), favorite: c.data.favorite,
      name: c.data.label ?? "", service: o.issuer, digits: o.digits, period: o.period, algorithm: o.algorithm, notes: c.data.notes ?? "" };
  }
  if (it.data.type === "passkey") { const p = it.data; return { kind: "passkey", id, rpId: p.rpId, rpName: p.rpName || p.rpId, username: p.username, displayName: p.displayName ?? "", created: p.created, site: siteKey(p.rpId) }; }
  if (it.data.type === "card") return { kind: "card", id, item: it.data, favorite: it.data.favorite };
  if (it.data.type === "address") return { kind: "address", id, item: it.data, favorite: it.data.favorite };
  return { error: "not shown here" };
}

/** A setup key ("GHBE AHFH …") or an otpauth:// link, as an OTP entry for this login. */
function otpFrom(text: string, issuer: string, account: string): OtpEntry {
  const t = text.trim();
  if (/^otpauth/i.test(t)) { const r = importText(t); if (!r.entries[0]) throw new Error(r.skipped[0] ?? "that link has no 2FA code"); return r.entries[0]; }
  const clean = t.toUpperCase().replace(/[\s=-]/g, "");
  if (/[^A-Z2-7]/.test(clean)) throw new Error("setup keys only use the letters A-Z and the digits 2-7");
  if (base32Decode(clean).length < 10) throw new Error("that setup key is too short");
  return normalizeEntry({ issuer, account, secret: clean });
}

async function saveLogin(input: LoginInput) {
  const data: LoginItem = { type: "login", name: input.name.trim() || hostOf(input.urls[0] ?? "") || "Login", urls: input.urls.filter(Boolean), username: input.username.trim(), ...(input.email.trim() ? { email: input.email.trim() } : {}), password: input.password, notes: input.notes, ...(input.autoSignIn ? { autoSignIn: true } : {}) };
  const old = input.id ? vault!.get(input.id) : undefined;
  if (input.id && old?.data.type !== "login") return { error: "not found" };
  let otp = old?.data.type === "login" ? old.data.otp : undefined;
  if (input.removeOtp) otp = undefined;
  if (input.otpKey?.trim()) { try { otp = otpFrom(input.otpKey, data.name, data.email || data.username); } catch (e) { return { error: `One-time code: ${(e as Error).message}` }; } }
  if (otp) data.otp = otp;
  if (old?.data.type === "login") {
    const { otp: _o, totpId: _t, email: _e, autoSignIn: _a, ...rest } = old.data;
    vault!.update(old.id, { ...rest, ...data });
  } else vault!.add(data);
  await save();
  return { ok: true };
}

// ------------------------------------------------------------------ saving what was typed
const siteOfUrl = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };
const pending = pendingStore(mem);
const SIGNIN_WINDOW = 2 * 60_000;
// Captures, prompt reads and answers can arrive together from multiple frames/tabs.
// Serialize their read/modify/write steps so a double Save cannot add two rows.
let saving = Promise.resolve();
function saveInOrder<T>(run: () => Promise<T>): Promise<T> {
  const next = saving.then(run);
  saving = next.then(() => {}, () => {});
  return next;
}

async function submitted(tabId: number, url: string, username: string, password: string) {
  if (!vault || !password || !fillableUrl(url)) return;
  // Every sign-in attempt is remembered, so a login page that comes back (wrong password, redirect loop) never signs in again by itself.
  await mem.set({ [`signin:${tabId}`]: { site: siteKey(url), at: Date.now() } });
  if (!(await settings()).offerSave) return;
  if ((await local.get<string[]>("never", [])).includes(siteOfUrl(url))) return;
  username = username.trim();
  if (!username) {
    const lu = await mem.get<{ username: string; site: string; at: number }>(`user:${tabId}`);
    if (lu && lu.site === siteKey(url) && Date.now() - lu.at < 10 * 60_000) username = lu.username;
  }
  const c = classify(loginsFor(url, logins()), username, password);
  if (!c) { await pending.clear(tabId); return; }
  const p: PendingSave = { id: crypto.randomUUID(), tabId, url, origin: new URL(url).origin, username, password, state: c.state, name: c.login?.data.name, loginId: c.login?.id, at: Date.now() };
  const kept = await pending.put(p);
  if (kept.dismissed) return;
  setTimeout(() => void offer(tabId), 1200);   // a sign-in that doesn't reload; otherwise the next page asks
}
async function offer(tabId: number) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const p = tab?.url ? await saveInOrder(() => currentPending(tabId, tab.url!)) : undefined;
  if (!p) return;
  try { await chrome.tabs.sendMessage(tabId, { t: "offerSave", ...offerOf(p) }, { frameId: 0 }); } catch { /* the page is loading: it asks itself */ }
}
/** The tab's pending sign-in, checked again against the vault as it is now (saved in another tab meanwhile = nothing to ask). */
async function currentPending(tabId: number, url: string) {
  const p = await pending.peek(tabId, url);
  if (!p || !vault) return undefined;
  const c = classify(loginsFor(p.url, logins()), p.username, p.password);
  if (!c) { await pending.clear(tabId); return undefined; }
  return { ...p, state: c.state, name: c.login?.data.name, loginId: c.login?.id };
}
const offerOf = (p: PendingSave) => ({ id: p.id, site: siteOfUrl(p.url), username: p.username, state: p.state, name: p.name, until: p.at + PENDING_TTL });

async function decide(tabId: number, id: string, decision: "save" | "never" | "dismiss") {
  const p = await pending.byId(tabId, id);
  if (!p) return { error: "expired" };
  if (decision === "dismiss") { await pending.dismiss(tabId, id); return { ok: true }; }
  if (decision === "never") { await pending.clear(tabId); await local.set({ never: [...new Set([...(await local.get<string[]>("never", [])), siteOfUrl(p.url)])] }); return { ok: true }; }
  if (!vault) return { locked: true };   // stays pending: unlock, and the prompt is still there
  // Another tab or a sync may have saved this login since the prompt appeared.
  const c = classify(loginsFor(p.url, logins()), p.username, p.password);
  if (!c) { await pending.clear(tabId); return { saved: "unchanged" }; }
  const existing = c.login ? vault.get(c.login.id) : undefined;
  if (existing?.data.type === "login") vault.update(existing.id, { ...existing.data, password: p.password });
  else {
    const host = hostOf(p.url);
    const base = siteKey(host).split(".")[0] ?? host;
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.username);
    vault.add({ type: "login", name: base.charAt(0).toUpperCase() + base.slice(1), urls: [`https://${host}`], username: isEmail ? "" : p.username, ...(isEmail ? { email: p.username } : {}), password: p.password, notes: "" });
  }
  await save();
  await pending.clear(tabId);
  return { saved: existing ? "updated" : "added" };
}

/** The one login that signs in by itself on this page, if any: asked, exactly one, and no sign-in tried here a moment ago. */
async function autoLoginFor(tabId: number, url: string) {
  if (!vault || !fillableUrl(url)) return { id: null };
  const tried = await mem.get<{ site: string; at: number }>(`signin:${tabId}`);
  if (tried && tried.site === siteKey(url) && Date.now() - tried.at < SIGNIN_WINDOW) return { id: null };
  const auto = loginsFor(url, logins(), uses()).filter((l) => l.data.autoSignIn && l.data.password);
  return { id: auto.length === 1 ? auto[0]!.id : null };
}

// ------------------------------------------------------------------ passkeys
const originOf = (s: chrome.runtime.MessageSender) => s.origin ?? (s.url ? new URL(s.url).origin : "");
const toCreate = (o: PkCreate) => ({
  rp: o.rp, user: { id: fromB64url(o.user.id), name: o.user.name, displayName: o.user.displayName }, challenge: fromB64url(o.challenge),
  pubKeyCredParams: o.pubKeyCredParams, excludeCredentials: (o.excludeCredentials ?? []).map((c) => ({ id: fromB64url(c.id) })),
});
const toGet = (o: PkGet) => ({ rpId: o.rpId, challenge: fromB64url(o.challenge), allowCredentials: (o.allowCredentials ?? []).map((c) => ({ id: fromB64url(c.id) })) });
const allPasskeys = () => passkeys().map((p) => p.data);

/** Should Vault answer this WebAuthn call (and with which passkeys; none is an answer too), or leave it to the browser? */
async function pkCheck(kind: "create" | "get", options: PkCreate | PkGet, s: chrome.runtime.MessageSender) {
  if (s.frameId !== 0 || !(await settings()).passkeys) return { use: false };
  if (!vault) return { use: true, locked: true };
  try {
    if (kind === "get") {
      const list = passkeysFor(toGet(options as PkGet), originOf(s), allPasskeys());
      return { use: true, rpId: rpIdFor(originOf(s), (options as PkGet).rpId), passkeys: list.map((d) => passkeys().find((p) => p.data === d)!).map((p) => ({ id: p.id, rpId: p.data.rpId, username: p.data.username, displayName: p.data.displayName ?? "" })) };
    }
    const o = options as PkCreate;
    return { use: true, rpId: rpIdFor(originOf(s), o.rp.id), username: o.user.name };
  } catch (e) { return { use: false, error: String((e as Error).message) }; }
}

/** The PRF extension's answer for one passkey: `enabled` when it could, the results when the site gave a salt. */
async function prfOf(p: PasskeyItem, rpId: string, ask?: Prf) {
  if (!ask) return {};
  const at = ask.evalByCredential?.[p.credentialId] ?? ask.eval;
  const first = at && await prf(p, rpId, fromB64url(at.first)), second = at?.second ? await prf(p, rpId, fromB64url(at.second)) : null;
  return { prf: { enabled: p.rpId === rpId, ...(first ? { results: { first: b64url(first), ...(second ? { second: b64url(second) } : {}) } } : {}) } };
}

async function pkCreate(options: PkCreate, s: chrome.runtime.MessageSender) {
  if (!vault) return { error: "locked" };
  try {
    const r = await createPasskey(toCreate(options), originOf(s), allPasskeys());
    vault.add(r.item);
    await save();
    return {
      id: b64url(r.credentialId), clientDataJSON: b64url(r.clientDataJSON), attestationObject: b64url(r.attestationObject),
      authenticatorData: b64url(r.authenticatorData), publicKey: b64url(r.publicKey), publicKeyAlgorithm: r.publicKeyAlgorithm,
      ...await prfOf(r.item, r.item.rpId, options.prf),
    };
  } catch (e) { return { error: (e as Error).message, name: (e as DOMException).name }; }
}

async function pkGet(options: PkGet, id: string, s: chrome.runtime.MessageSender) {
  const p = vault?.get(id);
  if (!vault || p?.data.type !== "passkey") return { error: "locked" };
  try {
    const a = await passkeySignIn(toGet(options), originOf(s), p.data);
    return { id: b64url(a.credentialId), clientDataJSON: b64url(a.clientDataJSON), authenticatorData: b64url(a.authenticatorData), signature: b64url(a.signature), userHandle: b64url(a.userHandle), ...await prfOf(p.data, rpIdFor(originOf(s), options.rpId), options.prf) };
  } catch (e) { return { error: (e as Error).message, name: (e as DOMException).name }; }
}

// ------------------------------------------------------------------ messages
/** The popup (or any of the extension's own pages); a content script reports the web page's address instead. */
const fromPopup = (s: chrome.runtime.MessageSender) => s.id === chrome.runtime.id && !!s.url?.startsWith(chrome.runtime.getURL(""));
async function activeTab(s?: chrome.runtime.MessageSender) {
  // A manager tab keeps the web page it was opened from as its site/fill target.
  const source = s?.url && fromPopup(s) ? new URL(s.url).searchParams.get("source") : null;
  if (source && /^\d+$/.test(source)) return chrome.tabs.get(Number(source)).catch(() => undefined);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); return tab;
}

async function handle(m: Msg, s: chrome.runtime.MessageSender): Promise<unknown> {
  await restored;
  const tabId = s.tab?.id ?? -1;
  const url = s.url ?? "";
  if (vault) void touch();
  if (m.t === "state" && fromPopup(s)) await followApp(true);
  else if (!["fromApp", "signIn", "lock", "signOut"].includes(m.t)) void followApp();
  switch (m.t) {
    case "settings": return settings();
    case "match": return vault ? matches(url) : { locked: true };
    case "fill": {
      const l = vault && fillableUrl(url) ? loginsFor(url, logins()).find((x) => x.id === m.id) : undefined;
      if (!l) return { error: "not for this site" };
      const c = linkedCode(l);
      void used(l.id);
      return { username: l.data.username, email: l.data.email ?? "", password: l.data.password, ...(c ? { code: (await fresh(c.data.otp)).code } : {}) };
    }
    case "code": {
      const c = vault && fillableUrl(url) ? codesFor(url, codes(), logins()).find((x) => x.id === m.id) : undefined;
      return c ? { code: (await fresh(c.data.otp)).code } : { error: "not for this site" };
    }
    case "mailCodes": {
      if (!vault || !fillableUrl(url) || !(await settings()).mailCodes) return { codes: [] };
      return { codes: mailFor(url, await recentMail(), await local.get<Pairs>("mailPairs", {})) };
    }
    case "mailUse": return vault && fillableUrl(url) ? mailUse(url, s.tab, m.key, m.what) : { error: "locked" };
    case "submitted": return saveInOrder(() => submitted(tabId, url, m.username, m.password));
    case "lastUser": return saveInOrder(() => mem.set({ [`user:${tabId}`]: { username: m.username.trim(), site: siteKey(url), at: Date.now() } }));
    case "pending": { const p = s.frameId === 0 && url ? await saveInOrder(() => currentPending(tabId, url)) : undefined; return p ? offerOf(p) : s.frameId === 0 ? pendingForm(tabId) : null; }
    case "save": return saveInOrder(async () => (await decideForm(tabId, m.id, m.decision)) ?? decide(tabId, m.id, m.decision));
    case "forms": return formHits(m.kind, s);
    case "formPick": return formPick(m.id, s);
    case "around": return listAround(s, m.list, m.sel);
    case "listPick": return listPicked(s, m);
    case "formSent": return saveInOrder(async () => { if (!(await formSent(tabId, s, m.card))) await formSent(tabId, s, m.address); });
    case "autoLogin": return s.frameId === 0 ? autoLoginFor(tabId, url) : { id: null };
    case "openPopup": try { await chrome.action.openPopup(); return { ok: true }; } catch { return { ok: false }; }
    case "pkCheck": return pkCheck(m.kind, m.options, s);
    case "pkCreate": return s.frameId === 0 ? pkCreate(m.options, s) : { error: "frame" };
    case "pkGet": return s.frameId === 0 ? pkGet(m.options, m.id, s) : { error: "frame" };
  }
  if (!fromPopup(s)) return { error: "not allowed" };
  switch (m.t) {
    case "state": {
      if (vault && session && Date.now() - ((await mem.get<number>("pulled")) ?? 0) > 30_000) { await mem.set({ pulled: Date.now() }); void sync(); }
      const email = vault?.email ?? (await local.get("email", ""));
      const file = await local.get<VaultFile | null>("file", null);
      return { state: vault ? "open" : email ? "locked" : "signedOut", email, local: file?.email === LOCAL, master: !!file?.master, synced, settings: await settings(), app: appStatus } satisfies State;
    }
    case "fromApp": return bridgeTask(async () => {
      await mem.del("handLocked");   // Opening the popup is intent to unlock; page requests never clear this.
      return adopt(await readApp());
    });
    case "signIn": return bridgeTask(async () => { try { await signIn(m.email, m.password, m.master); await chrome.storage.local.remove("viaApp"); return { ok: true }; } catch (e) { return { error: (e as Error).message, needMaster: e instanceof NeedMaster }; } });
    case "createLocal": return bridgeTask(async () => { try { return { ok: true, recovery: await createLocal(m.password) }; } catch (e) { return { error: (e as Error).message }; } });
    case "unlockLocal": return bridgeTask(async () => { try { await unlockLocal((f) => tryOpen(f, m.password)); return { ok: true }; } catch (e) { return { error: (e as Error).message }; } });
    case "recoverLocal": return bridgeTask(async () => { try {
      if (m.next.length < 10) throw new Error("The master password needs at least 10 characters.");
      await unlockLocal((f) => { const v = Vault.unlockWithRecovery(f, m.code); v.changeMaster(m.next); return v; });
      return { ok: true };
    } catch (e) { return { error: (e as Error).message }; } });
    case "setMaster": {   // set in the app (it needs every device ready); here it can only be changed
      if (!vault) return { locked: true };
      if (!vault.hasMaster) return { error: "Set a master password in the Vault app." };
      if (m.next.length < 10) return { error: "The master password needs at least 10 characters." };
      if (!vault.opensWith(m.current)) return { error: "The current master password is wrong." };
      const v = vault, before = v.toFile(), key = v.keyBytes();
      v.changeMaster(m.next);
      await save();
      // It counts only once the server has it too (a vault that is only here has none to tell).
      for (let i = 0; i < 3 && !v.isLocal && session && v.lockUnsent; i++) await sync();
      if (v.isLocal || !v.lockUnsent) return { ok: true };
      if (vault === v) { vault = Vault.withKey(before, key); await save(); }
      return { error: "Couldn't reach marobotic.dev, so nothing was changed. Try again when you're online." };
    }
    case "lock": return bridgeTask(async () => { await mem.set({ handLocked: true }); await lock(); return { ok: true }; });
    case "signOut": return bridgeTask(async () => { await mem.set({ handLocked: true }); await lock(); await chrome.storage.local.remove(["file", "email"]); return { ok: true }; });
    case "sync": await sync(); return { synced };
    case "list": {
      if (!vault) return { locked: true };
      const tab = m.site ? await activeTab(s) : undefined;
      return { items: await summaries(m.q, m.site ? (tab?.url && fillableUrl(tab.url) ? tab.url : "about:blank") : null), site: tab?.url && /^https?:/.test(tab.url) ? siteOfUrl(tab.url) : "" };
    }
    case "item": return vault ? detail(m.id) : { locked: true };
    case "saveLogin": return vault ? saveLogin(m.login) : { locked: true };
    case "saveForm": return vault ? saveForm(m.id, m.item) : { locked: true };
    case "saveCode": {
      if (!vault) return { locked: true };
      const { id, ...edit } = m.code;
      try { editCode(vault, id, edit); } catch (e) { return { error: (e as Error).message }; }
      await save();
      return { ok: true };
    }
    case "delete": if (!vault) return { locked: true }; if (vault.get(m.id)) { vault.remove(m.id); await save(); } return { ok: true };
    case "pin": {
      if (!vault) return { locked: true };
      const it = vault?.get(m.id);
      if (it && it.data.type !== "note") { vault!.update(it.id, { ...it.data, favorite: !(it.data as { favorite?: boolean }).favorite } as typeof it.data); await save(); }
      return { ok: true };
    }
    case "fillTab": {
      const tab = await activeTab(s);
      const l = tab?.url && vault ? loginsFor(tab.url, logins()).find((x) => x.id === m.id) : undefined;
      if (!tab?.id || !l) return { error: "This login isn't for the page that's open." };
      const c = linkedCode(l);
      void used(l.id);
      await chrome.tabs.sendMessage(tab.id, { t: "doFill", username: l.data.username, email: l.data.email ?? "", password: l.data.password, code: c ? (await fresh(c.data.otp)).code : "" }, { frameId: 0 });
      return { ok: true };
    }
    case "setSettings": {
      await local.set({ settings: { ...(await settings()), ...m.settings } });
      if ("takeover" in m.settings) await applyTakeover();
      if ("stayUnlocked" in m.settings) m.settings.stayUnlocked ? await remember() : await forget();
      return settings();
    }
    case "never": return { sites: await local.get<string[]>("never", []) };
    case "unnever": await local.set({ never: (await local.get<string[]>("never", [])).filter((x) => x !== m.site) }); return { ok: true };
    case "generate": return { password: generatePassword({ length: 20 }) };
  }
  return { error: "unknown" };
}

chrome.runtime.onMessage.addListener((m: Msg, s, reply) => {
  handle(m, s).then(reply, (e) => reply({ error: String((e as Error)?.message ?? e) }));
  return true;
});
chrome.tabs.onRemoved.addListener((id) => void mem.del([`form:${id}`, `pending:${id}`, `user:${id}`, `signin:${id}`]));
chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== "fill-login") return;
  const tab = await activeTab();
  if (tab?.id) chrome.tabs.sendMessage(tab.id, { t: "fillBest" }).catch(() => {});
});
