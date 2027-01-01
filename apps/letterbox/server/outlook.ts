// Outlook / Hotmail / Live / Microsoft 365 mail through Microsoft Graph (v1.0).
//
// Sign-in: Microsoft no longer lets a personal account register an app outside a directory (an Azure tenant), so
// by default Letterbox signs in as a PUBLIC client that already exists: Thunderbird's (no secret, PKCE). Microsoft's
// own login page runs in the person's browser; at the end it sends them to https://localhost/?code=..., which can't
// load, and the person pastes that address back into Letterbox, which trades the code for tokens. Checked on
// 2026-11-29 with a personal account: Graph Mail.ReadWrite/Mail.Send are granted, and the refresh works with no
// secret. If Microsoft ever stops that, put another app's JSON in LETTERBOX_MICROSOFT_APP (client_id,
// optional client_secret, redirect_uri); a redirect to marobotic.dev/letterbox/oauth/microsoft then comes back on
// its own instead of being pasted.
//
// What this file leans on, so it can be fixed when Microsoft changes something:
//   sign-in   login.microsoftonline.com/common/oauth2/v2.0/{authorize,token}; refresh tokens ROTATE: every refresh
//             hands back a new one, which is saved (the old one keeps working a while, so a lost save isn't fatal).
//   ids       every request sends `Prefer: IdType="ImmutableId"`, so a message keeps its id when it moves folder.
//   folders   /me/mailFolders (+ /childFolders); the system ones by their well-known names (inbox, sentitems, ...).
//   lists     /me/mailFolders/{id}/messages with $top/$skip; unread and flagged over all folders are /me/messages with
//             $filter, which Graph only takes with $orderby when receivedDateTime comes first in the filter.
//   search    /me/messages?$search="..." has no $skip and no $orderby: pages are walked with @odata.nextLink.
//   writes    PATCH isRead / flag, POST /move, POST /permanentDelete, all through /$batch (20 a call).
//   send      plain mail: POST /me/sendMail. With attachments or as a reply: a draft (POST /me/messages or
//             /createReply), its attachments (small: POST /attachments; over 3 MB: createUploadSession), then /send.
import { createHash, randomBytes } from "node:crypto";
import { failure, type Folder, type Summary, type Message, type Upload, type Outgoing, type Action, type FolderAction, type Mailbox, type MailboxInfo, type UnsubscribeInfo } from "./mail.ts";
import { inlineCid, imageType } from "./zoho.ts";
import { parseUnsubscribeHeaders } from "./unsubscribe.ts";

// Full resource URLs: a public client asking for bare names gets Graph too, but this says so outright.
export const SCOPES = "offline_access openid email profile https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send";
const LOGIN = "https://login.microsoftonline.com/common/oauth2/v2.0";
const GRAPH = "https://graph.microsoft.com/v1.0";
/** The app Letterbox signs in as, and where Microsoft sends people back to. No secret: a public client. */
export type MicrosoftApp = { client_id: string; client_secret?: string; redirect_uri: string };
/** Thunderbird's public client (its source: comm-central mailnews/base/src/OAuth2Providers.sys.mjs). */
export const PUBLIC_APP: MicrosoftApp = { client_id: "9e5f94bc-e8a4-4e73-b8be-63364c29d753", redirect_uri: "https://localhost" };
/** Whether the person has to paste the address they end up on (a localhost redirect nothing answers). */
export const pasteBack = (app: MicrosoftApp) => /^https?:\/\/localhost/.test(app.redirect_uri);

// Graph ids are base64 (immutable ones URL-safe); well-known folder names are plain words.
const GID = /^[A-Za-z0-9_\-=+/]{1,512}$/;
const gid = (s: string) => {
  if (!GID.test(s)) throw failure(400, "bad id");
  return encodeURIComponent(s);
};

/** A PKCE pair: the verifier stays on the server, the challenge goes in the sign-in URL. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** Microsoft's sign-in page. It sends the person back to redirect_uri with a code and `state`. */
export function authorizeUrl(app: MicrosoftApp, state: string, challenge: string): string {
  const q = new URLSearchParams({
    client_id: app.client_id, response_type: "code", redirect_uri: app.redirect_uri, response_mode: "query", scope: SCOPES,
    state, prompt: "select_account", code_challenge: challenge, code_challenge_method: "S256",
  });
  return `${LOGIN}/authorize?${q}`;
}

