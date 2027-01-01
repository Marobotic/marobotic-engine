// Vault-Files' server (files.marobotic.dev). It keeps sealed files and can't open one: names, pictures and contents are
// encrypted on the device, and the key never comes here in a form this machine can use.
//
// Accounts are the shared marobotic ones. Signing in goes to Vault's server (nginx sends /auth/ there); here a session is
// only checked with maro-cache's GET /account.
//
//   GET    /api/key                                  -> { rev, key } | 404          the account's file key, sealed by the password
//   PUT    /api/key { base, key }                    -> { rev } | 409 { rev, key }
//   GET    /api/files?since=<rev>                    -> { rev, files, used, limit }  what changed since then, deletions included
//   POST   /api/files { id, size, meta }             -> { got, done }                starts an upload (again: carries on)
//   PUT    /api/files/<id>/data   (x-at: offset)     -> { got, done } | 409 { got }  a piece, added at the end
//                                 (also x-vf-size, x-vf-meta, x-vf-rate: a part from a phone's own uploader, in any order)
//   GET    /api/files/<id>/data?from=<offset>[&length=<n>]  -> the sealed bytes from there on
//   PUT    /api/files/<id>/meta { meta }             -> { rev }
//   PUT|GET /api/files/<id>/thumb                    a sealed small picture
//   POST   /api/files/<id>/copy { id, meta }         -> { rev }  a second file on the same sealed bytes
//   DELETE /api/files/<id>
//   POST   /api/pin { device, verifier, share }      half of the key behind a browser's PIN
//   POST   /api/pin/open { device, verifier }        -> { share } | 403 { left } | 410   ten wrong PINs and the half is gone
//   DELETE /api/pin/<device>
//   POST   /api/passkeys { id, key, sealed, name }   a passkey of this account; `sealed`: the file key, opened only by the passkey
//   GET    /api/passkeys                             -> [{ id, name, made }]
//   DELETE /api/passkeys/<id>                        its sessions end too
//   POST   /api/passkey/begin                        -> { challenge }                 (no session)
//   POST   /api/passkey/login { id, client, auth, sig } -> { session, sealed }        (no session)
//   GET    /health
//
// Uploads grow in SPOOL (this machine's disk); a finished one moves to BLOBS (Google Drive, mounted by rclone).
//
// env FILES_PORT (8952), FILES_DATA (/var/lib/vault-files), FILES_BLOBS (/mnt/vault-files), FILES_BLOBS_MOUNTED=1 (only
//     write there while something is mounted), FILES_OWNERS (accounts without a limit), FILES_LIMIT_GB (the others, 5),
//     MARO_ACCOUNT_URL (http://127.0.0.1:8900)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, truncateSync, writeFileSync } from "node:fs";
import { copyFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const ORIGINS = new Set(["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"]);
const GB = 1024 ** 3;
const KEEP_FREE = 10 * GB;            // the disk is shared with every other marobotic service
const MAX_JSON = 256 * 1024, MAX_PIECE = 8 * 1024 * 1024, MAX_THUMB = 256 * 1024;
const PIN_TRIES = 10;
const CHALLENGE_MS = 5 * 60_000, SESSION_MS = 90 * 24 * 3600_000, PASSKEYS = 20;
const STALE_MS = 30 * 24 * 3600_000;  // an upload nobody carried on for this long is thrown away
const ID = /^[0-9a-f]{32}$/;

class Fail extends Error {
  status: number; extra: object;
  constructor(status: number, message: string, extra: object = {}) { super(message); this.status = status; this.extra = extra; }
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));

type Row = { account: string; id: string; rev: number; size: number; done: number; meta: string; thumb: number; created: number; touched: number; deleted: number; blob: string | null };

