// New-mail pushes for the phones. Each phone registers its push token here (Android: Firebase/FCM, iPhone: APNs)
// and then sleeps; the server looks at each person's unread mail every 30 seconds.
//
// Every mail is notified ONCE: the ids already notified are kept per person on disk (notified.json), so a
// restart, a second phone, a reinstall or a mail marked unread again never brings the same notification back.
// - Android gets a small high-priority data message carrying the new mail; the app shows one notification per
//   mail (tap opens it) and clears the ones read elsewhere. Older app builds just run their own check on it.
// - iPhone gets one alert per mail from Apple, carrying {account, folderId, id} so a tap opens that mail, with
//   the phone's own settings (what to show, muted mailboxes, quiet hours) applied here, since iOS shows the
//   alert itself. Mail read elsewhere sends a quiet update: the badge, and which alerts to take away.
// Tokens live in push.json next to accounts.json. The FCM key is the Firebase service-account JSON; the APNs key
// is the team's .p8 (see Apns.fromFile).
import { createHash, createPrivateKey, createSign, sign as signWith, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { dirname, isAbsolute, join } from "node:path";

const MAX_TOKENS = 10;   // phones per person; the oldest goes first
const TOKEN = /^[\w:.\-]{20,4096}$/;

export type Platform = "android" | "ios" | "other";
export type ApnsEnv = "sandbox" | "production";

/** What a phone wants shown; iPhones send theirs because Apple shows the alert without asking the app. */
export type DeviceSettings = {
  notify: boolean; sound: boolean;
  content: "full" | "sender" | "hidden";
  quietOn: boolean; quietFrom: string; quietTo: string;   // "HH:MM", the phone's own clock
  tz: number;                                             // the phone's Date.getTimezoneOffset(), minutes
  muted: string[];                                        // mailbox ids that don't notify
};
export const DEFAULT_SETTINGS: DeviceSettings = {
  notify: true, sound: true, content: "full", quietOn: false, quietFrom: "22:00", quietTo: "07:00", tz: 0, muted: [],
};

type Entry = { token: string; email: string; platform: Platform; added: number; settings?: DeviceSettings; env?: ApnsEnv; topic?: string };
export type Device = Readonly<Entry>;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Whatever a phone sent, as settings the server can trust. */
export function cleanSettings(raw: unknown): DeviceSettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;
  return {
    notify: typeof r.notify === "boolean" ? r.notify : d.notify,
    sound: typeof r.sound === "boolean" ? r.sound : d.sound,
    content: r.content === "sender" || r.content === "hidden" ? r.content : "full",
    quietOn: r.quietOn === true,
    quietFrom: typeof r.quietFrom === "string" && HHMM.test(r.quietFrom) ? r.quietFrom : d.quietFrom,
    quietTo: typeof r.quietTo === "string" && HHMM.test(r.quietTo) ? r.quietTo : d.quietTo,
    tz: typeof r.tz === "number" && Number.isFinite(r.tz) && Math.abs(r.tz) <= 900 ? Math.round(r.tz) : 0,
    muted: Array.isArray(r.muted) ? r.muted.filter((m): m is string => typeof m === "string" && m.length < 100).slice(0, 50) : [],
  };
}

/** True inside the phone's quiet hours (which may run past midnight), on the phone's clock. */
export function quietNow(s: DeviceSettings, now = Date.now()): boolean {
  if (!s.quietOn) return false;
  const local = new Date(now - s.tz * 60_000);
  const min = local.getUTCHours() * 60 + local.getUTCMinutes();
  const at = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const from = at(s.quietFrom), to = at(s.quietTo);
  if (from === to) return false;
  return from < to ? min >= from && min < to : min >= from || min < to;
}

