// Vault's window: sign in with the marobotic account, and the 2FA codes. Everything secret is opened
// here, on the device; the copy on this PC and the one on the server are both sealed.
import { init, KDF_V1, toBase64, fromBase64 } from "@marobotic/crypto";
import { totp, normalizeEntry, base32Decode, type OtpEntry, type Algorithm } from "@marobotic/otp";
import { importText, importPasswordCsv, type ImportResult } from "@marobotic/importers";
import { LOCAL, OtherKey, Vault, type VaultFile, type Item, type TotpItem, type LoginItem, type PasskeyItem, type CardItem, type AddressItem } from "../src/vault.ts";
import { addressLine, brandOf, cardExpired, countries, countryName, digits, expiryOf, fullName, groupCard, maskCard, readExpiry, validCard } from "../src/forms.ts";
import { mergeOfflineCopy } from "../src/reconnect.ts";
import { ffxivEntries, sendWhenAsked } from "../src/xivlauncher.ts";
import { ago, fetchMailCodes, markMailUsed, type MailCode } from "../src/mailcodes.ts";
import { generatePassword, hostOf, matchTotp } from "../src/passwords.ts";
import { siteOf } from "../src/icons.ts";
import { MULTI, SAME_SIGN_IN, loginsFor, namedSite, siteKey } from "../src/domains.ts";
import { appDomains, appId, knownAppsForSite, loginApps, siteForApp } from "../src/apps.ts";
import { allCodes, mergeCodesIntoLogins } from "../src/merge.ts";
import { importLogins as importLoginsInto } from "../src/importLogins.ts";
import { byUse, recordUse, useCounts } from "../src/usage.ts";
import { editCode } from "../src/codes.ts";
import { entryIcon, openMenu, closeMenu, type MenuSection } from "./widgets.ts";
import jsQRModule from "jsqr";
// jsqr is CommonJS with a default export: bundlers and TypeScript disagree on which object that is.
const jsQR = ((jsQRModule as unknown as { default?: unknown }).default ?? jsQRModule) as unknown as typeof import("jsqr").default;
import * as platform from "./platform.ts";
import { appShell } from "../../../packages/ui/app-shell.ts";
import * as account from "./account.ts";
import * as captcha from "./captcha.ts";

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
if (platform.inApp) appShell(".kit");
const app = $("#app");
/** "this phone", "this PC" or (web Vault) "this browser", for messages about the copy kept here. */
const here = platform.isWeb ? "this browser" : platform.isMobile ? "this phone" : "this PC";
const LOCK_CHOICES = platform.isAndroid ? [0] : [0, 5, 15, 30, 60, 240, 1440];   // Android stays open until restart; 0 = never

let vault: Vault | null = null;
let file: VaultFile | null = null;      // the sealed copy on this PC (null before the first sign-in here)
let session: string | null = null;      // the account session; null = offline, changes stay on this PC
let rev = 0;                            // the server version this vault is based on
let syncing: Promise<void> | null = null;
let reconnecting = false;
let connectionOffline = false;
let query = "";
let lastActive = Date.now();
// Web Vault locks after 15 minutes unless changed (a browser tab is easily left open); the apps never by default.
const lockSaved = localStorage.getItem("vault.lockAfterMin");
let lockAfterMin = platform.isAndroid ? 0 : lockSaved === null && platform.isWeb ? 15 : Number(lockSaved) || 0;
let autoXlId = localStorage.getItem("vault.autoXlId") || "";                 // the one FFXIV account auto-sent
let xlRun: AbortController | null = null;
let filter: "totp" | "login" | "wallet" = "totp";
let pendingLink: string | null = null;                                         // an otpauth:// link waiting for the vault to open
let linksOn = localStorage.getItem("vault.links") !== "off";                  // Windows: Vault opens otpauth:// links
let fillAppsOn = localStorage.getItem("vault.fillApps") !== "off";            // Windows: fill logins in other apps
/** Browser-only preview (?dev): a sample vault, shown with the desktop app's rows. Never in the app. */
const devPreview = !platform.inApp && !platform.isWeb && location.search.includes("dev");
declare const VAULT_VERSION: string;   // apps/vault/package.json's version, put in by build.mjs
/** The app's version, read once: the installed app's own, else the one Vault was built as (a browser preview). */
const version: Promise<string> = platform.appVersion().catch(() => "").then((v) => v || (typeof VAULT_VERSION === "string" ? VAULT_VERSION : ""));
/** Every version label in `root` (the rail, the phone's status bar, sign-in, Settings): "Vault 0.3.19". */
function showVersion(root: ParentNode) {
  void version.then((v) => root.querySelectorAll<HTMLElement>("[data-ver]").forEach((el) => {
    el.innerHTML = v ? `<span class="vw">Vault </span>${esc(v)}` : "";
    el.hidden = !v;
  }));
}
const copiedUntil = new Map<string, number>();                                // row id -> when "Copied" goes back to the code

function h(html: string): DocumentFragment {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content;
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

let toastTimer = 0;
function toast(text: string) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), 3000);
}

/** Yes or no. The iPhone's web view has no confirm() (it answers "no" without asking), so there it's
 *  Vault's own box. */
function ask(text: string, yes = "OK"): Promise<boolean> {
  if (!platform.isIos) return Promise.resolve(confirm(text));
  return new Promise((done) => {
    const back = h(`
      <div class="backdrop">
        <div class="m-modal modal settings">
          <div class="content">
            <div class="set"><div><span>${esc(text).replace(/\n/g, "<br>")}</span></div></div>
            <div class="set"><div></div><button class="m-btn subtle compact" data-no>Cancel</button><button class="m-btn compact" data-yes>${esc(yes)}</button></div>
          </div>
        </div>
      </div>`).firstElementChild as HTMLElement;
    document.body.append(back);
    const close = (v: boolean) => { back.remove(); done(v); };
    $("[data-yes]", back).onclick = () => close(true);
    $("[data-no]", back).onclick = () => close(false);
    back.onclick = (e) => { if (e.target === back) close(false); };
  });
}

async function save() {
  if (!vault) return;
  forgetMatches();
  file = vault.toFile();
  await platform.saveVault(JSON.stringify(file));
  refreshAutofill();
  void sync();
}

/** The line under the account name. A vault without an account has nothing to sync. */
const syncText = () => (vault?.isLocal ? `Only on ${here}` : session ? "Syncing…" : `Offline - saved on ${here}`);

/** Send this PC's vault to the server; when another device saved first, take its changes in and try again. */
function sync(): Promise<void> {
  if (!session || !vault) return Promise.resolve();
  return (syncing ??= (async () => {
    try {
      for (let i = 0; i < 3 && vault && session; i++) {
        const mine = vault.toFile();
        const r = await account.pushVault(session, rev, mine);
        if ("rev" in r) { rev = r.rev; vault?.sent(mine); setSyncState("synced"); keepBoot(); return; }
        const changed = vault.absorb(r.conflict.file);
        rev = r.conflict.rev;
        file = vault.toFile();
        await platform.saveVault(JSON.stringify(file));
        if (changed) { forgetMatches(); renderList(); }
      }
    } catch (e) {
      if (e instanceof OtherKey) {   // what was changed here is in this device's copy, and joins the vault at the next sign-in
        if (stayOn) await applyStay(false);
        platform.quickUnlock.clear();
        return signInScreen(e.message);
      }
      setSyncState(e instanceof account.SignInError ? "signed out" : "offline");
      if (e instanceof account.SignInError) { session = null; keepBoot(); }
    } finally {
      syncing = null;
    }
  })());
}

function setSyncState(state: "synced" | "offline" | "signed out") {
  connectionOffline = state === "offline";
  const el = document.getElementById("sync");
  if (!el) return;
  el.textContent = state === "synced" ? "Synced" : state === "offline" ? `Offline - saved on ${here}` : `Signed out - saved on ${here}`;
  el.style.setProperty("--state", state === "synced" ? "var(--teal)" : "var(--orange)");
}

// ------------------------------------------------------------------ sign in
// Vault's mark, drawn from a grid like Hourglass's: a gold lock with a red keyhole.
const LOCK = ["..#####..", ".##...##.", ".#.....#.", ".#.....#.", "ooooooooo", "oooxxxooo", "oooxxxooo", "ooooxoooo", "ooooxoooo", "ooooooooo"];
function pixelLock(cell = 7): string {
  const rects = LOCK.flatMap((row, y) => [...row].map((ch, x) => (ch === "." ? "" :
    `<rect x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}" fill="${ch === "x" ? "var(--accent)" : "var(--gold)"}"/>`))).join("");
  return `<svg class="pixel" width="${9 * cell}" height="${10 * cell}" viewBox="0 0 ${9 * cell} ${10 * cell}" aria-hidden="true">${rects}</svg>`;
}

type SignedInWith = { email: string; password: string; master?: string };
let signedInWith: SignedInWith | null = null;   // only to turn on quick unlock this session
// Quick unlock and Stay logged in keep one sealed text: both passwords, when the vault has its own.
const sealedText = (s: SignedInWith) => (s.master === undefined ? s.password : `${s.password}\u001f${s.master}`);
function openSealed(text: string): { password: string; master?: string } {
  const [password = "", master] = text.split("\u001f");
  return master === undefined ? { password } : { password, master };
}
let joining: Vault | null = null;       // the vault that was only here, while its owner signs in to an account for it

/** An offline unlock has no server session. Reauthenticate and merge both copies before uploading. */
async function retryConnection() {
  if (!connectionOffline || !vault || vault.isLocal || reconnecting) return;
  if (session) { await sync(); return; }
  const credentials = signedInWith, local = vault;
  if (!credentials) return;
  reconnecting = true;
  try {
    const nextSession = await account.signIn(credentials.email, credentials.password);
    const remote = await account.fetchVault(nextSession);
    if (vault !== local || signedInWith !== credentials || session) return;
    if (remote) {
      let restored: Vault;
      try { restored = mergeOfflineCopy(local, remote.file, (remote.file.master ? credentials.master : credentials.password) ?? ""); }
      catch {
        setSyncState("signed out");
        return;
      }
      vault = restored;
      rev = remote.rev;
    } else rev = 0;
    session = nextSession;
    await save();
    renderList();
  } catch (e) {
    if (vault === local && signedInWith === credentials && e instanceof account.SignInError) setSyncState("signed out");
  } finally { reconnecting = false; }
}
let stayOn = false;                     // Windows: the sign-in is sealed here, so Vault unlocks by itself at start
let quickUnlocking = false;
const quickLabel = () => (platform.isIos ? "Sign in with Face ID" : "Login using biometrics");
let autoUnlockAttempted = false;
/** Runs `f` once the page is visible and has had a moment to become the active app (iOS). */
function whenInFront(f: () => void) {
  const go = () => setTimeout(() => { if (document.visibilityState === "visible") f(); }, 500);
  if (document.visibilityState === "visible") go();
  else document.addEventListener("visibilitychange", function on() { if (document.visibilityState !== "visible") return; document.removeEventListener("visibilitychange", on); go(); });
}
let autoUnlock: (() => void) | null = null;

/** Signed out (or locked): sign in, create an account, or get a reset link - the same screen as
 *  Hourglass and Jukebox. On a phone with quick unlock on, offer an explicit biometric login button. */
