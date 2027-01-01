// Letterbox's server: the web client's pages plus a small API over each person's Zoho mailboxes. Live at
// marobotic.dev/letterbox (nginx strips the prefix). Sign-in is the marobotic account (maro-cache, shared
// with Hourglass, Jukebox and Vault); its session rides in an HttpOnly cookie, or a Bearer token in the app.
// Each account then adds its own Zoho mailboxes in Settings, through Zoho's sign-in page.
//
//   POST /auth/login {email, password} | /auth/register | /auth/forgot | /auth/logout
//   GET  /api/me                                         -> { email, accounts: [{id, email, name, color}], canAdd }
//   POST /api/accounts/connect {app}                     -> { url }: Zoho's sign-in page
//   GET  /oauth/zoho?code&state&accounts-server          <- Zoho sends the person back here
//   POST /api/accounts/remove {id}
//   GET  /api/folders                                    -> [{ account, folders } | { account, error }]
//   GET  /api/messages?account=<id>|all&folder=<id>|inbox|unread|important&cursor&limit
//   GET  /api/search?q=&account=<id>|all&cursor&limit    -> both: { messages, next, errors }
//   GET  /api/message?account=&folder=&id=               -> headers, html body, attachments
//   GET  /api/attachment?account=&folder=&id=&att=&name= -> the file
//   POST /api/actions {action, items: [{account, id, folder}]}
//   POST /api/folder {action: readall|empty, account: <id>|all, folder: <id>|p:<path>|unread} -> { done, deleted, more, failed }
//     With stream:true: NDJSON counting -> start{total} -> progress{marked|deleted,total,items:[{account,id}]}
//     -> done{marked|deleted,failed} or error{marked|deleted,error}; marked counts confirmed readall batch ids.
//   POST /api/upload?account=&name=  (raw file)          -> an attachment reference for /api/send
//   POST /api/send {account, to, cc, bcc, subject, text, attachments, replyTo}
//   POST /api/push/register {token, platform, settings?, env?, topic?} | /api/push/unregister {token}
//        (Android: its FCM token; iPhone: its APNs token, notification settings, sandbox/production, bundle id)
//   GET  /api/codes                                      -> { codes: [{key, account, from, fromAddress, domain, subject, time, code?, link?, linkText?}] }
//        sign-in codes and verification links in the last 15 minutes of Inbox mail (codes.ts), for Vault
//   POST /api/codes/used {key}                           -> that one isn't offered again
//   GET  /health
// Writes need the header x-letterbox: 1, which a page on another site can't send without CORS.
// A list over several mailboxes takes the newest mail of each and hands back a cursor: where each mailbox
// is up to, so the next page carries on in every one of them.
//
// env LETTERBOX_ZOHO_APP (Zoho client JSON: client_id, client_secret, redirect_uri), LETTERBOX_DATA
//     (accounts.json's folder, /var/lib/marobotic-letterbox), LETTERBOX_KEY (/etc/marobotic/letterbox.key),
//     LETTERBOX_USERS (comma separated; empty lets every marobotic account in), LETTERBOX_PORT (8970),
//     LETTERBOX_HOST (127.0.0.1), LETTERBOX_COOKIE_PATH (/), MARO_ACCOUNT_URL (http://127.0.0.1:8900),
//     LETTERBOX_ZOHO + LETTERBOX_CARRY_OVER: the old Self Client mailbox and the account it is carried over to,
//     LETTERBOX_FCM (the Firebase service-account JSON, /etc/marobotic/letterbox-fcm.json): Android new-mail pushes.
//     LETTERBOX_APNS (/etc/marobotic/letterbox-apns.json: {key_id, team_id, topic, key_file}): iPhone new-mail pushes.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Zoho, accountsServer, exchange, revoke, authorizeUrl, type ZohoApp, type ZohoLogin } from "./zoho.ts";
import { Outlook, PUBLIC_APP, pkce, pasteBack, exchange as msExchange, authorizeUrl as msAuthorizeUrl, type MicrosoftApp } from "./outlook.ts";
import { SAFE_ID, PROVIDER_NAMES, type Mailbox, type Action, type FolderAction, type Folder, type Upload, type Summary, type LoginStep, type PasswordProvider, type ProviderId } from "./mail.ts";
import { AccountStore, publicAccount, providerOf, type Account } from "./accounts.ts";
import { RecentCodes } from "./codes.ts";
import { Apns, cleanSettings, Fcm, NotifiedStore, PushStore, sendIos, watchMail, type MailNote } from "./push.ts";
import { ALL_TAB, PRIMARY_TAB, classifyMail } from "./categories.ts";
import { UserStateStore } from "./user-state.ts";
import { executeOneClickPost, parseMailto, scanMailboxSubscriptions, type LookupFn, type SubscriptionService } from "./unsubscribe.ts";

const MAX_JSON = 1024 * 1024;
const MAX_FILE = 20 * 1024 * 1024;
const COOKIE = "lb_session";
const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", woff2: "font/woff2", svg: "image/svg+xml", png: "image/png", json: "application/manifest+json" };
// The message iframe (srcdoc) inherits this policy, so mail may load images, styles and fonts from the web;
// scripts only ever come from here, and the mail itself runs in a script-less sandbox.
// Google's reCAPTCHA v3 runs on the sign-in screen (marobotic.dev/recaptcha.js, 2026-11-28).
const CSP = "default-src 'self'; script-src 'self' https://www.google.com https://www.gstatic.com; frame-src https://www.google.com; connect-src 'self' https://www.google.com; img-src 'self' https: http: data:; style-src 'self' 'unsafe-inline' https:; font-src 'self' https: data:; media-src https: data:; frame-ancestors 'none'; form-action 'self'";
const ACTIONS = new Set(["read", "unread", "spam", "notspam", "important", "unimportant", "delete"]);
const FOLDER_ACTIONS = new Set(["readall", "empty"]);
const EMPTIABLE = new Set(["Spam", "Trash"]);   // only these can be emptied in one go
const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
// The rest of an over-size body is never read, so the connection has to go with the answer.
const tooBig = (max: number) => Object.assign(fail(413, `That's over ${Math.round(max / 1048576)} MB`), { close: true });

/** "a@x.com, Bee <b@y.org>; c@z.net" -> "a@x.com,b@y.org,c@z.net"; throws on anything that isn't an address. */
export function addresses(s: unknown): string {
  const out: string[] = [];
  for (const part of String(s ?? "").split(/[,;\n]/)) {
    const t = part.trim();
    if (!t) continue;
    const a = (/<([^>]+)>\s*$/.exec(t)?.[1] ?? t).trim();
    if (!ADDRESS.test(a)) throw fail(400, `"${t}" isn't an email address`);
    out.push(a);
  }
  return out.join(",");
}

