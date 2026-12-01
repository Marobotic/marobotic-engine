import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingHttpHeaders } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createVaultServer, type CodeMail } from "../server/server.ts";

// Web Vault (vault.marobotic.dev): a new browser waits for a mailed code; the apps don't.
const WEB = "https://vault.marobotic.dev";
let account: Server, vault: Server, base = "", dir = "";
let n = 0;
const live = new Set<string>();                    // sessions maro-cache still honours
const mails: CodeMail[] = [];
const seen: { path: string; headers: IncomingHttpHeaders; body: string }[] = [];
let siteKey: string | null = "site-key-1";

before(async () => {
  account = createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      seen.push({ path: req.url!, headers: req.headers, body: b });
      const bearer = (req.headers.authorization ?? "").replace("Bearer ", "");
      if (req.url === "/auth/config") return res.writeHead(200).end(JSON.stringify({ recaptcha: siteKey }));
      if (req.url === "/account") return live.has(bearer) ? res.writeHead(200).end(JSON.stringify({ account: { email: "mi@marobotic.dev" } })) : res.writeHead(401).end("{}");
      if (req.url === "/auth/logout") { live.delete(bearer); return res.writeHead(200).end("{}"); }
      if (req.url === "/auth/login") {
        const { email, password } = JSON.parse(b);
        if (email !== "mi@marobotic.dev" || password !== "pw") return res.writeHead(401).end(JSON.stringify({ error: "Wrong email or password." }));
        const s = `s-${++n}`; live.add(s);
        return res.writeHead(200).end(JSON.stringify({ session: s, account: { email } }));
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((ok) => account.listen(0, "127.0.0.1", ok));
  dir = mkdtempSync(join(tmpdir(), "vault-web-"));
  vault = createVaultServer({
    dataDir: dir,
    accountUrl: `http://127.0.0.1:${(account.address() as AddressInfo).port}`,
    iconSource: async () => null,
    sendCode: async (m) => void mails.push(m),
  });
  await new Promise<void>((ok) => vault.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(vault.address() as AddressInfo).port}`;
});
after(() => { vault.close(); account.close(); rmSync(dir, { recursive: true, force: true }); });

type Opts = { session?: string; body?: unknown; web?: boolean; device?: string; ip?: string };
const call = async (method: string, path: string, o: Opts = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: {
      ...(o.session ? { authorization: `Bearer ${o.session}` } : {}),
      ...(o.web ? { "x-vault-site": "web", origin: WEB } : {}),
      ...(o.device ? { "x-vault-device": o.device } : {}),
      ...(o.ip ? { "x-real-ip": o.ip } : {}),
      ...(o.body ? { "content-type": "application/json" } : {}),
    },
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  return { status: r.status, json: (await r.json().catch(() => null)) as Record<string, any> | null };
};
const login = (extra: Record<string, unknown> = {}, web = true) =>
  call("POST", "/auth/login", { web, ip: "203.0.113.9", body: { email: "mi@marobotic.dev", password: "pw", recaptcha: "tok", ...extra } });
const waitForLogout = () => new Promise((r) => setTimeout(r, 50));

test("the site key comes from the account server; none when it has none", async () => {
  assert.deepEqual((await call("GET", "/auth/config")).json, { recaptcha: "site-key-1" });
  siteKey = null;
  assert.deepEqual((await call("GET", "/auth/config")).json, { recaptcha: null });
  siteKey = "site-key-1";
});

test("sign-in is passed on with the caller's origin, real IP and the reCAPTCHA token untouched", async () => {
  await fetch(base + "/auth/login", { method: "POST", headers: { origin: "http://tauri.localhost", "x-real-ip": "203.0.113.9", "content-type": "application/json" }, body: JSON.stringify({ email: "mi@marobotic.dev", password: "pw", recaptcha: "tok" }) });
  const fwd = seen.filter((s) => s.path === "/auth/login").pop()!;
  assert.equal(fwd.headers.origin, "http://tauri.localhost");
  assert.equal(fwd.headers["x-real-ip"], "203.0.113.9");             // trusted: the request came from this machine (nginx)
  assert.equal(JSON.parse(fwd.body).recaptcha, "tok");
});

test("the apps sign in as before: no code, the session straight away", async () => {
  const r = await login({}, false);
  assert.equal(r.json!.ok, true);
  assert.match(r.json!.session, /^s-/);
  assert.equal(r.json!.needCode, undefined);
});

test("a new browser gets no session until the mailed code; then a device token that skips it next time", async () => {
  mails.length = 0;
  const first = await login();
  assert.equal(first.json!.needCode, true);
  assert.equal(first.json!.session, undefined);
  assert.equal(mails.length, 1);
  assert.equal(mails[0]!.to, "mi@marobotic.dev");
  assert.equal(mails[0]!.ip, "203.0.113.9");
  assert.match(mails[0]!.code, /^\d{6}$/);
  const wrong = mails[0]!.code === "000000" ? "111111" : "000000";
  const bad = await call("POST", "/auth/code", { body: { ticket: first.json!.ticket, code: wrong } });
  assert.equal(bad.status, 400);
  assert.match(bad.json!.error, /4 tries left/);
  const ok = await call("POST", "/auth/code", { body: { ticket: first.json!.ticket, code: mails[0]!.code, remember: true } });
  assert.equal(ok.status, 200);
  assert.match(ok.json!.session, /^s-/);
  assert.ok(ok.json!.device.length >= 40);
  // single use
  assert.equal((await call("POST", "/auth/code", { body: { ticket: first.json!.ticket, code: mails[0]!.code } })).status, 400);

  // The vault from the web needs the device token as well as the session.
  const s = ok.json!.session as string, device = ok.json!.device as string;
  assert.equal((await call("GET", "/api/vault", { session: s, web: true })).status, 401);
  assert.equal((await call("GET", "/api/vault", { session: s, web: true, device: "x".repeat(43) })).status, 401);
  assert.equal((await call("GET", "/api/vault", { session: s, web: true, device })).status, 404);   // signed in, no vault yet
  assert.equal((await call("GET", "/api/vault", { session: s })).status, 404);                       // the apps: session only

  mails.length = 0;
  const again = await login({ device });
  assert.match(again.json!.session, /^s-/);
  assert.equal(mails.length, 0);
});

test("another code right after the last one is refused for a while (30 s gap, 5 an hour)", async () => {
  const quick = await login();
  assert.equal(quick.status, 429);
  assert.ok(quick.json!.retryIn > 0);
});

test("wrong codes: five and the ticket is gone, and its session with it", async () => {
  const dir2 = mkdtempSync(join(tmpdir(), "vault-web2-"));
  const got: CodeMail[] = [];
  const v2 = createVaultServer({ dataDir: dir2, accountUrl: `http://127.0.0.1:${(account.address() as AddressInfo).port}`, iconSource: async () => null, sendCode: async (m) => void got.push(m) });
  await new Promise<void>((ok) => v2.listen(0, "127.0.0.1", ok));
  const b2 = `http://127.0.0.1:${(v2.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, web = false) => {
    const r = await fetch(b2 + path, { method: "POST", headers: { "content-type": "application/json", ...(web ? { "x-vault-site": "web" } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as Record<string, any> };
  };
  try {
    const first = await post("/auth/login", { email: "mi@marobotic.dev", password: "pw" }, true);
    const before = live.size;
    const wrong = got[0]!.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) assert.equal((await post("/auth/code", { ticket: first.json.ticket, code: wrong })).json.expired, undefined);
    const last = await post("/auth/code", { ticket: first.json.ticket, code: wrong });
    assert.equal(last.json.expired, true);
    await waitForLogout();
    assert.equal(live.size, before - 1);                                   // the session that was waiting is signed out
    assert.equal((await post("/auth/code", { ticket: first.json.ticket, code: got[0]!.code })).status, 400);
  } finally {
    v2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("a wrong password is the account's answer and mails nothing", async () => {
  mails.length = 0;
  const r = await call("POST", "/auth/login", { web: true, body: { email: "mi@marobotic.dev", password: "nope" } });
  assert.equal(r.status, 401);
  assert.equal(mails.length, 0);
});