function signInScreen(message = "", mode: "signin" | "create" | "forgot" | "newlocal" = "signin") {
  vault = null;
  session = null;
  signedInWith = null;
  platform.bridge.clear();
  forgetBoot();
  stopAutoXl();
  platform.setAutofill(null);
  platform.setDesktopFill(null);
  const makeLocal = mode === "newlocal";
  const local = mode === "signin" && !joining && file?.email === LOCAL;   // this device's own vault: its password, no account
  const noEmail = local || makeLocal;
  const last = (file?.email !== LOCAL && file?.email) || localStorage.getItem("vault.email") || "";
  const quick = mode === "signin" && platform.quickUnlock.state() === "saved";
  const create = mode === "create" || makeLocal, forgot = mode === "forgot";
  app.replaceChildren(h(`
    <div class="signin">
      ${pixelLock()}
      <div class="title">Vault</div>
      <div class="tag">${noEmail ? `Your passwords, 2FA codes and passkeys, only on ${here}.` : "Your passwords, 2FA codes and passkeys, on every device."}</div>
      <form class="card" novalidate>
        ${forgot ? `<div class="lead">Forgot your password? Enter your email and we'll send you a link to choose a new one.</div>`
          : joining ? `<div class="lead">Sign in, or create an account, to have this vault on your other devices too. It keeps its master password.</div>` : ""}
        ${forgot || noEmail ? "" : `<div class="switch"><button type="button" data-mode="signin" class="${create ? "" : "on"}">Sign in</button><button type="button" data-mode="create" class="${create ? "on" : ""}">Create account</button></div>`}
        ${noEmail ? "" : `<label class="lab" for="em">Email</label>
        <input id="em" class="m-field" type="email" autocomplete="username" inputmode="email" autocapitalize="off" value="${esc(last)}">`}
        ${forgot ? "" : `<label class="lab" for="pw">${noEmail ? "Master password" : "Password"}</label><input id="pw" class="m-field" type="password" autocomplete="${create ? "new-password" : "current-password"}">`}
        ${create ? `<label class="lab" for="pw2">Confirm password</label><input id="pw2" class="m-field" type="password" autocomplete="new-password">` : ""}
        ${!create && !forgot ? `<a href="#" class="forgot" id="toForgot">Forgot password?</a>` : ""}
        ${makeLocal ? `<div class="hint">At least ${MASTER_MIN} characters. It opens the vault on ${here} and is never sent anywhere. If you lose ${here}, the vault is gone with it, unless you add an account later in Settings.</div>`
          : create ? `<div class="hint">At least 8 characters. It is turned into a key on ${here}, and only the key is sent. Your vault is sealed before it leaves.</div>` : ""}
        ${platform.stay.available && !create && !forgot ? `<div class="stay"><span class="m-switch ${stayOn ? "on" : ""}" id="stayIn" role="switch" aria-checked="${stayOn}" tabindex="0"></span><div><b>Stay logged in</b><span>${STAY_NOTE}</span></div></div>` : ""}
        <div class="notice" id="notice"></div>
        <div class="err" id="err">${esc(message)}</div>
        ${quick ? `<button class="m-btn primary" type="button" id="quick">${quickLabel()}</button>` : ""}
        ${stayOn && mode === "signin" ? `<button class="m-btn primary" type="button" id="stayGo">Unlock</button>` : ""}
        ${platform.isWeb ? `<div class="captcha" id="captcha" hidden><div class="cap-row"><span class="cap-status"></span><button type="button" class="m-btn subtle compact cap-retry" hidden>Retry</button></div></div>` : ""}
        <button class="m-btn ${quick ? "" : "primary"}" type="submit">${forgot ? "Send reset link" : makeLocal ? "Create vault" : local ? "Unlock" : create ? "Create account" : "Sign in"}</button>
        ${platform.isWeb ? `<div class="hint recaptcha">Protected by reCAPTCHA: Google's <a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a> and <a href="https://policies.google.com/terms" target="_blank" rel="noopener noreferrer">Terms</a> apply. A browser Vault doesn't know yet also needs a code we email you.</div>` : ""}
      </form>
      ${local ? "" : `<div class="other">${forgot ? "Remembered it? " : create ? "Already have an account? " : "New here? "}<a href="#" id="flip">${forgot || create ? "Sign in" : "Create an account"}</a></div>`}
      ${joining ? `<div class="other"><a href="#" id="unjoin">Back to my vault</a></div>`
        : !file && !makeLocal && !forgot && !platform.isWeb ? `<div class="other"><a href="#" id="toLocal">Use Vault without an account</a></div>` : ""}
      <div class="ver" data-ver hidden></div>
    </div>`));
  showVersion(app);
  captcha.warm($("#captcha"));   // web Vault: Google's frame loads, in view, while the form is filled in
  const form = $<HTMLFormElement>("form", app);
  const err = (t: string) => { $("#err").textContent = t; $("#notice").textContent = ""; };
  app.querySelectorAll<HTMLElement>("[data-mode]").forEach((b) => (b.onclick = () => signInScreen("", b.dataset.mode as "signin" | "create")));
  $("#toForgot")?.addEventListener("click", (e) => {
    e.preventDefault();
    if (local) kitScreen(file!, () => signInScreen()); else signInScreen("", "forgot");
  });
  $("#flip")?.addEventListener("click", (e) => { e.preventDefault(); signInScreen("", forgot || create ? "signin" : "create"); });
  $("#toLocal")?.addEventListener("click", (e) => { e.preventDefault(); signInScreen("", "newlocal"); });
  $("#unjoin")?.addEventListener("click", (e) => { e.preventDefault(); vault = joining; joining = null; homeScreen(); });
  const staySw = $("#stayIn");
  if (staySw) {
    const flip = () => { staySw.classList.toggle("on"); staySw.setAttribute("aria-checked", String(staySw.classList.contains("on"))); };
    staySw.onclick = flip;
    staySw.onkeydown = (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); flip(); } };
  }
  $("#stayGo")?.addEventListener("click", () => void stayUnlock(err));
  if (!platform.isMobile) $<HTMLInputElement>(noEmail || (last && !forgot) ? "#pw" : "#em").focus();

  const quickUnlock = async (automatic = false) => {
    if (quickUnlocking || vault || (automatic && autoUnlockAttempted)) return;
    if (automatic) autoUnlockAttempted = true;
    quickUnlocking = true;
    let r: Awaited<ReturnType<typeof platform.quickUnlock.open>>;
    try { r = await platform.quickUnlock.open(); }
    catch (e) {
      quickUnlocking = false;
      err((e as Error).message);
      return;
    }
    if (!r.email || !r.password) {
      if (r.error === "changed") err("Your phone's fingerprints changed, so quick unlock was turned off. Sign in with your password to turn it on again.");
      else if (r.error && r.error !== "cancelled") err(r.error);
      quickUnlocking = false;
      return;
    }
    const b = $<HTMLButtonElement>("#quick");
    if (b) { b.disabled = true; b.textContent = "Unlocking…"; }
    const sealed = openSealed(r.password);
    try {
      await openAccount(r.email, sealed.password, false, sealed.master);
      if (vault && signedInWith?.master !== sealed.master) await sealAgain(signedInWith?.master);   // the master password was typed just now
    } catch (e) {
      if (e instanceof account.SignInError) { platform.quickUnlock.clear(); signInScreen("Your password changed. Sign in with the new one to turn quick unlock on again."); }
      else { if (b) { b.disabled = false; b.textContent = quickLabel(); } err((e as Error).message); }
    } finally {
      quickUnlocking = false;
    }
  };
  $("#quick")?.addEventListener("click", () => void quickUnlock());
  autoUnlock = (platform.isAndroid || platform.isIos) && quick ? () => void quickUnlock(true) : null;
  if (autoUnlock) {
    // iPhone: only once Vault is really in front (a Face ID check started while it opens is cancelled by iOS)
    if (platform.isIos) whenInFront(() => autoUnlock?.());
    else queueMicrotask(() => autoUnlock?.());
  }

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const email = noEmail ? LOCAL : $<HTMLInputElement>("#em").value.trim().toLowerCase();
    if (!noEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err("Enter a valid email address.");
    const btn = $<HTMLButtonElement>("button[type=submit]", form);
    const label = btn.textContent ?? "";
    if (forgot) {
      btn.disabled = true; btn.textContent = "Sending…";
      try { await account.forgot(email); err(""); $("#notice").textContent = `If ${email} has an account, a reset link is on its way. Open it on any device; it works for one hour. Afterwards your recovery kit opens your vault.`; }
      catch (e) { err((e as Error).message); }
      btn.disabled = false; btn.textContent = label;
      return;
    }
    const pw = $<HTMLInputElement>("#pw").value;
    if (makeLocal && pw.length < MASTER_MIN) return err(`The master password needs at least ${MASTER_MIN} characters.`);
    if (!local && pw.length < 8) return err("The password needs at least 8 characters.");
    if (create && $<HTMLInputElement>("#pw2").value !== pw) return err("The passwords do not match.");
    btn.disabled = true; btn.textContent = makeLocal ? "Creating…" : local ? "Opening…" : create ? "Creating account…" : "Signing in…";
    await new Promise((r) => setTimeout(r, 30)); // let the label paint before Argon2 runs
    try {
      await openAccount(email, pw, create);
      if (staySw) await applyStay(staySw.classList.contains("on"));
    } catch (e) {
      btn.disabled = false; btn.textContent = label;
      err((e as Error).message);
    }
  };
}

const STAY_NOTE = navigator.userAgent.includes("Windows")
  ? "Vault keeps your sign-in sealed by Windows, opens by itself when you sign in to Windows, and starts with it. Anyone who can use this Windows account can open Vault, so leave it off on a shared PC."
  : "Vault keeps your sign-in in your desktop keyring, opens by itself when you log in, and starts with your session. Anyone who can use this Linux account can open Vault, so leave it off on a shared PC.";

/** Turns Stay logged in on (seal the sign-in, start with Windows) or off (delete both) for the session just opened. */
async function applyStay(on: boolean) {
  if (!platform.stay.available) return;
  if (!on) { if (stayOn) { await platform.stay.clear(); stayOn = false; } return; }
  if (!signedInWith) return;
  const r = await platform.stay.save(signedInWith.email, sealedText(signedInWith));
  stayOn = r.ok;
  if (!r.ok) toast(`Couldn't turn on Stay logged in: ${r.error}`);
}

/** Unlocks with the sealed sign-in. False when it isn't there or no longer works (it is then removed). */
async function stayUnlock(err: (t: string) => void): Promise<boolean> {
  const login = await platform.stay.open();
  if (!login) { stayOn = false; await platform.stay.clear(); signInScreen("Stay logged in was turned off. Sign in to turn it on again."); return false; }
  const sealed = openSealed(login.password);
  try {
    await openAccount(login.email, sealed.password, false, sealed.master);
    if (vault && signedInWith?.master !== sealed.master) await sealAgain(signedInWith?.master);
    return true;
  }
  catch (e) {
    if (e instanceof account.SignInError) { await platform.stay.clear(); stayOn = false; signInScreen("Your password changed, so Stay logged in was turned off. Sign in with the new one to turn it on again."); }
    else err((e as Error).message);
    return false;
  }
}

/** On a phone, once: offer to unlock with the fingerprint or screen lock from now on. On an iPhone Face ID
 *  is simply how Vault opens: it is turned on after a password sign-in (no question), unless it was
 *  turned off in Settings. */
const QUICK_OFF = "vault.quickOff";
async function offerQuickUnlock() {
  if (!signedInWith || platform.quickUnlock.state() !== "ready") return;
  if (platform.isIos) {
    if (localStorage.getItem(QUICK_OFF) === "1") return;
    const r = await platform.quickUnlock.save(signedInWith.email, sealedText(signedInWith));
    if (r.ok) toast("Face ID unlock is on: Vault opens with your face from now on");
    return;
  }
  if (localStorage.getItem("vault.quickAsked")) return;
  localStorage.setItem("vault.quickAsked", "1");
  if (!(await ask(`Unlock Vault with ${platform.quickUnlock.label} from now on, instead of typing your password?`))) return;
  const r = await platform.quickUnlock.save(signedInWith.email, sealedText(signedInWith));
  toast(r.ok ? "Quick unlock is on" : r.error === "cancelled" ? "Quick unlock stays off" : `Couldn't turn it on: ${r.error}`);
}

/** This device's own vault: opened, or made. */
async function openLocal(pw: string, create: boolean) {
  if (create) {
    if (file) throw new Error(`There is already a vault on ${here}.`);   // never over another one
    const made = Vault.create(LOCAL, pw, { kdf: KDF_V1, master: true });
    vault = made.vault;
    signedInWith = { email: LOCAL, password: "", master: pw };
    await save();
    return recoveryScreen(made.recoveryCode);
  }
  vault = file && unlockOrNull(file, pw);
  if (!vault) throw new Error("That password doesn't open this vault.");
  signedInWith = { email: LOCAL, password: "", master: pw };
  homeScreen();
}

/** The vault in `f`: with the account password, or the master password it has of its own (asked for when it isn't
 *  known). null when the account password no longer fits, or the person went back. */
async function openFile(f: VaultFile, pw: string, master?: string): Promise<Vault | null> {
  if (!f.master) return unlockOrNull(f, pw);
  const v = (master && unlockOrNull(f, master)) || (await masterScreen(f));
  return v;
}

/** Sign in, then: the server's vault (with this PC's offline changes merged in), this PC's vault
 *  uploaded, or a brand-new vault for an account that has none yet. */
async function openAccount(email: string, pw: string, create = false, master?: string) {
  if (email === LOCAL) return openLocal(master ?? pw, create);
  picShown = null;
  localStorage.setItem("vault.email", email);
  const localFile = file && file.email === email ? file : null;
  signedInWith = { email, password: pw };
  try {
    const got = await account.start(email, pw, create);
    session = "ticket" in got ? await codeScreen(email, got.ticket) : got.session;
  } catch (e) {
    if (e instanceof account.Offline && localFile) {
      vault = await openFile(localFile, pw, master);
      if (!vault) { if (localFile.master) return; throw new Error(`That password doesn't open the copy on ${here}.`); }
      homeScreen();
      setSyncState("offline");
      return;
    }
    throw e instanceof account.Offline ? new Error(`${e.message}, and there is no copy of this vault on ${here} yet.`) : e;
  }
  captcha.drop();   // Google's frame is gone before anything is opened
  const remote = await account.fetchVault(session);
  if (remote) {
    const opened = await openFile(remote.file, pw, master);
    if (!opened) { if (remote.file.master) return; return recoveryUnlockScreen(remote.file, pw); }   // the account password changed since
    vault = opened;
    rev = remote.rev;
    if (localFile) {   // changes made here offline, also from before the vault got its master password
      const used = signedInWith?.master;
      const mine = (used && unlockOrNull(localFile, used)) || unlockOrNull(localFile, pw);
      if (mine) vault.takeFrom(mine);
    }
    if (joining) vault.takeFrom(joining);
  } else if (joining) {
    vault = joining;
    vault.joinAccount(email);
    rev = 0;
  } else if (localFile && (vault = await openFile(localFile, pw, master))) {
    rev = 0;
  } else if (localFile?.master) {
    return;   // went back from the master password
  } else {
    const made = Vault.create(email, pw, { kdf: KDF_V1 });
    vault = made.vault;
    rev = 0;
    await save();
    return recoveryScreen(made.recoveryCode);
  }
  joining = null;
  await save();
  homeScreen();
}

/** The account is signed in, and its vault has a password of its own. Resolves with the open vault, or null after Back. */
function masterScreen(f: VaultFile): Promise<Vault | null> {
  return new Promise((done) => {
    app.replaceChildren(h(`
      <form class="gate" novalidate>
        <div class="brand"><span class="logo"></span> Vault</div>
        <h1>Master password</h1>
        <p>This vault opens with its own master password. It stays on ${here}: marobotic.dev never gets it.</p>
        <input id="mp" class="m-field" type="password" autocomplete="off" aria-label="Master password" placeholder="Master password">
        <div class="err" id="err"></div>
        <button class="m-btn primary" type="submit">Open my vault</button>
        <button class="m-btn subtle" type="button" id="kitOpen">Use my recovery kit</button>
        <button class="m-btn subtle" type="button" id="back">Back</button>
      </form>`));
    const input = $<HTMLInputElement>("#mp");
    if (!platform.isMobile) input.focus();
    $("#back").onclick = () => { session = null; signInScreen(); done(null); };
    $("#kitOpen").onclick = () => kitScreen(f, () => void masterScreen(f).then(done), done);
    $<HTMLFormElement>("form", app).onsubmit = async (ev) => {
      ev.preventDefault();
      const btn = $<HTMLButtonElement>("button[type=submit]");
      btn.disabled = true; btn.textContent = "Opening…";
      await new Promise((r) => setTimeout(r, 30));
      const v = unlockOrNull(f, input.value);
      if (v) { if (signedInWith) signedInWith.master = input.value; return done(v); }
      btn.disabled = false; btn.textContent = "Open my vault";
      $("#err").textContent = "That isn't this vault's master password.";
      input.select();
    };
  });
}

/** The master password is forgotten: the recovery kit opens the vault, and a new master password is chosen. */
function kitScreen(f: VaultFile, back: () => void, done?: (v: Vault) => void) {
  app.replaceChildren(h(`
    <form class="gate" novalidate>
      <div class="brand"><span class="logo"></span> Vault</div>
      <h1>Use your recovery kit</h1>
      <p>Type the 52 letters from your recovery kit (dashes and spaces don't matter) and choose a new master password. Nobody else can open this vault for you.</p>
      <textarea id="code" class="m-field" style="height:90px;padding:10px" aria-label="Recovery kit"></textarea>
      <input id="mp" class="m-field" type="password" autocomplete="new-password" aria-label="New master password" placeholder="New master password">
      <input id="mp2" class="m-field" type="password" autocomplete="new-password" aria-label="New master password again" placeholder="Again">
      <div class="err" id="err"></div>
      <button class="m-btn primary" type="submit">Open my vault</button>
      <button class="m-btn subtle" type="button" id="back">Back</button>
      ${f.email === LOCAL ? `<button class="m-btn subtle" type="button" id="wipe">Delete this vault and start again</button>` : ""}
    </form>`));
  $("#back").onclick = back;
  $("#wipe")?.addEventListener("click", async () => {
    if (!(await ask(`Delete the vault on ${here}? Every password, code and passkey in it is gone for good.`, "Delete"))) return;
    await platform.removeVault();
    if (stayOn) await applyStay(false);
    platform.quickUnlock.clear();
    file = null;
    signInScreen();
  });
  $<HTMLFormElement>("form", app).onsubmit = async (ev) => {
    ev.preventDefault();
    const err = (t: string) => { $("#err").textContent = t; };
    const bad = newMasterProblem($<HTMLInputElement>("#mp").value, $<HTMLInputElement>("#mp2").value);
    if (bad) return err(bad);
    const master = $<HTMLInputElement>("#mp").value;
    let v: Vault;
    try { v = Vault.unlockWithRecovery(f, $<HTMLTextAreaElement>("#code").value); } catch (e) { return err((e as Error).message); }
    v.changeMaster(master);
    signedInWith = { email: signedInWith?.email ?? f.email, password: signedInWith?.password ?? "", master };
    if (done) return done(v);
    vault = v;
    await save();
    homeScreen();
  };
}

const MASTER_MIN = 10;
function newMasterProblem(a: string, b: string): string {
  if (a.length < MASTER_MIN) return `The master password needs at least ${MASTER_MIN} characters.`;
  return a === b ? "" : "The passwords do not match.";
}

/** Settings > Master password: set one, or change it. Setting it gives the vault a new key and a new recovery kit. */
/** The vault's lock (master password, recovery kit) changes only once the server has the change too: a kit written down
 *  for a vault the server never got would open nothing. null when it couldn't be sent; the vault is then as it was. */
async function changeLock(change: () => string): Promise<string | null> {
  const v = vault!, before = v.toFile(), key = v.keyBytes();
  if (!v.isLocal && !session) return null;
  const code = change();
  await save();
  if (v.isLocal) return code;
  for (let i = 0; i < 3 && vault === v && session && v.lockUnsent; i++) await sync();
  if (vault !== v) return null;
  if (!v.lockUnsent) return code;
  vault = Vault.withKey(before, key);
  await save();
  return null;
}
const LOCK_OFFLINE = "Couldn't reach marobotic.dev, so nothing was changed. Try again when you're online.";

function setMasterScreen() {
  const has = vault!.hasMaster;
  app.replaceChildren(h(`
    <form class="gate" novalidate>
      <div class="brand"><span class="logo"></span> Vault</div>
      <h1>${has ? "Change the master password" : "Set a master password"}</h1>
      <p>${has ? `Your other devices ask for the new one the next time they open the vault.`
        : "Your vault opens only with this password from now on. It never leaves your devices, so nobody can reset it for you. You get a new recovery kit, and your other devices ask for this password once. <b>Update Vault on all of them first:</b> an older Vault can't open it."}</p>
      ${has ? `<input id="cur" class="m-field" type="password" autocomplete="off" aria-label="Current master password" placeholder="Current master password">` : ""}
      <input id="mp" class="m-field" type="password" autocomplete="new-password" aria-label="New master password" placeholder="New master password">
      <input id="mp2" class="m-field" type="password" autocomplete="new-password" aria-label="New master password again" placeholder="Again">
      <div class="err" id="err"></div>
      <button class="m-btn primary" type="submit">${has ? "Change it" : "Set it"}</button>
      <button class="m-btn subtle" type="button" id="back">Back</button>
    </form>`));
  if (!platform.isMobile) $<HTMLInputElement>(has ? "#cur" : "#mp").focus();
  $("#back").onclick = () => homeScreen();
  $<HTMLFormElement>("form", app).onsubmit = async (ev) => {
    ev.preventDefault();
    const err = (t: string) => { $("#err").textContent = t; };
    const next = $<HTMLInputElement>("#mp").value;
    const bad = newMasterProblem(next, $<HTMLInputElement>("#mp2").value);
    if (bad) return err(bad);
    if (has && !vault!.opensWith($<HTMLInputElement>("#cur").value)) return err("The current master password is wrong.");
    if (!has && vault!.opensWith(next)) return err("Choose another one: this is your account password.");
    const btn = $<HTMLButtonElement>("button[type=submit]");
    btn.disabled = true;
    const code = await changeLock(() => (has ? (vault!.changeMaster(next), "") : vault!.setMaster(next)));
    if (code === null) { btn.disabled = false; return vault ? err(LOCK_OFFLINE) : undefined; }
    await sealAgain(next);
    if (has) { homeScreen(); toast("Master password changed"); } else recoveryScreen(code, true);
  };
}

/** After the master password changed: what quick unlock and Stay logged in keep has to follow. */
async function sealAgain(master: string | undefined) {
  if (signedInWith) signedInWith = { email: signedInWith.email, password: signedInWith.password, ...(master === undefined ? {} : { master }) };
  if (platform.quickUnlock.state() === "saved") {
    const r = signedInWith && (await platform.quickUnlock.save(signedInWith.email, sealedText(signedInWith)));
    if (!r?.ok) platform.quickUnlock.clear();
  }
  if (stayOn) await applyStay(!!signedInWith);
}

/** The account password opens the vault again. It is checked with the account first: a typo would lock everyone out. */
function dropMasterScreen() {
  app.replaceChildren(h(`
    <form class="gate" novalidate>
      <div class="brand"><span class="logo"></span> Vault</div>
      <h1>Turn off the master password</h1>
      <p>Your marobotic password opens the vault again, on every device.</p>
      <input id="pw" class="m-field" type="password" autocomplete="current-password" aria-label="Marobotic password" placeholder="Marobotic password">
      <div class="err" id="err"></div>
      <button class="m-btn primary" type="submit">Turn it off</button>
      <button class="m-btn subtle" type="button" id="back">Back</button>
    </form>`));
  $("#back").onclick = () => homeScreen();
  $<HTMLFormElement>("form", app).onsubmit = async (ev) => {
    ev.preventDefault();
    const pw = $<HTMLInputElement>("#pw").value, btn = $<HTMLButtonElement>("button[type=submit]");
    btn.disabled = true;
    try { await account.start(vault!.email, pw); } catch (e) { btn.disabled = false; $("#err").textContent = (e as Error).message; return; }
    if ((await changeLock(() => (vault!.setPassword(pw), ""))) === null) { btn.disabled = false; if (vault) $("#err").textContent = LOCK_OFFLINE; return; }
    signedInWith = { email: vault!.email, password: pw };
    await sealAgain(undefined);
    homeScreen();
    toast("Your marobotic password opens the vault again");
  };
}

// Android: the open vault stays sealed on the phone until it restarts (platform.bootSession), so Android
// ending Vault in the background never signs it out. Lock now, signing out and a restart do.
let keptBoot = "";
function keepBoot() {
  if (!platform.bootSession.available || !vault) return;
  const open = { email: vault.email, key: toBase64(vault.keyBytes()), session, rev };
  const text = JSON.stringify(open);
  if (text === keptBoot) return;
  keptBoot = text;
  platform.bootSession.save(open);
}
function forgetBoot() {
  if (!platform.bootSession.available) return;
  keptBoot = "";
  platform.bootSession.clear();
}
/** At start: the vault Android ended in the background opens again, from this phone's copy. */
function bootUnlock(): boolean {
  const open = platform.bootSession.open();
  if (!open || !file || file.email !== open.email) return false;
  try { vault = Vault.withKey(file, fromBase64(open.key)); } catch { forgetBoot(); return false; }
  session = open.session; rev = open.rev;
  if (open.email !== LOCAL) localStorage.setItem("vault.email", open.email);
  homeScreen();
  if (!session && !vault.isLocal) setSyncState("offline");
  return true;
}

/** Web Vault on a browser it doesn't know yet: the 6-digit code mailed to the account. Resolves with
 *  the session; going back (or a code that expired) returns to the sign-in screen. */
function codeScreen(email: string, ticket: string): Promise<string> {
  captcha.drop();
  return new Promise((done, fail) => {
    app.replaceChildren(h(`
      <form class="gate code-gate" novalidate>
        <div class="brand"><span class="logo"></span> Vault</div>
        <h1>Check your email</h1>
        <p>This browser is new to Vault. We sent a 6-digit code to <b>${esc(email)}</b>; it works for 10 minutes. If you didn't just sign in, change your password: someone knows it.</p>
        <input id="code" class="m-field" inputmode="numeric" autocomplete="one-time-code" maxlength="7" pattern="[0-9 ]*" placeholder="123456" aria-label="Code from the email">
        <label class="check"><input type="checkbox" id="remember" ${platform.webRemembered() ? "checked" : ""}> Remember this browser for 90 days (keeps a sealed copy of the vault here; leave it off on a shared computer)</label>
        <div class="err" id="err"></div>
        <button class="m-btn primary" type="submit">Open my vault</button>
        <button class="m-btn subtle" type="button" id="back">Back</button>
      </form>`));
    const input = $<HTMLInputElement>("#code");
    input.focus();
    const back = (message = "") => { signInScreen(message); fail(new Error(message)); };
    $("#back").onclick = () => back();
    $<HTMLFormElement>("form", app).onsubmit = async (ev) => {
      ev.preventDefault();
      const code = input.value.replace(/\D/g, "");
      if (code.length !== 6) { $("#err").textContent = "The code has 6 digits."; return; }
      const btn = $<HTMLButtonElement>("button[type=submit]");
      btn.disabled = true; btn.textContent = "Checking…";
      const remember = $<HTMLInputElement>("#remember").checked;
      try {
        const s = await account.confirmCode(ticket, code, remember);
        platform.setWebRemembered(remember);
        btn.textContent = "Opening…";
        done(s);
      } catch (e) {
        if ((e as { expired?: boolean }).expired) return back((e as Error).message);
        btn.disabled = false; btn.textContent = "Open my vault";
        $("#err").textContent = (e as Error).message;
        input.select();
      }
    };
  });
}

function unlockOrNull(f: VaultFile, pw: string): Vault | null {
  try { return Vault.unlock(f, pw); } catch { return null; }
}

function recoveryScreen(code: string, replaced = false) {
  app.replaceChildren(h(`
    <div class="gate">
      <div class="brand"><span class="logo"></span> Vault</div>
      <h1>Your recovery kit</h1>
      <p>${replaced ? "This replaces your old recovery kit, which no longer opens your vault." : "Your vault is ready."} Write this down or print it and keep it somewhere safe: it is the <b>only</b> way back into your vault if ${vault?.hasMaster ? "you forget your master password" : "your account password is ever reset"}. It is shown once; nobody, including the server, can show it again.</p>
      <div class="kit">${esc(code)}</div>
      <button class="m-btn" id="copy"> Copy</button>
      <label class="check"><input type="checkbox" id="ok"> I have written it down</label>
      <button class="m-btn primary" id="go" disabled>Open my vault</button>
    </div>`));
  $("#copy").onclick = async () => { await navigator.clipboard.writeText(code); toast("Recovery kit copied - paste it somewhere safe, then clear it"); };
  $<HTMLInputElement>("#ok").onchange = (e) => ($<HTMLButtonElement>("#go").disabled = !(e.target as HTMLInputElement).checked);
  $("#go").onclick = () => homeScreen();
}

/** The account password changed since the vault was sealed: the recovery kit opens it, then it is
 *  sealed again for the password just used. */
function recoveryUnlockScreen(sealed: VaultFile, newPassword: string) {
  app.replaceChildren(h(`
    <form class="gate">
      <div class="brand"><span class="logo"></span> Vault</div>
      <h1>Your password changed</h1>
      <p>You signed in, but your vault is still sealed with your old password. Type the 52 letters from your recovery kit (dashes and spaces don't matter) and the vault opens with your current password from now on.</p>
      <textarea id="code" class="m-field" style="height:90px;padding:10px" required></textarea>
      <div class="err" id="err"></div>
      <button class="m-btn primary" type="submit">Open my vault</button>
      <button class="m-btn subtle" type="button" id="back">Back</button>
    </form>`));
  $("#back").onclick = () => signInScreen();
  $<HTMLFormElement>("form", app).onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      vault = Vault.unlockWithRecovery(sealed, $<HTMLTextAreaElement>("#code").value);
      vault.setPassword(newPassword);
      if (joining) { vault.takeFrom(joining); joining = null; }
      await save();
      homeScreen();
      toast("Opened with the recovery kit; the vault now opens with your current password");
    } catch (e) {
      $("#err").textContent = (e as Error).message;
    }
  };
}

