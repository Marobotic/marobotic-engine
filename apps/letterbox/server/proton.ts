// Proton Mail provider. Proton has no public API and Bridge needs a paid plan, so Letterbox talks to Proton's own
// web API the way the web client (mail.proton.me) does. It is unofficial: when Proton changes it, fix it here.
// Sources read to write this (2026-11): github.com/ProtonMail/go-proton-api, ProtonMail/go-srp and ProtonMail/WebClients
// (packages/shared/lib/api/*.ts, packages/shared/lib/keys, packages/mail-composer/src/helpers/send).
//
// Every request: base https://mail.proton.me/api, headers `x-pm-appversion: Other` (APP_VERSION below)
// and `accept: application/vnd.protonmail.v1+json`; signed-in ones add `x-pm-uid: <UID>` and
// `authorization: Bearer <AccessToken>`. Replies are JSON with `Code` 1000 (1001 for batches); errors carry
// `Code`, `Error` and `Details`.
//
// Sign-in (SRP in proton/srp.ts):
//   POST auth/v4/sessions                 header x-enforce-unauthsession: true -> {UID, AccessToken} (an unauthenticated
//                                         session; the web client signs in on one; skipped if refused)
//   POST core/v4/auth/info                {Username, Intent:"Proton"} -> {Version, Modulus (PGP-signed), ServerEphemeral, Salt, SRPSession}
//   POST core/v4/auth                     {Username, ClientEphemeral, ClientProof, SRPSession, PersistentCookies:0}
//                                         -> {UID, AccessToken, RefreshToken, ServerProof, PasswordMode (2 = two passwords), 2FA:{Enabled (bit 1 TOTP, bit 2 FIDO2)}}
//   POST core/v4/auth/2fa                 {TwoFactorCode}
//   Code 9001 = human verification: Details {HumanVerificationToken, HumanVerificationMethods}. The person solves it
//   at https://verify.proton.me/?methods=captcha&token=<token>, then the request that asked (only that one: the proof
//   is redeemed when it is used) goes again with headers
//   x-pm-human-verification-token: <token> and x-pm-human-verification-token-type: captcha.
//   Code 8002 = wrong password.
//   POST auth/v4/refresh                  {UID, RefreshToken, ResponseType:"token", GrantType:"refresh_token", RedirectURI, State}
//                                         -> new AccessToken and RefreshToken (the old refresh token is spent)
//   DELETE core/v4/auth                   sign out
// Keys:
//   GET core/v4/users -> {User:{Keys}}, GET core/v4/keys/salts -> {KeySalts:[{ID, KeySalt}]} (only at sign-in),
//   GET core/v4/addresses -> {Addresses:[{ID, Email, DisplayName, Status, Keys:[{PrivateKey, Token, Signature, Primary, Active}]}]}
//   key password = last 31 chars of bcrypt($2y$10$, password, KeySalt of the primary user key); it opens the user
//   keys; an address key with Token+Signature opens with the Token (decrypted with and signed by the user key).
//   GET core/v4/keys/all?Email=&InternalOnly=0 -> {Address:{Keys:[{PublicKey, Flags, Primary}]}, CatchAll, Unverified, ProtonMX}
//   (Flags bit 4 = not for mail; Code 33103 = external domain, 33101/33102 = no such address)
// Mail:
//   GET core/v4/labels?Type=3 -> {Labels:[{ID, Name, ParentID, Path, Order}]} (folders; system ids are fixed, below)
//   GET mail/v4/messages?Page(0-based)&PageSize(<=150)&LabelID&Unread&Keyword&AddressID&Sort=Time&Desc=1 -> {Total, Messages}
//   GET mail/v4/messages/<id> -> {Message:{Body (armored), MIMEType, Attachments:[{ID, Name, Size, MIMEType, KeyPackets, Headers}]}}
//   GET mail/v4/messages/count?AddressID -> {Counts:[{LabelID, Total, Unread}]}
//   GET mail/v4/attachments/<id> -> the data packet (binary)
//   PUT mail/v4/messages/read | unread | delete {IDs}, PUT mail/v4/messages/label | unlabel {LabelID, IDs}
//   DELETE mail/v4/messages/empty?LabelID&AddressID
// Sending (draft, attachments, then packages):
//   POST mail/v4/messages {Message:{ToList, CCList, BCCList, Subject, Sender:{Name, Address}, AddressID, Body (armored),
//        MIMEType:"text/html", Unread:0}, ParentID?, Action? (0 reply)} -> {Message:{ID}}
//   POST mail/v4/attachments  multipart: MessageID, Filename, MIMEType, Disposition, KeyPackets, DataPacket, Signature (blobs)
//   POST mail/v4/messages/<draft id> {Packages:[{Addresses:{<email>:{Type, Signature, BodyKeyPacket?, AttachmentKeyPackets?}},
//        MIMEType:"text/html", Type (OR of the address types), Body (base64 data packet), BodyKey?:{Key, Algorithm},
//        AttachmentKeys?:{<id>:{Key, Algorithm}}}]}
//   Type 1 = Proton recipient (session keys encrypted to their key), 4 = anyone else (session keys in the clear to
//   Proton, which sends the mail unencrypted).

import { randomBytes } from "node:crypto";
import type { PrivateKey } from "openpgp";
import type { Folder, Summary, Message, Attachment, Upload, Outgoing, Action, FolderAction, Mailbox, MailboxInfo, LoginStep, PasswordProvider, UnsubscribeInfo } from "./mail.ts";
import { parseUnsubscribeHeaders } from "./unsubscribe.ts";
import { srpProofs, keyPassword } from "./proton/srp.ts";
import {
  type ApiKey, unlockUserKeys, unlockAddressKeys, decryptArmored, decryptAttachment, sessionKeyOf, encryptSessionKey,
  encryptAttachment, encryptDraftBody, encryptPackageBody, readPublicKey,
} from "./proton/crypto.ts";
import { parseMime, leaves, mimeBody, textToHtml, charset } from "./proton/mime.ts";
import { inlineCid, imageType } from "./zoho.ts";

