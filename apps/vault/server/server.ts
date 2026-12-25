// Vault's server: one sealed vault per marobotic account. It never sees anything readable: the vault
// arrives sealed with a key made on the device, and only the account check runs here.
//
// Accounts are the shared marobotic ones (maro-cache, the same as Hourglass and Jukebox): sign-in is
// passed through to it, and a session is checked with its GET /account.
//
//   POST /auth/login|register|forgot|reset   -> maro-cache (with the browser's Origin and IP, body as sent)
//   POST /auth/code { ticket, code, remember } -> web Vault only: the mailed code -> { session, device }
//   GET  /auth/config                        -> { recaptcha: site key | null } (maro-cache's)
//   GET  /api/vault                          -> { rev, file } | 404 { none: true }
//   PUT  /api/vault { base, file }           -> { rev } | 409 { rev, file } when another device saved first
//   GET  /icon/<domain>                      -> the site's favicon (PNG/ICO), cached here, or 404
//   GET  /health
//
// Web Vault (vault.marobotic.dev; nginx marks its requests `X-Vault-Site: web`): a sign-in from a
// browser that isn't known yet gets no session until the 6-digit code mailed to the account is typed
// in. The code makes a device token for that browser (90 days with "remember", else 12 hours), and
// the vault itself is only handed to a web request that carries one (X-Vault-Device). The apps
// (no web mark) sign in as before.
//
// env VAULT_PORT (8950), VAULT_HOST (127.0.0.1), VAULT_DATA (/var/lib/marobotic-vault),
//     MARO_ACCOUNT_URL (http://127.0.0.1:8900), MARO_MAIL_ENV (/etc/marobotic/mail.env: RESEND_API_KEY),
//     VAULT_WEB_ORIGIN (https://vault.marobotic.dev), VAULT_MAIL_DRY_RUN=1 prints codes instead
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, readdirSync, unlinkSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_BODY = 5 * 1024 * 1024;
const KEEP_VERSIONS = 10;
// The app's own pages, as each platform's webview calls them.
const ORIGINS = new Set(["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost", "http://127.0.0.1:8960"]);

const CODE_TTL_MS = 10 * 60_000;
const CODE_TRIES = 5;
const DEVICE_REMEMBER_MS = 90 * 24 * 3600_000;
const DEVICE_SESSION_MS = 12 * 3600_000;
const DEVICES_PER_ACCOUNT = 20;
const MAILS_PER_HOUR = 5;
const MAIL_GAP_MS = 30_000;

export type CodeMail = { to: string; code: string; ip: string; agent: string };

/** The Resend key from the mail env file maro-cache uses too (KEY=value lines). */
function mailKey(file: string): string {
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^\s*(RESEND_API_KEY|SMTP_PASS)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) return m[2]!.replace(/^(["'])(.*)\1$/, "$2");
    }
  } catch { /* no file */ }
  return "";
}