// ------------------------------------------------------------------ the vault: logins and 2FA codes
type TotpRow = Item & { data: TotpItem };
type LoginRow = Item & { data: LoginItem };
type PasskeyRow = Item & { data: PasskeyItem };
type CardRow = Item & { data: CardItem };
type AddressRow = Item & { data: AddressItem };
const passkeys = () => (vault?.list("passkey") ?? []) as PasskeyRow[];
const cards = () => (vault?.list("card") ?? []) as CardRow[];
const addresses = () => (vault?.list("address") ?? []) as AddressRow[];

/** Every one-time code: 2FA entries, and each login's own code (as a row with the login's id). */
const otps = () => (vault ? allCodes(vault) : []) as TotpRow[];
const standaloneCodes = () => (vault?.list("totp") ?? []) as TotpRow[];
const logins = () => (vault?.list("login") ?? []) as LoginRow[];
const groupCode = (c: string) => (c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c.length === 8 ? `${c.slice(0, 4)} ${c.slice(4)}` : c);
const nameOf = (i: TotpRow) => i.data.label || i.data.otp.issuer || i.data.otp.account || "Untitled";

// Worked out from the items and kept until they change (save() or a sync calls forgetMatches()): with
// hundreds of logins and codes, matching them on every tick and every keystroke made Vault crawl.
let matched = new WeakMap<LoginItem, OtpEntry | null>();   // a login without a code of its own -> the code that matches it
let owners: Map<string, LoginRow> | null = null;           // a separate 2FA code's id -> the login it belongs to
const rowCache = new Map<string, { key: string; row: HTMLElement }>();
let matchedFor: Vault | null = null;
function forgetMatches() {
  matched = new WeakMap();
  owners = null;
  rowCache.clear();
  matchedFor = vault;
}
const fresh = () => { if (matchedFor !== vault) forgetMatches(); };

/** A login's one-time code: its own, else (older vaults) the code it is linked to or that matches it. */
function codeFor(login: LoginItem): OtpEntry | undefined {
  if (login.otp) return login.otp;
  if (login.totpId) { const it = vault?.get(login.totpId); if (it?.data.type === "totp") return it.data.otp; }
  fresh();
  if (!matched.has(login)) matched.set(login, matchTotp(login, standaloneCodes().map((i) => i.data))?.otp ?? null);
  return matched.get(login) ?? undefined;
}

/** The login a separate 2FA code belongs to: the one linked to it, else the first whose site matches it. */
function ownerOf(code: TotpRow): LoginRow | undefined {
  fresh();
  if (!owners) {
    owners = new Map();
    const ls = logins();
    for (const l of ls) if (l.data.totpId && !owners.has(l.data.totpId)) owners.set(l.data.totpId, l);
    const loose = ls.filter((l) => !l.data.totpId);
    for (const c of standaloneCodes()) {
      if (owners.has(c.id)) continue;
      const l = loose.find((x) => matchTotp(x.data, [c.data]));
      if (l) owners.set(c.id, l);
    }
  }
  return owners.get(code.id);
}

// A code only changes once a period, so each is worked out once per step rather than on every tick.
const codeMemo = new Map<string, { step: number; code: Promise<string> }>();
async function codeAt(otp: OtpEntry, now: number): Promise<{ code: string; remaining: number }> {
  const step = Math.floor(now / 1000 / otp.period);
  const k = `${otp.secret}|${otp.algorithm}|${otp.digits}|${otp.period}`;
  let m = codeMemo.get(k);
  if (!m || m.step !== step) { m = { step, code: totp(otp, now).then((r) => r.code) }; codeMemo.set(k, m); }
  return { code: await m.code, remaining: otp.period - (Math.floor(now / 1000) % otp.period) };
}

/** Logins picked on this device (copied here, or filled by Android autofill): +1 each, synced, so the
 *  most picked comes first everywhere (src/usage.ts). Never shown. */
async function used(ids: string[]) {
  if (!vault || !ids.length) return;
  const mine = localStorage.getItem("vault.usageId") ?? "";
  const now = recordUse(vault, mine, ids);
  if (now === mine && !ids.some((id) => vault!.get(id))) return;
  localStorage.setItem("vault.usageId", now);
  await save();
}

async function copy(text: string, said: string, clearAfter = 0): Promise<boolean> {
  if (clearAfter && platform.inApp && platform.isIos) {
    try { await platform.copyFor(text, clearAfter); } catch { toast("Couldn't copy, try again"); return false; }
    toast(said);
    return true;
  }
  try { await navigator.clipboard.writeText(text); } catch { toast("Couldn't copy - the clipboard is busy, try again"); return false; }
  toast(said);
  if (clearAfter) setTimeout(async () => { try { if (platform.isLinuxApp) await platform.clearClipboard(text); else if ((await navigator.clipboard.readText()) === text)await navigator.clipboard.writeText(""); } catch { /* clipboard not readable: leave it */ } }, clearAfter);
  return true;
}

const myEmail = () => (vault?.isLocal ? "" : (file?.email !== LOCAL && file?.email) || vault?.email || localStorage.getItem("vault.email") || "");
let picShown: Promise<string | null> | null = null;   // the account picture, looked up once per change
/** The account's picture in `node`, or its initial until (or unless) there is one; true when there is. */
function showMe(node: HTMLElement): Promise<boolean> {
  const email = myEmail();
  node.textContent = (email[0] || "V").toUpperCase();
  picShown ??= account.pictureOf(email);
  return picShown.then((url) => {
    if (!url) return false;
    const img = new Image();
    img.alt = "";
    img.src = url;
    node.replaceChildren(img);
    return true;
  });
}

/** The settings gear: Hourglass's Material outlined vector, the same in every app. */
const GEAR = `<svg class="ecosystem-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19.43 12.98 c0.04 -0.32 0.07 -0.64 0.07 -0.98 c0 -0.34 -0.03 -0.66 -0.07 -0.98 l2.11 -1.65 c0.19 -0.15 0.24 -0.42 0.12 -0.64 l-2.0 -3.46 c-0.09 -0.16 -0.26 -0.25 -0.44 -0.25 c-0.06 0 -0.12 0.01 -0.17 0.03 l-2.49 1 c-0.52 -0.4 -1.08 -0.73 -1.69 -0.98 l-0.38 -2.65 C14.46 2.18 14.25 2 14.0 2 h-4.0 c-0.25 0 -0.46 0.18 -0.49 0.42 l-0.38 2.65 c-0.61 0.25 -1.17 0.59 -1.69 0.98 l-2.49 -1.0 c-0.06 -0.02 -0.12 -0.03 -0.18 -0.03 c-0.17 0 -0.34 0.09 -0.43 0.25 l-2.0 3.46 c-0.13 0.22 -0.07 0.49 0.12 0.64 l2.11 1.65 c-0.04 0.32 -0.07 0.65 -0.07 0.98 c0 0.33 0.03 0.66 0.07 0.98 l-2.11 1.65 c-0.19 0.15 -0.24 0.42 -0.12 0.64 l2 3.46 c0.09 0.16 0.26 0.25 0.44 0.25 c0.06 0 0.12 -0.01 0.17 -0.03 l2.49 -1.0 c0.52 0.4 1.08 0.73 1.69 0.98 l0.38 2.65 c0.03 0.24 0.24 0.42 0.49 0.42 h4.0 c0.25 0 0.46 -0.18 0.49 -0.42 l0.38 -2.65 c0.61 -0.25 1.17 -0.59 1.69 -0.98 l2.49 1 c0.06 0.02 0.12 0.03 0.18 0.03 c0.17 0 0.34 -0.09 0.43 -0.25 l2 -3.46 c0.12 -0.22 0.07 -0.49 -0.12 -0.64 l-2.11 -1.65 z M17.45 11.27 c0.04 0.31 0.05 0.52 0.05 0.73 c0 0.21 -0.02 0.43 -0.05 0.73 l-0.14 1.13 l0.89 0.7 l1.08 0.84 l-0.7 1.21 l-1.27 -0.51 l-1.04 -0.42 l-0.9 0.68 c-0.43 0.32 -0.84 0.56 -1.25 0.73 l-1.06 0.43 l-0.16 1.13 l-0.2 1.35 h-1.4 l-0.19 -1.35 l-0.16 -1.13 l-1.06 -0.43 c-0.43 -0.18 -0.83 -0.41 -1.23 -0.71 l-0.91 -0.7 l-1.06 0.43 l-1.27 0.51 l-0.7 -1.21 l1.08 -0.84 l0.89 -0.7 l-0.14 -1.13 c-0.03 -0.31 -0.05 -0.54 -0.05 -0.74 s0.02 -0.43 0.05 -0.73 l0.14 -1.13 l-0.89 -0.7 l-1.08 -0.84 l0.7 -1.21 l1.27 0.51 l1.04 0.42 l0.9 -0.68 c0.43 -0.32 0.84 -0.56 1.25 -0.73 l1.06 -0.43 l0.16 -1.13 l0.2 -1.35 h1.39 l0.19 1.35 l0.16 1.13 l1.06 0.43 c0.43 0.18 0.83 0.41 1.23 0.71 l0.91 0.7 l1.06 -0.43 l1.27 -0.51 l0.7 1.21 l-1.07 0.85 l-0.89 0.7 l0.14 1.13 z M12.0 8.0 c-2.21 0 -4.0 1.79 -4.0 4.0 s1.79 4.0 4.0 4.0 s4.0 -1.79 4.0 -4.0 s-1.79 -4.0 -4.0 -4.0 z M12.0 14.0 c-1.1 0 -2.0 -0.9 -2.0 -2.0 s0.9 -2.0 2 -2.0 s2 0.9 2 2 s-0.9 2 -2.0 2 z"/></svg>`;

function homeScreen() {
  if (vault && !vault.isLocal) platform.bridge.set(vault.email, toBase64(vault.keyBytes()), session);
  keepBoot();
  const codes = filter === "totp", wallet = filter === "wallet";
  app.replaceChildren(h(`
    <div class="library">
      <aside class="rail" aria-label="Vault">
        <div class="brand">${pixelLock(3)}<span class="lbl">Vault</span></div>
        <nav class="nav" id="filter" aria-label="Library"></nav>
        <button class="m-nav rail-set" id="settings" type="button" title="Settings" aria-label="Settings">${GEAR}<span class="lbl">Settings</span></button>
        <div class="rail-me">
          <button class="me" id="me" type="button" title="Account" aria-label="Account"></button>
          <b class="who" title="${esc(myEmail())}">${esc(myEmail() || "This vault")}</b>
          <div class="status"><div class="m-sync sync-line" id="sync" style="--state: var(--faint)">${syncText()}</div><span class="ver" data-ver hidden></span></div>
        </div>
      </aside>
      <main class="pane">
        <header class="pane-head">
          <h1>${codes ? "2FA codes" : wallet ? "Wallet" : "Passwords"}</h1><span class="count" id="libraryCount"></span>
          <label class="find"><span class="ic" aria-hidden="true">&#xf002;</span><input class="m-field" id="q" type="search" aria-label="Search" placeholder="Search ${codes ? "codes" : wallet ? "wallet" : "logins"}" value="${esc(query)}" autocomplete="off" spellcheck="false"></label>
          <button class="m-btn" id="import" type="button" ${wallet ? "hidden" : ""} title="Import from another app or a .csv">&#xf019;<span class="lbl"> Import</span></button>
          <button class="m-btn primary" id="add" type="button" title="${codes ? "Add a 2FA code: scan its QR code or type its setup key" : wallet ? "New card or address" : "New login"}">&#xf067;<span class="lbl"> ${codes ? "Add code" : wallet ? "New" : "New login"}</span></button>
        </header>
        <div id="list"></div>
      </main>
    </div>`));
  showVersion(app);
  $("#add").onclick = (e) => {
    if (filter === "totp") return addCodeModal();
    if (filter === "login") return loginEditor(null);
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openMenu(r.left, r.bottom + 4, [{ items: [{ label: "New card", icon: "&#xf09d;", onClick: () => cardEditor(null) }, { label: "New address", icon: "&#xf015;", onClick: () => addressEditor(null) }] }]);
  };
  $("#settings").onclick = () => settingsModal();
  $("#me").onclick = () => settingsModal();
  void showMe($("#me"));
  $("#import").onclick = () => importModal();
  const seg = $("#filter");
  for (const [v, label, icon] of [["totp", "2FA codes", "&#xf023;"], ["login", "Passwords", "&#xf084;"], ["wallet", "Wallet", "&#xf09d;"]] as const) {
    const b = document.createElement("button");
    b.type = "button";
    b.title = label;
    b.innerHTML = `<span class="ni" aria-hidden="true">${icon}</span><span class="nl">${label}</span><span class="nc" data-n="${v}"></span>`;
    if (filter === v) b.setAttribute("aria-current", "page");
    b.className = filter === v ? "m-nav current on" : "m-nav";
    b.onclick = () => { if (filter !== v) { filter = v; homeScreen(); } };
    seg.append(b);
  }
  let typed = 0;
  $<HTMLInputElement>("#q").oninput = (e) => {
    query = (e.target as HTMLInputElement).value;
    if (!typed) typed = requestAnimationFrame(() => { typed = 0; renderList(); });
  };
  renderList();
  wakeMail();
  if (autoXlId) startAutoXl();
  if (session) void sync();
  // homeScreen() runs again for every 2FA codes / Passwords switch; the once-per-unlock work does not.
  if (openedFor !== vault) { openedFor = vault; void unlocked(); }
}
/** The vault unlocked() last ran for. */
let openedFor: Vault | null = null;

/** Each time the vault opens: Android autofill gets its list, and a link Vault was opened with is offered. */
async function unlocked() {
  await mergeCodes();
  refreshAutofill();
  // One window at a time: the setup guide opened over the quick unlock question and hid it.
  void offerQuickUnlock().catch(() => {}).finally(offerSetup);
  const link = pendingLink ?? (await platform.takeLaunchLink());
  pendingLink = null;
  if (link) offerLink(link);
}

/** One entry per account: codes that belong to a login move into it (and sync everywhere). */
async function mergeCodes() {
  if (!vault) return;
  const moved = mergeCodesIntoLogins(vault);
  if (!moved.size) return;
  if (moved.has(autoXlId)) { autoXlId = moved.get(autoXlId)!; localStorage.setItem("vault.autoXlId", autoXlId); }
  await save();
  renderList();
  toast(`${moved.size} 2FA code${moved.size === 1 ? "" : "s"} joined ${moved.size === 1 ? "its login" : "their logins"}: one entry each now`);
}

// ------------------------------------------------------------------ Android: setting up autofill
// Everything Vault needs from the phone is asked here, by the person, never changed behind their back:
// Vault as the autofill service, no battery pause, its own list for apps like Discord, and browsers that
// keep their own autofill until told to use the phone's.
type SetupStep = { id: string; title: string; text: string; how?: string[]; done: boolean; button: string; act: () => void };

function setupSteps(): SetupStep[] {
  if (!platform.hasAutofill) return [];
  let st = "unsupported", who = "";
  try { st = platform.autofillState(); who = platform.autofillProvider(); } catch { /* shown as not done */ }
  if (st === "unsupported") return [];
  if (platform.isIos) return [{ id: "service", title: "Vault fills your passwords", done: st === "on", button: st === "on" ? "" : "Turn on AutoFill", act: () => platform.openAutofillSettings(),
    text: st === "on" ? "Vault offers your logins in apps and Safari. Every fill asks for Face ID first." : "Vault offers your logins in apps and Safari, and every fill asks for Face ID first.",
    how: st === "on" ? ["To keep only Vault: Settings > General > AutoFill & Passwords, turn off Passwords."]
      : ["Tap Turn on AutoFill and allow Vault when iOS asks.", "Then in Settings > General > AutoFill & Passwords, turn off Passwords (iCloud Keychain), so only Vault offers your logins."] }];
  const steps: SetupStep[] = [
    { id: "service", title: "Vault fills your passwords", done: st === "on" && who === "Vault", button: "Choose Vault", act: () => platform.openAutofillSettings(),
      text: `${who && who !== "Vault" ? `${who} fills passwords now. ` : ""}Pick Vault under Passwords, passkeys & autofill (as the preferred service too, for passkeys).` },
    { id: "ready", title: "Keep Vault ready", done: platform.keptReady(), button: "Allow", act: () => platform.keepReady(),
      text: "Android pauses Vault in the background, and suggestions then come late or not at all. Allow it to run without battery restrictions." },
    { id: "overlay", title: "Fill in apps like Discord", done: platform.overlayOn(), button: "Turn on", act: () => platform.openOverlaySettings(),
      text: "Some apps hide Android's list as soon as the keyboard opens. Vault then shows its own list under the field. In the next screen, turn on \"Vault autofill in apps like Discord\". If Android says the setting is restricted: open Vault's App info, tap \u22ee, Allow restricted settings, and try again." },
  ];
  for (const b of platform.browsers()) {
    const can = b.pkg !== "com.sec.android.app.sbrowser";   // Samsung Internet fills only with its own passwords and partners
    steps.push({ id: `browser:${b.pkg}`, title: can ? `${b.name} uses Vault` : b.name, done: can && localStorage.getItem(`vault.setup.${b.pkg}`) === "done",
      button: can ? `Open ${b.name}` : "", act: () => { localStorage.setItem(`vault.setup.${b.pkg}`, "done"); platform.openApp(b.pkg); }, text: b.how });
  }
  return steps;
}

/** After unlocking on a phone: the setup guide, while something is missing (until "Don't ask again"). */
function offerSetup() {
  // The browser extension guide opens by itself once, ever (Settings, Browser extension, Set up opens it again).
  const offered = () => ["vault.extensionDismissed", "vault.extensionDone", "vault.extensionOffered"].some((k) => localStorage.getItem(k) === "1");
  if (platform.isDesktopApp && !offered() && !document.querySelector(".extensionSetup")) {
    void platform.extensionBrowsers().then((bs) => {
      if (!bs.length || bs.some((b) => b.installed) || offered() || document.querySelector(".extensionSetup")) return;
      localStorage.setItem("vault.extensionOffered", "1");
      void extensionSetup();
    });
  }
  if (localStorage.getItem("vault.setupDismissed") === "1" || document.querySelector(".setup")) return;
  void platform.refreshAutofillState().then(() => {
    if (!document.querySelector(".setup") && setupSteps().some((s) => !s.done && !s.id.startsWith("browser:"))) setupModal();
  });
}