export const API = "https://mail.proton.me/api";
/** What Letterbox says it is: not one of Proton's own apps. Proton forbids others posing as those (the README of
 *  github.com/ProtonDriveApps/sdk, "Identify your application"), and Letterbox did until 2026-12-27, as web-mail@...
 *  Proton has registered names for outside Drive apps only ("external-mail-..." is refused, code 5002); for mail it takes
 *  "Other", as hydroxide sends. Never set this to a Proton app's name to get past a refusal. */
export const APP_VERSION = "Other";
const USER_AGENT = "Letterbox (third-party mail app)";
const TOKEN_INVALID = 12087;   // WebClients' API_CUSTOM_ERROR_CODES.TOKEN_INVALID: "CAPTCHA validation failed"
const PAGE_MAX = 150;   // go-proton-api's maxPageSize

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
type ProtonError = Error & { status: number; code?: number; http?: number; details?: any };

/** The system folders Letterbox shows, by Proton's fixed label ids, then Starred for "flagged". */
export const SYSTEM_FOLDERS: Folder[] = [
  { id: "0", name: "Inbox", type: "Inbox", path: "/Inbox" },
  { id: "8", name: "Drafts", type: "Drafts", path: "/Drafts" },
  { id: "7", name: "Sent", type: "Sent", path: "/Sent" },
  { id: "4", name: "Spam", type: "Spam", path: "/Spam" },
  { id: "3", name: "Trash", type: "Trash", path: "/Trash" },
  { id: "6", name: "Archive", type: "Archive", path: "/Archive" },
];
export const LABEL = { inbox: "0", trash: "3", spam: "4", allMail: "5", starred: "10", almostAllMail: "15" } as const;

/** Proton's folder labels (Type 3) as Letterbox folders: custom ones get a path of their names from the top. */
export function normaliseFolders(labels: { ID: string; Name: string; ParentID?: string | null }[]): Folder[] {
  const byId = new Map(labels.map((l) => [l.ID, l]));
  const pathOf = (l: { ID: string; Name: string; ParentID?: string | null }): string => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let cur: typeof l | undefined = l; cur && !seen.has(cur.ID); cur = cur.ParentID ? byId.get(cur.ParentID) : undefined) {
      seen.add(cur.ID);
      names.unshift(cur.Name);
    }
    return "/" + names.join("/");
  };
  return [...SYSTEM_FOLDERS, ...labels.map((l) => ({ id: l.ID, name: l.Name, type: "Custom", path: pathOf(l) }))];
}

/** 1-based `start` and `limit` as Proton's 0-based pages: one page when they line up, else two to slice from. */
export function pageSpan(start: number, limit: number, max = PAGE_MAX): { size: number; pages: number[]; offset: number } {
  start = Math.max(1, Math.floor(start) || 1);
  limit = Math.max(1, Math.floor(limit) || 1);
  const size = Math.min(limit, max);
  const first = Math.floor((start - 1) / size);
  const last = Math.floor((start - 1 + limit - 1) / size);
  const pages: number[] = [];
  for (let p = first; p <= last; p++) pages.push(p);
  return { size, pages, offset: start - 1 - first * size };
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP

type Auth = { uid: string; access: string };
type Req = { query?: Record<string, string | number | undefined>; json?: unknown; form?: FormData; auth?: Auth | null; hv?: { token: string; type: string } | null; headers?: Record<string, string>; timeout?: number };

async function request(method: string, path: string, o: Req = {}): Promise<Response> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) q.set(k, String(v));
  const headers: Record<string, string> = { accept: "application/vnd.protonmail.v1+json", "x-pm-appversion": APP_VERSION, "user-agent": USER_AGENT, ...o.headers };
  if (o.auth) { headers["x-pm-uid"] = o.auth.uid; headers.authorization = `Bearer ${o.auth.access}`; }
  if (o.hv) { headers["x-pm-human-verification-token"] = o.hv.token; headers["x-pm-human-verification-token-type"] = o.hv.type; }
  if (o.json !== undefined) headers["content-type"] = "application/json";
  const url = `${API}/${path}${q.size ? `?${q}` : ""}`;
  try {
    return await fetch(url, { method, headers, body: o.form ?? (o.json !== undefined ? JSON.stringify(o.json) : undefined), signal: AbortSignal.timeout(o.timeout ?? 20000) });
  } catch (e) {
    throw fail(502, `Letterbox couldn't reach Proton (${(e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message})`);
  }
}

async function parse(r: Response): Promise<any> {
  const text = await r.text();
  let j: any = null;
  try { j = text ? JSON.parse(text) : {}; } catch { /* below */ }
  if (r.ok && j && (j.Code === undefined || j.Code === 1000 || j.Code === 1001)) return j;
  const err = fail(502, `Proton said ${r.status}: ${j?.Error ?? (j ? "request failed" : "a reply Letterbox couldn't read")}`) as ProtonError;
  err.http = r.status;
  err.code = j?.Code;
  err.details = j?.Details;
  if (r.status === 429) err.message = "Proton asked Letterbox to slow down. Try again in a minute.";
  throw err;
}

const call = async (method: string, path: string, o?: Req) => parse(await request(method, path, o));