export class PushStore {
  private list: Entry[] = [];
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    if (existsSync(file)) this.list = (JSON.parse(readFileSync(file, "utf8")).tokens ?? []) as Entry[];
  }

  static valid(token: unknown): token is string { return typeof token === "string" && TOKEN.test(token); }

  /** A token belongs to one person: registering it again (after a sign-in as someone else) moves it. Registering
   *  again also brings new settings. */
  add(email: string, token: string, platform: Platform = "android", extra: { settings?: DeviceSettings; env?: ApnsEnv; topic?: string } = {}) {
    const old = this.list.find((e) => e.token === token && e.email === email);
    this.list = this.list.filter((e) => e.token !== token);
    const entry: Entry = { token, email, platform, added: old?.added ?? Date.now() };
    const settings = extra.settings ?? old?.settings, env = extra.env ?? old?.env, topic = extra.topic ?? old?.topic;
    if (settings) entry.settings = settings;
    if (env) entry.env = env;
    if (topic) entry.topic = topic;
    this.list.push(entry);
    const mine = this.list.filter((e) => e.email === email);
    if (mine.length > MAX_TOKENS) {
      const drop = new Set(mine.slice(0, mine.length - MAX_TOKENS).map((e) => e.token));
      this.list = this.list.filter((e) => !drop.has(e.token));
    }
    this.save();
  }

  remove(token: string, email?: string) {
    const before = this.list.length;
    this.list = this.list.filter((e) => e.token !== token || (email !== undefined && e.email !== email));
    if (this.list.length !== before) this.save();
  }

  /** Apple said this token belongs to the other environment (a development vs a distribution signature). */
  setEnv(token: string, env: ApnsEnv) {
    const e = this.list.find((x) => x.token === token);
    if (e && e.env !== env) { e.env = env; this.save(); }
  }

  tokensOf(email: string): string[] { return this.list.filter((e) => e.email === email).map((e) => e.token); }
  devicesOf(email: string): Device[] { return this.list.filter((e) => e.email === email); }
  users(): string[] { return [...new Set(this.list.map((e) => e.email))]; }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ tokens: this.list }, null, 1), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

const LOOK_GAP = 30 * 60_000;
const NOTIFIED_MAX = 5000;   // per person, oldest out first; far more than one 100-per-mailbox unread look