async function extensionSetup() {
  const browsers = await platform.extensionBrowsers();
  if (!platform.isDesktopApp || !browsers.length) return;
  let pick = browsers.find((b) => b.installed)?.id || browsers[0]!.id;
  const back = h(`<div class="backdrop extensionSetup"><div class="m-modal modal settings setup"><header>Add Vault to your browser <button class="m-btn subtle compact" data-close>&#xf00d;</button></header><div class="content"><div class="set"><div><b>Browser</b></div><select class="m-field" id="extBrowser">${browsers.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join("")}</select></div><div id="extSteps"></div><div class="set"><div><span>You can come back to this in Settings.</span></div><button class="m-btn subtle compact" id="extNever">Don't ask again</button><button class="m-btn compact" data-close>Done</button></div></div></div></div>`).firstElementChild as HTMLElement;
  document.body.append(back);
  const paint = () => {
    pick = $<HTMLSelectElement>("#extBrowser", back).value || pick;
    const b = browsers.find((x) => x.id === pick)!;
    const done = b.installed || localStorage.getItem(`vault.extension.${pick}`) === "done";
    $("#extSteps", back).innerHTML = done ? `<div class="set"><div><b>&#xf00c; Added to ${esc(b.name)}</b><span>Vault is ready in this browser.</span></div></div>` : `
      <div class="set"><div><span>The extension fills your logins and 2FA codes on websites. It came with Vault, so there is nothing to download: ${esc(b.name)} only needs to be shown where it is, once.</span></div></div>
      <div class="set"><div><b>1. Open the extensions page</b><span>Vault opens ${esc(b.name)}'s extensions page for you.</span></div><button class="m-btn compact" id="extOpen">Open</button></div>
      <div class="set"><div><b>2. Turn on Developer mode</b><span>It's a switch on that page: ${b.id === "edge" ? "on the left, under the list of sections" : "in the top-right corner"}.</span></div></div>
      <div class="set"><div><b>3. Click "Load unpacked" and choose Vault's extension folder</b><span>Copy the path below and paste it into the folder box ${esc(b.name)} opens, then click Select Folder.</span><span class="selectable" id="extPath">${esc(b.folder)}</span></div><span><button class="m-btn compact" id="extCopy">Copy path</button> <button class="m-btn compact" id="extFolder">Show folder</button></span></div>
      <div class="set"><div><b>4. That's it</b><span>Vault appears in the toolbar's puzzle-piece menu; pin it to keep it in sight. It signs in by itself while this app is unlocked.</span></div><button class="m-btn compact" id="extDone">I've added it</button></div>`;
    $("#extOpen", back)?.addEventListener("click", () => { void platform.openExtensions(pick); });
    $("#extCopy", back)?.addEventListener("click", () => { void navigator.clipboard.writeText(b.folder).then(() => toast("Folder path copied")); });
    $("#extFolder", back)?.addEventListener("click", () => { void platform.openExtensionFolder(); });
    $("#extDone", back)?.addEventListener("click", () => { localStorage.setItem(`vault.extension.${pick}`, "done"); localStorage.setItem("vault.extensionDone", "1"); paint(); });
  };
  $<HTMLSelectElement>("#extBrowser", back).value = pick;
  $("#extBrowser", back).addEventListener("change", paint);
  paint();
  const close = () => back.remove();
  back.querySelectorAll<HTMLElement>("[data-close]").forEach((x) => x.onclick = close);
  back.onclick = (e) => { if (e.target === back) close(); };
  $("#extNever", back).onclick = () => { localStorage.setItem("vault.extensionDismissed", "1"); close(); };
}

function setupModal() {
  const ios = platform.isIos;
  // iPhone: one job, one screen (Apple's onboarding guidance; Maro 2026-12-13): the Vault lock, what AutoFill does, how
  // Settings will look, and the buttons at the thumb. Android keeps the step list, since it has several settings.
  const back = h(`
    <div class="backdrop">
      <div class="m-modal modal setup${ios ? " setup-one" : ""}">
        <header>${ios ? "Autofill" : "Set up autofill"} <button class="m-btn subtle compact" type="button" data-close title="Close">&#xf00d;</button></header>
        <div class="content">${ios ? `<div class="sx" id="sx"></div>` : `<ol id="steps" class="setup-steps"></ol>`}</div>
        <footer>${ios
          ? `<button class="m-btn primary" type="button" id="sxGo"></button><button class="m-btn subtle" type="button" id="sxAlt"></button>`
          : `<button class="m-btn primary setup-done" type="button" data-close hidden>Done</button>
          <p class="setup-later">Find this later in Settings, Set up autofill. <button type="button" class="setup-never" id="never">Don't show again</button></p>`}
        </footer>
      </div>
    </div>`).firstElementChild as HTMLElement;
  document.body.append(back);
  const later = () => { localStorage.setItem("vault.setupDismissed", "1"); close(); };
  const paintIos = () => {
    const on = setupSteps()[0]?.done ?? false;
    const row = (name: string, note: string, sw: boolean) =>
      `<div class="sx-row"><div><b>${name}</b><small>${note}</small></div><span class="m-switch${sw ? " on" : ""}" aria-hidden="true"></span></div>`;
    $("#sx", back).innerHTML = `
      ${pixelLock(8)}
      ${on ? `<p class="sx-on"><span aria-hidden="true">&#xf00c;</span> AutoFill is on</p>` : ""}
      <h1>${on ? "Vault fills your passwords" : "Let Vault fill your passwords"}</h1>
      <p class="sx-sub">${on ? "One more step if you want only Vault to offer logins: turn off Passwords in Settings."
        : "Your passwords and passkeys show above the keyboard in apps and Safari. Every fill asks for Face ID first."}</p>
      <div class="sx-rows">
        <p class="sx-cap">${on ? "Settings, General, AutoFill &amp; Passwords" : "How it will look in Settings"}</p>
        <div class="sx-list">${row("Vault", "Passwords, passkeys and codes", true)}${row("Passwords", "Apple's iCloud Keychain", false)}</div>
      </div>`;
    const go = $<HTMLButtonElement>("#sxGo", back), alt = $<HTMLButtonElement>("#sxAlt", back);
    go.textContent = on ? "Done" : "Turn on AutoFill";
    alt.textContent = on ? "Open Settings" : "Not now";
    go.onclick = on ? () => close() : () => platform.openAutofillSettings();
    alt.onclick = on ? () => platform.openAutofillSettings() : later;
  };
  const paintSteps = () => {
    const box = $("#steps", back);
    const steps = setupSteps();
    const next = steps.find((s) => !s.done && s.button);
    box.innerHTML = steps.map((s, i) => `
      <li class="setup-step${s.done ? " done" : ""}">
        <div class="st-head"><span class="st-mark" aria-hidden="true">${s.done ? "&#xf00c;" : i + 1}</span><b>${esc(s.title)}</b>${s.done ? `<span class="m-chip st-state">On</span>` : ""}</div>
        <p>${esc(s.text)}</p>
        ${s.how?.length ? `<ul class="st-how">${s.how.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
        ${s.button ? `<button class="m-btn ${!s.done && s === next ? "primary" : ""} st-act" data-step="${esc(s.id)}">${s.done ? "Change" : esc(s.button)}</button>` : ""}
      </li>`).join("");
    box.querySelectorAll<HTMLElement>("[data-step]").forEach((b) => (b.onclick = () => setupSteps().find((s) => s.id === b.dataset.step)?.act()));
    // everything that can be done is done: one clear way out (the back arrow always closes too)
    $<HTMLButtonElement>(".setup-done", back).hidden = !steps.filter((s) => s.button || s.done).every((s) => s.done);
  };
  const paint = ios ? paintIos : paintSteps;
  paint();
  // Back from Android's settings (or iOS's "Turn on AutoFill" question, which sends no focus): show what changed.
  const onFocus = () => void platform.refreshAutofillState().then(paint);
  onFocus();
  const tick = ios ? setInterval(onFocus, 2000) : 0;
  addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
  const close = () => { clearInterval(tick); removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); back.remove(); };
  back.querySelectorAll<HTMLElement>("[data-close]").forEach((b) => (b.onclick = close));
  back.onclick = (e) => { if (e.target === back) close(); };
  $("#never", back)?.addEventListener("click", later);
}

// ------------------------------------------------------------------ settings
const lockLabel = (m: number) => (!m ? "Never" : m >= 1440 ? "After a day" : m >= 60 ? `After ${m / 60} hour${m === 60 ? "" : "s"}` : `After ${m} min`);