/** The plain text someone typed, as the HTML body Zoho sends. */
export function textToHtml(text: string): string {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<div style="font-family: sans-serif; white-space: pre-wrap">${esc.replace(/\r?\n/g, "<br>")}</div>`;
}

const ORIGINS = new Set(["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost", "http://127.0.0.1:8970"]);
const ACCOUNT_ID = /^[0-9a-f]{12}$/;
const VIEWS = new Set(["all", "inbox", "unread", "important"]);   // lists that also work over every mailbox at once

/** Where each mailbox of a list is up to: its next 1-based start, or -1 once it has nothing more. */
type Cursor = Record<string, number>;
export const writeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
export function readCursor(s: string): Cursor {
  if (!s) return {};
  try {
    const o = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    const out: Cursor = {};
    for (const [k, v] of Object.entries(o ?? {})) if (ACCOUNT_ID.test(k) && Number.isInteger(v) && ((v as number) >= 1 || v === -1)) out[k] = v as number;
    return out;
  } catch { return {}; }
}

/** One page over several mailboxes, newest first, and the cursor for the next (null when all are done). */
export async function merged(accounts: string[], cursor: Cursor, limit: number, page: (account: string, start: number) => Promise<Summary[]>) {
  const live = accounts.filter((a) => cursor[a] !== -1);
  const got = await Promise.allSettled(live.map((a) => page(a, cursor[a] ?? 1)));
  const errors: { account: string; error: string }[] = [];
  const pool: Summary[] = [];
  live.forEach((a, i) => {
    const g = got[i]!;
    if (g.status === "fulfilled") pool.push(...g.value.map((m) => ({ ...m, account: a })));
    else errors.push({ account: a, error: (g.reason as Error).message });
  });
  pool.sort((x, y) => y.time - x.time);
  const messages = pool.slice(0, limit);
  const next: Cursor = { ...cursor };
  live.forEach((a, i) => {
    const g = got[i]!;
    if (g.status !== "fulfilled") return void (next[a] = -1);   // its error shows once; the rest of the list goes on
    const taken = messages.filter((m) => m.account === a).length;
    next[a] = taken === g.value.length && g.value.length < limit ? -1 : (cursor[a] ?? 1) + taken;
  });
  const done = accounts.every((a) => next[a] === -1);
  return { messages, next: done ? null : writeCursor(next), errors };
}

/** One category-filtered page over several mailboxes, newest first, advancing each raw cursor without skipping or duplicating mail.
 *  Each round waits for the slowest mailbox, so what the first leaves short is fetched in one go.
 *  `enough`: a shorter page will do once it has this many, all newer than anything not looked at yet. */
export async function mergedFiltered(
  accounts: string[],
  cursor: Cursor,
  limit: number,
  keep: (m: Summary) => boolean,
  page: (account: string, start: number, batchSize: number) => Promise<Summary[]>,
  opts: { batchSize?: number; maxScan?: number; enough?: number } = {},
) {
  const batchSize = opts.batchSize ?? 100;
  const maxScan = opts.maxScan ?? 300;
  type ScanState = { start: number; scanned: number; oldest: number; eof: boolean; failed: boolean; matches: { m: Summary; rawPos: number }[] };
  const states = new Map<string, ScanState>();
  for (const a of accounts) {
    if (cursor[a] !== -1) states.set(a, { start: cursor[a] ?? 1, scanned: 0, oldest: Infinity, eof: false, failed: false, matches: [] });
  }
  const errors: { account: string; error: string }[] = [];

  let since = -Infinity;
  for (;;) {
    const toPull: string[] = [];
    for (const [a, st] of states) {
      if (!st.eof && !st.failed && st.scanned < maxScan) toPull.push(a);
    }
    if (!toPull.length) break;
    // Past the point every mailbox has been looked at to, one may still have newer mail than another's found so far.
    const seenTo = Math.max(...toPull.map((a) => states.get(a)!.oldest));
    let sure = 0;
    for (const st of states.values()) for (const x of st.matches) if (x.m.time >= seenTo) sure++;
    if (sure >= Math.min(limit, opts.enough ?? limit)) { since = seenTo; break; }
    const got = await Promise.allSettled(toPull.map((a) => {
      const st = states.get(a)!;
      const want = Math.min(st.scanned ? 200 : batchSize, maxScan - st.scanned);
      return page(a, st.start + st.scanned, want).then((raw) => ({ raw, want }));
    }));
    toPull.forEach((a, i) => {
      const st = states.get(a)!;
      const g = got[i]!;
      if (g.status !== "fulfilled") {
        st.failed = true;
        errors.push({ account: a, error: (g.reason as Error).message });
        return;
      }
      const { raw, want } = g.value;
      for (let j = 0; j < raw.length; j++) {
        const m = raw[j]!;
        if (keep(m)) st.matches.push({ m: { ...m, account: a }, rawPos: st.start + st.scanned + j });
      }
      st.scanned += raw.length;
      for (const m of raw) st.oldest = Math.min(st.oldest, m.time);
      if (raw.length < want) st.eof = true;
    });
  }

  const pool: { m: Summary; rawPos: number }[] = [];
  for (const st of states.values()) pool.push(...st.matches);
  pool.sort((x, y) => y.m.time - x.m.time);
  const chosen = pool.filter((x) => x.m.time >= since).slice(0, limit);
  const chosenSet = new Set(chosen);

  const next: Cursor = { ...cursor };
  for (const [a, st] of states) {
    if (st.failed) { next[a] = -1; continue; }
    const firstUnused = st.matches.find((x) => !chosenSet.has(x));
    if (firstUnused) next[a] = firstUnused.rawPos;
    else if (st.eof) next[a] = -1;
    else next[a] = st.start + st.scanned;
  }
  const done = accounts.every((a) => next[a] === -1);
  return { messages: chosen.map((x) => x.m), next: done ? null : writeCursor(next), errors };
}

/** Every category tab sifts the same All mail, so its older part is kept for a minute and shared between them.
 *  The newest CHUNK is always asked for fresh: if its mails aren't the ones it had, the rest is dropped too.
 *  `forget` runs on every change made through Letterbox. */
export class RecentMail {
  private static readonly CHUNK = 100;
  private static readonly TTL = 60_000;
  private readonly kept = new Map<string, { at: number; top: Promise<string>; older: Map<number, Promise<Summary[]>> }>();

  forget(account: string) { this.kept.delete(account); }

  /** `want` mails from `start` (1-based), asked for in chunks side by side; short only at the mailbox's end. */
  async page(account: string, start: number, want: number, fetch: (start: number, limit: number) => Promise<Summary[]>): Promise<Summary[]> {
    const { CHUNK, TTL } = RecentMail;
    let k = this.kept.get(account);
    if (k && Date.now() - k.at > TTL) k = undefined;
    let first: Promise<Summary[]> | null = null;
    if (start === 1) {
      first = fetch(1, Math.min(CHUNK, want));
      const top = first.then((l) => l.map((m) => m.id).join(), () => "");
      if (k && (await k.top) !== (await top)) k = undefined;
      if (!k || this.kept.get(account) !== k) this.kept.set(account, k = { at: Date.now(), top, older: new Map() });
    }
    const older = k?.older;
    const get = (s: number): Promise<Summary[]> => {
      const n = Math.min(CHUNK, start + want - s);
      if (s === 1 && first) return first;
      if (!older || n !== CHUNK || s % CHUNK !== 1 || s > 2 * CHUNK + 1) return fetch(s, n);
      let p = older.get(s);
      if (!p) {
        older.set(s, p = fetch(s, n));
        p.catch(() => older.delete(s));
      }
      return p;
    };
    const starts: number[] = [];
    for (let s = start; s < start + want; s += CHUNK) starts.push(s);
    const out: Summary[] = [];
    for (const l of await Promise.all(starts.map(get))) {
      out.push(...l);
      if (l.length < CHUNK) break;
    }
    return out;
  }
}

/** Everything unread across someone's mailboxes. One that can't be read counts as it was when last read (`last`), so the
 *  others' new mail still comes through; only the first look at someone needs them all (null), or that one's old mail
 *  would come as new later. */
export async function unreadNotes(accounts: Pick<Account, "id" | "email">[], read: (a: any) => Promise<Summary[]>, last: Map<string, MailNote[]>, firstLook: boolean): Promise<MailNote[] | null> {
  const out: MailNote[] = [];
  for (const a of accounts) {
    try {
      last.set(a.id, (await read(a)).map((m) => ({ key: `${a.id}:${m.id}`, account: a.id, folderId: m.folderId, id: m.id, from: m.from, fromAddress: m.fromAddress,
        subject: m.subject, summary: m.summary, time: m.time, to: a.email })));
    } catch { if (firstLook) return null; }
    out.push(...(last.get(a.id) ?? []));
  }
  return out;
}

/** Zoho's side of adding an account; the tests stand in a fake. */
export type ZohoApi = {
  exchange(code: string, accounts: string): Promise<string>;
  revoke(accounts: string, refreshToken: string): Promise<void>;
  open(login: ZohoLogin): Mailbox;
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
// What the browser shows after Zoho's sign-in, when it doesn't go straight back to Letterbox.
const donePage = (title: string, text: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Letterbox</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121212;color:#f5f5f5;font:15px/1.5 system-ui,sans-serif}main{max-width:420px;padding:24px;text-align:center}h1{font:700 20px ui-monospace,monospace;margin:0 0 8px}p{color:#969696;margin:0 0 18px}a{color:#B14242;font-weight:700}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p><a href="../">Open Letterbox</a></main></body></html>`;

/** Microsoft's side of adding an Outlook account; the tests stand in a fake. */
export type OutlookApi = {
  exchange(code: string, verifier: string): Promise<string>;
  open(refresh: string, save: (refresh: string) => void): Mailbox;
};

export function createLetterboxServer(opts: {
  store: AccountStore; zoho: ZohoApp | null; zohoApi?: ZohoApi;
  microsoft?: MicrosoftApp | null; outlookApi?: OutlookApi;
  /** Providers signed in to with an email and password typed into Letterbox (Proton, Tuta), when loaded. */
  passwordProviders?: Partial<Record<"proton" | "tuta", PasswordProvider>>;
  accountUrl: string; users?: string[]; webDir: string; cookiePath?: string; secure?: boolean;
  push?: PushStore; fcm?: Fcm | null; apns?: Apns | null; notified?: NotifiedStore;
  userState?: UserStateStore;
  unsubscribeFetch?: typeof fetch;
  unsubscribeLookup?: LookupFn;
}) {
  const { store, zoho, accountUrl, webDir, cookiePath = "/", secure = true } = opts;
  const userState = opts.userState ?? new UserStateStore();
  const recentMail = new RecentMail();
  // 10-minute subscription scan cache per (owner, accountId); refreshed on demand.
  const subCache = new Map<string, { at: number; services: SubscriptionService[] }>();
  const SUB_CACHE_TTL = 10 * 60_000;
  const zohoApi: ZohoApi = opts.zohoApi ?? {
    exchange: (code, accounts) => exchange(zoho!, code, accounts),
    revoke,
    open: (login) => new Zoho(login),
  };
  // Outlook works out of the box: a public client and a pasted-back address, unless another app is configured.
  const microsoft: MicrosoftApp = opts.microsoft ?? PUBLIC_APP;
  const outlookApi: OutlookApi = opts.outlookApi ?? {
    exchange: (code, verifier) => msExchange(microsoft, code, verifier),
    open: (refresh, save) => new Outlook(microsoft, refresh, save),
  };
  const passwordProviders = opts.passwordProviders ?? {};
  /** Which kinds of account can be added here, in the order Settings offers them. */
  const addable = (): ProviderId[] => [
    ...(zoho ? ["zoho" as const] : []), "outlook" as const,
    ...(passwordProviders.proton ? ["proton" as const] : []), ...(passwordProviders.tuta ? ["tuta" as const] : []),
  ];
  const users = new Set((opts.users ?? []).map((u) => u.trim().toLowerCase()).filter(Boolean));
  const allowed = (email: string) => !users.size || users.has(email);
  const sessions = new Map<string, { email: string | null; until: number }>();
  // Zoho sign-ins under way: the state Zoho hands back, and whose it is. Each is good once, for 15 minutes.
  const pending = new Map<string, { owner: string; app: boolean; until: number; provider: "zoho" | "outlook"; verifier?: string }>();
  // Proton/Tuta sign-ins waiting on a 2FA code, a second password or a CAPTCHA: good for 10 minutes, once.
  const steps = new Map<string, { owner: string; provider: "proton" | "tuta"; step: LoginStep; until: number }>();
  // An open mailbox keeps its access token (or session and keys) for as long as its provider allows.
  const boxes = new Map<string, Mailbox>();
  function box(a: Account): Mailbox {
    let b = boxes.get(a.id);
    if (b) return b;
    let secret = store.open(a.token);
    // A rotated token or renewed session is written back for every mailbox that shared the old one.
    const save = (next: string) => { store.retoken(secret, next); secret = next; };
    const provider = providerOf(a);
    if (provider === "zoho") {
      const client = a.client
        ? { client_id: a.client.id, client_secret: store.open(a.client.secret) }
        : { client_id: zoho?.client_id ?? "", client_secret: zoho?.client_secret ?? "" };
      b = zohoApi.open({ ...client, refresh_token: secret, accounts: a.accounts, accountId: a.zohoId });
    } else if (provider === "outlook") {

      b = outlookApi.open(secret, save);
    } else {
      const p = passwordProviders[provider];
      if (!p) throw fail(503, `${PROVIDER_NAMES[provider]} isn't set up on this server`);
      b = p.open(secret, a.zohoId, save);
    }
    boxes.set(a.id, b);
    return b;
  }
  const folderCache = new Map<string, { at: number; list: Awaited<ReturnType<Mailbox["folders"]>> }>();
  async function folders(a: Account) {
    const hit = folderCache.get(a.id);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.list;
    const list = await box(a).folders();
    folderCache.set(a.id, { at: Date.now(), list });
    return list;
  }
  const forget = (id: string) => { boxes.delete(id); folderCache.delete(id); };
  // Sign-in codes and verification links for Vault (codes.ts): read from recent Inbox mail, kept in memory only.
  const recentCodes = new RecentCodes();
  const codeBoxes = (email: string) => store.of(email).map((a) => ({
    id: a.id, mailbox: box(a), inbox: async () => (await folders(a)).find((f) => f.type === "Inbox")?.id,
  }));

  // New mail reaches the phones (push.ts).
  const push = opts.push;
  const lastNotes = new Map<string, MailNote[]>();
  if (push && opts.notified && (opts.fcm || opts.apns)) watchMail({
    store: push, notified: opts.notified, fcm: opts.fcm, apns: opts.apns,
    unread: (email) => unreadNotes(store.of(email), (a) => box(a).messages({ unread: true, start: 1, limit: 100 }), lastNotes, !opts.notified!.knows(email)),
  });

  function cookieOf(req: IncomingMessage): string {
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === COOKIE) return decodeURIComponent(v.join("="));
    }
    return "";
  }
  function sessionOf(req: IncomingMessage): string {
    const auth = req.headers.authorization ?? "";
    if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
    return cookieOf(req);
  }
  const setCookie = (value: string, maxAge: number) =>
    `${COOKIE}=${encodeURIComponent(value)}; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;

  /** The signed-in account's email, when it is one of the allowed users. */
  async function who(req: IncomingMessage): Promise<string> {
    const session = sessionOf(req);
    if (!session) throw fail(401, "Sign in");
    const k = sha(session);
    const hit = sessions.get(k);
    let email: string | null;
    if (hit && hit.until > Date.now()) email = hit.email;
    else {
      try {
        const r = await fetch(`${accountUrl}/account`, { headers: { authorization: `Bearer ${session}` }, signal: AbortSignal.timeout(8000) });
        if (r.ok) {
          const o = (await r.json()) as { account?: { email?: string }; email?: string };
          email = String(o.account?.email || o.email || "").toLowerCase() || null;
        } else if (r.status === 401 || r.status === 403) email = null;
        else throw new Error("account server");
      } catch {
        if (!hit?.email) throw fail(503, "The account server is not answering. Try again in a moment.");
        email = hit.email;
      }
      sessions.set(k, { email, until: Date.now() + (email ? 10 * 60_000 : 30_000) });
    }
    if (!email) throw fail(401, "Sign in again");
    if (!allowed(email)) throw fail(403, "This marobotic account can't use Letterbox yet");
    return email;
  }

  async function read(req: IncomingMessage, max: number): Promise<Buffer> {
    if (Number(req.headers["content-length"]) > max) throw tooBig(max);
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      n += c.length;
      if (n > max) throw tooBig(max);
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }
  /** Headers for the account server: the browser's origin and address, so it can check reCAPTCHA and limit by them. */
  function passOn(req: IncomingMessage): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json", "x-real-ip": String(req.headers["x-real-ip"] || req.socket.remoteAddress || "") };
    if (req.headers.origin) h.origin = String(req.headers.origin);
    return h;
  }

  async function json<T>(req: IncomingMessage): Promise<T> {
    try { return JSON.parse((await read(req, MAX_JSON)).toString("utf8")) as T; } catch (e) { throw (e as { status?: number }).status ? e : fail(400, "not JSON"); }
  }

  async function serveStatic(path: string, res: ServerResponse): Promise<boolean> {
    const rel = path === "/" ? "index.html" : normalize(decodeURIComponent(path)).replace(/^[\\/]+/, "");
    if (rel.startsWith("..") || rel.includes(":")) return false;
    const type = TYPES[rel.split(".").pop() ?? ""];
    if (!type) return false;
    try {
      const body = await readFile(join(webDir, rel));
      // nginx adds the site's X-Frame-Options and Referrer-Policy; frame-ancestors covers framing here.
      const page = rel.endsWith(".html") ? { "content-security-policy": CSP } : {};
      res.writeHead(200, { "content-type": type, "cache-control": rel.endsWith(".html") ? "no-cache" : "public, max-age=300", "x-content-type-options": "nosniff", ...page });
      res.end(res.req.method === "HEAD" ? undefined : body);
      return true;
    } catch { return false; }
  }

  /** Zoho's sign-in comes back here: the code becomes a refresh token, and each mailbox it opens is added. */
  async function zohoCallback(url: URL, res: ServerResponse) {
    const html = (status: number, title: string, text: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
      res.end(donePage(title, text));
    };
    const state = url.searchParams.get("state") ?? "";
    const p = pending.get(state);
    pending.delete(state);
    if (!p || p.until < Date.now() || p.provider !== "zoho") return html(400, "That sign-in ran out", "Start again in Letterbox: Settings, Add account.");
    if (url.searchParams.get("error")) return html(400, "No account added", "Zoho's sign-in was cancelled.");
    const code = url.searchParams.get("code") ?? "";
    const accounts = accountsServer(url.searchParams.get("accounts-server") || "https://accounts.zoho.com");
    if (!code || !accounts || !zoho) return html(400, "No account added", "Zoho sent back something Letterbox can't use. Try again.");
    const added: string[] = [];
    try {
      const refresh = await zohoApi.exchange(code, accounts);
      const found = await zohoApi.open({ client_id: zoho.client_id, client_secret: zoho.client_secret, refresh_token: refresh, accounts }).mailboxes();
      if (!found.length) {
        await zohoApi.revoke(accounts, refresh);
        return html(400, "No account added", "That Zoho account has no mailbox.");
      }
      const old = new Set<string>();
      for (const m of found) {
        const { account, replaced } = store.put(p.owner, { email: m.email, name: m.name, zohoId: m.id, accounts, refreshToken: refresh });
        forget(account.id);
        if (replaced) old.add(replaced);
        added.push(m.email);
      }
      // Adding an account again gives it a new token; the old one is ended (Zoho caps how many one client holds).
      for (const t of old) if (t !== refresh) await zohoApi.revoke(accounts, t).catch(() => {});
    } catch (e) {
      console.error("zoho sign-in:", (e as Error).message);
      return html(502, "No account added", (e as Error).message);
    }
    if (!p.app) {
      res.writeHead(302, { location: `../?added=${encodeURIComponent(added.join(", "))}`, "cache-control": "no-store" });
      return res.end();
    }
    return html(200, "Account added", `${added.join(", ")} is in Letterbox now. Go back to the app; this tab can close.`);
  }

  /** The end of a Microsoft sign-in, however it came back (a redirect here, or the address pasted into Letterbox):
   *  the state must be one this person started, the code becomes a refresh token, and the mailbox is added. */
  async function finishMicrosoft(params: URLSearchParams, owner: string | null): Promise<{ added: string; app: boolean }> {
    const state = params.get("state") ?? "";
    const p = pending.get(state);
    if (p && (owner === null || p.owner === owner)) pending.delete(state);
    if (!p || p.until < Date.now() || p.provider !== "outlook" || (owner !== null && p.owner !== owner) || !p.verifier) throw fail(400, "That sign-in ran out. Start again: Settings, Add account.");
    if (params.get("error")) throw fail(400, params.get("error_description")?.split("\r\n")[0] || "Microsoft's sign-in was cancelled.");
    const code = params.get("code") ?? "";
    if (!code) throw fail(400, "That address has no sign-in code in it. Paste the whole address the browser ended up on.");
    let refresh = await outlookApi.exchange(code, p.verifier);
    const m = await outlookApi.open(refresh, (next) => { refresh = next; }).accountInfo();
    const { account } = store.put(p.owner, { provider: "outlook", email: m.email, name: m.name, zohoId: m.id, accounts: "outlook", refreshToken: refresh });
    forget(account.id);
    return { added: m.email, app: p.app };
  }

  /** Microsoft's sign-in comes back here when the app's redirect is this server (an app of our own). */
  async function microsoftCallback(url: URL, res: ServerResponse) {
    const html = (status: number, title: string, text: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
      res.end(donePage(title, text));
    };
    let done: { added: string; app: boolean };
    try { done = await finishMicrosoft(url.searchParams, null); } catch (e) {
      const err = e as Error & { status?: number };
      if (!err.status || err.status >= 500) console.error("microsoft sign-in:", err.message);
      return html(err.status ?? 502, "No account added", err.message);
    }
    if (!done.app) {
      res.writeHead(302, { location: `../?added=${encodeURIComponent(done.added)}`, "cache-control": "no-store" });
      return res.end();
    }
    return html(200, "Account added", `${done.added} is in Letterbox now. Go back to the app; this tab can close.`);
  }

  /** Where a Proton/Tuta sign-in is up to, for the client: added, or what it needs next. */
  function stepReply(owner: string, provider: "proton" | "tuta", step: LoginStep) {
    if (step.done) {
      if (!step.mailboxes.length) {
        void passwordProviders[provider]?.logout(step.secret).catch(() => {});   // nothing kept opens it: end it there too
        throw fail(400, `That ${PROVIDER_NAMES[provider]} account has no address`);
      }
      const added: string[] = [];
      for (const m of step.mailboxes) {
        const { account, replaced } = store.put(owner, { provider, email: m.email, name: m.name, zohoId: m.id, accounts: provider, refreshToken: step.secret });
        // Added again: the old session is ended once nothing opens with it any more.
        if (replaced && replaced !== step.secret && !store.usesToken(replaced)) void passwordProviders[provider]?.logout(replaced).catch(() => {});
        forget(account.id);
        added.push(m.email);
      }
      return { done: true, added };
    }
    const now = Date.now();
    for (const [k, v] of steps) if (v.until < now) steps.delete(k);
    const id = randomBytes(24).toString("hex");
    steps.set(id, { owner, provider, step, until: now + 10 * 60_000 });
    return { done: false, step: id, need: step.need, url: step.url ?? null, prompt: step.prompt ?? null };
  }

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const origin = String(req.headers.origin ?? "");
    const cors: Record<string, string> = ORIGINS.has(origin)
      ? { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization, content-type, x-letterbox", "access-control-allow-methods": "GET, POST, DELETE, OPTIONS", vary: "origin" }
      : {};
    const send = (status: number, obj: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors, ...headers });
      res.end(JSON.stringify(obj));
    };
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const q = (k: string) => url.searchParams.get(k) ?? "";
    try {
      if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
      if (path === "/health") return send(200, { ok: true });
      if (path === "/oauth/zoho" && req.method === "GET") return await zohoCallback(url, res);
      if (path === "/oauth/microsoft" && req.method === "GET") return await microsoftCallback(url, res);
      if ((req.method === "GET" || req.method === "HEAD") && !path.startsWith("/api/") && !path.startsWith("/auth/")) {
        if (await serveStatic(path, res)) return;
        return send(404, { error: "not found" });
      }
      const writing = req.method !== "GET" && req.method !== "HEAD";
      if (writing && req.headers["x-letterbox"] !== "1") return send(403, { error: "missing x-letterbox header" });

      if ((path === "/auth/login" || path === "/auth/register") && req.method === "POST") {
        const body = await json<{ email?: string; password?: string; recaptcha?: string }>(req);
        const email = String(body.email ?? "").trim().toLowerCase(), password = body.password;
        if (!allowed(email)) return send(403, { error: "This marobotic account can't use Letterbox yet" });
        const r = await fetch(`${accountUrl}${path}`, { method: "POST", headers: passOn(req), body: JSON.stringify({ email, password, recaptcha: body.recaptcha }), signal: AbortSignal.timeout(15000) });
        const out = (await r.json().catch(() => ({}))) as { session?: string; account?: { email?: string }; error?: string; retryIn?: number };
        if (!r.ok || !out.session) return send(r.status >= 500 ? 503 : 401, { error: out.error || "That email and password don't match a marobotic account.", retryIn: out.retryIn });
        const got = String(out.account?.email ?? email).toLowerCase();
        if (!allowed(got)) return send(403, { error: "This marobotic account can't use Letterbox yet" });
        sessions.set(sha(out.session), { email: got, until: Date.now() + 10 * 60_000 });
        return send(200, { ok: true, session: out.session, email: got }, { "set-cookie": setCookie(out.session, 30 * 86400) });
      }
      if (path === "/auth/forgot" && req.method === "POST") {
        const body = await json<{ email?: string; app?: string; recaptcha?: string }>(req);
        const email = String(body.email ?? "").trim().toLowerCase();
        const r = await fetch(`${accountUrl}/auth/forgot`, { method: "POST", headers: passOn(req), body: JSON.stringify({ email, app: body.app || "music", recaptcha: body.recaptcha }), signal: AbortSignal.timeout(15000) });
        const out = (await r.json().catch(() => ({}))) as { error?: string };
        if (!r.ok) return send(r.status >= 500 ? 503 : r.status, { error: out.error || "That didn't work. Try again in a minute." });
        return send(200, { ok: true });
      }
      if (path === "/auth/logout" && req.method === "POST") {
        const s = sessionOf(req);
        if (s) sessions.delete(sha(s));
        return send(200, { ok: true }, { "set-cookie": setCookie("", 0) });
      }

      if (!path.startsWith("/api/")) return send(404, { error: "not found" });
      const email = await who(req);
      const mine = () => store.of(email);
      if (writing) {
        // After the change too: a list asked for while it was being made may hold the mail as it was.
        const ids = mine().map((a) => a.id), drop = () => ids.forEach((id) => recentMail.forget(id));
        drop();
        res.once("finish", drop);
      }
      /** One of the signed-in person's mailboxes; nobody else's. */
      const pick = (id: string) => {
        const a = store.get(email, id);
        if (!a) throw fail(404, "That mailbox isn't in your Letterbox");
        return a;
      };
      const listArgs = () => ({
        cursor: readCursor(q("cursor")),
        limit: Math.min(200, Math.max(1, Number(q("limit")) || 50)),
        targets: q("account") === "all" ? mine() : [pick(q("account"))],
      });

      if (path === "/api/me" && req.method === "GET") return send(200, { email, accounts: mine().map(publicAccount), canAdd: addable().length > 0, providers: addable() });
      // The marobotic account's picture (the one Vault, Hourglass and Tasks show): passed on to maro-cache with
      // the session, which the web page itself never holds (it lives in an HttpOnly cookie).
      if (path === "/api/avatar" && (req.method === "POST" || req.method === "DELETE")) {
        const body = req.method === "POST" ? await read(req, 10 * 1024 * 1024) : undefined;
        const r = await fetch(`${accountUrl}/account/avatar`, {
          method: req.method,
          headers: { authorization: `Bearer ${sessionOf(req)}`, ...(body ? { "content-type": String(req.headers["content-type"] || "application/octet-stream") } : {}) },
          body: body ? new Uint8Array(body) : undefined,
          signal: AbortSignal.timeout(30000),
        });
        const out = (await r.json().catch(() => ({}))) as { error?: string };
        return send(r.ok ? 200 : r.status >= 500 ? 502 : r.status, r.ok ? { ok: true } : { error: out.error || "That picture couldn't be saved." });
      }
      if (path === "/api/accounts/connect" && req.method === "POST") {
        const body = await json<{ app?: boolean; provider?: string }>(req);
        const provider = body.provider === "outlook" ? "outlook" : "zoho";
        if (provider === "zoho" && !zoho) return send(503, { error: "Adding Zoho accounts isn't set up on this server yet" });

        const now = Date.now();
        for (const [k, v] of pending) if (v.until < now) pending.delete(k);
        const state = randomBytes(24).toString("hex");
        if (provider === "zoho") {
          pending.set(state, { owner: email, app: Boolean(body.app), until: now + 15 * 60_000, provider });
          return send(200, { url: authorizeUrl(zoho!, state) });
        }
        const { verifier, challenge } = pkce();
        pending.set(state, { owner: email, app: Boolean(body.app), until: now + 15 * 60_000, provider, verifier });
        // paste: the sign-in ends on a localhost page nothing answers; the person pastes that address to
        // /api/accounts/connect/finish.
        return send(200, { url: msAuthorizeUrl(microsoft, state, challenge), paste: pasteBack(microsoft) });
      }
      if (path === "/api/accounts/connect/finish" && req.method === "POST") {
        const body = await json<{ url?: string }>(req);
        const pasted = String(body.url ?? "").trim();
        let params: URLSearchParams;
        try { params = new URL(pasted).searchParams; } catch { params = new URLSearchParams(pasted.replace(/^[^?]*?/, "")); }
        if (pasted.length > 8192 || (!params.get("code") && !params.get("error"))) return send(400, { error: "Paste the whole address the browser ended up on (it starts with https://localhost/?code=)" });
        return send(200, { done: true, added: [(await finishMicrosoft(params, email)).added] });
      }
      // Proton and Tuta: the email and password come here once and are never kept; what is kept is the session the
      // provider makes from them (sealed). A 2FA code, second password or CAPTCHA goes to /login/next.
      if (path === "/api/accounts/login" && req.method === "POST") {
        const body = await json<{ provider?: string; email?: string; password?: string }>(req);
        const provider = body.provider === "proton" || body.provider === "tuta" ? body.provider : null;
        const p = provider && passwordProviders[provider];
        if (!provider || !p) return send(400, { error: "That kind of account can't be added here" });
        const login = String(body.email ?? "").trim(), password = String(body.password ?? "");
        if (!login || !password || login.length > 320 || password.length > 1024) return send(400, { error: "Enter the email and password" });
        return send(200, stepReply(email, provider, await p.login(login, password)));
      }
      if (path === "/api/accounts/login/next" && req.method === "POST") {
        const body = await json<{ step?: string; answer?: string }>(req);
        const id = String(body.step ?? "");
        const s = steps.get(id);
        steps.delete(id);
        if (!s || s.owner !== email || s.until < Date.now() || s.step.done) return send(400, { error: "That sign-in ran out. Start again." });
        const answer = String(body.answer ?? "").trim();
        if (!answer || answer.length > 4096) return send(400, { error: "Enter the answer" });
        return send(200, stepReply(email, s.provider, await s.step.next(answer)));
      }
      if (path === "/api/accounts/remove" && req.method === "POST") {
        const { id } = await json<{ id?: string }>(req);
        const a = store.remove(email, String(id ?? ""));
        if (!a) return send(404, { error: "That mailbox isn't in your Letterbox" });
        forget(a.id);
        userState.forgetAccount(email, a.id);
        subCache.delete(`${email}:${a.id}`);
        const secret = store.open(a.token), provider = providerOf(a);
        // A carried-over mailbox's token belongs to the old Self Client, so it is left alone. A shared sign-in
        // (several Zoho mailboxes or Proton addresses) is only ended with the last mailbox it opens.
        if (a.client || store.usesToken(secret)) return send(200, { ok: true });
        if (provider === "zoho") await zohoApi.revoke(a.accounts, secret).catch(() => {});
        else if (provider === "proton" || provider === "tuta") await passwordProviders[provider]?.logout(secret).catch(() => {});
        // Outlook has no way to end one refresh token; it's forgotten here and lapses unused (90 days).
        return send(200, { ok: true });
      }

      if ((path === "/api/push/register" || path === "/api/push/unregister") && req.method === "POST") {
        const { token, platform, settings, env, topic } = await json<{ token?: unknown; platform?: unknown; settings?: unknown; env?: unknown; topic?: unknown }>(req);
        if (!PushStore.valid(token)) return send(400, { error: "bad token" });
        if (!push) return send(503, { error: "Push isn't set up on this server" });
        if (path === "/api/push/register") {
          const kind = platform === "android" || platform === "ios" ? platform : "other";
          push.add(email, token, kind, {
            settings: cleanSettings(settings),
            env: env === "production" || env === "sandbox" ? env : undefined,
            // the bundle id the phone was signed with (it carries the team's suffix): the topic its alerts go to
            topic: typeof topic === "string" && /^[\w.-]{3,155}$/.test(topic) ? topic : undefined,
          });
        } else push.remove(token, email);
        return send(200, { ok: true });
      }
      // Settings' "Send test notification" on the iPhone: a real alert through Apple, so the whole path is tested.
      if (path === "/api/push/test" && req.method === "POST") {
        const { token } = await json<{ token?: unknown }>(req);
        const d = push?.devicesOf(email).find((x) => x.token === token);
        if (!d || !push) return send(404, { error: "This phone isn't registered" });
        if (d.platform !== "ios" || !opts.apns) return send(400, { error: "Test pushes are for iPhones" });
        const r = await sendIos(push, opts.apns, d, { type: "alert", collapseId: `test-${Date.now()}`, payload: {
          aps: { alert: { title: "Letterbox", body: "Test notification: new mail will reach this iPhone." }, sound: "default" }, test: true,
        } });
        return send(r === "ok" ? 200 : 502, r === "ok" ? { ok: true } : { error: `Apple refused it (${r})` });
      }

      if (path === "/api/codes" && req.method === "GET") return send(200, { codes: await recentCodes.list(email, codeBoxes(email)) });
      if (path === "/api/codes/used" && req.method === "POST") {
        const { key } = await json<{ key?: unknown }>(req);
        if (typeof key !== "string" || key.length > 1100) return send(400, { error: "bad key" });
        recentCodes.markUsed(email, key);
        return send(200, { ok: true });
      }
      if (path === "/api/folders" && req.method === "GET") {
        return send(200, await Promise.all(mine().map((a) => folders(a).then(
          (list) => ({ account: a.id, folders: list }),
          (e: Error) => ({ account: a.id, error: e.message }),
        ))));
      }
      if (path === "/api/categories" && req.method === "GET") {
        return send(200, userState.getCategories(email));
      }
      if (path === "/api/categories" && req.method === "POST") {
        const body = await json<{ action?: string; sender?: string; tab?: string; tabs?: unknown; primarySenders?: unknown }>(req);
        if (body.action === "reset") return send(200, userState.resetCategories(email));
        if (body.action === "move") {
          const sender = String(body.sender ?? "").trim().toLowerCase();
          const tab = String(body.tab ?? "").trim().toLowerCase();
          if (!ADDRESS.test(sender) || !tab) return send(400, { error: "sender and tab are required" });
          return send(200, userState.moveSender(email, sender, tab));
        }
        return send(200, userState.setCategories(email, body));
      }

      if (path === "/api/subscriptions" && req.method === "GET") {
        const targets = q("account") === "all" || !q("account") ? mine() : [pick(q("account"))];
        const refresh = q("refresh") === "1";
        const unsubscribed = userState.getUnsubscribed(email);
        const now = Date.now();
        const got = await Promise.allSettled(targets.map(async (a) => {
          const key = `${email}:${a.id}`;
          const hit = !refresh ? subCache.get(key) : undefined;
          let list: SubscriptionService[];
          if (hit && now - hit.at < SUB_CACHE_TTL) {
            list = hit.services;
          } else {
            list = await scanMailboxSubscriptions({
              accountId: a.id,
              accountEmail: a.email,
              box: box(a),
              folders: await folders(a),
              unsubscribed,
            });
            subCache.set(key, { at: now, services: list });
          }
          // Re-apply latest persisted unsubscribed records even on cache hits.
          return list.map((s) => {
            const prev = unsubscribed.get(`${a.id}:${s.sender}`);
            if (!prev) return s;
            return { ...s, unsubscribedAt: prev.at, unsubscribedMethod: prev.method, stillEmailing: s.latestTime > prev.at + 60_000 };
          });
        }));
        const services: SubscriptionService[] = [];
        const errors: { account: string; email: string; error: string }[] = [];
        targets.forEach((a, i) => {
          const r = got[i]!;
          if (r.status === "fulfilled") services.push(...r.value);
          else errors.push({ account: a.id, email: a.email, error: (r.reason as Error).message });
        });
        services.sort((x, y) => {
          const xd = x.unsubscribedAt && !x.stillEmailing ? 1 : 0;
          const yd = y.unsubscribedAt && !y.stillEmailing ? 1 : 0;
          return xd - yd || y.count - x.count || y.latestTime - x.latestTime;
        });
        return send(200, { services, errors, scannedAt: now });
      }

      if (path === "/api/unsubscribe" && req.method === "POST") {
        type UnsubReqItem = {
          account?: string; sender?: string; name?: string; sampleId?: string; sampleFolderId?: string;
          oneClick?: boolean; url?: string; mailto?: string; messageIds?: { id?: string; folderId?: string }[];
        };
        const body = await json<{ items?: UnsubReqItem[]; trashExisting?: boolean; markUrlOpened?: boolean }>(req);
        if (!Array.isArray(body.items) || !body.items.length || body.items.length > 100) {
          return send(400, { error: "Pick at least one service to unsubscribe from" });
        }
        const resolved = body.items.map((raw) => {
          const acct = pick(String(raw.account ?? ""));
          const sender = String(raw.sender ?? "").trim().toLowerCase();
          if (!ADDRESS.test(sender)) throw fail(400, "Invalid sender address");
          const url = typeof raw.url === "string" && /^https?:\/\//i.test(raw.url.trim()) ? raw.url.trim() : undefined;
          const mailto = typeof raw.mailto === "string" && /^mailto:/i.test(raw.mailto.trim()) ? raw.mailto.trim() : undefined;
          const messageIds = (Array.isArray(raw.messageIds) ? raw.messageIds : [])
            .slice(0, 200)
            .map((m) => ({ id: String(m?.id ?? ""), folderId: String(m?.folderId ?? "") }))
            .filter((m) => SAFE_ID.test(m.id) && SAFE_ID.test(m.folderId));
          return {
            acct,
            sender,
            name: String(raw.name ?? sender).slice(0, 120),
            sampleId: typeof raw.sampleId === "string" && SAFE_ID.test(raw.sampleId) ? raw.sampleId : undefined,
            oneClick: Boolean(raw.oneClick && url && /^https:\/\//i.test(url)),
            url,
            mailto,
            messageIds,
          };
        });
        type UnsubResult = {
          account: string; sender: string; status: "unsubscribed" | "open" | "failed";
          method?: "one-click" | "mailto" | "url"; url?: string; error?: string; trashed?: number;
        };
        const results: UnsubResult[] = new Array(resolved.length);
        const trashExisting = Boolean(body.trashExisting);
        const markUrlOpened = Boolean(body.markUrlOpened);
        for (let i = 0; i < resolved.length; i += 4) {
          await Promise.all(resolved.slice(i, i + 4).map(async (item, off) => {
            const idx = i + off;
            const mail = box(item.acct);
            let doneMethod: "one-click" | "mailto" | null = null;
            let lastErr = "";
            if (item.oneClick && item.url) {
              try {
                const nativeOk = item.sampleId && mail.nativeUnsubscribe ? await mail.nativeUnsubscribe(item.sampleId) : false;
                if (!nativeOk) await executeOneClickPost(item.url, { fetchFn: opts.unsubscribeFetch, lookupFn: opts.unsubscribeLookup });
                doneMethod = "one-click";
              } catch (e) {
                lastErr = (e as Error).message;
              }
            }
            if (!doneMethod && item.mailto) {
              const parsed = parseMailto(item.mailto);
              if (parsed) {
                try {
                  await mail.send({ to: parsed.to, subject: parsed.subject, html: textToHtml(parsed.body) });
                  doneMethod = "mailto";
                } catch (e) {
                  lastErr = (e as Error).message;
                }
              }
            }
            if (doneMethod) {
              userState.markUnsubscribed(email, { account: item.acct.id, sender: item.sender, name: item.name, at: Date.now(), method: doneMethod });
              let trashed = 0;
              if (trashExisting && item.messageIds.length) {
                const gone = new Set((await folders(item.acct)).filter((f) => f.type === "Trash" || f.type === "Spam").map((f) => f.id));
                const toTrash = item.messageIds.filter((m) => !gone.has(m.folderId));
                for (let j = 0; j < toTrash.length; j += 6) {
                  const batch = await Promise.allSettled(toTrash.slice(j, j + 6).map((m) => mail.remove(m.folderId, m.id, false)));
                  trashed += batch.filter((r) => r.status === "fulfilled").length;
                }
                if (trashed) subCache.delete(`${email}:${item.acct.id}`);
              }
              results[idx] = { account: item.acct.id, sender: item.sender, status: "unsubscribed", method: doneMethod, ...(trashed ? { trashed } : {}) };
              return;
            }
            if (item.url) {
              if (markUrlOpened) {
                userState.markUnsubscribed(email, { account: item.acct.id, sender: item.sender, name: item.name, at: Date.now(), method: "url" });
              }
              results[idx] = { account: item.acct.id, sender: item.sender, status: "open", method: "url", url: item.url, ...(lastErr ? { error: lastErr } : {}) };
              return;
            }
            results[idx] = { account: item.acct.id, sender: item.sender, status: "failed", error: lastErr || "No unsubscribe method found" };
          }));
        }
        return send(200, { results });
      }

      if (path === "/api/messages" && req.method === "GET") {
        const folder = q("folder");
        const category = q("category").trim().toLowerCase();
        const { cursor, limit, targets } = listArgs();
        // A folder by its path (p:/Inbox, p:/Inbox/Receipts) is the same folder in every mailbox that has it.
        const byPath = folder.startsWith("p:") && folder.length <= 302 ? folder.slice(2).toLowerCase() : null;
        if (!VIEWS.has(folder) && !byPath && (!SAFE_ID.test(folder) || targets.length !== 1)) return send(400, { error: "folder is required" });
        const fetchPage = async (id: string, start: number, pageLimit: number) => {
          const a = pick(id);
          if (folder === "all") return box(a).messages({ start, limit: pageLimit });
          if (folder === "unread") return box(a).messages({ unread: true, start, limit: pageLimit });
          if (folder === "important") return box(a).messages({ flagged: true, start, limit: pageLimit });
          const folderId = folder === "inbox" ? (await folders(a)).find((f) => f.type === "Inbox")?.id
            : byPath !== null ? (await folders(a)).find((f) => (f.path || "").toLowerCase() === byPath)?.id
            : folder;
          return folderId ? box(a).messages({ folderId, start, limit: pageLimit }) : [];
        };
        if (category && category !== ALL_TAB) {
          const cats = userState.getCategories(email);
          return send(200, await mergedFiltered(
            targets.map((a) => a.id), cursor, limit,
            (m) => classifyMail(m, cats) === category,
            (id, start, want) => folder === "all" ? recentMail.page(id, start, want, (s, n) => fetchPage(id, s, n)) : fetchPage(id, start, want),
            // Most mail is Primary, and what opens first: it shows what the newest have, and the list asks for more.
            // The other tabs are sparse, so they look through the whole scan at once.
            category === PRIMARY_TAB ? { batchSize: 100, enough: 20 } : { batchSize: folder === "all" ? 300 : 200 },
          ));
        }
        return send(200, await merged(targets.map((a) => a.id), cursor, limit, (id, start) => fetchPage(id, start, limit)));
      }
      if (path === "/api/search" && req.method === "GET") {
        const text = q("q").trim().slice(0, 300);
        if (!text) return send(400, { error: "What should I search for?" });
        const { cursor, limit, targets } = listArgs();
        return send(200, await merged(targets.map((a) => a.id), cursor, limit, (id, start) => box(pick(id)).search(text, start, limit)));
      }
      if (path === "/api/message" && req.method === "GET") return send(200, await box(pick(q("account"))).message(q("folder"), q("id")));
      if (path === "/api/attachment" && req.method === "GET") {
        const r = await box(pick(q("account"))).attachment(q("folder"), q("id"), q("att"));
        if (!r.ok || !r.body) return send(502, { error: `${PROVIDER_NAMES[providerOf(pick(q("account")))]} didn't hand over that file` });
        const name = (q("name") || "attachment").replace(/[\r\n"\\/]/g, "_");
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
          ...cors,
        });
        for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
        return res.end();
      }

      if (path === "/api/actions" && req.method === "POST") {
        const { action, items } = await json<{ action?: string; items?: { account?: string; id?: string; folder?: string }[] }>(req);
        if (!ACTIONS.has(String(action)) || !Array.isArray(items) || !items.length || items.length > 500) return send(400, { error: "bad action" });
        const list = items.map((i) => ({ account: String(i.account ?? ""), id: String(i.id ?? ""), folder: String(i.folder ?? "") }));
        if (!list.every((i) => SAFE_ID.test(i.id) && SAFE_ID.test(i.folder))) return send(400, { error: "bad message id" });
        const groups = new Map<Account, typeof list>();
        for (const i of list) {
          const a = pick(i.account);
          groups.set(a, [...(groups.get(a) ?? []), i]);
        }
        let done = 0, why = "";
        const failed: string[] = [];
        const miss = (ids: string[]) => (e: Error) => { failed.push(...ids); why ||= e.message; };
        for (const [a, group] of groups) {
          const mail = box(a);
          if (action !== "delete") {
            await mail.update(action as Action, group.map((i) => i.id)).then(() => void (done += group.length), miss(group.map((i) => i.id)));
            continue;
          }
          // Delete moves to Trash; deleting from Trash (or Spam) removes the mail for good.
          const gone = new Set((await folders(a)).filter((f) => f.type === "Trash" || f.type === "Spam").map((f) => f.id));
          for (let i = 0; i < group.length; i += 6) {
            await Promise.all(group.slice(i, i + 6).map((m) => mail.remove(m.folder, m.id, gone.has(m.folder)).then(() => void done++, miss([m.id]))));
          }
        }
        if (failed.length && !done) return send(502, { error: why || "Zoho didn't do that", done, failed });
        return send(200, { ok: !failed.length, done, failed });
      }

      if (path === "/api/folder" && req.method === "POST") {
        const body = await json<{ action?: string; account?: string; folder?: string; stream?: boolean }>(req);
        const action = String(body.action ?? "") as FolderAction, folder = String(body.folder ?? "");
        if (!FOLDER_ACTIONS.has(action)) return send(400, { error: "bad action" });
        const targets = body.account === "all" ? mine() : [pick(String(body.account ?? ""))];
        // A folder by its path is that folder in every mailbox; Unread is every folder but Spam and Trash.
        const byPath = folder.startsWith("p:") && folder.length <= 302 ? folder.slice(2).toLowerCase() : null;
        const unread = (folder === "unread" || folder === "all") && action === "readall";
        if ((folder === "unread" || folder === "all") && !unread) return send(400, { error: "Only Spam and Trash can be emptied" });
        if (!unread && !byPath && (!SAFE_ID.test(folder) || targets.length !== 1)) return send(400, { error: "folder is required" });
        const resolveFolders = async () => {
          const work: { a: Account; f: Folder }[] = [];
          for (const a of targets) {
            const list = (await folders(a)).filter((f) => unread ? !EMPTIABLE.has(f.type)
              : byPath !== null ? (f.path || `/${f.name}`).toLowerCase() === byPath : f.id === folder);
            for (const f of list) {
              if (action === "empty" && !EMPTIABLE.has(f.type)) throw fail(400, "Only Spam and Trash can be emptied");
              work.push({ a, f });
            }
          }
          return work;
        };
        if (body.stream === true) {
          res.writeHead(200, { ...cors, "content-type": "application/x-ndjson", "X-Accel-Buffering": "no", "cache-control": "no-store" });
          res.flushHeaders();
          let completed = 0;
          const count = () => action === "readall" ? { marked: completed } : { deleted: completed };
          const event = (value: unknown) => {
            if (res.destroyed) throw new Error("Connection closed");
            res.write(JSON.stringify(value) + "\n");
          };
          const until = Date.now() + 10 * 60_000;
          try {
            event({ type: "counting" });
            const work = await resolveFolders();
            let total = 0;
            const unreadIds: string[][] = [];
            for (const { a, f } of work) {
              if (action === "empty") total += await box(a).countFolder(f.id, until);
              else {
                // Keep a snapshot: paging the unread view while marking would skip rows as it shrinks.
                const ids: string[] = [];
                for (;;) {
                  if (res.destroyed) throw new Error("Connection closed");
                  if (Date.now() > until) throw new Error("Counting stopped after the safety time limit. Try again.");
                  const page = await box(a).messages({ folderId: f.id, unread: true, start: ids.length + 1, limit: 200 });
                  ids.push(...page.map((m) => m.id));
                  if (page.length < 200) break;
                }
                unreadIds.push(ids);
                total += ids.length;
              }
            }
            event({ type: "start", total });
            const progress = (a: Account, ids: string[]) => {
              completed += ids.length;
              event({ type: "progress", ...count(), total, items: ids.map((id) => ({ account: a.id, id })) });
            };
            for (const [index, { a, f }] of work.entries()) {
              if (action === "empty") {
                const r = await box(a).folderAction(action, f.id, until, (ids) => progress(a, ids));
                if (r.more) throw new Error("Deletion stopped after the safety time limit. Try again to delete the remaining mail.");
              } else {
                const ids = unreadIds[index]!;
                for (let i = 0; i < ids.length; i += 25) {
                  if (res.destroyed) throw new Error("Connection closed");
                  if (Date.now() > until) throw new Error("Marking read stopped after the safety time limit. Try again.");
                  const batch = ids.slice(i, i + 25);
                  await box(a).update("read", batch);
                  progress(a, batch);
                }
              }
            }
            // Catch anything that arrived after counting, using the legacy folder-level markAsRead.
            if (action === "readall") for (const { a, f } of work) {
              if (res.destroyed) throw new Error("Connection closed");
              if (Date.now() > until) throw new Error("Marking read stopped after the safety time limit. Try again.");
              await box(a).folderAction(action, f.id, until);
            }
            event({ type: "done", ...count(), failed: [] });
          } catch (e) {
            if (!res.destroyed) event({ type: "error", error: (e as Error).message, ...count() });
          } finally { res.end(); }
          return;
        }
        let done = 0, deleted = 0, more = false, why = "";
        const failed: string[] = [];
        const until = Date.now() + 40_000;   // under nginx's 60 s; the app asks again while `more`
        for (const { a, f } of await resolveFolders()) {
          await box(a).folderAction(action, f.id, until).then((r) => { done++; deleted += r.deleted; more ||= r.more; },
            (e: Error & { deleted?: number }) => { failed.push(`${a.id}:${f.id}`); deleted += e.deleted ?? 0; why ||= e.message; });
        }
        if (failed.length && !done) return send(502, { error: why || "Zoho didn't do that", done, deleted, failed });
        return send(200, { ok: !failed.length, done, deleted, more, failed });
      }

      if (path === "/api/upload" && req.method === "POST") {
        const name = q("name").replace(/[\r\n\\/]/g, "_").slice(0, 200);
        if (!name) return send(400, { error: "name is required" });
        const a = pick(q("account"));
        return send(200, await box(a).upload(name, await read(req, MAX_FILE)));
      }
      if (path === "/api/send" && req.method === "POST") {
        const m = await json<{ account?: string; to?: string; cc?: string; bcc?: string; subject?: string; text?: string; attachments?: Upload[]; replyTo?: string }>(req);
        const a = pick(String(m.account ?? ""));
        const to = addresses(m.to);
        if (!to) return send(400, { error: "Who is it to?" });
        // Whatever string fields the provider's upload handed out, and nothing else (a few, each short).
        const attachments = (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 20).map((x): Upload => {
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(x ?? {}).slice(0, 12)) if (typeof v === "string" && /^[A-Za-z_]{1,40}$/.test(k) && v.length <= 20000) out[k] = v;
          return { ...out, name: String(out.name ?? out.attachmentName ?? "attachment") };
        });
        await box(a).send({
          to, cc: addresses(m.cc), bcc: addresses(m.bcc), subject: String(m.subject ?? "").slice(0, 500),
          html: textToHtml(String(m.text ?? "")), attachments, ...(m.replyTo ? { replyTo: String(m.replyTo) } : {}),
        });
        return send(200, { ok: true });
      }
      send(404, { error: "not found" });
    } catch (e) {
      const err = e as Error & { status?: number; close?: boolean };
      if (!err.status || err.status >= 500 || path.startsWith("/api/accounts/login")) console.error(req.method, path, err.message);
      if (!res.headersSent) send(err.status ?? 500, { error: err.status ? err.message : "something went wrong" }, err.close ? { connection: "close" } : {});
      else res.end();
    }
  });
}