export function createFilesServer(o: { dataDir: string; blobDir: string; mounted?: boolean; accountUrl: string; owners?: string[]; limitGb?: number; keepFree?: number; webOrigin?: string }) {
  const owners = new Set((o.owners ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean).map(sha));
  const webOrigin = o.webOrigin ?? "https://files.marobotic.dev";
  const limit = (o.limitGb ?? 5) * GB;
  const spool = join(o.dataDir, "spool"), thumbs = join(o.dataDir, "thumbs");
  for (const d of [spool, thumbs]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(o.dataDir, "files.db"));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS keys (account TEXT PRIMARY KEY, rev INTEGER NOT NULL, key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS revs (account TEXT PRIMARY KEY, rev INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS files (account TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, size INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0,
      meta TEXT NOT NULL, thumb INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, touched INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account, id));
    CREATE INDEX IF NOT EXISTS files_rev ON files (account, rev);
    CREATE TABLE IF NOT EXISTS pins (account TEXT NOT NULL, device TEXT NOT NULL, verifier TEXT NOT NULL, share TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account, device));
    CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, account TEXT NOT NULL, key TEXT NOT NULL, sealed TEXT NOT NULL, name TEXT NOT NULL, made INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, account TEXT NOT NULL, passkey TEXT NOT NULL, until INTEGER NOT NULL);`);
  // A copy is a row of its own on the bytes of the file it was copied from: `blob` is that file's id.
  if (!(db.prepare("PRAGMA table_info(files)").all() as { name: string }[]).some((c) => c.name === "blob")) db.exec("ALTER TABLE files ADD COLUMN blob TEXT");

  const q = {
    file: db.prepare("SELECT * FROM files WHERE account = ? AND id = ? AND deleted = 0"),
    since: db.prepare("SELECT * FROM files WHERE account = ? AND rev > ? ORDER BY rev"),
    used: db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE account = ? AND deleted = 0"),
    rev: db.prepare("SELECT rev FROM revs WHERE account = ?"),
    bump: db.prepare("INSERT INTO revs (account, rev) VALUES (?, 1) ON CONFLICT (account) DO UPDATE SET rev = rev + 1 RETURNING rev"),
    uses: db.prepare("SELECT 1 FROM files WHERE account = ? AND COALESCE(blob, id) = ? AND deleted = 0 LIMIT 1"),
    key: db.prepare("SELECT rev, key FROM keys WHERE account = ?"),
    pin: db.prepare("SELECT * FROM pins WHERE account = ? AND device = ?"),
  };
  const file = (a: string, id: string) => q.file.get(a, id) as Row | undefined;
  const revOf = (a: string) => (q.rev.get(a) as { rev: number } | undefined)?.rev ?? 0;
  const bump = (a: string) => (q.bump.get(a) as { rev: number }).rev;
  const sizeOf = (p: string) => { try { return statSync(p).size; } catch { return 0; } };

  // <account>/<id>, so one account's files can be found (and removed) on Drive
  const spoolPath = (a: string, id: string) => join(spool, a, id);
  const blobPath = (a: string, id: string) => join(o.blobDir, a, id);
  const partsPath = (a: string, id: string) => `${spoolPath(a, id)}.parts`;
  const thumbPath = (a: string, id: string) => join(thumbs, a, id);
  const blobOf = (r: Row) => r.blob ?? r.id;
  const blobsReady = () => { try { return !o.mounted || statSync(o.blobDir).dev !== statSync(dirname(o.blobDir)).dev; } catch { return false; } };

  /** Finished uploads go to Drive one at a time; what can't go now stays readable in the spool and is tried again. */
  let moving: Promise<void> | null = null;
  const settle = () => (moving ??= (async () => {
    for (const r of db.prepare("SELECT * FROM files WHERE done = 1 AND deleted = 0").iterate() as Iterable<Row>) {
      const from = spoolPath(r.account, blobOf(r)), to = blobPath(r.account, blobOf(r));
      if (!existsSync(from) || !blobsReady()) continue;
      try {
        mkdirSync(dirname(to), { recursive: true });
        await copyFile(from, `${to}.part`);
        if ((await stat(`${to}.part`)).size !== r.size) throw new Error("short copy");
        await rename(`${to}.part`, to);
        if (q.uses.get(r.account, blobOf(r))) await rm(from, { force: true });
        else await Promise.all([rm(from, { force: true }), rm(to, { force: true })]);   // deleted meanwhile
      } catch (e) { console.error(`vault-files: ${r.id} stays in the spool: ${(e as Error).message}`); }
    }
  })().finally(() => { moving = null; }));

  function sweep() {
    for (const r of db.prepare("SELECT * FROM files WHERE done = 0 AND deleted = 0 AND touched < ?").all(Date.now() - STALE_MS) as Row[]) drop(r);
    void settle();
  }
  /** The records hold every file's own key (sealed): without them the files on Drive are noise, so they are copied there too. */
  function backup() {
    if (!blobsReady()) return;
    const tmp = join(o.dataDir, "backup.db"), dir = join(o.blobDir, "records");
    try {
      rmSync(tmp, { force: true });
      db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
      mkdirSync(dir, { recursive: true });
      const to = join(dir, `files-${new Date().getUTCDay()}.db`);   // a week of them
      writeFileSync(`${to}.part`, readFileSync(tmp)); renameSync(`${to}.part`, to);
    } catch (e) { console.error(`vault-files: backup failed: ${(e as Error).message}`); }
    finally { rmSync(tmp, { force: true }); }
  }
  function drop(r: Row) {
    db.prepare("UPDATE files SET deleted = 1, meta = '', thumb = 0, rev = ? WHERE account = ? AND id = ?").run(bump(r.account), r.account, r.id);
    const b = blobOf(r);
    if (q.uses.get(r.account, b)) return;   // a copy still needs the bytes
    void rm(partsPath(r.account, b), { recursive: true, force: true }).catch(() => {});
    for (const p of [spoolPath(r.account, b), blobPath(r.account, b), thumbPath(r.account, b)]) void rm(p, { force: true }).catch(() => {});
  }

  const sessions = new Map<string, { email: string | null; until: number }>();
  async function accountOf(req: IncomingMessage): Promise<{ id: string; owner: boolean }> {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]?.trim();
    if (!bearer) throw new Fail(401, "Sign in again.");
    if (bearer.startsWith("vfs_")) {   // signed in with a passkey
      const s = db.prepare("SELECT account, until FROM sessions WHERE hash = ?").get(sha(bearer)) as { account: string; until: number } | undefined;
      if (!s || s.until < Date.now()) throw new Fail(401, "Sign in again.");
      if (s.until < Date.now() + SESSION_MS - 24 * 3600_000) db.prepare("UPDATE sessions SET until = ? WHERE hash = ?").run(Date.now() + SESSION_MS, sha(bearer));
      return { id: s.account, owner: owners.has(s.account) };
    }
    const k = sha(bearer), hit = sessions.get(k);
    let email = hit?.email ?? null;
    if (!hit || hit.until < Date.now()) {
      let r: Response;
      try { r = await fetch(`${o.accountUrl}/account`, { headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(8000) }); }
      catch { throw new Fail(503, "The account server is not answering. Try again in a moment."); }
      if (!r.ok && r.status !== 401 && r.status !== 403) throw new Fail(503, "The account server is not answering. Try again in a moment.");
      const j = (r.ok ? await r.json() : {}) as { account?: { email?: string }; email?: string };
      email = String(j.account?.email || j.email || "").toLowerCase() || null;
      if (sessions.size > 5000) sessions.clear();
      sessions.set(k, { email, until: Date.now() + (email ? 10 * 60_000 : 30_000) });
    }
    if (!email) throw new Fail(401, "Sign in again.");
    return { id: sha(email), owner: owners.has(sha(email)) };
  }

  // ------------------------------------------------------------------ passkeys (WebAuthn, ES256 or RS256)
  const challenges = new Map<string, number>();
  function begin() {
    const now = Date.now();
    for (const [c, until] of challenges) if (until < now || challenges.size > 10_000) challenges.delete(c);
    const c = randomBytes(32).toString("base64url");
    challenges.set(c, now + CHALLENGE_MS);
    return { challenge: c };
  }
  /** The passkey signed our challenge, on our page, after its owner said yes: a session, and the key it alone can open. */
  function passkeyLogin(b: Record<string, unknown>) {
    const no = () => new Fail(403, "That passkey didn't work. Try again.");
    const part = (v: unknown) => Buffer.from(text(v, 4000, "answer"), "base64url");
    const client = part(b.client), auth = part(b.auth), sig = part(b.sig);
    let c: { type?: unknown; challenge?: unknown; origin?: unknown };
    try { c = JSON.parse(client.toString("utf8")); } catch { throw no(); }
    const until = challenges.get(String(c.challenge));
    challenges.delete(String(c.challenge));
    if (!until || until < Date.now() || c.type !== "webauthn.get" || c.origin !== webOrigin) throw no();
    if (auth.length < 37 || !auth.subarray(0, 32).equals(createHash("sha256").update(new URL(webOrigin).hostname).digest()) || (auth[32]! & 5) !== 5) throw no();   // this site, present and verified
    const p = db.prepare("SELECT * FROM passkeys WHERE id = ?").get(text(b.id, 1400, "id")) as { id: string; account: string; key: string; sealed: string } | undefined;
    if (!p) throw new Fail(404, "That passkey isn't one of Vault-Files'. Choose another one, or sign in with your password.");
    let ok = false;
    try { ok = verify("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), createPublicKey({ key: Buffer.from(p.key, "base64url"), format: "der", type: "spki" }), sig); } catch { /* not a signature */ }
    if (!ok) throw no();
    const session = `vfs_${randomBytes(32).toString("base64url")}`;
    db.prepare("DELETE FROM sessions WHERE until < ?").run(Date.now());
    db.prepare("INSERT INTO sessions (hash, account, passkey, until) VALUES (?, ?, ?, ?)").run(sha(session), p.account, p.id, Date.now() + SESSION_MS);
    return { session, sealed: p.sealed };
  }

  // A phone's system knows no speed limit: its parts are read no faster than the limit allows, all of an account's together.
  // Mobile data has no limit. An iPhone hands its parts to the system long before they leave, so they can't say what they will
  // go out on: what counts is whether they come from where the app last said it was on mobile data. Anywhere else the limit holds.
  const nextRead = new Map<string, number>(), mobile = new Map<string, { from: string; until: number }>();
  const from = (req: IncomingMessage) => { const ip = String(req.headers["x-real-ip"] ?? ""); return ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip; };
  const isMobile = (a: string, req: IncomingMessage) => { const m = mobile.get(a); return !!m && !!m.from && m.until > Date.now() && m.from === from(req); };
  async function bytes(req: IncomingMessage, max: number, slow?: { account: string; rate: number }): Promise<Buffer> {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of req as AsyncIterable<Buffer>) {
      n += c.length; if (n > max) throw new Fail(413, "too big"); parts.push(c);
      if (!slow?.rate) continue;
      const now = Date.now(), at = Math.max(now, nextRead.get(slow.account) ?? 0) + (c.length * 1000) / slow.rate;
      nextRead.set(slow.account, at);
      await new Promise((r) => setTimeout(r, at - now));
    }
    return Buffer.concat(parts);
  }
  async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
    try { const v = JSON.parse((await bytes(req, MAX_JSON)).toString("utf8")); if (v && typeof v === "object") return v; } catch (e) { if (e instanceof Fail) throw e; }
    throw new Fail(400, "not JSON");
  }
  const text = (v: unknown, max: number, what: string) => { if (typeof v !== "string" || !v || v.length > max) throw new Fail(400, `no ${what}`); return v; };

  function beginFile(a: string, owner: boolean, b: Record<string, unknown>) {
    const id = text(b.id, 32, "id"), meta = text(b.meta, 100_000, "meta"), size = Number(b.size);
    if (!ID.test(id) || !Number.isSafeInteger(size) || size <= 0) throw new Fail(400, "not a file");
    const old = db.prepare("SELECT * FROM files WHERE account = ? AND id = ?").get(a, id) as Row | undefined;
    if (old?.deleted) throw new Fail(410, "That file was deleted.");
    if (old && old.size !== size) throw new Fail(409, "another file has that id");
    if (!old) {
      const used = (q.used.get(a) as { n: number }).n;
      if (!owner && used + size > limit) throw new Fail(413, "This account's space on marobotic.dev is full.");
      const fs = statfsSync(spool), waiting = (db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE done = 0 AND deleted = 0").get() as { n: number }).n;
      // twice its size: on its way to Drive it is here a second time, in the mount's cache
      if (fs.bavail * fs.bsize - waiting - 2 * size < (o.keepFree ?? KEEP_FREE)) throw new Fail(507, "marobotic.dev has no room for this file right now.");
      mkdirSync(join(spool, a), { recursive: true, mode: 0o700 });
      db.prepare("INSERT INTO files (account, id, rev, size, meta, created, touched) VALUES (?, ?, ?, ?, ?, ?, ?)").run(a, id, bump(a), size, meta, Date.now(), Date.now());
    }
    const done = !!old?.done;
    return { id, size, got: done ? size : sizeOf(spoolPath(a, id)), done };
  }
  function keepThumb(a: string, r: Row, data: Buffer) {
    mkdirSync(join(thumbs, a), { recursive: true, mode: 0o700 });
    writeFileSync(thumbPath(a, blobOf(r)), data, { mode: 0o600 });
    db.prepare("UPDATE files SET thumb = 1, rev = ? WHERE account = ? AND id = ?").run(bump(a), a, r.id);
  }

  // Pieces travel side by side (one round trip each would cap the speed on a slow line), so a piece that arrives before
  // the one in front of it waits here for its turn.
  const turns = new Map<string, Promise<unknown>>();
  function inTurn<T>(id: string, job: () => Promise<T>): Promise<T> {
    const p = (turns.get(id) ?? Promise.resolve()).catch(() => {}).then(job);
    turns.set(id, p);
    void p.catch(() => {}).finally(() => { if (turns.get(id) === p) turns.delete(id); });
    return p;
  }
  /** Puts the next bytes at the end, then the parts that were waiting for them. Only in the file's turn. */
  async function append(r: Row, got: number, data: Buffer) {
    const path = spoolPath(r.account, r.id), parts = partsPath(r.account, r.id);
    for (let used = ""; ; ) {
      if (data.length) try {
        await new Promise<void>((ok, no) => { const w = createWriteStream(path, { flags: "a", mode: 0o600, flush: true }); w.on("error", no); w.on("finish", ok); w.end(data); });
      } catch (e) { try { truncateSync(path, got); } catch { /* nothing was written */ } throw e; }
      got += data.length;
      if (used) rmSync(used);   // only now: the phone was told this part is safe
      const next = existsSync(parts) ? readdirSync(parts).filter((n) => /^\d+$/.test(n) && Number(n) <= got)[0] : undefined;
      if (next === undefined) break;
      used = join(parts, next);
      data = readFileSync(used).subarray(got - Number(next));
    }
    const done = got === r.size;
    if (done) {
      rmSync(parts, { recursive: true, force: true });
      db.prepare("UPDATE files SET done = 1, touched = ?, rev = ? WHERE account = ? AND id = ?").run(Date.now(), bump(r.account), r.account, r.id);
      void settle();
    } else if (Date.now() - r.touched > 60_000) db.prepare("UPDATE files SET touched = ? WHERE account = ? AND id = ?").run(Date.now(), r.account, r.id);
    return { got, done };
  }
  async function piece(a: string, id: string, at: number, data: Buffer) {
    const path = spoolPath(a, id);
    for (let i = 0; ; i++) {
      const out = await inTurn(`${a}/${id}`, async () => {
        const r = file(a, id);
        if (!r) throw new Fail(404, "That file is gone.");
        if (r.done) return { got: r.size, done: true };
        const got = sizeOf(path);
        if (at > got) return null;                                       // its turn hasn't come
        if (at < got) throw new Fail(409, "already here", { got });      // sent twice, or carried on from an old place
        if (got + data.length > r.size) throw new Fail(400, "longer than it said");
        return append(r, got, data);
      });
      if (out) return out;
      if (i >= 100) throw new Fail(409, "a piece before this one is missing", { got: sizeOf(path) });
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** A part of a file from a phone whose system does the uploading (src-tauri/src/upload.m): it sends the parts when and in
   *  the order it likes, and again when it isn't sure. One that is ahead waits on the disk until the ones before it are here. */
  async function part(a: string, owner: boolean, b: { id: string; size: number; meta: string }, at: number, data: Buffer) {
    beginFile(a, owner, b);
    const path = spoolPath(a, b.id);
    return inTurn(`${a}/${b.id}`, async () => {
      const r = file(a, b.id);
      if (!r) throw new Fail(410, "That file was deleted.");
      if (r.done) return { got: r.size, done: true };
      if (!data.length || at + data.length > r.size) throw new Fail(400, "longer than it said");
      const got = sizeOf(path);
      if (at <= got) return append(r, got, data.subarray(got - at));
      const to = join(partsPath(a, b.id), String(at));
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      await writeFile(`${to}.tmp`, data, { mode: 0o600, flush: true });
      await rename(`${to}.tmp`, to);
      return { got, done: false };
    });
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const origin = String(req.headers.origin ?? "");
    const cors: Record<string, string> = ORIGINS.has(origin)
      ? { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization, content-type, x-at, x-vf-net", "access-control-allow-methods": "GET, PUT, POST, DELETE", "access-control-max-age": "7200", vary: "origin" }
      : {};
    const send = (status: number, obj: unknown) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...cors }); res.end(JSON.stringify(obj)); };
    try {
      const url = new URL(req.url ?? "/", "http://x"), path = url.pathname, method = req.method ?? "GET";
      if (method === "OPTIONS") { res.writeHead(204, cors); return void res.end(); }
      if (path === "/health") return send(200, { ok: true, drive: blobsReady() });
      if (path === "/api/passkey/begin" && method === "POST") return send(200, begin());
      if (path === "/api/passkey/login" && method === "POST") return send(200, passkeyLogin(await json(req)));
      const { id: a, owner } = await accountOf(req);
      if (req.headers["x-vf-net"] === "mobile") mobile.set(a, { from: from(req), until: Date.now() + 12 * 3600_000 });
      else if (!req.headers["x-vf-size"] && isMobile(a, req)) mobile.delete(a);   // the same address, now on Wi-Fi

      if (path === "/api/key") {
        const now = q.key.get(a) as { rev: number; key: string } | undefined;
        if (method === "GET") return now ? send(200, { rev: now.rev, key: JSON.parse(now.key) }) : send(404, { none: true });
        if (method === "PUT") {
          const b = await json(req);
          if (!b.key || typeof b.key !== "object") throw new Fail(400, "no key");
          const cur = q.key.get(a) as typeof now;   // read again: the body took a while
          if ((cur?.rev ?? 0) !== b.base) return send(409, { rev: cur?.rev ?? 0, key: cur ? JSON.parse(cur.key) : null });
          const rev = (cur?.rev ?? 0) + 1;
          db.prepare("INSERT INTO keys (account, rev, key) VALUES (?, ?, ?) ON CONFLICT (account) DO UPDATE SET rev = excluded.rev, key = excluded.key").run(a, rev, JSON.stringify(b.key));
          return send(200, { rev });
        }
      }

      if (path === "/api/files" && method === "GET") {
        const since = Number(url.searchParams.get("since")) || 0;
        const rev = revOf(a), used = (q.used.get(a) as { n: number }).n;
        const files = (q.since.all(a, since) as Row[]).filter((r) => since || !r.deleted)
          .map((r) => (r.deleted ? { id: r.id, deleted: true } : { id: r.id, size: r.size, done: !!r.done, meta: r.meta, thumb: !!r.thumb, created: r.created, ...(r.blob ? { blob: r.blob } : {}) }));
        return send(200, { rev, files, used, limit: owner ? null : limit });
      }
      if (path === "/api/files" && method === "POST") {
        const { got, done } = beginFile(a, owner, await json(req));
        return send(200, { got, done });
      }

      const m = /^\/api\/files\/([0-9a-f]{32})(?:\/(data|meta|thumb|copy))?$/.exec(path);
      if (m) {
        const id = m[1]!, kind = m[2];
        if (kind === "data" && method === "PUT" && req.headers["x-vf-size"]) {
          const at = Number(req.headers["x-at"]), kbps = Number(req.headers["x-vf-rate"]);
          if (!Number.isSafeInteger(at) || at < 0) throw new Fail(400, "no place");
          const data = await bytes(req, MAX_PIECE, { account: a, rate: kbps > 0 && !isMobile(a, req) ? kbps * 125 : 0 });
          return send(200, await part(a, owner, { id, size: Number(req.headers["x-vf-size"]), meta: String(req.headers["x-vf-meta"] ?? "") }, at, data));
        }
        const r = file(a, id);
        if (!r) throw new Fail(404, "That file is gone.");
        if (kind === "data" && method === "PUT") {
          const at = Number(req.headers["x-at"]);
          if (!Number.isSafeInteger(at) || at < 0) throw new Fail(400, "no place");
          return send(200, await piece(a, id, at, await bytes(req, MAX_PIECE)));
        }
        if (kind === "data" && method === "GET") {
          if (!r.done) throw new Fail(409, "It is still being uploaded.");
          const from = Number(url.searchParams.get("from") ?? 0);
          if (!Number.isSafeInteger(from) || from < 0 || from >= r.size) throw new Fail(416, "past the end");
          const length = Number(url.searchParams.get("length") ?? r.size - from);
          if (!Number.isSafeInteger(length) || length < 1 || length > r.size - from) throw new Fail(416, "past the end");
          const src = [spoolPath(a, blobOf(r)), blobPath(a, blobOf(r))].find((p) => sizeOf(p) === r.size);
          if (!src) throw new Fail(503, "The file isn't reachable right now. Try again in a moment.");
          const s = createReadStream(src, { start: from, end: from + length - 1 });
          s.once("open", () => res.writeHead(200, { "content-type": "application/octet-stream", "content-length": length, "cache-control": "no-store", ...cors }));
          s.on("error", (e) => { console.error(`vault-files: reading ${id}: ${e.message}`); res.destroy(); });
          res.on("close", () => s.destroy());
          return void s.pipe(res);
        }
        if (kind === "meta" && method === "PUT") {
          const meta = text((await json(req)).meta, 100_000, "meta"), rev = bump(a);
          db.prepare("UPDATE files SET meta = ?, rev = ? WHERE account = ? AND id = ? AND deleted = 0").run(meta, rev, a, id);
          return send(200, { rev });
        }
        if (kind === "copy" && method === "POST") {
          const b = await json(req), to = text(b.id, 32, "id"), meta = text(b.meta, 100_000, "meta"), src = file(a, id);
          if (!ID.test(to)) throw new Fail(400, "not a file");
          if (!src?.done) throw new Fail(409, "It is still being uploaded.");
          if (!owner && (q.used.get(a) as { n: number }).n + src.size > limit) throw new Fail(413, "This account's space on marobotic.dev is full.");
          if (db.prepare("SELECT 1 FROM files WHERE account = ? AND id = ?").get(a, to)) return send(200, { rev: revOf(a) });   // asked twice
          const rev = bump(a);
          db.prepare("INSERT INTO files (account, id, rev, size, done, meta, thumb, created, touched, blob) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)").run(a, to, rev, src.size, meta, src.thumb, Date.now(), Date.now(), blobOf(src));
          return send(200, { rev });
        }
        if (kind === "thumb" && method === "PUT") {
          const data = await bytes(req, MAX_THUMB);
          const current = file(a, id);
          if (!current) throw new Fail(404, "That file is gone.");
          keepThumb(a, current, data);
          return send(200, { ok: true });
        }
        if (kind === "thumb" && method === "GET") {
          if (!r.thumb) throw new Fail(404, "no picture");
          res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", ...cors });
          return void res.end(readFileSync(thumbPath(a, blobOf(r))));
        }
        if (!kind && method === "DELETE") { drop(r); return send(200, { ok: true }); }
      }

      if (path === "/api/passkeys" && method === "GET") return send(200, db.prepare("SELECT id, name, made FROM passkeys WHERE account = ? ORDER BY made").all(a));
      if (path === "/api/passkeys" && method === "POST") {
        const b = await json(req), id = text(b.id, 1400, "id"), key = text(b.key, 2000, "key");
        try { createPublicKey({ key: Buffer.from(key, "base64url"), format: "der", type: "spki" }); } catch { throw new Fail(400, "not a passkey"); }
        if ((db.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE account = ?").get(a) as { n: number }).n >= PASSKEYS) throw new Fail(400, "Remove a passkey first: 20 is the most.");
        if (db.prepare("SELECT 1 FROM passkeys WHERE id = ?").get(id)) throw new Fail(409, "That passkey is there already.");
        db.prepare("INSERT INTO passkeys (id, account, key, sealed, name, made) VALUES (?, ?, ?, ?, ?, ?)").run(id, a, key, text(b.sealed, 2000, "sealed"), text(b.name, 100, "name"), Date.now());
        return send(200, { ok: true });
      }
      const pk = /^\/api\/passkeys\/([\w-]{1,1400})$/.exec(path);
      if (pk && method === "DELETE") {
        if (db.prepare("DELETE FROM passkeys WHERE account = ? AND id = ?").run(a, pk[1]!).changes) db.prepare("DELETE FROM sessions WHERE account = ? AND passkey = ?").run(a, pk[1]!);
        return send(200, { ok: true });
      }

      if (path === "/api/pin" && method === "POST") {
        const b = await json(req);
        db.prepare("INSERT OR REPLACE INTO pins (account, device, verifier, share, tries) VALUES (?, ?, ?, ?, 0)").run(a, text(b.device, 64, "device"), sha(text(b.verifier, 200, "verifier")), text(b.share, 200, "share"));
        return send(200, { ok: true });
      }
      if (path === "/api/pin/open" && method === "POST") {
        const b = await json(req), device = text(b.device, 64, "device"), verifier = text(b.verifier, 200, "verifier");
        const p = q.pin.get(a, device) as { verifier: string; share: string; tries: number } | undefined;
        if (!p) throw new Fail(410, "Sign in again to choose a new PIN.");
        if (same(p.verifier, sha(verifier))) {
          db.prepare("UPDATE pins SET tries = 0 WHERE account = ? AND device = ?").run(a, device);
          return send(200, { share: p.share });
        }
        const left = PIN_TRIES - p.tries - 1;
        if (left <= 0) db.prepare("DELETE FROM pins WHERE account = ? AND device = ?").run(a, device);
        else db.prepare("UPDATE pins SET tries = tries + 1 WHERE account = ? AND device = ?").run(a, device);
        throw left <= 0 ? new Fail(410, "Too many wrong PINs. Sign in again to choose a new one.") : new Fail(403, "Wrong PIN.", { left });
      }
      const pd = /^\/api\/pin\/([\w-]{1,64})$/.exec(path);
      if (pd && method === "DELETE") { db.prepare("DELETE FROM pins WHERE account = ? AND device = ?").run(a, pd[1]!); return send(200, { ok: true }); }

      throw new Fail(404, "not here");
    } catch (e) {
      if (res.headersSent) return void res.destroy();
      if (e instanceof Fail) return send(e.status, { error: e.message, ...e.extra });
      if (req.destroyed && !req.complete) return void res.destroy();   // the device went away in the middle of a piece
      console.error("vault-files:", e);
      send(500, { error: "Something went wrong on marobotic.dev." });
    }
  });
  server.requestTimeout = 0;   // Node gives a request 5 minutes, a part on a slow line can take longer; nginx ends the dead ones
  const timers = [setInterval(sweep, 10 * 60_000), setInterval(backup, 6 * 3600_000), setTimeout(() => { sweep(); backup(); }, 5000)];
  for (const t of timers) t.unref();
  server.on("close", () => { timers.forEach((t) => clearInterval(t)); db.close(); });
  return Object.assign(server, { settle, backup });
}

if (/server\.(ts|mjs)$/.test(process.argv[1] ?? "")) {
  const e = process.env, port = Number(e.FILES_PORT) || 8952;
  createFilesServer({
    dataDir: e.FILES_DATA || "/var/lib/vault-files", blobDir: e.FILES_BLOBS || "/mnt/vault-files", mounted: e.FILES_BLOBS_MOUNTED === "1",
    accountUrl: e.MARO_ACCOUNT_URL || "http://127.0.0.1:8900", owners: (e.FILES_OWNERS || "").split(","), limitGb: Number(e.FILES_LIMIT_GB) || 5, webOrigin: e.FILES_WEB_ORIGIN,
  }).listen(port, "127.0.0.1", () => console.log(`vault-files on 127.0.0.1:${port}`));
}