/** Settings: a page of its own over the list (back, Esc or Android's back leave it), not a window. */
function settingsModal() {
  if (document.querySelector(".settings-page")) return;
  const back = h(`
    <div class="settings-page">
      <header class="sp-head">
        <button class="m-btn compact sp-back" type="button" data-close><span aria-hidden="true">←</span> Back</button>
        <b>Settings</b>
      </header>
      <div class="settings sp-body">
        <div class="content">
          <div class="m-section">Account</div>
          <div class="acct group">
            <span class="me xl" id="mePic"></span>
            <div class="acct-txt">
              <b>${esc(vault?.isLocal ? `Only on ${here}` : myEmail())}</b>
              <span>${vault?.isLocal ? `This vault has no account and is sent nowhere. If you lose ${here}, it is gone. Sign in to have it on your other devices too.` : session ? "Your marobotic account. Its picture shows in Vault, Tasks and every other app." : "Offline: changes stay on this device until Vault reaches marobotic.dev."}</span>
              <div class="acct-btns">
                ${vault?.isLocal ? `<button class="m-btn compact" id="join">Sync with an account</button>` : `<button class="m-btn compact" id="picSet">Change picture</button>`}
                <button class="m-btn subtle compact" id="picDel" hidden>Remove</button>
                <button class="m-btn compact" id="lockNow">Lock now</button>
              </div>
            </div>
            <input type="file" id="picFile" accept="image/*" hidden>
          </div>
          <div class="m-section">Security</div>
          <div class="group">
            <div class="set">
              <div><b>Lock automatically</b><span>${platform.isAndroid ? "On Android, Vault stays unlocked until the phone restarts, or until you lock it." : `Sign out of Vault after this long without use.${platform.isDesktopApp ? " Closing the window keeps Vault open in the tray; Quit from the tray icon locks it." : platform.isWeb ? " Closing the tab or reloading the page locks it too." : ""}`}</span></div>
              <select class="m-field" id="lockAfter">${LOCK_CHOICES.map((m) => `<option value="${m}" ${m === lockAfterMin ? "selected" : ""}>${lockLabel(m)}</option>`).join("")}</select>
            </div>
            ${platform.quickUnlock.state() !== "unavailable" ? `
            <div class="set">
              <div><b>Biometric login</b><span>Your password is sealed by the phone and only opens after your fingerprint, face or the phone's PIN.</span></div>
              <span class="m-switch ${platform.quickUnlock.state() === "saved" ? "on" : ""}" id="quickSw" role="switch" tabindex="0"></span>
            </div>` : ""}
            ${platform.stay.available ? `
            <div class="set">
              <div><b>Stay logged in</b><span>${STAY_NOTE} Signing out with Lock now turns it off.</span></div>
              <span class="m-switch ${stayOn ? "on" : ""}" id="staySet" role="switch" tabindex="0"></span>
            </div>` : ""}
            ${platform.isWeb ? `
            <div class="set">
              <div><b>This browser</b><span>${platform.webRemembered() ? "Remembered: it skips the emailed code and keeps a sealed copy of your vault (it opens only with your password). Forget it on a computer that isn't yours." : "Not remembered: the next sign-in here needs a code from your email, and nothing stays here once this tab closes."}</span></div>
              ${platform.webRemembered() ? `<button class="m-btn compact" id="forgetBrowser">Forget</button>` : ""}
            </div>` : ""}
            <div class="set">
              <div><b>Master password</b><span>${vault?.hasMaster ? "On: this vault opens only with its own password, which never leaves your devices." : "Off: your marobotic password opens the vault. With a master password, only that one does, and it never leaves your devices."}</span></div>
              ${vault?.hasMaster && !vault.isLocal ? `<button class="m-btn subtle compact" id="masterOff">Turn off</button>` : ""}
              <button class="m-btn compact" id="masterSet">${vault?.hasMaster ? "Change" : "Set"}</button>
            </div>
            <div class="set">
              <div><b>Recovery kit</b><span>The only way back into your vault if ${vault?.hasMaster ? "you forget the master password" : "your account password is reset"}. Making a new one stops the old one working.</span></div>
              <button class="m-btn compact" id="kit">New kit</button>
            </div>
          </div>
          <div class="m-section" ${platform.isLinuxApp ? "hidden" : ""}>Filling</div>
          <div class="group" ${platform.isLinuxApp ? "hidden" : ""}>
            ${platform.hasAutofill ? `
            <div class="set">
              <div><b>Autofill in apps and browsers</b><span id="afState"></span></div>
              <button class="m-btn compact" id="afSet">Choose Vault</button>
            </div>
            <div class="set">
              <div><b>Set up autofill</b><span>Everything Vault needs from this phone to fill logins and 2FA codes in apps and browsers, step by step.</span></div>
              <button class="m-btn compact" id="setupOpen">Open</button>
            </div>
            <div class="set" id="readyRow" ${platform.keptReady() ? "hidden" : ""}>
              <div><b>Keep Vault ready</b><span>Android pauses Vault in the background, so suggestions come late or not at all. Allow it to run without battery restrictions.</span></div>
              <button class="m-btn compact" id="ready">Allow</button>
            </div>` : ""}
            <div class="set" ${platform.isMobile || platform.isLinuxApp ? "hidden" : ""}>
              <div><b>Browser extension</b><span>Vault for Chrome, Brave and Edge signs in with this same account and syncs on its own (this app doesn't need to be open). It fills logins and 2FA codes, saves new logins and passkeys, and signs in with passkeys; they show up here too.</span></div>
              ${platform.isDesktopApp ? `<button class="m-btn compact" id="extensionSetup">Set up</button>` : ""}
            </div>
            ${platform.isDesktopApp && !platform.isLinuxApp ? `
            <div class="set">
              <div><b>Only Vault fills passwords</b><span>Brave, Chrome and Edge stop suggesting and filling the passwords they saved themselves, and their address and card autofill. Windows asks for administrator approval once. Nothing is deleted; the browser says it is "managed" while this is on. Restart the browser after changing it. Move its old passwords in first: export a .csv from the browser, then Import here.<br><span id="lockdownState"></span></span></div>
              <span class="m-switch" id="lockdown" role="switch" tabindex="0"></span>
            </div>
            <div class="set">
              <div><b>Fill in Windows apps</b><span>Put the cursor in a sign-in box in an app like Discord or XIVLauncher and Vault shows your login next to it, then fills it without taking the focus from what you're typing. It reads only the sign-in fields of the app in front, and only while Vault is unlocked.</span></div>
              <span class="m-switch ${fillAppsOn ? "on" : ""}" id="fillApps" role="switch" tabindex="0"></span>
            </div>
            <div class="set">
              <div><b>Open 2FA setup links</b><span>When a site offers "Add to authenticator app" (an otpauth:// link), it opens in Vault.</span></div>
              <span class="m-switch ${linksOn ? "on" : ""}" id="links" role="switch" tabindex="0"></span>
            </div>` : ""}
          </div>
        </div>
        <div class="app-version" id="appVersion" data-ver hidden></div>
      </div>
    </div>`).firstElementChild as HTMLElement;
  document.body.append(back);
  showVersion(back);
  const close = () => back.remove();
  back.querySelectorAll<HTMLElement>("[data-close]").forEach((b) => (b.onclick = close));
  const qs = $("#quickSw", back);
  if (qs) qs.onclick = async () => {
    if (qs.classList.contains("on")) { platform.quickUnlock.clear(); localStorage.setItem(QUICK_OFF, "1"); qs.classList.remove("on"); return toast("Quick unlock is off"); }
    if (!signedInWith) return toast("Lock Vault and sign in with your password once, then turn this on");
    const r = await platform.quickUnlock.save(signedInWith.email, sealedText(signedInWith));
    if (r.ok) localStorage.removeItem(QUICK_OFF);
    qs.classList.toggle("on", r.ok);
    toast(r.ok ? "Quick unlock is on" : r.error === "cancelled" ? "Quick unlock stays off" : `Couldn't turn it on: ${r.error}`);
  };
  const ss = $("#staySet", back);
  if (ss) ss.onclick = async () => {
    const turnOn = !ss.classList.contains("on");
    if (turnOn && !signedInWith) return toast("Lock Vault and sign in with your password once, then turn this on");
    await applyStay(turnOn);
    ss.classList.toggle("on", stayOn);
    toast(stayOn ? `Stay logged in is on: Vault starts with ${platform.isLinuxApp ? "your session" : "Windows"} and opens by itself` : "Stay logged in is off");
  };
  const ld = $("#lockdown", back);
  if (ld) {
    // The switch shows what the registry says, not what was last clicked.
    const showLd = async () => {
      const st = await platform.browserLockdownState().catch(() => [] as [string, boolean][]);
      const on = st.length > 0 && st.every(([, off]) => off);
      ld.classList.toggle("on", on);
      $("#lockdownState", back).textContent = st.length ? st.map(([n, off]) => `${n}: ${off ? "Vault only" : "its own password manager is on"}`).join(" · ") : "No Brave, Chrome or Edge on this PC.";
      return on;
    };
    void showLd();
    ld.onclick = async () => {
      const turnOn = !ld.classList.contains("on");
      try {
        const changed = await platform.setBrowserLockdown(turnOn);
        toast(changed.length ? `${changed.join(", ")}: ${turnOn ? "only Vault fills passwords" : "own password manager back on"} - restart the browser` : "No Brave, Chrome or Edge found");
      } catch (e) { toast(String(e)); }
      await showLd();
    };
  }
  const sw = $("#links", back);
  if (sw) {
    sw.onclick = async () => {
      linksOn = !linksOn;
      localStorage.setItem("vault.links", linksOn ? "on" : "off");
      sw.classList.toggle("on", linksOn);
      await platform.setLinkHandler(linksOn).catch(() => toast("Couldn't change the link setting"));
    };
  }
  const fillSw = $("#fillApps", back);
  if (fillSw) {
    fillSw.onclick = () => {
      fillAppsOn = !fillAppsOn;
      localStorage.setItem("vault.fillApps", fillAppsOn ? "on" : "off");
      fillSw.classList.toggle("on", fillAppsOn);
      refreshAutofill();
      toast(fillAppsOn ? "Vault fills sign-in boxes in Windows apps" : "Vault no longer fills Windows apps");
    };
  }
  $("#extensionSetup", back)?.addEventListener("click", () => { if (platform.isDesktopApp) { close(); void extensionSetup(); } else toast("Install Vault for Chrome or Edge from the Windows app"); });
  const af = $("#afState", back);
  if (af) {
    const showAf = () => {
      let st = "unsupported", who = "", keys = false;
      try { st = platform.autofillState(); who = platform.autofillProvider(); keys = platform.passkeysOnVault(); } catch { /* keep the row usable */ }
      af.textContent = platform.isIos ? (st === "on" ? "On: Vault offers your logins in the keyboard and under sign-in boxes in apps and Safari, and fills each password after Face ID."
        : "Turn on Vault under Settings > General > AutoFill & Passwords so it fills your passwords in apps and Safari.")
        : st === "on" ? `On: Vault offers your logins, strong new passwords and 2FA codes (under the field and in the keyboard) when you sign in to apps and websites, and saves new logins.${keys ? " Passkeys too." : " Passkeys: pick Vault as the preferred service too."}`
        : st === "off" ? `${who ? `${who} fills passwords now. ` : ""}Pick Vault under Passwords, passkeys & autofill so it fills logins, passkeys and 2FA codes everywhere. In Chrome, also turn on Settings > Autofill services > Autofill using another service.`
        : "This Android version has no autofill service setting.";
      $<HTMLButtonElement>("#afSet", back).textContent = st === "on" ? "Change" : "Choose Vault";
    };
    $("#afSet", back).onclick = () => platform.openAutofillSettings();
    $("#setupOpen", back).onclick = () => { close(); setupModal(); };
    $("#ready", back)?.addEventListener("click", () => { platform.keepReady(); addEventListener("focus", () => ($("#readyRow", back).hidden = platform.keptReady()), { once: true }); });
    showAf();
    void platform.refreshAutofillState().then(showAf);
    addEventListener("focus", () => void platform.refreshAutofillState().then(showAf), { once: true });
  }
  $<HTMLSelectElement>("#lockAfter", back).onchange = (e) => {
    lockAfterMin = Number((e.target as HTMLSelectElement).value) || 0;
    localStorage.setItem("vault.lockAfterMin", String(lockAfterMin));
    toast(lockAfterMin ? `Vault locks after ${lockLabel(lockAfterMin).replace("After ", "")} without use` : "Vault stays open until you quit or lock it");
  };
  $("#lockNow", back).onclick = async () => {
    close();
    if (stayOn) await applyStay(false);   // signing out forgets the sealed sign-in
    signInScreen("", "signin");
  };
  $("#forgetBrowser", back)?.addEventListener("click", async () => {
    if (!(await ask("Forget this browser? Vault locks, the copy kept here is deleted, and the next sign-in here needs a code from your email."))) return;
    close();
    account.forgetDevice();
    platform.setWebRemembered(false);
    try { sessionStorage.clear(); } catch { /* storage off */ }
    file = null;
    signInScreen("This browser was forgotten.", "signin");
  });
  const picDel = $("#picDel", back);
  const showPic = () => void showMe($("#mePic", back)).then((has) => { picDel.hidden = !has || !session; });
  showPic();
  const picFile = $<HTMLInputElement>("#picFile", back);
  const putPic = async (image: Blob | null) => {
    if (!session) return toast("Connect to marobotic.dev to change your picture");
    try {
      await account.setPicture(session, image);
      picShown = account.pictureOf(myEmail(), true);
      showPic();
      if ($("#me")) void showMe($("#me"));
      toast(image ? "Picture saved; other apps show it within a few minutes" : "Picture removed");
    } catch (e) { toast((e as Error).message); }
  };
  $("#picSet", back)?.addEventListener("click", () => picFile.click());
  $("#join", back)?.addEventListener("click", () => { close(); joining = vault; signInScreen(); });
  $("#masterSet", back).onclick = () => { close(); setMasterScreen(); };
  $("#masterOff", back)?.addEventListener("click", () => { close(); dropMasterScreen(); });
  picFile.onchange = () => { const f = picFile.files?.[0]; picFile.value = ""; if (f) void putPic(f); };
  $("#picDel", back).onclick = () => void putPic(null);
  $("#kit", back).onclick = async () => {
    if (!(await ask("Make a new recovery kit? Your current one stops working, so write the new one down right away."))) return;
    const code = await changeLock(() => vault!.newRecoveryKit());
    if (code === null) return vault ? toast(LOCK_OFFLINE) : undefined;
    close();
    recoveryScreen(code, true);
  };
}

const matchesQuery = (hay: string) => { const q = query.trim().toLowerCase(); return !q || hay.toLowerCase().includes(q); };

function renderList() {
  const list = $("#list");
  if (!list) return;
  const pinFirst = (af: boolean, bf: boolean) => (bf ? 1 : 0) - (af ? 1 : 0);
  const uses = useCounts(vault!);
  const n = (i: LoginRow) => uses.get(i.id) ?? 0;
  const ls = logins().sort((a, b) => pinFirst(!!a.data.favorite, !!b.data.favorite) || (query.trim() ? n(b) - n(a) : 0) || a.data.name.localeCompare(b.data.name) || n(b) - n(a));
  const ts = otps().sort((a, b) => pinFirst(!!a.data.favorite, !!b.data.favorite) || nameOf(a).localeCompare(nameOf(b)));
  const rows: HTMLElement[] = [];
  fresh();
  // A row is made once per version of its item and reused (searching only picks which rows show).
  const cached = (id: string, key: string, make: () => HTMLElement) => {
    const c = rowCache.get(id);
    if (c && c.key === key) return c.row;
    const row = make();
    rowCache.set(id, { key, row });
    return row;
  };
  // Pinned first, then (2FA) the FFXIV accounts with their XIVLauncher buttons, then the rest.
  const pinned: HTMLElement[] = [], ffRows: HTMLElement[] = [], rest: HTMLElement[] = [], keys: HTMLElement[] = [];
  if (filter === "login") for (const i of ls) if (matchesQuery(`${i.data.name} ${i.data.email ?? ""} ${i.data.username} ${i.data.urls.join(" ")} ${loginApps(i.data).join(" ")}`)) (i.data.favorite ? pinned : rest).push(cached("l" + i.id, String(i.updated), () => loginRow(i)));
  const ps = passkeys().sort((a, b) => (a.data.rpName || a.data.rpId).localeCompare(b.data.rpName || b.data.rpId));
  if (filter === "login") for (const i of ps) if (matchesQuery(`${i.data.rpName ?? ""} ${i.data.rpId} ${i.data.username}`)) keys.push(cached("p" + i.id, String(i.updated), () => passkeyRow(i)));
  const ff = new Set(platform.isDesktopApp || devPreview ? ffxivEntries(ts.map((i) => i.data.otp)) : []);   // sending to XIVLauncher is desktop only
  if (filter === "totp") for (const i of ts) if (matchesQuery(`${nameOf(i)} ${i.data.otp.issuer} ${i.data.otp.account}`)) {
    const isFf = ff.has(i.data.otp);
    (i.data.favorite ? pinned : isFf ? ffRows : rest).push(cached("c" + i.id, `${i.updated}|${isFf}|${isFf && autoXlId === i.id}`, () => codeRow(i, isFf)));
  }

  // Cards and addresses: an expired card goes last.
  const cs = cards().sort((a, b) => Number(cardExpired(a.data)) - Number(cardExpired(b.data)) || a.data.name.localeCompare(b.data.name)), as = addresses().sort((a, b) => a.data.name.localeCompare(b.data.name));
  const cardRows: HTMLElement[] = [], addressRows: HTMLElement[] = [];
  if (filter === "wallet") {
    for (const i of cs) if (matchesQuery(`${i.data.name} ${i.data.holder} ${maskCard(i.data)}`)) (i.data.favorite ? pinned : cardRows).push(cached("k" + i.id, `${i.updated}|${cardExpired(i.data)}`, () => walletRow(i)));
    for (const i of as) if (matchesQuery(`${i.data.name} ${fullName(i.data)} ${addressLine(i.data)}`)) (i.data.favorite ? pinned : addressRows).push(cached("a" + i.id, String(i.updated), () => walletRow(i)));
  }

  const mailRows = filter === "totp" && !query.trim() ? mailList.map(mailRow) : [];
  const total = { totp: ts.length, login: ls.length + ps.length, wallet: cs.length + as.length };
  for (const [k, n] of Object.entries(total)) { const el = document.querySelector(`#filter [data-n=${k}]`); if (el) el.textContent = String(n); }
  const shown = pinned.length + ffRows.length + rest.length + keys.length + cardRows.length + addressRows.length;
  const count = $("#libraryCount");
  if (count) count.textContent = query.trim() ? `${shown} of ${total[filter]}` : String(total[filter]);
  if (!shown && !mailRows.length) {
    const has = total[filter];
    const msg = has ? "Nothing matches your search." : filter === "totp" ? "No 2FA codes yet." : filter === "wallet" ? "No cards or addresses yet." : "No passwords yet.";
    const hint = has ? "" : filter === "totp" ? `Scan a QR code${platform.isDesktopApp && !platform.isLinuxApp ? " on your screen" : platform.isMobile ? " with the camera" : ""}, type a setup key, or import from Google Authenticator.` : filter === "wallet" ? "Vault's browser extension fills them in checkout and delivery forms, and offers to save new ones." : "Add a login, or import passwords from your browser or another app.";
    list.replaceChildren(h(`<div class="empty"><div>${msg}</div>${hint ? `<div class="faint">${hint}</div>` : ""}
      ${has ? "" : filter === "totp" ? `<button class="m-btn primary" id="e2">&#xf023; Add 2FA</button>` : filter === "wallet" ? `<div class="pair"><button class="m-btn primary" id="e3">&#xf09d; New card</button><button class="m-btn" id="e4">&#xf015; New address</button></div>` : `<button class="m-btn primary" id="e1">&#xf084; New login</button>`}</div>`));
    $("#e1")?.addEventListener("click", () => loginEditor(null));
    $("#e2")?.addEventListener("click", () => addCodeModal());
    $("#e3")?.addEventListener("click", () => cardEditor(null));
    $("#e4")?.addEventListener("click", () => addressEditor(null));
    return;
  }
  closeMenu();
  // A section header over each group, once there is more than one.
  const groups = ([["From your email", mailRows], ["Pinned", pinned], ["FFXIV", ffRows], [filter === "totp" ? "Codes" : "Logins", rest], ["Passkeys", keys], ["Cards", cardRows], ["Addresses", addressRows]] as const).filter(([, r]) => r.length);
  const out: Node[] = [];
  for (const [title, rows] of groups) {
    if (groups.length > 1) out.push(h(`<div class="m-section grp">${title}<span class="detail">${rows.length}</span></div>`));
    out.push(...rows);
  }
  list.replaceChildren(...out);
  tick();
}

// ------------------------------------------------------------------ codes from your email (Letterbox)
// The desktop app's 2FA list shows sign-in codes that just came by email (any site: the app has no page to
// match them to), for apps and launchers that ask for one. Asked for every 5 s for 3 minutes after the
// window comes forward, so a window left open doesn't keep reading the mailbox.
let mailList: MailCode[] = [];
let mailUntil = 0, mailTimer = 0;
function wakeMail() {
  if (!platform.isDesktopApp) return;
  mailUntil = Date.now() + 180_000;
  if (!mailTimer) void mailTick();
}
async function mailTick() {
  mailTimer = 0;
  if (Date.now() > mailUntil || !vault || !session) return;
  if (!document.hidden && filter === "totp") {
    const list = (await fetchMailCodes(session)).filter((m) => m.code);
    if (list.map((m) => m.key).join() !== mailList.map((m) => m.key).join()) { mailList = list; renderList(); }
  }
  mailTimer = window.setTimeout(() => void mailTick(), 5000);
}
addEventListener("focus", wakeMail);
document.addEventListener("visibilitychange", () => { if (!document.hidden) wakeMail(); });

function mailRow(m: MailCode): HTMLElement {
  const code = m.code ?? "";
  const row = h(`
    <div class="code-row card mail" title="Click to copy the code">
      <div class="head">
        <span class="tileslot"></span>
        ${whoLines(m.domain, `From your email · ${ago(m.time)}`, false)}
      </div>
      <div class="now"><div class="code">${esc(code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code)}</div></div>
    </div>`).firstElementChild as HTMLElement;
  row.querySelector(".tileslot")!.replaceWith(entryIcon(m.domain, siteKey(m.domain)));
  row.onclick = async () => {
    if (!(await copy(code, `Code copied · ${m.domain}`))) return;
    if (session) void markMailUsed(session, m.key);
    mailList = mailList.filter((x) => x.key !== m.key);
    renderList();
  };
  return row;
}

/** A passkey made by the Vault browser extension (or on the phone): the site's name, the account, delete. */
function passkeyRow(i: PasskeyRow): HTMLElement {
  const d = i.data;
  const row = h(`
    <div class="item login passkey card">
      <div class="head">
        <span class="tileslot"></span>
        ${whoLines(d.username || d.displayName || "", d.rpName || d.rpId, false, d.rpName && d.rpName.toLowerCase() !== d.rpId ? d.rpId : "")}
        <div class="tools"><span class="m-chip kindtag">Passkey</span><button class="m-btn subtle compact" type="button" data-del title="Delete">&#xf1f8;</button></div>
      </div>
    </div>`).firstElementChild as HTMLElement;
  row.querySelector(".tileslot")!.replaceWith(entryIcon(d.rpName || d.rpId, siteKey(d.rpId)));
  row.title = `Signs you in on ${d.rpId}${d.created ? ` · saved ${new Date(d.created).toLocaleDateString()}` : ""}. Passkeys are used by the Vault browser extension and by Vault on Android.`;
  row.querySelector<HTMLElement>("[data-del]")!.onclick = async () => {
    if (!(await ask(`Delete the passkey for ${d.rpId} (${d.username})? Make sure you can still sign in there another way.`))) return;
    vault!.remove(i.id); await save(); renderList();
  };
  return row;
}

/** A card or an address: what it is, and a button to copy each part of it. The number shows only its last four digits. */
function walletRow(i: CardRow | AddressRow): HTMLElement {
  const d = i.data, card = d.type === "card" ? d : null, a = d.type === "address" ? d : null;
  const cell = (key: string, icon: string, label: string, title: string) => `<button class="cell" type="button" data-copy="${key}" title="${title}">${icon}<span class="l">${label}</span></button>`;
  const parts: Record<string, () => void> = card ? {
    number: () => { void copy(digits(card.number), `Card number copied · ${d.name || brandOf(card.number)} (clears in 30s)`, 30_000); void used([i.id]); },
    expiry: () => void copy(expiryOf(card), "Expiry date copied"),
    cvc: () => void copy(card.cvc ?? "", "Security code copied (clears in 30s)", 30_000),
  } : {
    address: () => { void copy(postal(a!), "Address copied"); void used([i.id]); },
    phone: () => void copy(a!.phone ?? "", "Phone number copied"),
    email: () => void copy(a!.email ?? "", "Email copied"),
  };
  const cells = card
    ? [cell("number", "&#xf09d;", "Number", "Copy the card number (clears in 30s)"), card.month ? cell("expiry", "&#xf073;", expiryOf(card), "Copy the expiry date") : "", card.cvc ? cell("cvc", "&#xf023;", "Code", "Copy the security code (clears in 30s)") : ""]
    : [cell("address", "&#xf015;", "Address", "Copy the whole address"), a!.phone ? cell("phone", "&#xf095;", "Phone", "Copy the phone number") : "", a!.email ? cell("email", "&#xf0e0;", "Email", "Copy the email") : ""];
  const row = h(`
    <div class="item login card">
      <div class="head">
        <span class="tile wallet" aria-hidden="true">${card ? "&#xf09d;" : "&#xf015;"}</span>
        ${card ? whoLines(d.name || maskCard(card), d.name && d.name !== maskCard(card) ? maskCard(card) : card.holder, !!d.favorite, d.name && d.name !== maskCard(card) ? card.holder : "") : whoLines(d.name || fullName(a!), addressLine(a!), !!d.favorite, d.name ? fullName(a!) : "")}
        <div class="tools">
          ${card && cardExpired(card) ? `<span class="m-chip kindtag">Expired</span>` : ""}
          <button class="m-btn subtle compact" type="button" data-edit title="Edit">&#xf044;</button>
          <button class="m-btn subtle compact" type="button" data-menu title="More">&#xf142;</button>
        </div>
      </div>
      <div class="actions">${cells.join("")}</div>
    </div>`).firstElementChild as HTMLElement;
  const edit = () => (d.type === "card" ? cardEditor(i as CardRow) : addressEditor(i as AddressRow));
  const menu = (x: number, y: number) => openMenu(x, y, [{ title: d.name, items: [{ label: d.favorite ? "Unpin" : "Pin to top", icon: "&#xf08d;", checked: !!d.favorite, onClick: () => void togglePin(i) }, { label: "Edit", icon: "&#xf044;", onClick: edit }] },
    { items: [{ label: "Delete", icon: "&#xf1f8;", danger: true, onClick: async () => { if (await ask(`Delete ${d.name}? This can't be undone.`)) { vault!.remove(i.id); await save(); renderList(); } } }] }]);
  row.querySelectorAll<HTMLElement>("[data-copy]").forEach((b) => (b.onclick = () => parts[b.dataset.copy!]!()));
  row.querySelector<HTMLElement>("[data-edit]")!.onclick = edit;
  row.querySelector<HTMLElement>("[data-menu]")!.onclick = (e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); menu(r.left, r.bottom + 4); };
  row.oncontextmenu = (e) => { e.preventDefault(); menu(e.clientX, e.clientY); };
  return row;
}
/** An address the way it goes on a parcel. */
const postal = (a: AddressItem) => [fullName(a), a.company, a.line1, a.line2, [a.city, a.state, a.zip].filter(Boolean).join(", "), a.country ? countryName(a.country) : ""].filter(Boolean).join("\n");

/** The window both editors share: `read` gives the item, or says what is wrong. */
function walletEditor(existing: CardRow | AddressRow | null, title: string, fields: string, focus: string, read: (v: (id: string) => string) => CardItem | AddressItem | string): HTMLElement {
  const back = h(`
    <div class="backdrop">
      <form class="m-modal modal wide" autocomplete="off">
        <header>${title} <button class="m-btn subtle compact" type="button" data-close title="Close">&#xf00d;</button></header>
        <div class="content">${fields}<div class="fld"><label class="lab" for="notes">Notes</label><textarea id="notes">${esc(existing?.data.notes ?? "")}</textarea></div><div class="result" id="result"></div></div>
        <footer>
          ${existing ? `<button class="m-btn danger" type="button" id="del">&#xf1f8; Delete</button>` : ""}
          <span class="grow"></span>
          <button class="m-btn" type="button" data-close>Cancel</button>
          <button class="m-btn primary" type="submit">Save</button>
        </footer>
      </form>
    </div>`).firstElementChild as HTMLElement;
  document.body.append(back);
  const close = () => { back.remove(); renderList(); };
  back.querySelectorAll<HTMLElement>("[data-close]").forEach((b) => (b.onclick = close));
  back.onclick = (e) => { if (e.target === back) close(); };
  if (!existing) $<HTMLInputElement>(focus, back).focus();
  $("#del", back)?.addEventListener("click", async () => {
    if (!existing || !(await ask(`Delete ${existing.data.name}? This can't be undone.`))) return;
    vault!.remove(existing.id); await save(); close();
  });
  $<HTMLFormElement>("form", back).onsubmit = async (ev) => {
    ev.preventDefault();
    const item = read((id) => $<HTMLInputElement>(id, back).value.trim());
    if (typeof item === "string") { const r = $("#result", back); r.textContent = item; r.classList.add("err"); r.scrollIntoView({ block: "nearest" }); return; }
    if (existing?.data.favorite) item.favorite = true;
    if (existing) vault!.update(existing.id, item); else vault!.add(item);
    await save(); close(); toast(`${item.name} saved`);
  };
  return back;
}
const fld = (id: string, label: string, value = "", more = "") => `<div class="fld"><label class="lab" for="${id}">${label}</label><input class="m-field" id="${id}" value="${esc(value)}" autocomplete="off" ${more}></div>`;

function cardEditor(existing: CardRow | null) {
  const d = existing?.data;
  const back = walletEditor(existing, d ? "Edit card" : "New card", `
    <div class="fld"><label class="lab" for="number">Card number</label>
      <div class="pw"><input class="m-field grow" id="number" inputmode="numeric" maxlength="23" value="${esc(d ? maskCard(d) : "")}" autocomplete="off" ${d ? "readonly" : ""}>${d ? `<button class="m-btn compact" type="button" id="show" title="Show and edit">&#xf06e;</button>` : ""}</div></div>
    ${fld("holder", "Name on card", d?.holder, 'autocapitalize="words"')}
    <div class="row2">${fld("exp", "Expires", d ? expiryOf(d) : "", 'inputmode="numeric" placeholder="MM/YY" maxlength="7"')}
      ${fld("cvc", "Security code", d?.cvc, 'inputmode="numeric" type="password" maxlength="4" placeholder="optional"')}</div>
    ${fld("name", "Name in Vault", d?.name, 'placeholder="e.g. Everyday card"')}`, "#number", (v) => {
    const number = num.readOnly ? d!.number : digits(num.value), exp = readExpiry(v("#exp")), cvc = digits(v("#cvc"));
    if (!validCard(number)) return "That card number isn't right. Check the digits.";
    if (v("#exp") && !exp) return "Type the expiry date as MM/YY.";
    return { type: "card", name: v("#name") || maskCard({ number } as CardItem), holder: v("#holder"), number, ...(exp ?? {}), ...(cvc ? { cvc } : {}), ...(v("#notes") ? { notes: v("#notes") } : {}) };
  });
  const num = $<HTMLInputElement>("#number", back), exp = $<HTMLInputElement>("#exp", back), cvc = $<HTMLInputElement>("#cvc", back);
  num.oninput = () => { if (num.selectionStart === num.value.length) num.value = groupCard(num.value); };
  exp.oninput = (e) => { if ((e as InputEvent).inputType !== "deleteContentBackward" && /^\d\d$/.test(exp.value)) exp.value += "/"; };
  $("#show", back)?.addEventListener("click", (e) => { num.readOnly = false; num.value = groupCard(d!.number); cvc.type = "text"; (e.currentTarget as HTMLElement).remove(); });
}

function addressEditor(existing: AddressRow | null) {
  const d = existing?.data, here = d?.country ?? (new Intl.Locale(navigator.language).region ?? "");
  walletEditor(existing, d ? "Edit address" : "New address", `
    <div class="row2">${fld("first", "First name", d?.first)}${fld("last", "Last name", d?.last)}</div>
    ${fld("line1", "Street address", d?.line1)}
    <div class="row2">${fld("line2", "Apartment, floor", d?.line2, 'placeholder="optional"')}${fld("city", "City", d?.city)}</div>
    <div class="row2">${fld("state", "State or region", d?.state)}${fld("zip", "Postal code", d?.zip)}</div>
    <div class="fld"><label class="lab" for="country">Country</label><select class="m-field" id="country"><option value="">Choose</option>${countries().map(([c, n]) => `<option value="${c}" ${c === here ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></div>
    <div class="row2">${fld("phone", "Phone", d?.phone, 'type="tel"')}${fld("email", "Email", d?.email, 'type="email"')}</div>
    <div class="row2">${fld("company", "Company", d?.company, 'placeholder="optional"')}${fld("name", "Name in Vault", d?.name, 'placeholder="e.g. Home"')}</div>`, "#first", (v) => {
    if (!v("#line1") || !v("#city")) return "Type at least the street address and the city.";
    const more = Object.fromEntries((["company", "line2", "state", "zip", "phone", "email", "notes"] as const).map((k) => [k, v("#" + k)]).filter(([, x]) => x));
    return { type: "address", name: v("#name") || v("#line1"), first: v("#first"), last: v("#last"), line1: v("#line1"), city: v("#city"), country: v("#country"), ...more };
  });
}

async function togglePin(i: Item) {
  const item = vault!.get(i.id)!;      // a login's own code pins the login
  vault!.update(i.id, { ...item.data, favorite: !(item.data as LoginItem).favorite } as LoginItem);
  await save();
  renderList();
}

/** Copy a 2FA code: the toast names the account, and the code itself reads "Copied" for 3 seconds. */
async function copyCode(rowId: string, otp: OtpEntry, who: string) {
  if (!(await copy((await totp(otp)).code, `Code copied · ${who}`))) return;
  copiedUntil.set(rowId, Date.now() + 3000);
  tick();
  setTimeout(tick, 3050);
}

/** A row's menu, from a right-click point or next to its ⋯ button (copy, pin, edit, delete). */
function rowMenu(i: LoginRow | TotpRow, x: number, y: number) {
  const pin = { label: i.data.favorite ? "Unpin" : "Pin to top", icon: "&#xf08d;", checked: !!i.data.favorite, onClick: () => void togglePin(i) };
  const del = {
    label: "Delete", icon: "&#xf1f8;", danger: true, onClick: async () => {
      const name = i.data.type === "login" ? i.data.name : nameOf(i as TotpRow);
      if (!(await ask(`Delete ${name}? Make sure you can still sign in another way.`))) return;
      vault!.remove(i.id); await save(); renderList();
    },
  };
  if (i.data.type === "login") {
    const d = i.data, linked = codeFor(d), who = d.username || d.name;
    const copies: MenuSection["items"] = [];
    if (d.password) copies.push({ label: "Copy password", icon: "&#xf084;", onClick: () => { void copy(d.password, `Password copied · ${who} (clears in 30s)`, 30_000); void used([i.id]); } });
    if (d.email) copies.push({ label: "Copy email", icon: "&#xf0e0;", onClick: () => void copy(d.email!, `Email copied · ${d.name}`) });
    if (d.username) copies.push({ label: "Copy username", icon: "&#xf007;", onClick: () => void copy(d.username, `Username copied · ${d.name}`) });
    if (linked) copies.push({ label: "Copy 2FA code", icon: "&#xf023;", onClick: () => void copyCode(i.id, linked, who) });
    openMenu(x, y, [{ title: d.name, items: copies }, { items: [pin, { label: "Edit", icon: "&#xf044;", onClick: () => loginEditor(i as LoginRow) }] }, { items: [del] }]);
  } else if (i.data.inLogin) {
    const t = i as TotpRow, owner = vault!.get(t.id) as LoginRow;
    openMenu(x, y, [{ title: nameOf(t), items: [{ label: "Copy code", icon: "&#xf0c5;", onClick: () => void copyCode(t.id, t.data.otp, t.data.otp.account || nameOf(t)) }] },
      { items: [pin, { label: "Edit code", icon: "&#xf044;", onClick: () => codeEditor(t) }, { label: "Edit login", icon: "&#xf084;", onClick: () => loginEditor(owner) }] },
      { items: [{ label: "Remove the code from this login", icon: "&#xf1f8;", danger: true, onClick: async () => {
        if (!(await ask(`Remove the 2FA code from ${owner.data.name}? Make sure you can still sign in another way.`))) return;
        const { otp: _gone, ...rest } = owner.data;
        vault!.update(owner.id, rest); await save(); renderList();
      } }] }]);
  } else {
    const t = i as TotpRow;
    openMenu(x, y, [{ title: nameOf(t), items: [{ label: "Copy code", icon: "&#xf0c5;", onClick: () => void copyCode(t.id, t.data.otp, t.data.otp.account || nameOf(t)) }] },
      { items: [pin, { label: "Edit", icon: "&#xf044;", onClick: () => codeEditor(t) }] }, { items: [del] }]);
  }
}

/** One shared identity block: the account big (several accounts per service are told apart by it), the
 *  service under it, then (logins, passkeys) where it signs in. */
const whoLines = (big: string, small: string, pinned: boolean, where = "") =>
  `<div class="txt"><b title="${esc(big || small)}">${pinned ? '<span class="pin" title="Pinned">&#xf08d;</span> ' : ""}${esc(big || small)}</b>${big && small ? `<span title="${esc(small)}">${esc(small)}</span>` : ""}${where ? `<span class="where" title="${esc(where)}">${esc(where)}</span>` : ""}</div>`;

/** A login's display name: the site's own name, cleaned. A page title saved as the name
 *  ("Discord - Talk, Play, Hang Out") becomes "Discord"; a nameless login takes its domain's label. */
function displayName(name: string, urls: string[]): string {
  const short = name.split(/\s+[-–—|:·]\s+/)[0]?.trim();
  if (short) return short;
  const url = urls.find(Boolean);
  if (url) {
    const label = siteKey(url).split(".")[0] ?? "";
    return label.split(/[-_]/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ") || name;
  }
  return name;
}

function loginRow(i: LoginRow): HTMLElement {
  const d = i.data;
  const host = d.urls[0] ? hostOf(d.urls[0]) : "";
  const linked = codeFor(d);
  const apps = loginApps(d);
  // The email big when there is one (most sites sign in with it), else the username, else the name.
  const account = d.email || d.username;
  const service = d.email && d.username ? `${d.username} · ${d.name}` : d.name;
  const where = [host, apps.length ? `${apps.length} app${apps.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
  const copies = [
    d.email ? `<button class="cell" type="button" data-cemail title="Copy the email">&#xf0e0;<span class="l">Email</span></button>` : "",
    d.username ? `<button class="cell" type="button" data-cuser title="Copy the username">&#xf007;<span class="l">User</span></button>` : "",
    d.password ? `<button class="cell" type="button" data-cpass title="Copy the password (clears in 30s)">&#xf084;<span class="l">Password</span></button>` : "",
    // its 2FA code: one more copy button, the countdown along its bottom edge
    linked ? `<button class="cell otp" type="button" data-ccode title="Copy the 2FA code"><span class="mono" data-code>······</span><span class="m-level"><i data-bar></i></span></button>` : "",
  ].join("");
  const row = h(`
    <div class="item login card" data-login="${i.id}">
      <div class="head">
        <span class="tileslot"></span>
        ${account ? whoLines(account, service, !!d.favorite, where) : whoLines(d.name, where, !!d.favorite)}
        <div class="tools">
          <button class="m-btn subtle compact" type="button" data-edit title="Edit">&#xf044;</button>
          <button class="m-btn subtle compact" type="button" data-menu title="More">&#xf142;</button>
        </div>
      </div>
      ${copies ? `<div class="actions">${copies}</div>` : ""}
    </div>`).firstElementChild as HTMLElement;
  row.querySelector(".tileslot")!.replaceWith(entryIcon(d.name, siteOf({ urls: d.urls, name: d.name })));
  const who = d.email || d.username || d.name;
  row.querySelector<HTMLElement>("[data-cemail]")?.addEventListener("click", () => void copy(d.email!, `Email copied · ${d.name}`));
  row.querySelector<HTMLElement>("[data-cuser]")?.addEventListener("click", () => void copy(d.username, `Username copied · ${d.name}`));
  row.querySelector<HTMLElement>("[data-cpass]")?.addEventListener("click", () => { void copy(d.password, `Password copied · ${who} (clears in 30s)`, 30_000); void used([i.id]); });
  row.querySelector<HTMLElement>("[data-ccode]")?.addEventListener("click", () => { if (linked) void copyCode(i.id, linked, who); });
  row.querySelector<HTMLElement>("[data-edit]")!.onclick = () => loginEditor(i);
  row.querySelector<HTMLElement>("[data-menu]")!.onclick = (e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); rowMenu(i, r.left, r.bottom + 4); };
  row.oncontextmenu = (e) => { e.preventDefault(); rowMenu(i, e.clientX, e.clientY); };
  return row;
}

/** The site a 2FA code belongs to: a linked login's address when there is one, else its service name. */
function siteForCode(i: TotpRow): string {
  const own = i.data.inLogin ? (vault?.get(i.id) as LoginRow | undefined) : undefined;
  if (own?.data.urls.length) return siteOf({ urls: own.data.urls, name: own.data.name });
  const login = ownerOf(i);
  return siteOf(login?.data.urls.length ? { urls: login.data.urls } : { issuer: i.data.otp.issuer, name: i.data.label });
}

function codeRow(i: TotpRow, isFf: boolean): HTMLElement {
  const auto = isFf && autoXlId === i.id;
  const row = h(`
    <div class="code-row card ${isFf ? "ff" : ""}" data-id="${i.id}" title="Click to copy the code">
      <div class="head">
        <span class="tileslot"></span>
        ${whoLines(i.data.otp.account, nameOf(i), !!i.data.favorite)}
        <button class="m-btn subtle compact menu" type="button" data-menu title="More">&#xf142;</button>
      </div>
      <div class="now"><div class="code" data-code>······</div><span class="left" data-left></span></div>
      <div class="m-level"><i data-bar></i></div>
      ${isFf ? `<div class="actions">
        <button class="cell xl" type="button" data-xl>&#xf1d8;<span>Send to XIVLauncher</span></button>
        <label class="cell auto" title="Send this account's code by itself whenever XIVLauncher asks (one account at a time)"><span class="m-switch ${auto ? "on" : ""}" data-auto></span> Auto-send</label>
      </div>` : ""}
    </div>`).firstElementChild as HTMLElement;
  row.querySelector(".tileslot")!.replaceWith(entryIcon(nameOf(i), siteForCode(i)));
  row.onclick = (ev) => {
    if ((ev.target as HTMLElement).closest("button, .auto")) return;
    void copyCode(i.id, i.data.otp, i.data.otp.account || nameOf(i));
  };
  row.querySelector<HTMLElement>("[data-menu]")!.onclick = (e) => { e.stopPropagation(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); rowMenu(i, r.left, r.bottom + 4); };
  row.oncontextmenu = (e) => { e.preventDefault(); rowMenu(i, e.clientX, e.clientY); };
  row.querySelector<HTMLElement>("[data-xl]")?.addEventListener("click", () => sendOnce(i.data.otp, i.data.otp.account || nameOf(i)));
  row.querySelector<HTMLElement>(".auto")?.addEventListener("click", (e) => {
    e.preventDefault();
    autoXlId = autoXlId === i.id ? "" : i.id;
    localStorage.setItem("vault.autoXlId", autoXlId);
    document.querySelectorAll<HTMLElement>(".code-row [data-auto]").forEach((s) => s.classList.toggle("on", s.closest<HTMLElement>(".code-row")!.dataset.id === autoXlId));
    stopAutoXl();
    if (autoXlId) startAutoXl();
    toast(autoXlId ? `Auto-send on for ${i.data.otp.account || nameOf(i)}` : "Auto-send is off");
  });
  return row;
}

async function tick() {
  if (document.hidden) return;   // in the tray or minimized: nothing to paint
  const now = Date.now();
  for (const row of document.querySelectorAll<HTMLElement>(".code-row")) {
    const item = vault?.get(row.dataset.id!);
    const otp = item?.data.type === "totp" ? item.data.otp : item?.data.type === "login" ? item.data.otp : undefined;
    if (!otp) continue;
    paintCode(row, await codeAt(otp, now), otp.period, (copiedUntil.get(row.dataset.id!) ?? 0) > now);
  }
  // Only logins with a code have somewhere to paint it.
  for (const row of document.querySelectorAll<HTMLElement>(".login[data-login]:has([data-code])")) {
    const item = vault?.get(row.dataset.login!);
    if (!item || item.data.type !== "login") continue;
    const otp = codeFor(item.data);
    if (otp) paintCode(row, await codeAt(otp, now), otp.period, (copiedUntil.get(row.dataset.login!) ?? 0) > now);
  }
}
function paintCode(row: HTMLElement, r: { code: string; remaining: number }, period: number, copied: boolean) {
  const el = row.querySelector<HTMLElement>("[data-code]");
  if (!el) return;
  const text = copied ? "Copied" : groupCode(r.code);
  if (el.textContent !== text) el.textContent = text;
  el.classList.toggle("copied", copied);
  el.classList.toggle("low", !copied && r.remaining <= 5);
  const left = row.querySelector<HTMLElement>("[data-left]");
  if (left) { const s = copied ? "" : `${r.remaining}s`; if (left.textContent !== s) left.textContent = s; }
  const bar = row.querySelector<HTMLElement>("[data-bar]");
  if (bar) { bar.style.setProperty("--s", String(r.remaining / period)); bar.parentElement!.classList.toggle("full", r.remaining <= 5); }
}

// ------------------------------------------------------------------ login editor
/** Edit a 2FA code: its name, service, account, and (under More) its setup key and settings. A login's
 *  own code keeps the login's name; its other details are edited here too. */
function codeEditor(t: TotpRow) {
  const inLogin = !!t.data.inLogin;
  const o = t.data.otp;
  const sel = (id: string, values: (string | number)[], cur: string | number, label = (v: string | number) => String(v)) =>
    `<select class="m-field" id="${id}">${values.map((v) => `<option value="${v}" ${v === cur ? "selected" : ""}>${label(v)}</option>`).join("")}</select>`;
  const back = h(`
    <div class="backdrop">
      <form class="m-modal modal">
        <header>Edit 2FA code <button class="m-btn subtle compact" type="button" data-close title="Close">&#xf00d;</button></header>
        <div class="content">
          <div class="pw otpnow-row"><span class="grow otpnow" id="now"></span><span class="faint" id="left"></span></div>
          ${inLogin ? `<div class="faint hint">The 2FA code of the login ${esc(t.data.label ?? "")}: the list shows it under the login's name.</div>`
            : `<div class="fld"><label class="lab" for="name">Name</label><input class="m-field" id="name" value="${esc(t.data.label ?? "")}" placeholder="${esc(o.issuer || "e.g. Discord")}"></div>`}
          <div class="row2">
            <div class="fld"><label class="lab" for="issuer">Service</label><input class="m-field" id="issuer" value="${esc(o.issuer)}" placeholder="e.g. Discord" autocapitalize="off"></div>
            <div class="fld"><label class="lab" for="account">Account</label><input class="m-field" id="account" value="${esc(o.account)}" placeholder="the email or username it's for" autocomplete="off" autocapitalize="off"></div>
          </div>
          <details class="more"><summary>Setup key and settings</summary>
            <div class="fld"><label class="lab" for="secret">Setup key</label>
              <div class="pw"><input class="m-field grow key" id="secret" placeholder="Empty keeps the current key" autocomplete="off" autocapitalize="characters" spellcheck="false"><button class="m-btn compact" type="button" id="showKey">Show current</button></div>
              <div class="keystate" id="keyState"></div></div>
            <div class="row3">
              <div><label class="lab" for="digits">Digits</label>${sel("digits", [6, 7, 8], o.digits)}</div>
              <div><label class="lab" for="period">New code every</label>${sel("period", [30, 60], o.period, (v) => `${v} seconds`)}</div>
              <div><label class="lab" for="algorithm">Algorithm</label>${sel("algorithm", ["SHA1", "SHA256", "SHA512"], o.algorithm)}</div>
            </div>
            <div class="faint hint">Only change these if the site says so: a wrong setting gives wrong codes.</div>
          </details>
          ${inLogin ? "" : `<div class="fld"><label class="lab" for="notes">Notes</label><textarea id="notes">${esc(t.data.notes ?? "")}</textarea></div>`}
          <div class="result" id="result"></div>
        </div>
        <footer>
          ${inLogin ? "" : `<button class="m-btn danger" type="button" id="del">&#xf1f8; Delete</button>`}
          <span class="grow"></span>
          <button class="m-btn" type="button" data-close>Cancel</button>
          <button class="m-btn primary" type="submit">Save</button>
        </footer>
      </form>
    </div>`).firstElementChild as HTMLElement;
  document.body.append(back);
  const val = (id: string) => $<HTMLInputElement>(`#${id}`, back)?.value ?? "";
  // The code as it will be with what's typed, so a wrong key or setting shows before saving.
  const preview = (): OtpEntry | null => {
    try {
      const k = val("secret").trim() ? checkKey(val("secret")) : { ok: true, clean: o.secret };
      if (!k.ok) return null;
      return normalizeEntry({ ...o, secret: k.clean, digits: Number(val("digits")), period: Number(val("period")), algorithm: val("algorithm") as Algorithm });
    } catch { return null; }
  };
  const paint = async () => {
    if (!back.isConnected) return clearInterval(timer);
    const p = preview();
    if (!p) { $("#now", back).textContent = "------"; $("#left", back).textContent = ""; return; }
    const r = await totp(p);
    $("#now", back).textContent = groupCode(r.code);
    $("#left", back).textContent = `${r.remaining}s`;
  };
  const timer = setInterval(() => void paint(), 1000);
  void paint();
  $("#secret", back).oninput = () => {
    const v = val("secret").trim();
    const k = v ? checkKey(v) : { ok: true, message: "" };
    $("#keyState", back).textContent = k.message;
    $("#keyState", back).className = `keystate ${k.ok ? "ok" : k.message ? "bad" : ""}`;
    void paint();
  };
  for (const id of ["digits", "period", "algorithm"]) $(`#${id}`, back).onchange = () => void paint();
  $("#showKey", back).onclick = (e) => {
    const b = e.currentTarget as HTMLButtonElement;
    const ks = $("#keyState", back);
    const on = b.dataset.on !== "1";
    b.dataset.on = on ? "1" : "";
    b.textContent = on ? "Hide" : "Show current";
    ks.className = "keystate";
    ks.textContent = on ? o.secret.replace(/(.{4})/g, "$1 ").trim() : "";
  };
  const close = () => { clearInterval(timer); back.remove(); renderList(); };
  back.querySelectorAll<HTMLElement>("[data-close]").forEach((b) => (b.onclick = close));
  back.onclick = (e) => { if (e.target === back) close(); };
  $("#del", back)?.addEventListener("click", async () => {
    if (!(await ask(`Delete ${nameOf(t)}? Make sure you can still sign in another way.`))) return;
    vault!.remove(t.id); await save(); close();
  });
  $<HTMLFormElement>("form", back).onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      editCode(vault!, t.id, {
        ...(inLogin ? {} : { name: val("name"), notes: $<HTMLTextAreaElement>("#notes", back).value }),
        issuer: val("issuer"), account: val("account"), secret: val("secret"),
        digits: Number(val("digits")), period: Number(val("period")), algorithm: val("algorithm") as Algorithm,
      });
    } catch (e) { const r = $("#result", back); r.textContent = (e as Error).message; r.classList.add("err"); return; }
    await save();
    toast(`Saved · ${val("name") || val("issuer") || "2FA code"}`);
    close();
  };
}

function loginEditor(existing: LoginRow | null, prefill?: Partial<LoginItem>) {
  const d: LoginItem = existing ? { ...existing.data } : { type: "login", name: "", urls: [], username: "", password: "", notes: "", ...prefill };
  const codes = standaloneCodes();
  let otp: OtpEntry | undefined = codeFor(d);
  const fromLink = !d.otp && otp ? (d.totpId ?? standaloneCodes().find((c) => c.data.otp === otp)?.id) : undefined;   // an older separate code
  const back = h(`
    <div class="backdrop">
      <form class="m-modal modal wide">
        <header>${existing ? "Edit login" : "New login"} <button class="m-btn subtle compact" type="button" data-close title="Close">&#xf00d;</button></header>
        <div class="content">
          <div class="row2">
            <div class="fld"><label class="lab" for="name">Name</label><input class="m-field" id="name" value="${esc(d.name)}" placeholder="e.g. GitHub" required></div>
            <div class="fld"><label class="lab" for="url">Website</label><input class="m-field" id="url" value="${esc(d.urls.filter((u) => !u.toLowerCase().startsWith("androidapp://")).join(", "))}" placeholder="github.com"></div>
          </div>
          <div class="row2">
            <div class="fld"><label class="lab" for="email">Email</label><input class="m-field" id="email" type="email" value="${esc(d.email ?? "")}" autocomplete="off" autocapitalize="off"></div>
            <div class="fld"><label class="lab" for="user">Username</label><input class="m-field" id="user" value="${esc(d.username)}" autocomplete="off" autocapitalize="off" placeholder="only if the site has one besides the email"></div>
          </div>
          <div class="fld"><label class="lab" for="pass">Password</label>
            <div class="pw"><input class="m-field grow" id="pass" type="password" value="${esc(d.password)}" autocomplete="off"><button class="m-btn compact" type="button" id="show" title="Show or hide">&#xf06e;</button><button class="m-btn compact" type="button" id="gen">&#xf021; Generate</button></div></div>
          <div class="fld"><label class="lab">One-time code (2FA)</label><div id="otpBox" class="otpbox"></div></div>
          <div class="fld"><label class="lab" for="apps">Apps</label><input class="m-field" id="apps" value="${esc(loginApps(d).join(", "))}" placeholder="discord.exe, com.discord" autocapitalize="off" autocorrect="off" spellcheck="false">
            <div class="faint hint" id="appsHint">The Windows program and the Android app this login fills too. Vault already fills the ones above that sign in to this website.</div></div>
          <div class="fld"><label class="lab" for="notes">Notes</label><textarea id="notes">${esc(d.notes ?? "")}</textarea></div>
          <div class="result" id="result"></div>
        </div>
        <footer>
          ${existing ? `<button class="m-btn danger" type="button" id="del">&#xf1f8; Delete</button>` : ""}
          <span class="grow"></span>
          <button class="m-btn" type="button" data-close>Cancel</button>
          <button class="m-btn primary" type="submit">${existing ? "Save" : "Add login"}</button>
        </footer>
      </form>
    </div>`).firstElementChild as HTMLElement;
  document.body.append(back);
  // The apps line follows the website: the ones Vault already knows for that site, or what's typed.
  const appsInput = $<HTMLInputElement>("#apps", back);
  const appsHint = $("#appsHint", back);
  const paintApps = () => {
    const typed = appsInput.value.trim();
    const ids = [...new Set(typed.split(/[\s,]+/).map(appId).filter(Boolean))];
    if (typed) {
      appsHint.textContent = ids.length > 1 ? `Fills ${ids.length} apps: ${ids.join(", ")}` : ids.length ? `Fills ${ids[0]}` : "Type a Windows program (discord.exe) or an Android app (com.discord).";
      return;
    }
    const site = $<HTMLInputElement>("#url", back).value.split(/[\s,]+/).filter(Boolean)[0] ?? "";
    const known = knownAppsForSite(site);
    appsHint.textContent = known.length
      ? `Already filled for this website: ${known.join(" and ")}.`
      : "The Windows program and the Android app this login fills too, e.g. discord.exe or com.discord.";
  };
  $("#url", back).addEventListener("input", paintApps);
  appsInput.addEventListener("input", paintApps);
  paintApps();
  // The login's code: shown with Remove, or a setup key / link to add, or one of the separate 2FA codes to move in.
  let moveIn = fromLink ?? "";
  const otpBox = $("#otpBox", back);
  const showOtp = () => {
    if (otp) {
      otpBox.replaceChildren(h(`<div class="pw"><span class="grow otpnow" data-otpnow></span><span class="faint">${esc([otp.issuer, otp.account].filter(Boolean).join(" · "))}</span><button class="m-btn subtle compact" type="button" id="otpRm">Remove</button></div>`));
      const paint = async () => { const el = otpBox.querySelector<HTMLElement>("[data-otpnow]"); if (el && otp) el.textContent = groupCode((await totp(otp)).code); };
      void paint();
      $("#otpRm", otpBox).onclick = () => { otp = undefined; moveIn = ""; showOtp(); };
      return;
    }
    otpBox.replaceChildren(h(`<div class="otpadd"><input class="m-field key" id="otpKey" placeholder="Setup key or otpauth:// link" autocomplete="off" autocapitalize="characters" spellcheck="false"><div class="keystate" id="otpState"></div>
      ${codes.length ? `<div class="otpuse"><button class="m-btn subtle compact" type="button" id="otpPick">Use a saved code…</button><select class="m-field" id="otpSel" hidden>${codes.map((c) => `<option value="${c.id}">${esc(`${nameOf(c)} · ${c.data.otp.account}`)}</option>`).join("")}</select></div>` : ""}</div>`));
    const key = $<HTMLInputElement>("#otpKey", otpBox);
    key.oninput = (ev) => {
      const v = key.value.trim();
      const k = /^otpauth/i.test(v) ? { ok: true, message: "A 2FA link ✓" } : checkKey(v);
      $("#otpState", otpBox).textContent = k.message;
      $("#otpState", otpBox).className = `keystate ${k.ok ? "ok" : k.message ? "bad" : ""}`;
    };
    const pick = $<HTMLButtonElement>("#otpPick", otpBox);
    const sel = $<HTMLSelectElement>("#otpSel", otpBox);
    if (pick && sel) {
      pick.onclick = () => {
        if (typeof sel.showPicker === "function") { try { sel.showPicker(); } catch { sel.hidden = false; sel.focus(); } }
        else { sel.hidden = false; sel.focus(); }
      };
      sel.addEventListener("change", () => {
        const c = codes.find((x) => x.id === sel.value);
        if (c) { otp = c.data.otp; moveIn = c.id; showOtp(); }
      });
    }
  };
  showOtp();
  const close = () => { back.remove(); renderList(); };
  back.querySelectorAll<HTMLElement>("[data-close]").forEach((b) => (b.onclick = close));
  back.onclick = (e) => { if (e.target === back) close(); };
  const pass = $<HTMLInputElement>("#pass", back);
  $("#show", back).onclick = () => (pass.type = pass.type === "password" ? "text" : "password");
  $("#gen", back).onclick = () => { pass.value = generatePassword({ length: 20 }); pass.type = "text"; };
  $<HTMLInputElement>("#email", back).focus();
  $("#del", back)?.addEventListener("click", async () => {
    if (!existing || !(await ask(`Delete ${existing.data.name}? This can't be undone.`))) return;
    vault!.remove(existing.id);
    await save();
    close();
  });
  $<HTMLFormElement>("form", back).onsubmit = async (ev) => {
    ev.preventDefault();
    const name = $<HTMLInputElement>("#name", back).value.trim();
    if (!name) { const r = $("#result", back); r.textContent = "Give it a name."; r.classList.add("err"); return; }
    const username = $<HTMLInputElement>("#user", back).value.trim();
    const email = $<HTMLInputElement>("#email", back).value.trim();
    const typed = back.querySelector<HTMLInputElement>("#otpKey")?.value.trim() ?? "";
    if (typed) {
      try {
        if (/^otpauth/i.test(typed)) { const r = importText(typed); if (!r.entries[0]) throw new Error(r.skipped[0] ?? "that link has no 2FA code"); otp = r.entries[0]; }
        else { const k = checkKey(typed); if (!k.ok) throw new Error(k.message); otp = normalizeEntry({ issuer: name, account: email || username, secret: k.clean }); }
      } catch (e) { const r = $("#result", back); r.textContent = `One-time code: ${(e as Error).message}`; r.classList.add("err"); return; }
    }
    const data: LoginItem = {
      type: "login",
      name,
      urls: $<HTMLInputElement>("#url", back).value.split(/[\s,]+/).filter(Boolean),
      ...(() => {
        const apps = [...new Set($<HTMLInputElement>("#apps", back).value.split(/[\s,]+/).map(appId).filter(Boolean))];
        return apps.length ? { apps } : {};
      })(),
      username,
      ...(email ? { email } : {}),
      password: pass.value,
      notes: $<HTMLTextAreaElement>("#notes", back).value,
      ...(otp ? { otp } : {}),
      ...(d.favorite ? { favorite: true } : {}),
    };
    if (existing) vault!.update(existing.id, data); else vault!.add(data);
    if (otp && moveIn && vault!.get(moveIn)?.data.type === "totp") vault!.remove(moveIn);   // the separate code is now part of this login
    await save();
    close();
    toast(existing ? `${name} saved` : `${name} added`);
  };
}