const clean = (s: string) => s.replace(/[<>&"]/g, "").slice(0, 160);
function codeMailer(envFile: string) {
  return async ({ to, code, ip, agent }: CodeMail) => {
    if (process.env.VAULT_MAIL_DRY_RUN === "1") return void console.log(`vault: sign-in code for ${to}: ${code}`);
    const key = mailKey(envFile);
    if (!key) throw Object.assign(new Error("Vault can't send the sign-in code right now. Try again later."), { status: 503 });
    const html =
      `<div style="background:#121212;padding:32px 16px;font-family:'JetBrains Mono',ui-monospace,monospace;color:#f5f5f5">` +
      `<div style="max-width:440px;margin:0 auto;background:#1c1c1c;border:1px solid #323232;padding:28px 24px">` +
      `<div style="font-size:20px;font-weight:700;margin-bottom:14px">Vault</div>` +
      `<p style="color:#969696;font-size:14px;line-height:1.5;margin:0 0 18px">Someone signed in to Vault on the web as <b style="color:#f5f5f5">${clean(to)}</b> from a browser it doesn't know yet. Type this code there to open your vault:</p>` +
      `<div style="font-size:30px;letter-spacing:8px;font-weight:700;color:#f5f5f5;margin:0 0 18px">${code}</div>` +
      `<p style="color:#646464;font-size:12px;line-height:1.5;margin:0">From ${clean(ip)} · ${clean(agent)}<br>The code works once, for 10 minutes. If this wasn't you, someone knows your password: change it at marobotic.dev/dashboard now.</p>` +
      `</div></div>`;
    const text = `Someone signed in to Vault on the web as ${to} from a browser it doesn't know yet.\n\nCode: ${code}\n\n` +
      `From ${ip} (${agent}). The code works once, for 10 minutes. If this wasn't you, change your password at marobotic.dev/dashboard now.`;
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ from: "Vault <accounts@marobotic.dev>", to: [to], subject: `Vault sign-in code: ${code}`, html, text }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) {
      console.error(`vault: code mail to ${to} failed: Resend ${r.status} ${(await r.text()).slice(0, 300)}`);
      throw Object.assign(new Error("Vault can't send the sign-in code right now. Try again later."), { status: 503 });
    }
  };
}

type Stored = { rev: number; updated: number; file: unknown };
type Icon = { type: string; body: Buffer } | null;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// Favicons come through here so the app only ever tells marobotic.dev which sites are in a vault, never
// a third party from the user's own address. Google's service first (64px PNG, a real 404 when the site
// has none), DuckDuckGo's as the fallback.
export const DOMAIN = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ICON_MAX = 256 * 1024;
const MISS_RETRY_MS = 7 * 24 * 3600_000;
async function fetchIcon(domain: string): Promise<Icon> {
  for (const url of [`https://www.google.com/s2/favicons?domain=${domain}&sz=64`, `https://icons.duckduckgo.com/ip3/${domain}.ico`]) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: "follow" });
      const type = r.headers.get("content-type") ?? "";
      if (!r.ok || !type.startsWith("image/")) continue;
      const body = Buffer.from(await r.arrayBuffer());
      if (body.length && body.length <= ICON_MAX) return { type, body };
    } catch { /* try the next one */ }
  }
  return null;
}