/** The mailbox Letterbox opened before accounts existed (a Self Client token): added once to `owner`, with
 *  the client it was made with. Removing it afterwards keeps it removed. */
export async function carryOver(store: AccountStore, file: string, owner: string): Promise<void> {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as { client_id: string; client_secret: string; refresh_token: string; accounts?: string };
  const accounts = cfg.accounts ?? "https://accounts.zoho.com";
  const found = await new Zoho({ ...cfg, accounts }).mailboxes();
  for (const m of found) {
    const key = `${owner} ${accounts} ${m.id}`;
    if (store.carried(key)) continue;
    store.put(owner, { email: m.email, name: m.name, zohoId: m.id, accounts, refreshToken: cfg.refresh_token, client: { id: cfg.client_id, secret: cfg.client_secret } });
    store.markCarried(key);
    console.log(`carried ${m.email} over to ${owner}`);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop()!)) {
  const env = process.env;
  const store = new AccountStore(join(env.LETTERBOX_DATA || "/var/lib/marobotic-letterbox", "accounts.json"), env.LETTERBOX_KEY || "/etc/marobotic/letterbox.key");
  const appFile = env.LETTERBOX_ZOHO_APP;
  const zoho: ZohoApp | null = appFile && existsSync(appFile) ? JSON.parse(readFileSync(appFile, "utf8")) : null;
  if (!zoho) console.warn("No LETTERBOX_ZOHO_APP: nobody can add a Zoho account yet");
  const msFile = env.LETTERBOX_MICROSOFT_APP;
  const microsoft: MicrosoftApp | null = msFile && existsSync(msFile) ? JSON.parse(readFileSync(msFile, "utf8")) : null;
  if (!microsoft) console.log("Outlook signs in as the public client (no LETTERBOX_MICROSOFT_APP)");
  // Proton and Tuta load on their own, so one that won't load (a missing package) leaves the rest running.
  const passwordProviders: Partial<Record<"proton" | "tuta", PasswordProvider>> = {};
  for (const name of ["proton", "tuta"] as const) {
    try { passwordProviders[name] = (await import(`./${name}.ts`))[name]; }
    catch (e) { console.warn(`${name} provider not loaded:`, (e as Error).message); }
  }
  const old = env.LETTERBOX_ZOHO, owner = env.LETTERBOX_CARRY_OVER?.trim().toLowerCase();
  if (old && owner && existsSync(old)) carryOver(store, old, owner).catch((e) => console.error("carry over:", (e as Error).message));
  const fcm = Fcm.fromFile(env.LETTERBOX_FCM || "/etc/marobotic/letterbox-fcm.json");
  if (!fcm) console.warn("No LETTERBOX_FCM key: Android phones won't get new-mail pushes");
  let apns: Apns | null = null;
  try { apns = Apns.fromFile(env.LETTERBOX_APNS || "/etc/marobotic/letterbox-apns.json"); }
  catch (e) { console.error("APNs config:", (e as Error).message); }
  if (!apns) console.warn("No LETTERBOX_APNS config: iPhones won't get new-mail pushes");
  const dataDir = env.LETTERBOX_DATA || "/var/lib/marobotic-letterbox";
  const port = Number(env.LETTERBOX_PORT || 8970);
  const host = env.LETTERBOX_HOST || "127.0.0.1";
  createLetterboxServer({
    store, zoho, fcm, apns, microsoft, passwordProviders,
    userState: new UserStateStore(join(dataDir, "user-state.json")),
    push: new PushStore(join(dataDir, "push.json")),
    notified: new NotifiedStore(join(dataDir, "notified.json")),
    accountUrl: (env.MARO_ACCOUNT_URL || "http://127.0.0.1:8900").replace(/\/+$/, ""),
    users: (env.LETTERBOX_USERS || "").split(","),
    webDir: env.LETTERBOX_WEB || fileURLToPath(new URL("../dist/", import.meta.url)),
    cookiePath: env.LETTERBOX_COOKIE_PATH || "/",
    secure: env.LETTERBOX_INSECURE_COOKIE !== "1",
  }).listen(port, host, () => console.log(`letterbox on http://${host}:${port}`));
}