// ------------------------------------------------------------------ XIVLauncher
/** Send one account's code now. Auto-send (maybe for another account) pauses meanwhile so the two never race. */
async function sendOnce(entry: OtpEntry, who: string) {
  if (!platform.isDesktopApp) return toast("Sending to XIVLauncher works in the Windows app");
  stopAutoXl();
  toast(`Waiting for XIVLauncher's OTP box (${who})…`);
  const r = await sendWhenAsked(entry, { untilMs: 60_000, send: platform.xlSend });
  toast(r.sent ? `Code sent to XIVLauncher · ${who}` : "XIVLauncher didn't ask within a minute - is its OTP box open, with app support on?");
  if (autoXlId) startAutoXl();
}

/** Auto-send: whenever XIVLauncher asks, it gets the code of the one account chosen for it. */
function startAutoXl() {
  if (xlRun || !platform.isDesktopApp || !vault) return;
  const run = (xlRun = new AbortController());
  (async () => {
    while (!run.signal.aborted && vault) {
      const item = otps().find((t) => t.id === autoXlId);   // a login's own code has the login's id
      if (!item) break;
      const who = item.data.otp.account || nameOf(item);
      const r = await sendWhenAsked(item.data.otp, { untilMs: 60 * 60_000, everyMs: 1500, send: platform.xlSend, signal: run.signal });
      if (r.sent) { toast(`FFXIV code sent to XIVLauncher · ${who}`); await new Promise((ok) => setTimeout(ok, 45_000)); }
    }
    if (xlRun === run) xlRun = null;   // ended by itself: the next start mustn't think it's still running
  })();
}
function stopAutoXl() { xlRun?.abort(); xlRun = null; }