async function token(app: MicrosoftApp, grant: Record<string, string>): Promise<{ access: string; refresh: string; expires: number }> {
  const body = new URLSearchParams({ client_id: app.client_id, ...(app.client_secret ? { client_secret: app.client_secret } : {}), scope: SCOPES, ...grant });
  const r = await fetch(`${LOGIN}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(15000) });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!j.access_token || !j.refresh_token) {
    // invalid_grant: the token was revoked, the password changed, or the app was removed from the account.
    const msg = j.error === "invalid_grant" && grant.grant_type === "refresh_token" ? "Microsoft signed this account out. Remove it and add it again."
      : `Microsoft sign-in failed: ${j.error_description?.split("\r\n")[0] ?? j.error ?? r.status}`;
    throw failure(502, msg);
  }
  return { access: j.access_token, refresh: j.refresh_token, expires: Date.now() + (j.expires_in ?? 3600) * 1000 - 60000 };
}

/** Trades the sign-in's code (and the PKCE verifier) for a refresh token. */
export async function exchange(app: MicrosoftApp, code: string, verifier: string): Promise<string> {
  return (await token(app, { grant_type: "authorization_code", code, redirect_uri: app.redirect_uri, code_verifier: verifier })).refresh;
}

// Graph's well-known folder names and what Letterbox calls each.
const WELL_KNOWN: [string, string][] = [
  ["inbox", "Inbox"], ["drafts", "Drafts"], ["sentitems", "Sent"], ["junkemail", "Spam"],
  ["deleteditems", "Trash"], ["archive", "Archive"], ["outbox", "Outbox"],
];
const SELECT = "id,conversationId,parentFolderId,from,sender,toRecipients,subject,bodyPreview,receivedDateTime,isRead,hasAttachments,flag";
const who = (r: any) => r?.emailAddress ?? {};
const list = (rs: any[] | undefined) => (rs ?? []).map((r) => { const e = who(r); return e.name && e.name !== e.address ? `${e.name} <${e.address}>` : e.address ?? ""; }).filter(Boolean).join(", ");
const summary = (m: any): Summary => {
  const f = who(m.from ?? m.sender);
  return {
    id: String(m.id), threadId: m.conversationId ? String(m.conversationId) : null, threadCount: 0,
    folderId: String(m.parentFolderId ?? ""),
    from: f.name || f.address || "", fromAddress: f.address ?? "", to: list(m.toRecipients),
    subject: m.subject ?? "", summary: String(m.bodyPreview ?? "").replace(/\s+/g, " ").trim(),
    time: Date.parse(m.receivedDateTime) || 0, unread: m.isRead === false, attachment: Boolean(m.hasAttachments),
    flagged: m.flag?.flagStatus === "flagged",
  };
};
const recipients = (s?: string) => (s ? s.split(",").filter(Boolean).map((address) => ({ emailAddress: { address } })) : []);
/** Files waiting to go out, kept until sent or for an hour. Graph puts files on a draft, and the draft only comes
 *  to be at send time, so an upload stays here in memory until then. */
const uploads = new Map<string, { owner: string; name: string; body: Buffer; until: number }>();
const SMALL = 3 * 1024 * 1024;   // over this, a file goes up through an upload session

export class Outlook implements Mailbox {
  private access: string | null = null;
  private expires = 0;
  private refreshing: Promise<string> | null = null;
  private account: MailboxInfo | null = null;
  private systemFolders: Promise<Map<string, string>> | null = null;   // folder id -> Letterbox type
  private refresh: string;
  private readonly app: MicrosoftApp;
  private readonly save: (refresh: string) => void;

  // No parameter properties: the droplet runs this file with Node's type stripping, which can't.
  constructor(app: MicrosoftApp, refresh: string, save: (refresh: string) => void = () => {}) {
    this.app = app;
    this.refresh = refresh;
    this.save = save;
  }

  private async bearer(): Promise<string> {
    if (this.access && Date.now() < this.expires) return this.access;
    // One refresh at a time: two at once would both spend the same rotating token.
    this.refreshing ??= token(this.app, { grant_type: "refresh_token", refresh_token: this.refresh }).then((t) => {
      this.access = t.access;
      this.expires = t.expires;
      if (t.refresh !== this.refresh) { this.refresh = t.refresh; this.save(t.refresh); }
      return t.access;
    }).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  /** A raw call; `body` as an object goes out as JSON, a Buffer as bytes. */
  async raw(method: string, path: string, body?: unknown, timeout = 20000, extra: Record<string, string> = {}): Promise<Response> {
    const url = path.startsWith("https://") ? path : GRAPH + path;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { authorization: `Bearer ${await this.bearer()}`, prefer: 'IdType="ImmutableId", outlook.body-content-type="html"', ...extra };
      let payload: BodyInit | undefined;
      if (Buffer.isBuffer(body)) { payload = new Uint8Array(body); headers["content-type"] ??= "application/octet-stream"; }
      else if (body !== undefined) { payload = JSON.stringify(body); headers["content-type"] = "application/json"; }
      const r = await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(timeout) });
      // Throttled: wait as long as Graph asks (capped), once.
      if (r.status === 429 && attempt === 0) {
        await new Promise((ok) => setTimeout(ok, Math.min(10, Number(r.headers.get("retry-after")) || 2) * 1000));
        continue;
      }
      if (r.status === 401 && attempt === 0) { this.access = null; continue; }
      return r;
    }
  }

  async api<T = any>(method: string, path: string, body?: unknown, timeout?: number): Promise<T> {
    const r = await this.raw(method, path, body, timeout);
    const text = await r.text();
    let j: any = {};
    try { j = text ? JSON.parse(text) : {}; } catch {
      if (r.ok) throw failure(502, "Microsoft sent a reply Letterbox couldn't read");
    }
    if (!r.ok) throw failure(r.status === 404 ? 404 : 502, `Microsoft said ${r.status}: ${j.error?.message ?? j.error?.code ?? "request failed"}`);
    return j as T;
  }

  /** Up to 20 calls in one; each answer's error comes back per call, not as a throw. */
  private async batch(requests: { method: string; url: string; body?: unknown }[]): Promise<{ id: string; status: number; body?: any }[]> {
    const out: { id: string; status: number; body?: any }[] = [];
    for (let i = 0; i < requests.length; i += 20) {
      const chunk = requests.slice(i, i + 20).map((r, n) => ({
        id: String(i + n), method: r.method, url: r.url,
        headers: { "content-type": "application/json", prefer: 'IdType="ImmutableId"' },
        ...(r.body !== undefined ? { body: r.body } : {}),
      }));
      const j = await this.api<{ responses: { id: string; status: number; body?: any }[] }>("POST", "/$batch", { requests: chunk }, 60000);
      out.push(...j.responses);
    }
    return out.sort((a, b) => Number(a.id) - Number(b.id));
  }
  /** Runs a batch and throws the first failure's message after all of it has been tried. */
  private async batchAll(requests: { method: string; url: string; body?: unknown }[]): Promise<string[]> {
    const res = await this.batch(requests);
    const failed = res.filter((r) => r.status >= 400);
    if (failed.length === res.length && failed.length) throw failure(502, `Microsoft said ${failed[0]!.status}: ${failed[0]!.body?.error?.message ?? "request failed"}`);
    return res.filter((r) => r.status < 400).map((r) => r.id);
  }

  async mailboxes(): Promise<MailboxInfo[]> { return [await this.accountInfo()]; }
  async accountInfo(): Promise<MailboxInfo> {
    if (!this.account) {
      const me = await this.api("GET", "/me?$select=id,displayName,mail,userPrincipalName");
      this.account = { id: String(me.id), email: String(me.mail || me.userPrincipalName || "").toLowerCase(), name: me.displayName ?? "" };
    }
    return this.account;
  }

  private system(): Promise<Map<string, string>> {
    this.systemFolders ??= Promise.all(WELL_KNOWN.map(([name, type]) =>
      this.api("GET", `/me/mailFolders/${name}?$select=id`).then((f) => [String(f.id), type] as const, () => null),
    )).then((pairs) => new Map(pairs.filter((p): p is readonly [string, string] => p !== null)))
      .catch((e) => { this.systemFolders = null; throw e; });
    return this.systemFolders;
  }
  private async folderOf(type: string): Promise<string> {
    for (const [id, t] of await this.system()) if (t === type) return id;
    throw failure(502, `This Outlook account has no ${type} folder`);
  }

  async folders(): Promise<Folder[]> {
    const system = await this.system();
    const out: Folder[] = [];
    const walk = async (url: string, parent: string, depth: number): Promise<void> => {
      for (let next: string | undefined = url; next;) {
        const page: any = await this.api("GET", next);
        for (const f of page.value ?? []) {
          const type = system.get(String(f.id));
          const name = String(f.displayName ?? "");
          // A system folder sits at the top under Letterbox's name, wherever Outlook keeps it.
          const path = type ? `/${type}` : `${parent}/${name.replace(/\//g, "-")}`;
          out.push({ id: String(f.id), name: type ?? name, type: type ?? "Custom", path });
          if (f.childFolderCount > 0 && depth < 6) await walk(`/me/mailFolders/${gid(String(f.id))}/childFolders?$top=100&$select=id,displayName,childFolderCount`, path, depth + 1);
        }
        next = page["@odata.nextLink"];
      }
    };
    await walk("/me/mailFolders?$top=100&$select=id,displayName,childFolderCount", "", 0);
    return out;
  }

  async messages({ folderId, unread = false, flagged = false, start = 1, limit = 50 }: { folderId?: string; unread?: boolean; flagged?: boolean; start?: number; limit?: number }): Promise<Summary[]> {
    const q = new URLSearchParams({ $top: String(limit), $skip: String(start - 1), $select: SELECT, $orderby: "receivedDateTime desc" });
    const filter: string[] = [];
    if (unread) filter.push("isRead eq false");
    if (flagged) filter.push("flag/flagStatus eq 'flagged'");
    if (filter.length) q.set("$filter", ["receivedDateTime ge 1900-01-01T00:00:00Z", ...filter].join(" and "));
    if (folderId) return ((await this.api("GET", `/me/mailFolders/${gid(folderId)}/messages?${q}`)).value as any[]).map(summary);
    // Over every folder: unread and All mail leave out Spam and Trash, as the other providers do.
    const skip = !flagged ? new Set([...(await this.system())].filter(([, t]) => t === "Spam" || t === "Trash").map(([id]) => id)) : new Set<string>();
    if (!skip.size) return ((await this.api("GET", `/me/messages?${q}`)).value as any[]).map(summary);
    // Graph won't take parentFolderId in that $filter next to the $orderby, so those are dropped here and the
    // page is filled from further on.
    const out: Summary[] = [];
    let offset = 0;
    while (out.length < start - 1 + limit) {
      q.set("$skip", String(offset));
      q.set("$top", "100");
      const page = ((await this.api("GET", `/me/messages?${q}`)).value as any[]).map(summary);
      offset += page.length;
      for (const m of page) if (!skip.has(m.folderId)) out.push(m);
      if (page.length < 100 || offset > 5000) break;
    }
    return out.slice(start - 1, start - 1 + limit);
  }

  async search(query: string, start = 1, limit = 50): Promise<Summary[]> {
    const text = query.trim().replace(/["\\]/g, " ");
    const q = new URLSearchParams({ $search: `"${text}"`, $top: "50", $select: SELECT });
    const out: Summary[] = [];
    for (let next: string | undefined = `/me/messages?${q}`; next && out.length < start - 1 + limit;) {
      const page: any = await this.api("GET", next);
      out.push(...(page.value as any[]).map(summary));
      next = page["@odata.nextLink"];
    }
    return out.slice(start - 1, start - 1 + limit);
  }

  async message(folderId: string, id: string): Promise<Message> {
    const at = `/me/messages/${gid(id)}`;
    const [m, atts] = await Promise.all([
      this.api("GET", `${at}?$select=id,parentFolderId,from,sender,toRecipients,ccRecipients,subject,receivedDateTime,sentDateTime,body`),
      this.api("GET", `${at}/attachments?$select=id,name,size,isInline,contentType`)
        .catch(() => this.api("GET", `${at}/attachments?$select=id,name,size,isInline,contentType`))
        .catch(() => ({ value: [] })),
    ]);
    let html: string = m.body?.content ?? "";
    if (m.body?.contentType === "text") html = `<pre style="white-space:pre-wrap;font-family:inherit">${html.replace(/[&<>]/g, (c: string) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</pre>`;
    const files: any[] = atts.value ?? [];
    // Inline pictures point at cid: parts the browser can't fetch; put them in the page itself. contentId isn't in
    // $select on the base attachment type, so each inline part is read whole (it carries contentBytes too).
    for (const a of files.filter((x) => x.isInline && Number(x.size) <= 3_000_000)) {
      try {
        const full = await this.api("GET", `${at}/attachments/${gid(String(a.id))}`);
        const cid = String(full.contentId ?? "").replace(/^<|>$/g, "");
        if (!cid || !html.includes(cid) || !full.contentBytes) continue;
        const bytes = Buffer.from(full.contentBytes, "base64");
        const type = String(full.contentType ?? "").startsWith("image/") ? full.contentType : imageType(bytes);
        html = inlineCid(html, cid, `data:${type};base64,${full.contentBytes}`);
      } catch { /* the image just stays broken */ }
    }
    const f = who(m.from ?? m.sender);
    return {
      id: String(m.id), folderId: String(m.parentFolderId ?? folderId),
      from: f.name || f.address || "", fromAddress: f.address ?? "",
      to: list(m.toRecipients), cc: list(m.ccRecipients), subject: m.subject ?? "",
      time: Date.parse(m.receivedDateTime) || Date.parse(m.sentDateTime) || 0, html,
      attachments: files.filter((x) => !x.isInline).map((x) => ({ id: String(x.id), name: String(x.name ?? "attachment"), size: Number(x.size) || 0 })),
    };
  }

  async attachment(_folderId: string, id: string, attachmentId: string): Promise<Response> {
    return this.raw("GET", `/me/messages/${gid(id)}/attachments/${gid(attachmentId)}/$value`, undefined, 120000);
  }

  async update(action: Action, ids: string[]) {
    if (!ids.length) throw failure(400, "bad message id");
    const url = (id: string, tail = "") => `/me/messages/${gid(id)}${tail}`;
    const reqs = ids.map((id) =>
      action === "read" || action === "unread" ? { method: "PATCH", url: url(id), body: { isRead: action === "read" } }
      : action === "important" || action === "unimportant" ? { method: "PATCH", url: url(id), body: { flag: { flagStatus: action === "important" ? "flagged" : "notFlagged" } } }
      : { method: "POST", url: url(id, "/move"), body: { destinationId: action === "spam" ? "junkemail" : "inbox" } });
    await this.batchAll(reqs);
  }

  async remove(_folderId: string, id: string, forever: boolean) {
    if (forever) {
      // permanentDelete skips Deleted Items and Recoverable Items' user view; an old tenant without it gets DELETE.
      const r = await this.raw("POST", `/me/messages/${gid(id)}/permanentDelete`);
      if (r.ok) return;
      if (r.status !== 400 && r.status !== 404 && r.status !== 405) throw failure(502, `Microsoft said ${r.status}`);
      await this.api("DELETE", `/me/messages/${gid(id)}`);
      return;
    }
    await this.api("POST", `/me/messages/${gid(id)}/move`, { destinationId: "deleteditems" });
  }

  async countFolder(folderId: string) {
    return Number((await this.api("GET", `/me/mailFolders/${gid(folderId)}?$select=totalItemCount`)).totalItemCount) || 0;
  }

  async folderAction(action: FolderAction, folderId: string, until = Date.now() + 40_000, onProgress?: (ids: string[]) => void | Promise<void>) {
    let deleted = 0;
    for (;;) {
      if (Date.now() > until) return { deleted, more: true };
      const page = await this.messages({ folderId, unread: action === "readall", start: 1, limit: 100 });
      if (!page.length) return { deleted, more: false };
      const reqs = page.map((m) => action === "readall"
        ? { method: "PATCH", url: `/me/messages/${gid(m.id)}`, body: { isRead: true } }
        : { method: "POST", url: `/me/messages/${gid(m.id)}/permanentDelete` });
      const ok = await this.batchAll(reqs);
      const done = ok.map((i) => page[Number(i)]!.id);
      if (action === "empty") deleted += done.length;
      await onProgress?.(done);
      if (done.length < page.length) throw failure(502, `Microsoft wouldn't ${action === "empty" ? "delete" : "mark"} ${page.length - done.length} of them`);
    }
  }

  async upload(name: string, body: Buffer): Promise<Upload> {
    const now = Date.now();
    for (const [k, v] of uploads) if (v.until < now) uploads.delete(k);
    const owner = (await this.accountInfo()).id;
    const ref = randomBytes(16).toString("hex");
    uploads.set(ref, { owner, name, body, until: now + 3600_000 });
    return { name, ref };
  }

  async send(m: Outgoing) {
    const owner = (await this.accountInfo()).id;
    const files = (m.attachments ?? []).map((a) => {
      const u = uploads.get(String(a.ref));
      if (!u || u.owner !== owner) throw failure(400, `"${a.name}" ran out before it was sent. Attach it again.`);
      return u;
    });
    const fields = { subject: m.subject, body: { contentType: "HTML", content: m.html }, toRecipients: recipients(m.to), ccRecipients: recipients(m.cc), bccRecipients: recipients(m.bcc) };
    if (!files.length && !m.replyTo) {
      await this.api("POST", "/me/sendMail", { message: fields, saveToSentItems: true }, 60000);
      return;
    }
    // A draft to hang the reply headers and files on, then sent.
    const draft = m.replyTo
      ? await this.api("POST", `/me/messages/${gid(m.replyTo)}/createReply`, {}, 30000)
      : await this.api("POST", "/me/messages", fields, 30000);
    const at = `/me/messages/${gid(String(draft.id))}`;
    try {
      if (m.replyTo) await this.api("PATCH", at, fields, 30000);
      for (const f of files) {
        if (f.body.length <= SMALL) {
          await this.api("POST", `${at}/attachments`, { "@odata.type": "#microsoft.graph.fileAttachment", name: f.name, contentBytes: f.body.toString("base64") }, 120000);
          continue;
        }
        const s = await this.api("POST", `${at}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: "file", name: f.name, size: f.body.length } });
        // The upload URL carries its own auth; chunks must be multiples of 320 KiB.
        const CHUNK = 320 * 1024 * 12;
        for (let i = 0; i < f.body.length; i += CHUNK) {
          const part = f.body.subarray(i, Math.min(i + CHUNK, f.body.length));
          const r = await fetch(s.uploadUrl, { method: "PUT", headers: { "content-range": `bytes ${i}-${i + part.length - 1}/${f.body.length}`, "content-type": "application/octet-stream" }, body: new Uint8Array(part), signal: AbortSignal.timeout(120000) });
          if (!r.ok) throw failure(502, `Microsoft wouldn't take "${f.name}" (${r.status})`);
        }
      }
      await this.api("POST", `${at}/send`, undefined, 60000);
    } catch (e) {
      await this.raw("DELETE", at).catch(() => {});   // no half-made draft left behind
      throw e;
    }
    for (const a of m.attachments ?? []) uploads.delete(String(a.ref));
  }

  async unsubscribeHeaders(items: { folderId: string; id: string }[]): Promise<Map<string, UnsubscribeInfo | null>> {
    const out = new Map<string, UnsubscribeInfo | null>();
    const valid = items.filter((it) => GID.test(it.id));
    if (!valid.length) return out;
    const res = await this.batch(valid.map((it) => ({
      method: "GET",
      url: `/me/messages/${gid(it.id)}?$select=internetMessageHeaders`,
    })));
    for (const r of res) {
      const item = valid[Number(r.id)];
      if (!item) continue;
      if (r.status >= 200 && r.status < 300) {
        out.set(item.id, parseUnsubscribeHeaders(r.body?.internetMessageHeaders));
      } else {
        out.set(item.id, null);
      }
    }
    return out;
  }
}