export function createVaultServer(opts: {
  dataDir: string; accountUrl: string; iconSource?: (domain: string) => Promise<Icon>;
  sendCode?: (m: CodeMail) => Promise<void>; webOrigin?: string; mailEnv?: string;
}) {
  const { dataDir, accountUrl, iconSource = fetchIcon } = opts;
  const webOrigin = opts.webOrigin ?? "https://vault.marobotic.dev";
  const sendCode = opts.sendCode ?? codeMailer(opts.mailEnv ?? "/etc/marobotic/mail.env");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const iconDir = join(dataDir, "icons");
  mkdirSync(iconDir, { recursive: true });
  const iconsInFlight = new Map<string, Promise<Icon>>();

  /** A site's icon from the cache here, fetched once when missing; a site without one is asked again after a week. */
  async function icon(domain: string): Promise<Icon> {
    const file = join(iconDir, domain), miss = `${file}.miss`;
    try { const [type, b64] = readFileSync(file, "utf8").split("\n"); return { type: type!, body: Buffer.from(b64!, "base64") }; } catch { /* not cached */ }
    try { if (Date.now() - statSync(miss).mtimeMs < MISS_RETRY_MS) return null; } catch { /* never missed */ }
    let p = iconsInFlight.get(domain);
    if (!p) {
      p = iconSource(domain).then((got) => {
        if (got) writeFileSync(file, `${got.type}\n${got.body.toString("base64")}`);
        else writeFileSync(miss, "");
        return got;
      }).finally(() => iconsInFlight.delete(domain));
      iconsInFlight.set(domain, p);
    }
    return p;
  }
  const sessions = new Map<string, { email: string | null; until: number }>();

  const pathOf = (email: string) => join(dataDir, `${sha(email)}.json`);
  function load(email: string): Stored | null {
    try { return JSON.parse(readFileSync(pathOf(email), "utf8")) as Stored; } catch { return null; }
  }
  function store(email: string, s: Stored) {
    const p = pathOf(email);
    if (existsSync(p)) {
      renameSync(p, `${p}.v${s.rev - 1}`);
      const old = readdirSync(dataDir).filter((f) => f.startsWith(`${sha(email)}.json.v`)).sort((a, b) => Number(b.split(".v").pop()) - Number(a.split(".v").pop()));
      for (const f of old.slice(KEEP_VERSIONS)) unlinkSync(join(dataDir, f));
    }
    writeFileSync(`${p}.tmp`, JSON.stringify(s), { mode: 0o600 });
    renameSync(`${p}.tmp`, p);
  }

  async function emailOf(req: IncomingMessage): Promise<string | null> {
    const auth = req.headers.authorization ?? "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!bearer) return null;
    const k = sha(bearer);
    const hit = sessions.get(k);
    if (hit && hit.until > Date.now()) return hit.email;
    let email: string | null = null;
    try {
      const r = await fetch(`${accountUrl}/account`, { headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        const o = (await r.json()) as { account?: { email?: string }; email?: string };
        email = String(o.account?.email || o.email || "").toLowerCase() || null;
      } else if (r.status !== 401 && r.status !== 403) throw new Error("account server");
    } catch {
      if (hit?.email) return hit.email;
      throw Object.assign(new Error("The account server is not answering. Try again in a moment."), { status: 503 });
    }
    sessions.set(k, { email, until: Date.now() + (email ? 10 * 60_000 : 30_000) });
    return email;
  }

  async function body(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      n += c.length;
      if (n > MAX_BODY) throw Object.assign(new Error("too big"), { status: 413 });
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  // ---------------------------------------------------------------- web Vault: known browsers
  type Device = { h: string; until: number; made: number };
  const devicesFile = join(dataDir, "devices.json");
  let devices: Record<string, Device[]> = {};
  try { devices = JSON.parse(readFileSync(devicesFile, "utf8")); } catch { /* none yet */ }
  const saveDevices = () => {
    writeFileSync(`${devicesFile}.tmp`, JSON.stringify(devices), { mode: 0o600 });
    renameSync(`${devicesFile}.tmp`, devicesFile);
  };
  function knownDevice(email: string, token: unknown): boolean {
    if (typeof token !== "string" || token.length < 20 || token.length > 200) return false;
    const h = sha(token), now = Date.now();
    return (devices[sha(email)] ?? []).some((d) => d.until > now && d.h.length === h.length && timingSafeEqual(Buffer.from(d.h), Buffer.from(h)));
  }
  function newDevice(email: string, remember: boolean): string {
    const token = randomBytes(32).toString("base64url"), now = Date.now();
    const list = (devices[sha(email)] ?? []).filter((d) => d.until > now);
    list.push({ h: sha(token), until: now + (remember ? DEVICE_REMEMBER_MS : DEVICE_SESSION_MS), made: now });
    devices[sha(email)] = list.slice(-DEVICES_PER_ACCOUNT);
    saveDevices();
    return token;
  }

  // A signed-in web browser waiting for its mailed code: the session stays here until then.
  type Pending = { email: string; session: string; code: string; until: number; tries: number };
  const pending = new Map<string, Pending>();       // sha(ticket) -> Pending
  const mailed = new Map<string, number[]>();       // email -> code mails sent in the last hour
  function dropSession(session: string) {
    void fetch(`${accountUrl}/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${session}` }, signal: AbortSignal.timeout(8000) }).catch(() => {});
  }
  function purgePending() {
    const now = Date.now();
    for (const [k, p] of pending) if (p.until <= now) { pending.delete(k); dropSession(p.session); }
  }
  const codeEquals = (a: string, b: string) => timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));

  /** The client's address: nginx's X-Real-IP when the request came through it (from this machine). */
  function clientIp(req: IncomingMessage): string {
    const peer = req.socket.remoteAddress ?? "";
    const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
    const real = String(req.headers["x-real-ip"] ?? "").trim();
    return local && real ? real : peer.replace(/^::ffff:/, "");
  }
  /** A request from web Vault: nginx marks the site's requests; a browser's Origin says so too. */
  const fromWeb = (req: IncomingMessage) => req.headers["x-vault-site"] === "web" || String(req.headers.origin ?? "") === webOrigin;

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const origin = String(req.headers.origin ?? "");
    const cors: Record<string, string> = ORIGINS.has(origin)
      ? { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization, content-type, x-vault-device", "access-control-allow-methods": "GET, PUT, POST", vary: "origin" }
      : {};
    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...cors });
      res.end(JSON.stringify(obj));
    };
    const path = new URL(req.url ?? "/", "http://x").pathname;
    try {
      if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
      if (path === "/health") return send(200, { ok: true });

      const ic = /^\/icon\/([^/]+)$/.exec(path);
      if (ic && req.method === "GET") {
        const domain = decodeURIComponent(ic[1]!).toLowerCase();
        if (!DOMAIN.test(domain)) return send(400, { error: "not a domain" });
        const got = await icon(domain);
        if (!got) { res.writeHead(404, { "cache-control": "public, max-age=86400" }); return res.end(); }
        res.writeHead(200, { "content-type": got.type, "cache-control": "public, max-age=604800", "x-content-type-options": "nosniff" });
        return res.end(got.body);
      }

      if (path === "/auth/config" && req.method === "GET") {
        try {
          const r = await fetch(`${accountUrl}/auth/config`, { signal: AbortSignal.timeout(5000) });
          const o = (await r.json()) as { recaptcha?: unknown };
          return send(200, { recaptcha: r.ok && typeof o.recaptcha === "string" && o.recaptcha ? o.recaptcha : null });
        } catch { return send(200, { recaptcha: null }); }
      }

      const auth = /^\/auth\/(login|register|forgot|reset)$/.exec(path);
      if (auth && req.method === "POST") {
        const raw = await body(req);
        const ip = clientIp(req);
        const origin = String(req.headers.origin ?? "");
        const r = await fetch(`${accountUrl}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-real-ip": ip, "x-forwarded-for": ip, ...(origin ? { origin } : {}), ...(req.headers["user-agent"] ? { "user-agent": String(req.headers["user-agent"]) } : {}) },
          body: raw, signal: AbortSignal.timeout(15000),
        });
        const out = (await r.json().catch(() => ({}))) as { session?: string; account?: { email?: string }; error?: string; retryIn?: number; recaptcha?: unknown; needPassword?: boolean };
        if (!r.ok) return send(r.status, { ok: false, error: out.error || "sign-in failed", retryIn: out.retryIn, ...(out.recaptcha ? { recaptcha: true } : {}), ...(out.needPassword ? { needPassword: true } : {}) });
        const email = out.account?.email?.toLowerCase();
        const signedIn = auth[1] === "login" || auth[1] === "register";
        if (!signedIn || !fromWeb(req) || !out.session || !email) return send(200, { ok: true, session: out.session, email });
        // Web Vault: a browser it knows gets the session; any other waits for the mailed code.
        let sent: { device?: unknown } = {};
        try { sent = JSON.parse(raw); } catch { /* already checked upstream */ }
        if (knownDevice(email, sent.device)) return send(200, { ok: true, session: out.session, email });
        const now = Date.now();
        const times = (mailed.get(email) ?? []).filter((t) => now - t < 3600_000);
        if (times.length >= MAILS_PER_HOUR || (times.length && now - times[times.length - 1]! < MAIL_GAP_MS)) {
          dropSession(out.session);
          const wait = times.length >= MAILS_PER_HOUR ? times[0]! + 3600_000 - now : times[times.length - 1]! + MAIL_GAP_MS - now;
          return send(429, { ok: false, error: "A code was sent a moment ago. Use that one, or try again shortly.", retryIn: Math.ceil(wait / 1000) });
        }
        purgePending();
        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        try { await sendCode({ to: email, code, ip, agent: String(req.headers["user-agent"] ?? "unknown browser") }); }
        catch (e) { dropSession(out.session); throw e; }
        mailed.set(email, [...times, now]);
        const ticket = randomBytes(32).toString("base64url");
        pending.set(sha(ticket), { email, session: out.session, code, until: now + CODE_TTL_MS, tries: 0 });
        return send(200, { ok: true, needCode: true, ticket, email });
      }

      if (path === "/auth/code" && req.method === "POST") {
        let msg: { ticket?: unknown; code?: unknown; remember?: unknown };
        try { msg = JSON.parse(await body(req)); } catch { return send(400, { ok: false, error: "not JSON" }); }
        const k = sha(String(msg.ticket ?? ""));
        const p = pending.get(k);
        if (!p || p.until <= Date.now()) {
          if (p) { pending.delete(k); dropSession(p.session); }
          return send(400, { ok: false, error: "That code expired. Sign in again.", expired: true });
        }
        const code = String(msg.code ?? "").replace(/\D/g, "");
        if (code.length !== 6 || !codeEquals(code, p.code)) {
          p.tries += 1;
          if (p.tries >= CODE_TRIES) { pending.delete(k); dropSession(p.session); return send(400, { ok: false, error: "Too many wrong codes. Sign in again.", expired: true }); }
          return send(400, { ok: false, error: `That code isn't right. ${CODE_TRIES - p.tries} ${CODE_TRIES - p.tries === 1 ? "try" : "tries"} left.` });
        }
        pending.delete(k);
        const device = newDevice(p.email, msg.remember === true);
        return send(200, { ok: true, session: p.session, email: p.email, device });
      }

      if (path === "/api/vault") {
        const email = await emailOf(req);
        if (!email) return send(401, { error: "Sign in again." });
        if (fromWeb(req) && !knownDevice(email, req.headers["x-vault-device"])) return send(401, { error: "Sign in again.", device: true });
        const cur = load(email);
        if (req.method === "GET") return cur ? send(200, { rev: cur.rev, file: cur.file }) : send(404, { none: true });
        if (req.method === "PUT") {
          let msg: { base?: number; file?: { format?: string; email?: string; items?: unknown } };
          try { msg = JSON.parse(await body(req)); } catch { return send(400, { error: "not JSON" }); }
          const f = msg.file;
          if (!f || f.format !== "marobotic-vault" || !Array.isArray(f.items)) return send(400, { error: "that is not a vault" });
          if (String(f.email).toLowerCase() !== email) return send(403, { error: "that vault belongs to another account" });
          if ((cur?.rev ?? 0) !== (msg.base ?? 0)) return send(409, { rev: cur?.rev ?? 0, file: cur?.file ?? null });
          const next: Stored = { rev: (cur?.rev ?? 0) + 1, updated: Date.now(), file: f };
          store(email, next);
          return send(200, { rev: next.rev });
        }
      }
      send(404, { error: "not found" });
    } catch (e) {
      const err = e as Error & { status?: number };
      send(err.status ?? 500, { error: err.status ? err.message : "something went wrong" });
      if (!err.status) console.error(err);
    }
  });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop()!)) {
  const port = Number(process.env.VAULT_PORT || 8950);
  const host = process.env.VAULT_HOST || "127.0.0.1";
  createVaultServer({
    dataDir: process.env.VAULT_DATA || "/var/lib/marobotic-vault",
    accountUrl: (process.env.MARO_ACCOUNT_URL || "http://127.0.0.1:8900").replace(/\/+$/, ""),
    mailEnv: process.env.MARO_MAIL_ENV || "/etc/marobotic/mail.env",
    webOrigin: process.env.VAULT_WEB_ORIGIN || "https://vault.marobotic.dev",
  }).listen(port, host, () => console.log(`vault server on http://${host}:${port}`));
}