// ------------------------------------------------------------------ adding codes and importing
/** Adding one 2FA code: scan a QR code (the screen on Windows, the camera on a phone, or an image),
 *  or type the setup key a site shows under its QR code ("GHBE AHFH ADJA …"). */
function addCodeModal() {
  const back = h(`
    <div class="backdrop">
      <form class="m-modal modal add2fa">
        <header>Import a 2FA code <button class="m-btn subtle compact" type="button" data-close title="Close">&#xf00d;</button></header>
        <div class="content">
          <div class="scan">
            ${platform.isDesktopApp && !platform.isLinuxApp ? `<button class="m-btn primary" type="button" id="screen">&#xf125; Pick the QR code on screen</button>` : ""}
            ${platform.isMobile ? `<button class="m-btn primary" type="button" id="camera">&#xf030; Scan with the camera</button>` : ""}
            <button class="m-btn" type="button" id="pick">&#xf03e; From an image</button>
          </div>
          <div class="faint hint">${platform.isDesktopApp && !platform.isLinuxApp ? "Open the site's QR code, then Pick: Vault steps aside and you drag a box around the code (Esc cancels). A screenshot works too (choose it, or paste it here with Ctrl+V)." : platform.isMobile ? "Point the camera at the QR code on the other screen, or choose a screenshot of it." : "Choose a screenshot of the QR code, or paste one here."}</div>
          <input type="file" id="files" accept="image/*" multiple hidden>
          <div class="m-section">or paste the setup key</div>
          <label class="lab" for="key">Setup key <span class="faint">("copy code for manual entry" on the site)</span></label>
          <input class="m-field key" id="key" placeholder="e.g. GHBE AHFH ADJA 7KQ2 …" autocomplete="off" autocapitalize="characters" spellcheck="false">
          <div class="keystate" id="keystate"></div>
          <div class="row2">
            <div><label class="lab" for="iss">Service</label><input class="m-field" id="iss" placeholder="e.g. GitHub"></div>
            <div><label class="lab" for="acc">Account</label><input class="m-field" id="acc" placeholder="you@example.com"></div>
          </div>
          <details class="more"><summary>Options (only if the site says so)</summary>
            <div class="row3">
              <div><label class="lab">Digits</label><select class="m-field" id="digits"><option>6</option><option>8</option><option>7</option><option>5</option></select></div>
              <div><label class="lab">Every</label><select class="m-field" id="period"><option value="30">30 s</option><option value="60">60 s</option><option value="15">15 s</option></select></div>
              <div><label class="lab">Algorithm</label><select class="m-field" id="algo"><option>SHA1</option><option>SHA256</option><option>SHA512</option></select></div>
            </div>
          </details>
          <div class="m-section">or paste a link</div>
          <input class="m-field" id="link" placeholder="otpauth://… link" autocomplete="off" spellcheck="false">
          <div class="m-section">from another app</div>
          <div class="faint hint">Google Authenticator: Transfer accounts, then scan or choose its QR codes above (all accounts at once).</div>
          <button class="m-btn" type="button" id="more">&#xf084; Passwords from a .csv, or many links at once</button>
          <div class="result" id="result"></div>
        </div>
        <footer><span class="grow"></span><button class="m-btn" type="button" data-close>Close</button><button class="m-btn primary" type="submit">Add</button></footer>
      </form>
    </div>`).firstElementChild as HTMLElement;
  document.body.append(back);
  const onPaste = async (e: ClipboardEvent) => {
    const img = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
    if (!img) {
      // Ctrl+V with no field picked: a link imports, a setup key goes in its box.
      const text = e.clipboardData?.getData("text")?.trim() ?? "";
      if (!text || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      if (/^otpauth(-migration)?:\/\//i.test(text)) return void fromTexts([text]);
      key.value = text;
      key.dispatchEvent(new Event("input"));
      return;
    }
    e.preventDefault();
    const t = await readQr(img);
    t ? await fromTexts([t]) : report(["The pasted image has no readable QR code."]);
  };
  const close = () => { back.remove(); document.removeEventListener("paste", onPaste); renderList(); };
  back.querySelectorAll<HTMLElement>("[data-close]").forEach((b) => (b.onclick = close));
  back.onclick = (e) => { if (e.target === back) close(); };
  const report = (lines: string[]) => ($("#result", back).textContent = lines.join("\n"));
  const fromTexts = async (texts: string[], unreadable: string[] = []) => {
    const r = await addCodes(importText(texts.join("\n")));
    report([r.added ? `Added ${r.names.join(", ")}.` : texts.length ? "Nothing new added." : "", r.already ? `${r.already} already in Vault.` : "",
      ...r.skipped.map((s) => `Skipped - ${s}`), ...unreadable].filter(Boolean));
    if (r.added && !r.skipped.length && !unreadable.length) { toast(`Added ${r.names.join(", ")}`); close(); }
  };
  document.addEventListener("paste", onPaste);

  $("#screen", back)?.addEventListener("click", async () => {
    report(["Drag a box around the QR code (Esc cancels)…"]);
    try {
      const texts = await platform.scanScreen();
      if (!texts) return report([]);
      if (!texts.length) return report(["No QR code found there. Try again around the whole code, or paste its setup key below."]);
      await fromTexts(texts);
    } catch (e) { report([`Couldn't read the screen: ${String((e as Error)?.message ?? e)}`]); }
  });
  $("#camera", back)?.addEventListener("click", () => cameraScan((text) => void fromTexts([text])));
  $("#more", back).onclick = () => { close(); importModal(); };
  const files = $<HTMLInputElement>("#files", back);
  $("#pick", back).onclick = () => files.click();
  files.onchange = async () => {
    const texts: string[] = [], unreadable: string[] = [];
    for (const f of files.files ?? []) { const t = await readQr(f); t ? texts.push(t) : unreadable.push(`${f.name}: no QR code found`); }
    files.value = "";
    await fromTexts(texts, unreadable);
  };

  const key = $<HTMLInputElement>("#key", back);
  key.oninput = (ev) => {
    if (/^otpauth(-migration)?:\/\//i.test(key.value.trim())) { const link = key.value.trim(); key.value = ""; return void fromTexts([link]); }
    const k = checkKey(key.value), st = $("#keystate", back);
    // A pasted key: name it next (the site's name, e.g. DigitalOcean).
    if (k.ok && !$<HTMLInputElement>("#iss", back).value && (ev as InputEvent).inputType === "insertFromPaste") $<HTMLInputElement>("#iss", back).focus();
    st.textContent = k.message;
    st.className = `keystate ${k.ok ? "ok" : k.message ? "bad" : ""}`;
  };

  $<HTMLFormElement>("form", back).onsubmit = async (ev) => {
    ev.preventDefault();
    const link = $<HTMLInputElement>("#link", back).value.trim();
    if (link) { await fromTexts([link]); $<HTMLInputElement>("#link", back).value = ""; return; }
    const k = checkKey(key.value);
    if (!key.value.trim()) return report(["Scan a QR code, type the setup key, or paste a link."]);
    if (!k.ok) return report([k.message]);
    const iss = $<HTMLInputElement>("#iss", back).value.trim(), acc = $<HTMLInputElement>("#acc", back).value.trim();
    if (!iss && !acc) return report(["Give it a service or an account name, so you can tell it apart."]);
    try {
      const e = normalizeEntry({
        issuer: iss, account: acc, secret: k.clean,
        digits: Number($<HTMLSelectElement>("#digits", back).value), period: Number($<HTMLSelectElement>("#period", back).value),
        algorithm: $<HTMLSelectElement>("#algo", back).value as Algorithm,
      });
      const r = await addCodes({ entries: [e], skipped: [] });
      if (r.added) { toast(`Added ${r.names[0]}`); close(); } else report(["That code is already in Vault."]);
    } catch (e) { report([(e as Error).message]); }
  };
  if (!platform.isMobile) key.focus();
}

/** A setup key as people type it: any case, spaces and dashes anywhere. Look-alike digits get a hint. */
function checkKey(text: string): { ok: boolean; clean: string; message: string } {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  if (!clean) return { ok: false, clean, message: "" };
  const bad = [...new Set(clean.replace(/[A-Z2-7]/g, ""))];
  if (bad.length) {
    const tips: Record<string, string> = { "0": "O", "1": "I", "8": "B" };
    const tip = bad.filter((c) => tips[c]).map((c) => `${tips[c]} for ${c}`);
    return { ok: false, clean, message: `Setup keys only use the letters A-Z and the digits 2-7, so ${bad.map((c) => `"${c}"`).join(" ")} can't be in one${tip.length ? ` (did you mean ${tip.join(", ")}?)` : "."}` };
  }
  if (base32Decode(clean).length < 10) return { ok: false, clean, message: `${clean.length} characters so far - setup keys are usually 16 or 32.` };
  return { ok: true, clean, message: `${clean.length} characters ✓` };
}