/** Which mails each person has already been notified about ("<mailbox id>:<mail id>"), kept on disk. */
export class NotifiedStore {
  private map = new Map<string, Map<string, number>>();
  private looked = new Map<string, number>();   // the last successful look at each person, epoch ms
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { people?: Record<string, [string, number][]>; looked?: Record<string, number> };
      for (const [email, list] of Object.entries(raw.people ?? {})) this.map.set(email, new Map(list));
      for (const [email, at] of Object.entries(raw.looked ?? {})) this.looked.set(email, at);
    }
  }

  /** Someone the server has looked at lately. The first look, or the first after a long gap (no phone signed in,
   *  the server down), only learns what is there: mail from that gap is no news any more. */
  knows(email: string, now = Date.now()) { return this.map.has(email) && now - (this.looked.get(email) ?? 0) < LOOK_GAP; }
  /** A look went through. Written to disk at most every few minutes. */
  looking(email: string, now = Date.now()) {
    const prev = this.looked.get(email) ?? 0;
    this.looked.set(email, now);
    if (now - prev > 5 * 60_000) this.save();
  }
  has(email: string, key: string) { return this.map.get(email)?.has(key) ?? false; }

  /** Remembers these as notified (or, on a first look, as already there). Saved before anything is sent. */
  mark(email: string, keys: string[]) {
    let m = this.map.get(email);
    if (!m) this.map.set(email, (m = new Map()));
    const now = Date.now();
    for (const k of keys) if (!m.has(k)) m.set(k, now);
    if (m.size > NOTIFIED_MAX) {
      let extra = m.size - NOTIFIED_MAX;
      for (const k of m.keys()) { if (extra-- <= 0) break; m.delete(k); }
    }
    this.save();
  }

  forget(email: string) { this.looked.delete(email); if (this.map.delete(email)) this.save(); }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    const people: Record<string, [string, number][]> = {};
    for (const [email, m] of this.map) people[email] = [...m];
    writeFileSync(tmp, JSON.stringify({ people, looked: Object.fromEntries(this.looked) }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

export type ServiceKey = { project_id: string; client_email: string; private_key: string; token_uri?: string };

const b64 = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");

/** The signed assertion Google trades for an access token (RS256, an hour). */
export function serviceJwt(key: ServiceKey, now = Math.floor(Date.now() / 1000)): string {
  const head = b64({ alg: "RS256", typ: "JWT" });
  const body = b64({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: key.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  });
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(key.private_key).toString("base64url");
  return `${head}.${body}.${sig}`;
}

/** What became of one send: delivered, the token is dead (drop it), it failed this time, or (APNs) the token is
 *  from the other environment. */
export type Sent = "ok" | "gone" | "error" | "badtoken";

export class Fcm {
  private access = "";
  private until = 0;
  private readonly key: ServiceKey;
  constructor(key: ServiceKey) { this.key = key; }

  static fromFile(file: string): Fcm | null {
    if (!existsSync(file)) return null;
    return new Fcm(JSON.parse(readFileSync(file, "utf8")) as ServiceKey);
  }

  private async token(): Promise<string> {
    if (this.access && Date.now() < this.until) return this.access;
    const r = await fetch(this.key.token_uri || "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: serviceJwt(this.key) }),
      signal: AbortSignal.timeout(15000),
    });
    const o = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!r.ok || !o.access_token) throw new Error(`google token: ${r.status} ${o.error ?? ""}`.trim());
    this.access = o.access_token;
    this.until = Date.now() + ((o.expires_in ?? 3600) - 300) * 1000;
    return this.access;
  }

  async send(token: string, data: Record<string, string>): Promise<Sent> {
    try {
      const r = await fetch(`https://fcm.googleapis.com/v1/projects/${this.key.project_id}/messages:send`, {
        method: "POST",
        headers: { authorization: `Bearer ${await this.token()}`, "content-type": "application/json" },
        body: JSON.stringify({ message: { token, data, android: { priority: "HIGH", ttl: "3600s", collapse_key: "mail" } } }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok) return "ok";
      const text = await r.text();
      if (r.status === 404 || /UNREGISTERED|registration-token-not-registered/.test(text) || (r.status === 400 && /INVALID_ARGUMENT/.test(text))) return "gone";
      if (r.status === 401) this.access = "";
      console.error("fcm:", r.status, text.slice(0, 300));
      return "error";
    } catch (e) {
      console.error("fcm:", (e as Error).message);
      return "error";
    }
  }
}

/** The APNs key: the team's .p8, its Key ID, the team, and the app's bundle id (the topic) unless the phone says. */
export type ApnsKey = { key_id: string; team_id: string; key: string; topic: string };

/** Apple's provider token: ES256 over {iss: team, iat}, signature as raw r||s (not DER), good for under an hour. */
export function apnsJwt(k: { key_id: string; team_id: string }, key: KeyObject, now = Math.floor(Date.now() / 1000)): string {
  const head = b64({ alg: "ES256", kid: k.key_id });
  const body = b64({ iss: k.team_id, iat: now });
  const sig = signWith("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${head}.${body}.${sig}`;
}

export type ApnsPush = { type: "alert" | "background"; payload: object; collapseId?: string; topic?: string };

export class Apns {
  private readonly key: KeyObject;
  private jwt = "";
  private jwtAt = 0;
  private sessions = new Map<ApnsEnv, ClientHttp2Session>();
  readonly conf: ApnsKey;

  constructor(conf: ApnsKey) {
    this.conf = conf;
    this.key = createPrivateKey(conf.key);
  }

  /** A JSON file {key_id, team_id, topic, key_file} (key_file next to it unless absolute), or null without one. */
  static fromFile(file: string): Apns | null {
    if (!existsSync(file)) return null;
    const c = JSON.parse(readFileSync(file, "utf8")) as Partial<ApnsKey> & { key_file?: string };
    const key = c.key ?? (c.key_file ? readFileSync(isAbsolute(c.key_file) ? c.key_file : join(dirname(file), c.key_file), "utf8") : "");
    if (!c.key_id || !c.team_id || !c.topic || !key) throw new Error("APNs config needs key_id, team_id, topic and key_file");
    return new Apns({ key_id: c.key_id, team_id: c.team_id, topic: c.topic, key });
  }

  private token(): string {
    const now = Math.floor(Date.now() / 1000);
    if (!this.jwt || now - this.jwtAt > 40 * 60) { this.jwt = apnsJwt(this.conf, this.key, now); this.jwtAt = now; }
    return this.jwt;
  }

  private session(env: ApnsEnv): ClientHttp2Session {
    const open = this.sessions.get(env);
    if (open && !open.closed && !open.destroyed) return open;
    const s = connect(env === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com");
    s.on("error", () => this.sessions.delete(env));
    s.on("close", () => { if (this.sessions.get(env) === s) this.sessions.delete(env); });
    s.on("goaway", () => { if (this.sessions.get(env) === s) this.sessions.delete(env); });
    s.unref();
    this.sessions.set(env, s);
    return s;
  }

  send(token: string, env: ApnsEnv, push: ApnsPush): Promise<Sent> {
    return new Promise((resolve) => {
      let req;
      try {
        req = this.session(env).request({
          [constants.HTTP2_HEADER_METHOD]: "POST",
          [constants.HTTP2_HEADER_PATH]: `/3/device/${token}`,
          authorization: `bearer ${this.token()}`,
          "apns-topic": push.topic || this.conf.topic,
          "apns-push-type": push.type,
          "apns-priority": push.type === "alert" ? "10" : "5",
          "apns-expiration": String(Math.floor(Date.now() / 1000) + 86400),
          ...(push.collapseId ? { "apns-collapse-id": push.collapseId } : {}),
          "content-type": "application/json",
        });
      } catch (e) {
        console.error("apns:", (e as Error).message);
        return resolve("error");
      }
      let status = 0, body = "";
      const timer = setTimeout(() => { req.close(); resolve("error"); }, 15000);
      req.setEncoding("utf8");
      req.on("response", (h) => { status = Number(h[constants.HTTP2_HEADER_STATUS]); });
      req.on("data", (c: string) => { body += c; });
      req.on("end", () => {
        clearTimeout(timer);
        if (status === 200) return resolve("ok");
        const reason = (() => { try { return (JSON.parse(body) as { reason?: string }).reason ?? ""; } catch { return ""; } })();
        if (status === 410 || reason === "Unregistered") return resolve("gone");
        if (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") return resolve("badtoken");
        if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") this.jwt = "";
        console.error("apns:", status, reason || body.slice(0, 200));
        resolve("error");
      });
      req.on("error", (e) => { clearTimeout(timer); console.error("apns:", e.message); resolve("error"); });
      req.end(JSON.stringify(push.payload));
    });
  }
}

/** One unread mail as the watcher sees it. `key` is "<mailbox id>:<mail id>"; `to` is the mailbox's address. */
export type MailNote = {
  key: string; account: string; folderId: string; id: string;
  from: string; fromAddress: string; subject: string; summary: string; time: number; to: string;
};

/** The alert's id on the iPhone (iOS uses apns-collapse-id as the notification's identifier), at most 64 bytes. */
export const noteId = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32);

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const fromOf = (m: MailNote) => m.from || m.fromAddress || "New message";

/** The alert an iPhone shows for one mail, with its settings applied; null when that mailbox is muted. */
export function iosAlert(m: MailNote, s: DeviceSettings, opts: { many: boolean; badge: number; now?: number }): ApnsPush | null {
  if (s.muted.includes(m.account)) return null;
  const quiet = quietNow(s, opts.now);
  const subject = m.subject || "(no subject)";
  const alert =
    s.content === "hidden" ? { title: "New mail", body: opts.many ? m.to : "Open Letterbox to read it" }
    : s.content === "sender" ? { title: fromOf(m), body: opts.many ? `New message to ${m.to}` : "New message" }
    : { title: clip(fromOf(m), 120), ...(opts.many ? { subtitle: m.to } : {}), body: clip(m.summary ? `${subject}\n${m.summary}` : subject, 600) };
  return {
    type: "alert",
    collapseId: noteId(m.key),
    payload: {
      aps: {
        alert, badge: opts.badge, "thread-id": m.account,
        ...(s.sound && !quiet ? { sound: "default" } : {}),
        "interruption-level": quiet ? "passive" : "active",
      },
      mail: { account: m.account, folderId: m.folderId, id: m.id, from: fromOf(m), subject },
    },
  };
}

/** The Android data message: the new mails themselves (trimmed to fit FCM's 4 KB) and which ones were read. */
export function androidData(fresh: MailNote[], read: MailNote[]): Record<string, string> {
  const mails: object[] = [];
  let size = 0, more = 0;
  for (const m of fresh.slice(-8)) {
    const o = { account: m.account, folderId: m.folderId, id: m.id, from: m.from, fromAddress: m.fromAddress,
      subject: clip(m.subject, 200), summary: clip(m.summary, 200), time: m.time };
    const len = JSON.stringify(o).length;
    if (size + len > 2800) { more++; continue; }
    size += len;
    mails.push(o);
  }
  more += Math.max(0, fresh.length - 8);
  const readIds = read.map((m) => m.id).filter((id) => id.length < 200);
  const ids: string[] = [];
  let used = 0;
  for (const id of readIds) { if (used + id.length > 600) break; used += id.length + 3; ids.push(id); }
  return {
    type: "mail", fresh: String(fresh.length),
    mails: JSON.stringify(mails), read: JSON.stringify(ids), more: String(more),
  };
}

/** One push to an iPhone: to the topic it was signed with; a token Apple doesn't know in one environment is
 *  tried in the other (and remembered), and a dead one is dropped. */
export async function sendIos(store: PushStore, apns: { send(token: string, env: ApnsEnv, push: ApnsPush): Promise<Sent> }, d: Device, push: ApnsPush): Promise<Sent> {
  const env = d.env ?? "sandbox";
  const p = d.topic ? { ...push, topic: d.topic } : push;
  let r = await apns.send(d.token, env, p);
  if (r === "badtoken") {
    const other: ApnsEnv = env === "sandbox" ? "production" : "sandbox";
    r = await apns.send(d.token, other, p);
    if (r === "ok") store.setEnv(d.token, other);
    else if (r === "badtoken") r = "gone";
  }
  if (r === "gone") store.remove(d.token);
  return r;
}

const IOS_PER_PASS = 6;   // more new mail than this at once: the newest ones, then one "N more" alert

/**
 * Every `every` ms, for each person with a phone registered: their unread mail (null when a mailbox couldn't be
 * read, so that pass is skipped rather than taken as "all read"). Mail not yet in `notified` is notified once,
 * to each of their phones; mail no longer unread clears its notification. The first look at someone only learns
 * what is there.
 */
export function watchMail(opts: {
  store: PushStore;
  notified: NotifiedStore;
  fcm?: { send(token: string, data: Record<string, string>): Promise<Sent> } | null;
  apns?: { send(token: string, env: ApnsEnv, push: ApnsPush): Promise<Sent> } | null;
  unread: (email: string) => Promise<MailNote[] | null>;
  every?: number;
}) {
  const { store, notified, fcm, apns, unread, every = 30_000 } = opts;
  const last = new Map<string, Map<string, MailNote>>();
  let busy = false;

  const toIos = async (d: Device, push: ApnsPush) => {
    const r: Sent = apns ? await sendIos(store, apns, d, push) : "error";
    console.log(`push: ${d.email} ios ${push.type} ${push.collapseId ?? ""} -> ${r}`);   // one line per send, to follow up reports
    return r;
  };

  async function forPerson(email: string) {
    const list = await unread(email);
    if (!list) return;
    const now = new Map(list.map((m) => [m.key, m]));
    const before = last.get(email);
    last.set(email, now);
    if (!notified.knows(email)) { notified.mark(email, [...now.keys()]); notified.looking(email); return; }
    notified.looking(email);
    const fresh = list.filter((m) => !notified.has(email, m.key)).sort((a, b) => a.time - b.time);
    const read = before ? [...before.values()].filter((m) => !now.has(m.key)) : [];
    if (!fresh.length && !read.length) return;
    if (fresh.length) notified.mark(email, fresh.map((m) => m.key));   // once, even if a send below fails
    const many = new Set(list.map((m) => m.account)).size > 1 || new Set(fresh.map((m) => m.to)).size > 1;

    for (const d of store.devicesOf(email)) {
      if (d.platform === "android" && fcm) {
        const r = await fcm.send(d.token, androidData(fresh, read));
        console.log(`push: ${email} android fresh=${fresh.length} read=${read.length} -> ${r}`);
        if (r === "gone") store.remove(d.token);
      } else if (d.platform === "ios" && apns) {
        const s = d.settings ?? DEFAULT_SETTINGS;
        if (!s.notify) continue;
        const shown = fresh.filter((m) => !s.muted.includes(m.account));
        for (const m of shown.slice(-IOS_PER_PASS)) {
          const push = iosAlert(m, s, { many, badge: list.length });
          if (push) await toIos(d, push);
        }
        if (shown.length > IOS_PER_PASS) {
          const n = shown.length - IOS_PER_PASS;
          await toIos(d, { type: "alert", collapseId: `more-${Date.now()}`, payload: {
            aps: { alert: { title: "Letterbox", body: `${n} more new message${n === 1 ? "" : "s"}` }, badge: list.length, "interruption-level": "passive" },
          } });
        }
        if (read.length) {
          await toIos(d, { type: "background", payload: {
            aps: { "content-available": 1, badge: list.length }, read: read.slice(0, 40).map((m) => noteId(m.key)),
          } });
        }
      }
    }
  }

  async function pass() {
    if (busy) return;
    busy = true;
    try {
      const users = store.users();
      for (const email of last.keys()) if (!users.includes(email)) last.delete(email);
      for (const email of users) {
        try { await forPerson(email); }
        catch (e) { console.error("push watch:", email, (e as Error).message); }
      }
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(() => void pass(), every);
  timer.unref();
  return { pass, stop: () => clearInterval(timer) };
}