/** A batch reply (Code 1001) fails per message: one Response each, like go-proton-api's LabelMessagesRes.ok(). */
export function batchOk(j: any): void {
  const bad = ((j?.Responses ?? []) as any[]).filter((r) => r?.Response?.Code !== undefined && r.Response.Code !== 1000);
  if (bad.length) throw fail(502, `Proton didn't do that for ${bad.length} message${bad.length === 1 ? "" : "s"}: ${bad[0].Response.Error ?? bad[0].Response.Code}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Sessions: one per sign-in, shared by every address it opens, so a spent refresh token is only spent once.

/** What the server seals and keeps. Never the password: keyPass is the salted key password, which opens the keys
 *  but can't sign in. */
export type Secret = { v: 1; uid: string; access: string; refresh: string; keyPass: string; n: number };   // n: refreshes so far
type Unlocked = { addresses: { id: string; email: string; name: string; keys: PrivateKey[] }[]; all: PrivateKey[] };

export function parseSecret(secret: string): Secret {
  let s: any;
  try { s = JSON.parse(secret); } catch { /* below */ }
  if (!s || typeof s.uid !== "string" || typeof s.refresh !== "string" || typeof s.keyPass !== "string") throw fail(502, "Letterbox can't read this Proton sign-in. Remove the account and add it again.");
  return { v: 1, uid: s.uid, access: typeof s.access === "string" ? s.access : "", refresh: s.refresh, keyPass: s.keyPass, n: Number(s.n) || 0 };
}

export class Session {
  uid: string;
  access: string;
  refresh: string;
  readonly keyPass: string;
  n: number;
  secret: string;
  /** Every open mailbox's `save`, by mailbox id, so the server re-opening an account replaces rather than adds. */
  readonly saves = new Map<string, (secret: string) => void>();
  private refreshing: Promise<void> | null = null;
  private unlocked: Promise<Unlocked> | null = null;
  private folderCache: { at: number; list: Promise<Folder[]> } | null = null;

  constructor(s: Secret, secret: string) {
    this.uid = s.uid;
    this.access = s.access;
    this.refresh = s.refresh;
    this.keyPass = s.keyPass;
    this.n = s.n;
    this.secret = secret;
  }

  adopt(p: Secret, secret: string) {
    this.access = p.access;
    this.refresh = p.refresh;
    this.n = p.n;
    this.secret = secret;
    // Mailboxes already open from the older secret hold stale records: hand them this one.
    const saves = [...this.saves.values()];
    queueMicrotask(() => { for (const save of saves) { try { save(secret); } catch { /* next rotation */ } } });
  }

  /** Swaps the refresh token for new tokens, once, however many requests saw the 401 at the same time. */
  refreshAfter(failedAccess: string): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (this.access !== failedAccess) return Promise.resolve();   // someone already refreshed past that token
    this.refreshing = this.doRefresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async doRefresh() {
    const r = await request("POST", "auth/v4/refresh", {
      headers: { "x-pm-uid": this.uid },
      json: { UID: this.uid, RefreshToken: this.refresh, ResponseType: "token", GrantType: "refresh_token", RedirectURI: "https://protonmail.ch", State: randomBytes(16).toString("hex") },
      timeout: 15000,
    });
    // 400/422: the refresh token is spent or revoked (go-proton-api de-auths on those); 401 the same.
    if (r.status === 400 || r.status === 401 || r.status === 422) throw fail(502, "Proton signed this account out. Remove it and add it again.");
    const j = await parse(r);
    if (!j.AccessToken || !j.RefreshToken) throw fail(502, "Proton didn't refresh this sign-in");
    this.access = j.AccessToken;
    this.refresh = j.RefreshToken;
    // One string for every mailbox: the server compares secrets by equality.
    this.n++;
    this.secret = JSON.stringify({ v: 1, uid: this.uid, access: this.access, refresh: this.refresh, keyPass: this.keyPass, n: this.n } satisfies Secret);
    for (const save of this.saves.values()) { try { save(this.secret); } catch { /* one store failing mustn't stop the rest */ } }
  }

  /** A signed-in request; a 401 refreshes once and tries again. */
  async raw(method: string, path: string, o: Req = {}): Promise<Response> {
    if (!this.access) await this.refreshAfter("");
    for (let attempt = 0; ; attempt++) {
      const access = this.access;
      const r = await request(method, path, { ...o, auth: { uid: this.uid, access } });
      if (r.status !== 401 || attempt) return r;
      await r.body?.cancel().catch(() => {});
      await this.refreshAfter(access);
    }
  }

  async api(method: string, path: string, o?: Req): Promise<any> { return parse(await this.raw(method, path, o)); }

  /** The user's keys and every enabled address with its keys, unlocked with the stored key password. */
  keys(): Promise<Unlocked> {
    this.unlocked ??= this.unlock().catch((e) => { this.unlocked = null; throw e; });
    return this.unlocked;
  }

  private async unlock(): Promise<Unlocked> {
    const [{ User }, { Addresses }] = await Promise.all([this.api("GET", "core/v4/users"), this.api("GET", "core/v4/addresses")]);
    const user = await unlockUserKeys(User?.Keys ?? [], this.keyPass).catch(() => {
      throw fail(502, "This Proton account's password changed. Remove it and add it again.");
    });
    const addresses: Unlocked["addresses"] = [];
    for (const a of (Addresses ?? []) as any[]) {
      if (a.Status !== 1) continue;   // 0 disabled, 2 being deleted
      addresses.push({ id: String(a.ID), email: String(a.Email).toLowerCase(), name: String(a.DisplayName ?? ""), keys: await unlockAddressKeys(a.Keys ?? [], this.keyPass, user) });
    }
    return { addresses, all: [...addresses.flatMap((a) => a.keys), ...user] };
  }

  folders(): Promise<Folder[]> {
    if (!this.folderCache || Date.now() - this.folderCache.at > 60_000) {
      const list = this.api("GET", "core/v4/labels", { query: { Type: 3 } }).then((j) => normaliseFolders(j.Labels ?? []));
      list.catch(() => { this.folderCache = null; });
      this.folderCache = { at: Date.now(), list };
    }
    return this.folderCache.list;
  }
}

/** Live sessions by UID. Every mailbox opened from one sign-in shares its entry. */
export const sessions = new Map<string, Session>();

// ---------------------------------------------------------------------------------------------------------------
// The mailbox: one Proton address.

const ADDRESS_LINE = (r: any) => (r?.Name && r.Name !== r.Address ? `${r.Name} <${r.Address}>` : String(r?.Address ?? ""));
const list = (rs: any) => (Array.isArray(rs) ? rs.map(ADDRESS_LINE).filter(Boolean).join(", ") : "");
const chunks = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const header = (h: any, name: string): string => {
  const v = h?.[name] ?? h?.[name.toLowerCase()] ?? Object.entries(h ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  return String(Array.isArray(v) ? v[0] ?? "" : v ?? "");
};
const MIME_NAMES: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  txt: "text/plain", html: "text/html", csv: "text/csv", zip: "application/zip", json: "application/json", ics: "text/calendar",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", mp3: "audio/mpeg", mp4: "video/mp4",
};
const mimeOf = (name: string) => MIME_NAMES[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream";
const ID = /^[A-Za-z0-9_\-=+/]{1,512}$/;
const checkId = (...ids: string[]) => { if (!ids.every((i) => ID.test(i))) throw fail(400, "bad id"); };
// openpgp's errors have no status; the server would show "something went wrong".
const unreadable = (e: unknown): never => { throw fail(502, `Letterbox couldn't decrypt that (${(e as Error).message})`); };
const MIME_PART = /^mime\.(\d{1,4})$/;   // an attachment inside a PGP/MIME body, which has no Proton id

export class ProtonMailbox implements Mailbox {
  private readonly s: Session;
  private readonly addressId: string;

  constructor(s: Session, addressId: string) {
    this.s = s;
    this.addressId = addressId;
  }

  async mailboxes(): Promise<MailboxInfo[]> {
    return (await this.s.keys()).addresses.map((a) => ({ id: a.id, email: a.email, name: a.name }));
  }

  private async address() {
    const a = (await this.s.keys()).addresses.find((x) => x.id === this.addressId);
    if (!a) throw fail(404, "This Proton address is gone or turned off");
    return a;
  }

  async accountInfo(): Promise<MailboxInfo> {
    const a = await this.address();
    return { id: a.id, email: a.email, name: a.name };
  }

  folders(): Promise<Folder[]> { return this.s.folders(); }

  private summary(m: any, folderId: string): Summary {
    return {
      id: String(m.ID), threadId: m.ConversationID ? String(m.ConversationID) : null, threadCount: 0, folderId,
      from: String(m.Sender?.Name || m.Sender?.Address || ""), fromAddress: String(m.Sender?.Address ?? ""),
      to: list(m.ToList), subject: String(m.Subject ?? ""), summary: "",   // bodies are encrypted: Proton has no snippet
      time: Number(m.Time) * 1000 || 0, unread: m.Unread === 1, attachment: Number(m.NumAttachments) > 0,
      flagged: Array.isArray(m.LabelIDs) && m.LabelIDs.includes(LABEL.starred),
    };
  }

  /** A run of mail by Proton's filters, 1-based `start`, newest first. */
  private async list(filter: Record<string, string | number | undefined>, start: number, limit: number, folderId?: string): Promise<Summary[]> {
    const { size, pages, offset } = pageSpan(start, limit);
    const got: any[] = [];
    for (const Page of pages) {
      const j = await this.s.api("GET", "mail/v4/messages", { query: { ...filter, Page, PageSize: size, AddressID: this.addressId, Sort: "Time", Desc: 1 } });
      const ms = (j.Messages ?? []) as any[];
      got.push(...ms);
      if (ms.length < size) break;
    }
    const slice = got.slice(offset, offset + limit);
    // A list across folders: each mail's folder is the label of its that is a folder.
    let folderIds: Set<string> | null = null;
    if (!folderId && slice.length) folderIds = new Set((await this.s.folders()).map((f) => f.id));
    return slice.map((m) => this.summary(m, folderId ?? ((m.LabelIDs ?? []) as string[]).find((l) => folderIds!.has(l)) ?? LABEL.allMail));
  }

  messages({ folderId, unread = false, flagged = false, start = 1, limit = 50 }: { folderId?: string; unread?: boolean; flagged?: boolean; start?: number; limit?: number }): Promise<Summary[]> {
    // No folder: All mail and unread everywhere but Spam and Trash use "almost all mail"; starred mail is its own label.
    const LabelID = folderId ?? (flagged ? LABEL.starred : LABEL.almostAllMail);
    return this.list({ LabelID, Unread: unread ? 1 : undefined, Starred: folderId && flagged ? 1 : undefined }, start, limit, folderId);
  }

  // Proton searches only what it can read: subjects, senders and recipients (bodies are encrypted).
  search(q: string, start = 1, limit = 50): Promise<Summary[]> {
    return this.list({ LabelID: LABEL.allMail, Keyword: q.trim() }, start, limit);
  }

  private async fetchMessage(id: string): Promise<any> {
    checkId(id);
    const { Message } = await this.s.api("GET", `mail/v4/messages/${encodeURIComponent(id)}`);
    if (!Message) throw fail(404, "Proton has no such message");
    return Message;
  }

  async unsubscribeHeaders(items: { folderId: string; id: string }[]): Promise<Map<string, UnsubscribeInfo | null>> {
    const out = new Map<string, UnsubscribeInfo | null>();
    for (let i = 0; i < items.length; i += 6) {
      await Promise.all(items.slice(i, i + 6).map(async ({ id }) => {
        try {
          const m = await this.fetchMessage(id);
          const fromHeaders = parseUnsubscribeHeaders(m.ParsedHeaders);
          const methods = m.UnsubscribeMethods;
          if (fromHeaders) {
            if (methods?.OneClick && fromHeaders.url) fromHeaders.oneClick = true;
            out.set(id, fromHeaders);
            return;
          }
          if (methods && typeof methods === "object") {
            const url = typeof methods.HttpClient === "string" && /^https?:\/\//i.test(methods.HttpClient) ? methods.HttpClient : undefined;
            const toAddr = Array.isArray(methods.Mailto?.ToList) ? methods.Mailto.ToList[0] : undefined;
            const mailto = typeof toAddr === "string" && toAddr.includes("@")
              ? `mailto:${toAddr}${methods.Mailto?.Subject ? `?subject=${encodeURIComponent(String(methods.Mailto.Subject))}` : ""}`
              : undefined;
            if (url || mailto) {
              out.set(id, { ...(url ? { url } : {}), ...(mailto ? { mailto } : {}), ...(methods.OneClick && url ? { oneClick: true } : {}), source: "header" });
              return;
            }
          }
          out.set(id, null);
        } catch {
          out.set(id, null);
        }
      }));
    }
    return out;
  }

  async nativeUnsubscribe(id: string): Promise<boolean> {
    try {
      checkId(id);
      await this.s.api("POST", `mail/v4/messages/${encodeURIComponent(id)}/unsubscribe`);
      return true;
    } catch {
      return false;
    }
  }

  private async keysFor(m: any): Promise<PrivateKey[]> {
    const k = await this.s.keys();
    const own = k.addresses.find((a) => a.id === m.AddressID)?.keys ?? [];
    return [...own, ...k.all.filter((x) => !own.includes(x))];
  }

  private async download(attachmentId: string, timeout = 60000): Promise<Buffer> {
    const r = await this.s.raw("GET", `mail/v4/attachments/${encodeURIComponent(attachmentId)}`, { timeout, headers: { accept: "*/*" } });
    if (!r.ok) await parse(r);
    return Buffer.from(await r.arrayBuffer());
  }

  async message(folderId: string, id: string): Promise<Message> {
    const m = await this.fetchMessage(id);
    const keys = await this.keysFor(m);
    const body = await decryptArmored(String(m.Body ?? ""), keys).catch(unreadable);
    let html = "";
    const attachments: Attachment[] = [];
    if (String(m.MIMEType).toLowerCase() === "multipart/mixed") {
      // PGP/MIME: the whole MIME message was encrypted, attachments and inline pictures inside it.
      const root = parseMime(body);
      const got = mimeBody(root);
      html = got.html;
      for (const [i, p] of leaves(root).entries()) {
        if (got.used.has(p)) continue;
        if (p.cid && html.includes(p.cid) && p.body.length <= 3_000_000) {
          const type = p.type.startsWith("image/") ? p.type : imageType(p.body);
          html = inlineCid(html, p.cid, `data:${type};base64,${p.body.toString("base64")}`);
          continue;
        }
        attachments.push({ id: `mime.${i}`, name: p.filename || `part-${i + 1}`, size: p.body.length });
      }
    } else {
      const text = charset(body, "utf-8");
      html = String(m.MIMEType).toLowerCase() === "text/plain" ? textToHtml(text) : text;
    }
    for (const a of (m.Attachments ?? []) as any[]) {
      const cid = header(a.Headers, "content-id").replace(/^\s*<|>\s*$/g, "");
      if (cid && html.includes(cid) && Number(a.Size) <= 3_000_000) {
        // Inline pictures point at cid: parts the browser can't fetch; put them in the page itself.
        try {
          const bytes = await decryptAttachment(String(a.KeyPackets), await this.download(String(a.ID)), keys);
          const type = String(a.MIMEType ?? "").startsWith("image/") ? String(a.MIMEType) : imageType(bytes);
          html = inlineCid(html, cid, `data:${type};base64,${bytes.toString("base64")}`);
          continue;
        } catch { /* listed as an attachment instead */ }
      }
      attachments.push({ id: String(a.ID), name: String(a.Name ?? "attachment"), size: Number(a.Size) || 0 });
    }
    return {
      id, folderId,
      from: String(m.Sender?.Name || m.Sender?.Address || ""), fromAddress: String(m.Sender?.Address ?? ""),
      to: list(m.ToList), cc: list(m.CCList), subject: String(m.Subject ?? ""), time: Number(m.Time) * 1000 || 0,
      html, attachments,
    };
  }

  async attachment(_folderId: string, id: string, attachmentId: string): Promise<Response> {
    const m = await this.fetchMessage(id);
    const keys = await this.keysFor(m);
    const part = MIME_PART.exec(attachmentId);
    if (part) {
      const p = leaves(parseMime(await decryptArmored(String(m.Body ?? ""), keys).catch(unreadable)))[Number(part[1])];
      if (!p) throw fail(404, "That attachment isn't in the message");
      return new Response(new Uint8Array(p.body), { headers: { "content-type": p.type || "application/octet-stream" } });
    }
    checkId(attachmentId);
    const a = ((m.Attachments ?? []) as any[]).find((x) => x.ID === attachmentId);
    if (!a) throw fail(404, "That attachment isn't in the message");
    const bytes = await decryptAttachment(String(a.KeyPackets), await this.download(attachmentId, 120000), keys).catch(unreadable);
    return new Response(new Uint8Array(bytes), { headers: { "content-type": String(a.MIMEType || "application/octet-stream") } });
  }

  private async label(path: "label" | "unlabel", LabelID: string, ids: string[]) {
    for (const IDs of chunks(ids, PAGE_MAX)) batchOk(await this.s.api("PUT", `mail/v4/messages/${path}`, { json: { LabelID, IDs } }));
  }

  async update(action: Action, ids: string[]): Promise<void> {
    checkId(...ids);
    if (!ids.length) return;
    if (action === "read" || action === "unread") {
      for (const IDs of chunks(ids, PAGE_MAX)) batchOk(await this.s.api("PUT", `mail/v4/messages/${action}`, { json: { IDs } }));
      return;
    }
    // Folders are exclusive labels: labelling with Spam moves it there, and with Inbox moves it back out.
    if (action === "spam") return this.label("label", LABEL.spam, ids);
    if (action === "notspam") return this.label("label", LABEL.inbox, ids);
    if (action === "important") return this.label("label", LABEL.starred, ids);
    return this.label("unlabel", LABEL.starred, ids);
  }

  async remove(folderId: string, id: string, forever: boolean): Promise<void> {
    checkId(id);
    if (forever) batchOk(await this.s.api("PUT", "mail/v4/messages/delete", { json: { IDs: [id], CurrentLabelID: folderId } }));
    else await this.label("label", LABEL.trash, [id]);
  }

  async countFolder(folderId: string): Promise<number> {
    const j = await this.s.api("GET", "mail/v4/messages/count", { query: { AddressID: this.addressId } });
    return Number(((j.Counts ?? []) as any[]).find((c) => String(c.LabelID) === folderId)?.Total) || 0;
  }

  async folderAction(action: FolderAction, folderId: string, until = Date.now() + 40_000, onProgress?: (ids: string[]) => void | Promise<void>): Promise<{ deleted: number; more: boolean }> {
    if (action === "readall") {
      let last = "";
      for (;;) {
        if (Date.now() > until) return { deleted: 0, more: true };
        const j = await this.s.api("GET", "mail/v4/messages", { query: { LabelID: folderId, Unread: 1, Page: 0, PageSize: PAGE_MAX, AddressID: this.addressId } });
        const ids = ((j.Messages ?? []) as any[]).map((m) => String(m.ID));
        if (!ids.length) return { deleted: 0, more: false };
        if (ids.join() === last) throw fail(502, "Proton didn't mark that mail read");
        last = ids.join();
        await this.update("read", ids);
      }
    }
    if (Date.now() >= until) return { deleted: 0, more: true };
    // Proton empties a folder in one call; the ids are listed first so the client can drop those rows.
    const ids: string[] = [];
    let total = 0;
    for (let Page = 0; Date.now() < until; Page++) {
      const j = await this.s.api("GET", "mail/v4/messages", { query: { LabelID: folderId, Page, PageSize: PAGE_MAX, AddressID: this.addressId } });
      const ms = (j.Messages ?? []) as any[];
      total = Number(j.Total) || total;
      ids.push(...ms.map((m) => String(m.ID)));
      if (ms.length < PAGE_MAX) break;
    }
    if (!ids.length && !total) return { deleted: 0, more: false };
    await this.s.api("DELETE", "mail/v4/messages/empty", { query: { LabelID: folderId, AddressID: this.addressId }, timeout: 60000 });
    await onProgress?.(ids);
    return { deleted: Math.max(total, ids.length), more: false };
  }

  private async createDraft(o: { to?: string; cc?: string; bcc?: string; subject?: string; html?: string; replyTo?: string }): Promise<string> {
    const a = await this.address();
    const key = a.keys[0];
    if (!key) throw fail(502, "Letterbox couldn't unlock this Proton address's key");
    const people = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean).map((Address) => ({ Name: "", Address }));
    const body: Record<string, unknown> = {
      Message: {
        ToList: people(o.to), CCList: people(o.cc), BCCList: people(o.bcc), Subject: o.subject ?? "",
        Sender: { Name: a.name, Address: a.email }, AddressID: a.id, Body: await encryptDraftBody(o.html ?? "", key), MIMEType: "text/html", Unread: 0,
      },
    };
    if (o.replyTo) {
      checkId(o.replyTo);
      body.ParentID = o.replyTo;
      body.Action = 0;   // CREATE_DRAFT_MESSAGE_ACTION.REPLY
    }
    const { Message } = await this.s.api("POST", "mail/v4/messages", { json: body, timeout: 30000 });
    if (!Message?.ID) throw fail(502, "Proton didn't make the draft");
    return String(Message.ID);
  }

  private async attach(draftId: string, name: string, mimeType: string, keyPackets: Buffer, data: Buffer, signature?: Buffer): Promise<{ ID: string; KeyPackets: string }> {
    const form = new FormData();
    form.set("MessageID", draftId);
    form.set("Filename", name);
    form.set("MIMEType", mimeType);
    form.set("Disposition", "attachment");
    form.set("KeyPackets", new Blob([new Uint8Array(keyPackets)], { type: "application/octet-stream" }), "blob");
    form.set("DataPacket", new Blob([new Uint8Array(data)], { type: "application/octet-stream" }), "blob");
    if (signature?.length) form.set("Signature", new Blob([new Uint8Array(signature)], { type: "application/octet-stream" }), "blob");
    const { Attachment } = await this.s.api("POST", "mail/v4/attachments", { form, timeout: 120000 });
    if (!Attachment?.ID) throw fail(502, "Proton didn't take the attachment");
    return { ID: String(Attachment.ID), KeyPackets: String(Attachment.KeyPackets ?? keyPackets.toString("base64")) };
  }

  // Proton keeps attachments on a draft, and there is no draft yet when a file is picked: each upload gets a holding
  // draft of its own, and send() copies the encrypted file onto the real one and deletes the holding draft.
  async upload(name: string, body: Buffer): Promise<Upload> {
    const a = await this.address();
    const key = a.keys[0];
    if (!key) throw fail(502, "Letterbox couldn't unlock this Proton address's key");
    const draftId = await this.createDraft({});
    const mimeType = mimeOf(name);
    const enc = await encryptAttachment(body, name, key);
    const att = await this.attach(draftId, name, mimeType, Buffer.from(enc.keyPackets, "base64"), enc.data, enc.signature);
    return { name, addressId: a.id, draftId, attachmentId: att.ID, keyPackets: enc.keyPackets, signature: enc.signature.toString("base64"), mimeType };
  }

  /** Who gets the session keys how: a Proton recipient's mail key, or null for anyone else (sent in the clear). */
  private async recipientKey(email: string) {
    try {
      const j = await this.s.api("GET", "core/v4/keys/all", { query: { Email: email, InternalOnly: 0 } });
      // Address keys first, then a catch-all's, then Proton-sourced unverified ones; never a key marked not for mail.
      const pools = [j.Address?.Keys, j.CatchAll?.Keys, ((j.Unverified?.Keys ?? []) as any[]).filter((k) => (k.Source ?? 0) === 0)];
      for (const pool of pools) {
        const usable = ((pool ?? []) as any[]).filter((k) => !(Number(k.Flags) & 4));
        const k = usable.find((x) => x.Primary === 1) ?? usable[0];
        if (k) return readPublicKey(String(k.PublicKey));
      }
      return null;
    } catch (e) {
      const code = (e as ProtonError).code;
      if (code === 33103) return null;   // an external domain
      if (code === 33101 || code === 33102) throw fail(400, `Proton says there's no address ${email}`);
      throw e;
    }
  }

  async send(m: Outgoing): Promise<void> {
    const a = await this.address();
    const key = a.keys[0];
    if (!key) throw fail(502, "Letterbox couldn't unlock this Proton address's key");
    const uploads = m.attachments ?? [];
    for (const u of uploads) {
      checkId(String(u.draftId), String(u.attachmentId));
      if (!u.keyPackets) throw fail(400, `"${u.name}" wasn't uploaded to Proton`);
    }
    // Recipients first: a mistyped address then stops the send before any draft exists.
    const emails = [...new Set([m.to, m.cc, m.bcc].flatMap((s) => (s ?? "").split(",")).map((x) => x.trim()).filter(Boolean))];
    const keys = await Promise.all(emails.map((e) => this.recipientKey(e)));
    const draftId = await this.createDraft(m);
    try {
      // The files onto the real draft: the same encrypted bytes and key packets (both drafts are this address's).
      const atts: { ID: string; KeyPackets: string }[] = [];
      for (const u of uploads) {
        const data = await this.download(String(u.attachmentId), 120000);
        atts.push(await this.attach(draftId, u.name, String(u.mimeType || mimeOf(u.name)), Buffer.from(String(u.keyPackets), "base64"), data, u.signature ? Buffer.from(String(u.signature), "base64") : undefined));
      }
      const { sk, data } = await encryptPackageBody(m.html, key);
      const attKeys = await Promise.all(atts.map(async (x) => ({ id: x.ID, sk: await sessionKeyOf(x.KeyPackets, a.keys) })));
      const pkg: Record<string, any> = { Addresses: {}, MIMEType: "text/html", Type: 0, Body: data.toString("base64") };
      let clear = false;
      for (const [i, email] of emails.entries()) {
        const pub = keys[i];
        if (pub) {
          const AttachmentKeyPackets: Record<string, string> = {};
          for (const x of attKeys) AttachmentKeyPackets[x.id] = await encryptSessionKey(x.sk, pub);
          pkg.Addresses[email] = { Type: 1, Signature: 1, BodyKeyPacket: await encryptSessionKey(sk, pub), ...(attKeys.length ? { AttachmentKeyPackets } : {}) };
          pkg.Type |= 1;
        } else {
          pkg.Addresses[email] = { Type: 4, Signature: 0 };
          pkg.Type |= 4;
          clear = true;
        }
      }
      if (clear) {
        const b64 = (k: { data: Uint8Array; algorithm: string }) => ({ Key: Buffer.from(k.data).toString("base64"), Algorithm: k.algorithm });
        pkg.BodyKey = b64(sk);
        if (attKeys.length) pkg.AttachmentKeys = Object.fromEntries(attKeys.map((x) => [x.id, b64(x.sk)]));
      }
      await this.s.api("POST", `mail/v4/messages/${encodeURIComponent(draftId)}`, { json: { Packages: [pkg] }, timeout: 60000 });
    } catch (e) {
      // Not sent: the half-made draft goes; the holding drafts stay, so trying again still finds the files.
      await this.s.api("PUT", "mail/v4/messages/delete", { json: { IDs: [draftId] } }).catch(() => {});
      throw e;
    }
    const holding = [...new Set(uploads.map((u) => String(u.draftId)))];
    if (holding.length) await this.s.api("PUT", "mail/v4/messages/delete", { json: { IDs: holding } }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Sign-in

type Pending = { uid: string; access: string; refresh: string };

/** An unauthenticated session, as the web client makes before it signs in. Null when Proton won't. */
async function unauthSession(): Promise<Auth | null> {
  try {
    const j = await call("POST", "auth/v4/sessions", { headers: { "x-enforce-unauthsession": "true" }, timeout: 15000 });
    return j.UID && j.AccessToken ? { uid: j.UID, access: j.AccessToken } : null;
  } catch { return null; }
}

type Hv = { token: string; type: string; path: string };   // path: the request that asked for it
// Opened on its own, Proton's page never says it is done: it just stays there loading (WebClients applications/verify).
const CAPTCHA_PROMPT = "Open Proton's puzzle, solve it and press Next. When its page only keeps loading, it's done: come back and press Continue.";

function captchaStep(email: string, password: string, unauth: Auth | null, details: any, path: string, again = false): LoginStep {
  const token = String(details?.HumanVerificationToken ?? "");
  const methods: string[] = Array.isArray(details?.HumanVerificationMethods) ? details.HumanVerificationMethods : [];
  if (!token || !methods.includes("captcha")) throw fail(400, `Proton wants to check this sign-in in a way Letterbox can't show (${methods.join(", ") || "unknown"}). Sign in once at mail.proton.me, then try again.`);
  return {
    done: false, need: "captcha",
    url: `https://verify.proton.me/?methods=captcha&token=${encodeURIComponent(token)}`,
    prompt: again ? "Proton hasn't got your answer yet. Open the puzzle, solve it and press Next, wait a few seconds, then press Continue." : CAPTCHA_PROMPT,
    // Solved on verify.proton.me in a browser, the CAPTCHA is redeemed against Proton's own token, so the retry sends
    // that ("done"). Solved in an embedded frame instead, the frame hands back a token of its own: that goes as is.
    next: async (answer: string) => {
      const a = answer.trim();
      try {
        return await attempt(email, password, unauth, { token: a.length >= 20 && a !== token ? a : token, type: "captcha", path });
      } catch (e) {
        // Continue pressed before Proton had the answer: the same check once more, not a whole new sign-in (every try
        // counts towards Proton limiting the account).
        if (again || (e as ProtonError).code !== TOKEN_INVALID) throw e;
        return captchaStep(email, password, unauth, details, path, true);
      }
    },
  };
}

async function attempt(email: string, password: string, unauth: Auth | null, hv: Hv | null): Promise<LoginStep> {
  let auth: any;
  let path = "core/v4/auth/info";
  const hvFor = () => (hv?.path === path ? hv : null);
  try {
    const info = await call("POST", path, { json: { Username: email, Intent: "Proton" }, auth: unauth, hv: hvFor(), timeout: 15000 });
    const proofs = await srpProofs(info, password);
    path = "core/v4/auth";
    auth = await call("POST", path, {
      json: { Username: email, ClientEphemeral: proofs.clientEphemeral, ClientProof: proofs.clientProof, SRPSession: info.SRPSession, PersistentCookies: 0 },
      auth: unauth, hv: hvFor(), timeout: 20000,
    });
    if (auth.ServerProof !== proofs.expectedServerProof) throw fail(502, "Proton's server proof didn't match, so Letterbox stopped the sign-in");
  } catch (e) {
    const err = e as ProtonError;
    if (err.code === 9001) return captchaStep(email, password, unauth, err.details, path);
    if (err.code === 8002) throw fail(400, "That Proton email and password don't match");
    if (err.http) console.error(`proton sign-in: ${path} -> ${err.http}, code ${err.code}${hv ? ", after a CAPTCHA" : ""}`);
    // Code 2028, after a solved CAPTCHA: Proton refuses this sign-in while the same account gets in at mail.proton.me
    // (seen 2026-12-27), so it is about sign-ins from here, not the account. Trying again doesn't help.
    if (/temporarily limited access/i.test(err.message)) throw fail(400, "Proton refuses sign-ins from Letterbox right now, and trying again won't help. If mail.proton.me lets you in, your account is fine: use it there");
    throw e;
  }
  const s: Pending = { uid: String(auth.UID), access: String(auth.AccessToken), refresh: String(auth.RefreshToken) };
  const twoPass = Number(auth.PasswordMode) === 2;
  const tfa = Number(auth["2FA"]?.Enabled ?? 0);
  if (tfa & 1) return totpStep(s, password, twoPass);
  if (tfa & 2) {
    await call("DELETE", "core/v4/auth", { auth: s, timeout: 10000 }).catch(() => {});
    throw fail(400, "This Proton account signs in with a security key only. Add an authenticator app on proton.me to use it in Letterbox.");
  }
  return afterSecondFactor(s, password, twoPass);
}

function totpStep(s: Pending, password: string, twoPass: boolean, prompt = "Enter the 6-digit code from your authenticator app"): LoginStep {
  return {
    done: false, need: "totp", prompt,
    next: async (code: string) => {
      try {
        await call("POST", "core/v4/auth/2fa", { json: { TwoFactorCode: code.replace(/\s+/g, "") }, auth: s, timeout: 15000 });
      } catch (e) {
        const err = e as ProtonError;
        if (err.http === 401) throw fail(400, "Proton ended this sign-in. Start again.");
        if (err.http === 400 || err.http === 422) return totpStep(s, password, twoPass, "That code didn't work. Try the next one.");
        throw e;
      }
      return afterSecondFactor(s, password, twoPass);
    },
  };
}

function mailboxStep(s: Pending, prompt = "Enter your Proton mailbox password (the second password)"): LoginStep {
  return { done: false, need: "mailbox-password", prompt, next: (pw: string) => finish(s, pw, true) };
}

const afterSecondFactor = (s: Pending, password: string, twoPass: boolean) => (twoPass ? mailboxStep(s) : finish(s, password, false));

async function finish(s: Pending, mailboxPassword: string, twoPass: boolean): Promise<LoginStep> {
  // The salts are only read here, on the fresh session; afterwards the key password comes from the secret.
  const [{ User }, { KeySalts }, { Addresses }] = await Promise.all([
    call("GET", "core/v4/users", { auth: s }), call("GET", "core/v4/keys/salts", { auth: s }), call("GET", "core/v4/addresses", { auth: s }),
  ]);
  const keys = (User?.Keys ?? []) as ApiKey[];
  const primary = keys.find((k) => k.Primary === 1) ?? keys[0];
  if (!primary) throw fail(400, "This Proton account has no keys yet. Sign in once at mail.proton.me to finish setting it up.");
  const salt = ((KeySalts ?? []) as { ID: string; KeySalt: string | null }[]).find((x) => x.ID === primary.ID)?.KeySalt;
  // No salt means the key is locked with the raw password, which Letterbox won't keep.
  if (!salt) throw fail(400, "This Proton account's key has no salt (a very old account). Change its password once on proton.me, then add it again.");
  const keyPass = keyPassword(mailboxPassword, salt);
  try {
    await unlockUserKeys(keys, keyPass);
  } catch {
    if (twoPass) return mailboxStep(s, "That mailbox password didn't unlock the account. Try again.");
    throw fail(400, "Your Proton password didn't unlock this account's keys");
  }
  const mailboxes = ((Addresses ?? []) as any[]).filter((a) => a.Status === 1).map((a) => ({ id: String(a.ID), email: String(a.Email).toLowerCase(), name: String(a.DisplayName ?? "") }));
  const secret = JSON.stringify({ v: 1, uid: s.uid, access: s.access, refresh: s.refresh, keyPass, n: 0 } satisfies Secret);
  return { done: true, secret, mailboxes };
}

export const proton: PasswordProvider = {
  async login(email: string, password: string): Promise<LoginStep> {
    return attempt(email.trim(), password, await unauthSession(), null);
  },

  open(secret: string, mailboxId: string, save: (secret: string) => void): Mailbox {
    const p = parseSecret(secret);
    let s = sessions.get(p.uid);
    if (!s) sessions.set(p.uid, (s = new Session(p, secret)));
    // The newer of the two wins, by refresh count: after a restart a mailbox whose record missed a rotation may open
    // first. A stale record is handed the live secret so it heals.
    else if (p.n > s.n) s.adopt(p, secret);
    else if (p.n < s.n) { const live = s.secret; queueMicrotask(() => { try { save(live); } catch { /* next rotation */ } }); }
    s.saves.set(mailboxId, save);
    return new ProtonMailbox(s, mailboxId);
  },

  async logout(secret: string): Promise<void> {
    try {
      const p = parseSecret(secret);
      const live = sessions.get(p.uid);
      sessions.delete(p.uid);
      const s = live ?? new Session(p, secret);
      s.saves.clear();   // the account is going: a refresh now must not write it back
      await s.raw("DELETE", "core/v4/auth", { timeout: 10000 });
    } catch { /* never throws */ }
  },
};
