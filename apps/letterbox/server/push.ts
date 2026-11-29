// New-mail pushes for the Android app. The phone registers its Firebase (FCM) token here and then sleeps;
// the server looks at each person's unread mail every 30 seconds and, when it changes, sends a small
// high-priority data message that wakes the app for a moment to fetch and show the mail.
// Tokens live in push.json next to accounts.json. The FCM key is the Firebase service-account JSON.
import { createSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const MAX_TOKENS = 10;   // phones per person; the oldest goes first
const TOKEN = /^[\w:.\-]{20,4096}$/;

type Entry = { token: string; email: string; platform: string; added: number };

export class PushStore {
  private list: Entry[] = [];
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    if (existsSync(file)) this.list = (JSON.parse(readFileSync(file, "utf8")).tokens ?? []) as Entry[];
  }

  static valid(token: unknown): token is string { return typeof token === "string" && TOKEN.test(token); }

  /** A token belongs to one person: registering it again (after a sign-in as someone else) moves it. */
  add(email: string, token: string, platform = "android") {
    this.list = this.list.filter((e) => e.token !== token);
    this.list.push({ token, email, platform, added: Date.now() });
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

  tokensOf(email: string): string[] { return this.list.filter((e) => e.email === email).map((e) => e.token); }
  users(): string[] { return [...new Set(this.list.map((e) => e.email))]; }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ tokens: this.list }, null, 1), { mode: 0o600 });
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

/** What became of one send: delivered, the token is dead (drop it), or it failed this time. */
export type Sent = "ok" | "gone" | "error";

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

/**
 * Every `every` ms, for each person with a phone registered: their unread mail ids (null when a mailbox
 * couldn't be read, so that pass is skipped rather than taken as "all read"). When the set changes, each of
 * their phones gets {type: "mail", fresh: <new ones>}. The first look at someone only learns what is there.
 */
export function watchMail(opts: {
  store: PushStore;
  sender: { send(token: string, data: Record<string, string>): Promise<Sent> };
  unread: (email: string) => Promise<string[] | null>;
  every?: number;
}) {
  const { store, sender, unread, every = 30_000 } = opts;
  const last = new Map<string, Set<string>>();
  let busy = false;

  async function pass() {
    if (busy) return;
    busy = true;
    try {
      const users = store.users();
      for (const email of last.keys()) if (!users.includes(email)) last.delete(email);
      for (const email of users) {
        try {
          const ids = await unread(email);
          if (!ids) continue;
          const now = new Set(ids);
          const before = last.get(email);
          last.set(email, now);
          if (!before) continue;
          const fresh = ids.filter((id) => !before.has(id)).length;
          const gone = [...before].some((id) => !now.has(id));
          if (!fresh && !gone) continue;
          for (const token of store.tokensOf(email)) {
            if ((await sender.send(token, { type: "mail", fresh: String(fresh) })) === "gone") store.remove(token);
          }
        } catch (e) {
          console.error("push watch:", email, (e as Error).message);
        }
      }
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(() => void pass(), every);
  timer.unref();
  return { pass, stop: () => clearInterval(timer) };
}
