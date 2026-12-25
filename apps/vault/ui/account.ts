// The marobotic account and the vault's copy on the server (marobotic.dev/vault). Sign-in is the same
// account as Hourglass and Jukebox; the vault travels sealed, the server can't open it.
import { deriveKeys, toBase64 } from "@marobotic/crypto";
import type { VaultFile } from "../src/vault.ts";
import { isWeb } from "./platform.ts";
import { token as captcha } from "./captcha.ts";

/** The apps talk to marobotic.dev/vault; web Vault to its own site (vault.marobotic.dev, same origin). */
export const SERVER = isWeb ? location.origin : "https://marobotic.dev/vault";

export class Offline extends Error {}
export class SignInError extends Error {}
/** The account has not signed in with its key yet: the password goes along this one time. */
class NeedPassword extends SignInError {}

// ---------------------------------------------------------------- web Vault: this browser's device token
// Given once the mailed code was typed in here; it skips the code next time and is needed to fetch the
// vault from the web. Remembered (localStorage, 90 days) or for this tab only (sessionStorage).
const DEVICE = "vault.device";
export function device(): string {
  if (!isWeb) return "";
  try { return localStorage.getItem(DEVICE) || sessionStorage.getItem(DEVICE) || ""; } catch { return ""; }
}
export function keepDevice(token: string, remember: boolean) {
  forgetDevice();
  try { (remember ? localStorage : sessionStorage).setItem(DEVICE, token); } catch { /* storage off */ }
}
export function forgetDevice() {
  try { localStorage.removeItem(DEVICE); sessionStorage.removeItem(DEVICE); } catch { /* storage off */ }
}