/** Phones: the camera fills the screen until it sees a QR code. */
async function cameraScan(found: (text: string) => void) {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }, audio: false });
  } catch {
    return toast("Vault can't use the camera - allow it in Android's settings for Vault");
  }
  const view = h(`<div class="camera"><video playsinline muted></video><div class="frame"></div>
    <div class="cam-bar"><span>Point at the QR code</span><button class="m-btn" type="button">Cancel</button></div></div>`).firstElementChild as HTMLElement;
  document.body.append(view);
  const video = view.querySelector("video")!;
  video.srcObject = stream;
  await video.play().catch(() => {});
  const c = document.createElement("canvas");
  const g = c.getContext("2d", { willReadFrequently: true })!;
  let done = false;
  const stop = () => { done = true; stream.getTracks().forEach((t) => t.stop()); view.remove(); };
  view.querySelector("button")!.onclick = stop;
  const look = () => {
    if (done) return;
    if (video.videoWidth) {
      const scale = Math.min(1, 900 / Math.max(video.videoWidth, video.videoHeight));
      c.width = Math.round(video.videoWidth * scale);
      c.height = Math.round(video.videoHeight * scale);
      g.drawImage(video, 0, 0, c.width, c.height);
      const hit = jsQR(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height, { inversionAttempts: "attemptBoth" });
      if (hit?.data && /^otpauth(-migration)?:/i.test(hit.data)) { navigator.vibrate?.(40); stop(); return found(hit.data); }
    }
    setTimeout(look, 160);
  };
  look();
}

/** Importing from other apps: Google Authenticator's transfer QR codes, links, and password CSVs. */
function importModal() {
  const back = h(`
    <div class="backdrop">
      <form class="m-modal modal">
        <header>Import <button class="m-btn subtle compact" type="button" data-close title="Close">&#xf00d;</button></header>
        <div class="content">
          <div class="scan"><button class="m-btn primary" type="button" id="newLogin">&#xf067; New login</button><button class="m-btn" type="button" id="new2fa">&#xf023; New 2FA code</button></div>
          <div class="drop" id="pickCsv">&#xf084; Passwords from a .csv<br><span class="faint">Chrome, Brave, Edge, Firefox, Bitwarden, Apple Passwords, 1Password, LastPass - their 2FA keys come too</span></div>
          <input type="file" id="csv" accept=".csv,text/csv" hidden>
          <div class="drop" id="pick">&#xf029; 2FA codes from QR images<br><span class="faint">Google Authenticator's "Transfer accounts" QR codes: one screenshot per code</span></div>
          <input type="file" id="files" accept="image/*" multiple hidden>
          ${platform.isDesktopApp && !platform.isLinuxApp ? `<button class="m-btn" type="button" id="screen">&#xf125; Pick transfer QR codes on screen</button>` : ""}
          ${platform.isMobile ? `<button class="m-btn" type="button" id="camera">&#xf030; Scan a transfer QR code with the camera</button>` : ""}
          <label class="lab">or paste 2FA links (otpauth:// or otpauth-migration://), one per line</label>
          <textarea id="text" placeholder="otpauth://totp/GitHub:you?secret=...&#10;otpauth-migration://offline?data=..."></textarea>
          <div class="result" id="result"></div>
        </div>
        <footer><span class="grow"></span><button class="m-btn" type="button" data-close>Close</button><button class="m-btn primary" type="submit">Import links</button></footer>
      </form>
    </div>`).firstElementChild as HTMLElement;
  document.body.append(back);
  const close = () => { back.remove(); renderList(); };
  back.querySelectorAll<HTMLElement>("[data-close]").forEach((b) => (b.onclick = close));
  back.onclick = (e) => { if (e.target === back) close(); };
  const report = (lines: string[]) => ($("#result", back).textContent = lines.join("\n"));
  const fromTexts = async (texts: string[], unreadable: string[] = []) => {
    const r = await addCodes(importText(texts.join("\n")));
    report([`Added ${r.added}${r.already ? `, ${r.already} already here` : ""}.`, ...r.skipped.map((s) => `Skipped - ${s}`), ...unreadable]);
  };

  $("#newLogin", back).onclick = () => { close(); loginEditor(null); };
  $("#new2fa", back).onclick = () => { close(); addCodeModal(); };
  const files = $<HTMLInputElement>("#files", back);
  $("#pick", back).onclick = () => files.click();
  files.onchange = async () => {
    const texts: string[] = [], unreadable: string[] = [];
    for (const f of files.files ?? []) { const t = await readQr(f); t ? texts.push(t) : unreadable.push(`Skipped - ${f.name}: no QR code found`); }
    files.value = "";
    await fromTexts(texts, unreadable);
  };
  $("#screen", back)?.addEventListener("click", async () => {
    report(["Looking at your screen…"]);
    const texts = await platform.scanScreen().catch(() => [] as string[]);
    if (texts) texts.length ? await fromTexts(texts) : report(["No QR code found there."]);
  });
  $("#camera", back)?.addEventListener("click", () => cameraScan((t) => void fromTexts([t])));

  const csv = $<HTMLInputElement>("#csv", back);
  $("#pickCsv", back).onclick = () => csv.click();
  csv.onchange = async () => {
    const f = csv.files?.[0];
    if (f) report(await importLogins(await f.text()));
    csv.value = "";
  };

  $<HTMLFormElement>("form", back).onsubmit = async (ev) => {
    ev.preventDefault();
    const text = $<HTMLTextAreaElement>("#text", back).value;
    if (!text.trim()) return void report(["Paste links above, or choose a file."]);
    await fromTexts([text]);
    $<HTMLTextAreaElement>("#text", back).value = "";
  };
}

/** An otpauth:// link Vault was opened with (a site's "add to authenticator app" link). */
async function offerLink(link: string) {
  if (!vault) { pendingLink = link; return; }
  const r = importText(link);
  if (!r.entries.length) return toast(`That link isn't a 2FA code${r.skipped[0] ? ` (${r.skipped[0]})` : ""}`);
  const names = r.entries.map((e) => [e.issuer, e.account].filter(Boolean).join(" · ")).join(", ");
  if (!(await ask(`Add this 2FA code to Vault?\n\n${names}`))) return;
  void addCodes(r).then((x) => { toast(x.added ? `Added ${x.names.join(", ")}` : "Already in Vault"); filter = "totp"; homeScreen(); });
}

async function addCodes(r: ImportResult) {
  const have = new Set(otps().map((i) => `${i.data.otp.secret}|${i.data.otp.issuer}|${i.data.otp.account}`));
  let added = 0, already = 0;
  const names: string[] = [];
  for (const e of r.entries) {
    const k = `${e.secret}|${e.issuer}|${e.account}`;
    if (have.has(k)) { already++; continue; }
    vault!.add({ type: "totp", otp: e });
    have.add(k);
    names.push([e.issuer, e.account].filter(Boolean).join(" · ") || "a code");
    added++;
  }
  if (added) { mergeCodesIntoLogins(vault!); await save(); }   // a code for a saved login joins it
  return { added, already, skipped: r.skipped, names };
}

/** Import logins from a password-manager CSV; each login's 2FA key becomes a linked code. */
async function importLogins(text: string): Promise<string[]> {
  const res = importPasswordCsv(text);
  const { added, already, withCode, filled } = importLoginsInto(vault!, res);
  if (added || withCode || filled) await save();
  return [`From ${res.source}: added ${added} login${added === 1 ? "" : "s"}${withCode ? ` (${withCode} with a 2FA code)` : ""}${filled ? `, filled in the email of ${filled} you already had` : ""}${already ? `, ${already} already here` : ""}.`, ...res.skipped.map((s) => `Skipped - ${s}`)];
}

async function readQr(f: File): Promise<string | null> {
  const bmp = await createImageBitmap(f);
  const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height)); // big screenshots: QR still readable, less work
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  const g = c.getContext("2d")!;
  g.drawImage(bmp, 0, 0, c.width, c.height);
  const img = g.getImageData(0, 0, c.width, c.height);
  return jsQR(img.data, img.width, img.height)?.data ?? null;
}

// ------------------------------------------------------------------ Android autofill
const word = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const otpOf = (o: OtpEntry) => ({ secret: o.secret, digits: o.digits, period: o.period, algorithm: o.algorithm });

/** What Android's autofill service and the Windows helper may offer, handed over while the vault is
 *  open (memory only). `rules` carries the same site-matching tables the browser extension uses, plus
 *  the app -> site table so both natives match apps without a second copy of it. */
function refreshAutofill() {
  if (!vault) return;
  if (!platform.hasAutofill && !platform.isDesktopApp) return;
  const counts = useCounts(vault);
  const ls = byUse(logins(), counts), cs = otps();
  const payload = {
    rules: { multi: [...MULTI], groups: SAME_SIGN_IN, appDomains: appDomains() },
    logins: ls.map((l) => {
      const otp = codeFor(l.data);
      // No address saved: the site its name names (the same exact rule the extension uses).
      const urls = l.data.urls.filter((u) => !u.toLowerCase().startsWith("androidapp://"));
      const hosts = urls.length ? urls.map(hostOf).filter((x) => x && !x.includes(" ")) : [namedSite(l.data.name)].filter(Boolean);
      return {
        id: l.id, name: l.data.name, username: l.data.username, email: l.data.email ?? "", password: l.data.password, hosts,
        apps: loginApps(l.data),
        words: [...new Set([word(l.data.name), ...hosts.map((x) => word(siteKey(x).split(".")[0] ?? ""))].filter((w) => w.length > 2))],
        ...(otp ? { otp: otpOf(otp) } : {}),
        uses: counts.get(l.id) ?? 0,
      };
    }),
    codes: cs.map((c) => ({ id: c.id, issuer: nameOf(c), account: c.data.otp.account, hosts: [namedSite(c.data.otp.issuer || nameOf(c))].filter(Boolean), words: [word(c.data.otp.issuer), word(nameOf(c))].filter((w) => w.length > 2), otp: otpOf(c.data.otp) })),
    passkeys: platform.isDesktopApp ? [] : passkeys().map((p) => ({ id: p.id, rpId: p.data.rpId, credentialId: p.data.credentialId, userHandle: p.data.userHandle, username: p.data.username, displayName: p.data.displayName ?? "", privateKeyPkcs8: p.data.privateKeyPkcs8 })),
  };
  if (platform.hasAutofill) platform.setAutofill(payload, session);
  if (platform.isDesktopApp) void platform.setDesktopFill(fillAppsOn ? payload : null).catch(() => { /* helper off: nothing to fill */ });
}

/** Logins Android asked to save ("Save to Vault?") while signing in somewhere: kept when the vault is open. */
async function takeAndroidSaves() {
  if (!vault) return;
  const made = platform.isIos ? await platform.takeIosPasskeys() : platform.takePasskeys();
  for (const p of made) {
    const item = p as unknown as PasskeyItem;
    if (item.type !== "passkey" || passkeys().some((x) => x.data.credentialId === item.credentialId)) continue;
    vault.add(item);
    toast(`Passkey saved · ${item.rpName || item.rpId}`);
  }
  if (made.length) { await save(); renderList(); }
  const saves = platform.takeSaves();
  for (const s of saves) {
    if (!s.password) continue;
    const app = s.app ? appId(s.app) : "";
    const known = app ? siteForApp(app) : "";
    const url = s.url || (known ? `https://${known}` : "");
    const bySite = url ? loginsFor(url, logins()) : [];
    const site = app ? [...bySite, ...logins().filter((l) => loginApps(l.data).includes(app))] : bySite;
    const who = s.username.toLowerCase();
    const same = s.username ? site.find((l) => l.data.username.toLowerCase() === who || (l.data.email ?? "").toLowerCase() === who) : site.length === 1 ? site[0] : undefined;
    if (same) {
      const withApp = app && !loginApps(same.data).includes(app) ? { ...same.data, apps: [...loginApps(same.data), app] } : same.data;
      if (withApp.password !== s.password || withApp !== same.data) { vault.update(same.id, { ...withApp, password: s.password }); toast(`Login updated · ${same.data.name}`); }
      continue;
    }
    const host = url ? hostOf(url) : "";
    const name = host ? (siteKey(host).split(".")[0] ?? host).replace(/^./, (c) => c.toUpperCase()) : (app.split(".").filter((p) => !/^(com|org|net|android|app)$/.test(p)).pop() ?? app).replace(/^./, (c) => c.toUpperCase());
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.username);
    vault.add({ type: "login", name, urls: host ? [`https://${host}`] : [], ...(app ? { apps: [app] } : {}), username: isEmail ? "" : s.username, ...(isEmail ? { email: s.username } : {}), password: s.password, notes: "" });
    toast(`Login saved · ${name}`);
  }
  if (saves.length) { await save(); renderList(); }
  const picked = platform.takeUses();
  if (picked.length) { await used(picked); renderList(); }
}

// ------------------------------------------------------------------ start
// An otpauth:// link opened while Vault runs (Windows: a second start; Android: MainActivity).
platform.on("link", (p) => { void platform.showWindow(); void platform.takeLaunchLink(); offerLink(String(p)); });   // iPhone keeps a copy for a cold start: taken so it isn't offered twice
// Windows: a login Vault filled in an app was picked: count it, so the most used comes first.
platform.on("fill-used", (id) => { void used([String(id)]); });
// Windows: a login typed into an app's sign-in screen (Discord, XIVLauncher, ...): offer to keep it.
platform.on("fill-save", (p) => {
  const v = (p ?? {}) as { name?: string; url?: string; app?: string; username?: string; password?: string };
  if (!vault || !v.password) return;
  void platform.showWindow();
  loginEditor(null, {
    name: v.name || v.app || "New login",
    urls: v.url ? [v.url] : [],
    ...(v.app ? { apps: [appId(v.app)] } : {}),
    username: v.username ?? "",
    password: v.password,
    notes: "",
  });
});
addEventListener("vault-link", async () => { const l = await platform.takeLaunchLink(); if (l) offerLink(l); });
if (platform.hasAutofill) { setInterval(() => void takeAndroidSaves(), 2000); addEventListener("focus", () => void takeAndroidSaves()); }
if (platform.isDesktopApp) void platform.setLinkHandler(linksOn).catch(() => {});

// Android's back button and back gesture (MainActivity asks this first), and Esc on Windows: back
// closes what's on top (the camera, a menu, a window, the question it asked), then steps back (a
// search, the Passwords tab, the other sign-in pages). False when there's nothing left, and Android
// then leaves Vault as it does any app.
function goBack(): boolean {
  const cam = document.querySelector<HTMLElement>(".camera button");
  if (cam) { cam.click(); return true; }
  if (document.querySelector(".menu-backdrop")) { closeMenu(); return true; }
  const tops = document.querySelectorAll<HTMLElement>(".backdrop");
  const top = tops[tops.length - 1];
  if (top) { top.click(); return true; }   // every window closes on a tap outside it, the same as Cancel
  const page = document.querySelector<HTMLElement>(".settings-page");
  if (page) { page.remove(); return true; }
  if (!vault) {
    if (document.querySelector(".signin #flip") && !document.querySelector(".switch [data-mode=signin].on")) { signInScreen(); return true; }
    return false;
  }
  if (query) { query = ""; const q = document.querySelector<HTMLInputElement>("#q"); if (q) { q.value = ""; q.blur(); } renderList(); return true; }
  if (filter !== "totp") { filter = "totp"; homeScreen(); return true; }
  return false;
}
(globalThis as { vaultBack?: () => boolean }).vaultBack = goBack;
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (document.querySelector(".camera, .menu-backdrop, .backdrop, .settings-page") && goBack()) e.preventDefault();
});
addEventListener("keydown", (e) => {
  if (e.key !== "f" || !(e.ctrlKey || e.metaKey) || e.defaultPrevented) return;
  if (vault && !document.querySelector(".backdrop, .settings-page, .camera")) {
    e.preventDefault();
    document.querySelector<HTMLInputElement>("#q")?.focus();
  }
});

for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, () => (lastActive = Date.now()));
document.addEventListener("visibilitychange", () => {
  if (!platform.isAndroid && !platform.isIos) return;
  if (document.visibilityState === "hidden") autoUnlockAttempted = false;
  else if (!vault) { if (platform.isIos) whenInFront(() => autoUnlock?.()); else autoUnlock?.(); }
});
addEventListener("vault-resume", () => { if (platform.isAndroid && !vault) autoUnlock?.(); });
addEventListener("online", () => void retryConnection());
addEventListener("focus", () => void retryConnection());
setInterval(() => void retryConnection(), 30_000);
// Desktop inactivity locks; Android uses the system prompt once per foreground while still locked.
setInterval(() => {
  if (!platform.isAndroid && vault && lockAfterMin && Date.now() - lastActive > lockAfterMin * 60_000) signInScreen(`Locked after ${lockLabel(lockAfterMin).replace("After ", "")} without use.`, "signin");
  else if (vault) tick();
}, 1000);

(async () => {
  // The Keychain, not localStorage, survives app updates. Refresh the cached flag before sign-in
  // renders so the button is present whenever the protected password is still saved.
  if (platform.isIos) await platform.quickUnlock.present();
  await init();
  // Browser-only preview: ?dev opens a throwaway local vault with sample data (never in the app).
  if (devPreview) {
    const made = Vault.create("dev@marobotic.dev", "dev", { kdf: { v: 1, alg: "argon2id13", ops: 1, memBytes: 8 * 1024 * 1024 } });
    vault = made.vault;
    vault.add({ type: "login", name: "GitHub", urls: ["github.com"], username: "mi@marobotic.dev", password: "s3cr3t-demo", notes: "", favorite: true });
    vault.add({ type: "passkey", rpId: "github.com", rpName: "GitHub", credentialId: "dev", userHandle: "dev", username: "mi@marobotic.dev", privateKeyPkcs8: "", counter: 0, created: Date.now() });
    vault.add({ type: "login", name: "Square Enix", urls: ["https://secure.square-enix.com"], username: "maro", email: "maro@example.com", password: "demo-pw-9", notes: "" });
    vault.add({ type: "login", name: "Discord - Talk, Play, Hang Out with Friends", urls: [], username: "", email: "someone.with.a.long.address@example.com", password: "demo-pw-3", notes: "" });
    vault.add({ type: "totp", otp: normalizeEntry({ issuer: "GitHub", account: "mi@marobotic.dev", secret: "JBSWY3DPEHPK3PXP" }) });
    vault.add({ type: "totp", otp: normalizeEntry({ issuer: "Square Enix", account: "maro", secret: "GEZDGNBVGY3TQOJQ" }) });
    vault.add({ type: "totp", otp: normalizeEntry({ issuer: "Square Enix", account: "maro-alt", secret: "MFRGGZDFMZTWQ2LK" }) });
    vault.add({ type: "totp", otp: normalizeEntry({ issuer: "DigitalOcean", account: "someone.with.a.long.address@example.com", secret: "KRSXG5CTMVRXEZLU" }) });
    vault.add({ type: "card", name: "Everyday", holder: "June Reed", number: "4242424242424242", month: 8, year: 2029, cvc: "123" });
    vault.add({ type: "card", name: "Old one", holder: "June Reed", number: "5555555555554444", month: 1, year: 2020 });
    vault.add({ type: "address", name: "Home", first: "June", last: "Reed", line1: "12 Corniche Rd", line2: "Apt 4", city: "Alexandria", state: "Alexandria", zip: "21500", country: "EG", phone: "+20 100 123 4567", email: "june@example.com" });
    // ?dev&many: a big vault, to check Vault stays quick with hundreds of entries.
    if (location.search.includes("many")) for (let n = 0; n < 300; n++) {
      vault.add({ type: "login", name: `Site ${n}`, urls: [`https://site${n}.example`], username: `me${n}`, password: `pw-${n}`, notes: "" });
      if (n < 120) vault.add({ type: "totp", otp: normalizeEntry({ issuer: `Site ${n * 2}`, account: `me${n}@example.com`, secret: "JBSWY3DPEHPK3PXP" }) });
    }
    return homeScreen();
  }
  stayOn = await platform.stay.present();
  const text = await platform.loadVault();
  if (!text) return signInScreen();
  try {
    file = JSON.parse(text) as VaultFile;
    if (bootUnlock()) return;
    signInScreen();
    if (stayOn) void stayUnlock(() => {});
  } catch {
    app.replaceChildren(h(`<div class="center">The vault file couldn't be read. It has not been changed.<br><span class="faint">${esc(await platform.vaultPath())}</span></div>`));
  }
})();