async function call(method: string, path: string, session?: string, body?: unknown): Promise<Response> {
  const dev = device();
  try {
    return await fetch(SERVER + path, {
      method,
      headers: { ...(session ? { authorization: `Bearer ${session}` } : {}), ...(dev ? { "x-vault-device": dev } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Offline("Can't reach marobotic.dev");
  }
}

/** Signed in: the session. Web Vault on a browser it doesn't know yet: a ticket for the mailed code. */
export type SignedIn = { session: string } | { ticket: string };
type AuthAnswer = { session?: string; ticket?: string; needCode?: boolean; error?: string; retryIn?: number; needPassword?: boolean };

const wait = (j: AuthAnswer) => (j.retryIn ? ` Try again in ${j.retryIn < 90 ? `${j.retryIn} seconds` : `${Math.ceil(j.retryIn / 60)} minutes`}.` : "");

/** The reCAPTCHA token (web Vault) or nothing; when it can't be had, the reason is the person's to see. */
async function captchaOf(action: "login" | "register" | "forgot"): Promise<{ recaptcha?: string }> {
  // The reason itself is on the reCAPTCHA line by the button (with Retry); the form just points there.
  const t = await captcha(action).catch(() => { throw new SignInError("reCAPTCHA didn't work: see the line above the button."); });
  return t ? { recaptcha: t } : {};
}

async function auth(path: "/auth/login" | "/auth/register", body: Record<string, unknown>, fallback: string): Promise<SignedIn> {
  const extra = await captchaOf(path === "/auth/login" ? "login" : "register");
  const dev = device();
  const r = await call("POST", path, undefined, { ...body, ...extra, ...(dev ? { device: dev } : {}) });
  const j = (await r.json().catch(() => ({}))) as AuthAnswer;
  if (r.status >= 500 && r.status !== 503) throw new Offline("marobotic.dev is not answering");
  if (r.ok && j.needCode && j.ticket) return { ticket: j.ticket };
  if (j.needPassword) throw new NeedPassword(fallback);
  if (!r.ok || !j.session) throw new SignInError((j.error || fallback) + wait(j));
  return { session: j.session };
}

/** Sign in, or (`create`) make a new marobotic account, the same one Hourglass and Jukebox use: the
 *  session, on the web perhaps a ticket for the mailed code, or a SignInError in the account server's own words. */
export async function start(email: string, password: string, create = false): Promise<SignedIn> {
  // The password stays here: the account knows a key made from it (one way, Argon2id). Accounts from before that
  // send the password once more, with the key, and never again.
  const key = toBase64(deriveKeys(email, password).authKey);
  if (create) return auth("/auth/register", { email, auth: key }, "That account couldn't be created.");
  const wrong = "That email and password don't match a marobotic account.";
  try { return await auth("/auth/login", { email, auth: key }, wrong); }
  catch (e) { if (!(e instanceof NeedPassword)) throw e; }
  return auth("/auth/login", { email, password, auth: key }, wrong);
}

const sessionOf = (r: SignedIn) => {
  if ("ticket" in r) throw new SignInError("This sign-in needs the code mailed to you. Open vault.marobotic.dev to finish it.");
  return r.session;
};
/** The account's session (the apps and the browser extension), or a SignInError in the account server's own words. */
export const signIn = async (email: string, password: string): Promise<string> => sessionOf(await start(email, password));
/** A new marobotic account; its session, or the server's reason. */
export const register = async (email: string, password: string): Promise<string> => sessionOf(await start(email, password, true));

/** Web Vault: the code from the mail. Gives the session; this browser's device token is kept here. */
export async function confirmCode(ticket: string, code: string, remember: boolean): Promise<string> {
  const r = await call("POST", "/auth/code", undefined, { ticket, code, remember });
  const j = (await r.json().catch(() => ({}))) as { session?: string; device?: string; error?: string; expired?: boolean };
  if (r.status >= 500) throw new Offline("marobotic.dev is not answering");
  if (!r.ok || !j.session || !j.device) throw Object.assign(new SignInError(j.error || "That code didn't work."), { expired: !!j.expired });
  keepDevice(j.device, remember);
  return j.session;
}

/** Mails a link to choose a new password (the same answer for any email). */
export async function forgot(email: string): Promise<void> {
  const r = await call("POST", "/auth/forgot", undefined, { email, app: "vault", ...(await captchaOf("forgot")) });
  if (r.status >= 500) throw new Offline("marobotic.dev is not answering");
  if (!r.ok) { const j = (await r.json().catch(() => ({}))) as { error?: string }; throw new SignInError(j.error || "That didn't work. Try again in a minute."); }
}

/** Signed out by the server; on the web, a device token it no longer knows is forgotten here too. */
async function signedOut(r: Response): Promise<SignInError> {
  if (isWeb) { const j = (await r.json().catch(() => ({}))) as { device?: boolean }; if (j.device) forgetDevice(); }
  return new SignInError("Sign in again.");
}

/** The vault on the server and its version, or null when this account has none yet. */
export async function fetchVault(session: string): Promise<{ rev: number; file: VaultFile } | null> {
  const r = await call("GET", "/api/vault", session);
  if (r.status === 404) return null;
  if (r.status === 401) throw await signedOut(r);
  if (!r.ok) throw new Offline("marobotic.dev is not answering");
  return (await r.json()) as { rev: number; file: VaultFile };
}

/** Save on the server. `conflict` holds the newer vault when another device saved first. */
export async function pushVault(session: string, base: number, file: VaultFile): Promise<{ rev: number } | { conflict: { rev: number; file: VaultFile } }> {
  const r = await call("PUT", "/api/vault", session, { base, file });
  if (r.status === 409) return { conflict: (await r.json()) as { rev: number; file: VaultFile } };
  if (r.status === 401) throw await signedOut(r);
  if (!r.ok) throw new Offline("marobotic.dev is not answering");
  return (await r.json()) as { rev: number };
}

// The account's picture: set here or at marobotic.dev/dashboard, shown in every marobotic app.
const CACHE = "https://marobotic.dev/cache";

/** The picture's address for an email (found by its sha256, like Gravatar), or null when there is none;
 *  `fresh` skips the copy the window may have kept from the last minute. */
export async function pictureOf(email: string, fresh = false): Promise<string | null> {
  if (!email || !crypto.subtle) return null;
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase()));
  const url = `${CACHE}/avatar/${[...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")}?t=${fresh ? Date.now() : Date.now() >> 16}`;
  return new Promise((done) => { const i = new Image(); i.onload = () => done(url); i.onerror = () => done(null); i.src = url; });
}

/** A new picture (any image; the server crops it to its middle square), or null to remove it. */
export async function setPicture(session: string, image: Blob | null): Promise<void> {
  let r: Response;
  try {
    r = await fetch(`${CACHE}/account/avatar`, {
      method: image ? "POST" : "DELETE",
      headers: { authorization: `Bearer ${session}`, ...(image ? { "content-type": image.type || "application/octet-stream" } : {}) },
      body: image ?? undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new Offline("Can't reach marobotic.dev");
  }
  if (r.status === 401) throw new SignInError("Sign in again.");
  if (!r.ok) { const j = (await r.json().catch(() => ({}))) as { error?: string }; throw new Error(j.error || "That picture couldn't be saved."); }
}
