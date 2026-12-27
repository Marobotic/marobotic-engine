// Adding Outlook (Microsoft's redirect) and Proton/Tuta (password + steps) accounts, through a server of its own.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createLetterboxServer, type OutlookApi } from "../server/server.ts";
import { AccountStore } from "../server/accounts.ts";
import type { Mailbox, MailboxInfo, PasswordProvider, LoginStep, Outgoing } from "../server/mail.ts";
import { authorizeUrl as msAuthorizeUrl, pkce, pasteBack, PUBLIC_APP } from "../server/outlook.ts";

const calls: string[] = [];
const sent: Outgoing[] = [];
const loggedOut: string[] = [];
let saveOutlook: ((s: string) => void) | null = null;

function box(info: MailboxInfo, opened: string): Mailbox {
  const no = async () => { throw new Error("not in this test"); };
  return {
    mailboxes: async () => [info], accountInfo: async () => info,
    folders: async () => [{ id: `${info.id}-in`, name: "Inbox", type: "Inbox", path: "/Inbox" }],
    messages: async () => (calls.push(`list ${info.email} ${opened}`), [{
      id: "AAMk-x_y=", threadId: null, threadCount: 0, folderId: `${info.id}-in`, from: "x", fromAddress: "x@y.z", to: info.email,
      subject: `hi ${info.email}`, summary: "", time: 1, unread: true, attachment: false, flagged: false,
    }]),
    search: no, message: no, attachment: no, update: async () => {}, remove: no, countFolder: async () => 0,
    folderAction: async () => ({ deleted: 0, more: false }),
    upload: async (name) => ({ name, ref: "r1" }),
    send: async (m) => void sent.push(m),
  };
}

const outlookApi: OutlookApi = {
  exchange: async (code) => { if (code !== "ms-code") throw Object.assign(new Error("Microsoft sign-in failed: invalid_grant"), { status: 502 }); return "ms-rt-1"; },
  open: (refresh, save) => { saveOutlook = save; return box({ id: "ms-1", email: "me@outlook.com", name: "Me" }, refresh); },
};

// Proton stand-in: password "pw", then a TOTP "123456"; one sign-in opens two addresses.
const proton: PasswordProvider = {
  async login(email, password): Promise<LoginStep> {
    if (password !== "pw") throw Object.assign(new Error("Wrong email or password"), { status: 400 });
    return {
      done: false, need: "totp", prompt: "Enter the code",
      next: async (code) => {
        if (code !== "123456") throw Object.assign(new Error("Wrong code"), { status: 400 });
        return { done: true, secret: `session-of-${email}`, mailboxes: [{ id: "p1", email, name: "P" }, { id: "p2", email: "alias@pm.me", name: "P" }] };
      },
    };
  },
  open: (secret, id) => box({ id, email: id === "p1" ? "me@proton.me" : "alias@pm.me", name: "P" }, secret),
  logout: async (secret) => void loggedOut.push(secret),
};

let account: Server, app: Server, base = "", web = "", data = "";
before(async () => {
  account = createServer((req, res) => {
    const s = (req.headers.authorization ?? "").replace("Bearer ", "");
    if (req.url === "/account" && s === "s-mi") return res.writeHead(200).end(JSON.stringify({ account: { email: "mi@marobotic.dev" } }));
    if (req.url === "/account" && s === "s-friend") return res.writeHead(200).end(JSON.stringify({ account: { email: "friend@example.com" } }));
    res.writeHead(401).end("{}");
  });
  await new Promise<void>((ok) => account.listen(0, "127.0.0.1", ok));
  web = mkdtempSync(join(tmpdir(), "letterbox-web-"));
  data = mkdtempSync(join(tmpdir(), "letterbox-data-"));
  writeFileSync(join(web, "index.html"), "<!doctype html>LETTERBOX");
  app = createLetterboxServer({
    store: new AccountStore(join(data, "accounts.json"), join(data, "key")),
    zoho: null,
    microsoft: { client_id: "ms-cid", client_secret: "ms-secret", redirect_uri: "https://marobotic.dev/letterbox/oauth/microsoft" },
    outlookApi, passwordProviders: { proton },
    accountUrl: `http://127.0.0.1:${(account.address() as AddressInfo).port}`, webDir: web, secure: false,
  });
  await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
after(() => {
  app.closeAllConnections(); account.closeAllConnections(); app.close(); account.close();
  rmSync(web, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true });
});

const W = { "x-letterbox": "1", "content-type": "application/json" };
const me = { cookie: "lb_session=s-mi" };
const friend = { cookie: "lb_session=s-friend" };
const post = (path: string, body: unknown, headers: Record<string, string> = { ...W, ...me }) =>
  fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
const get = async (path: string, headers: Record<string, string> = me) => (await fetch(base + path, { headers })).json();

test("the server says which kinds can be added; Zoho isn't one without its app, nor Proton, which refuses it", async () => {
  const r = await get("/api/me");
  assert.deepEqual(r.providers, ["outlook"]);
  assert.equal(r.canAdd, true);
  assert.equal((await post("/api/accounts/connect", { provider: "zoho" })).status, 503);
});

test("Outlook: Microsoft's sign-in, the way back, the state good once and only for Outlook", async () => {
  const { url } = await (await post("/api/accounts/connect", { provider: "outlook" })).json();
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  assert.equal(u.searchParams.get("redirect_uri"), "https://marobotic.dev/letterbox/oauth/microsoft");
  assert.match(u.searchParams.get("scope")!, /offline_access/);
  assert.match(u.searchParams.get("scope")!, /Mail\.Send/);
  const state = u.searchParams.get("state")!;
  // A Zoho callback can't spend an Outlook state.
  assert.equal((await fetch(`${base}/oauth/zoho?code=x&state=${state}`)).status, 400);
  const { url: url2 } = await (await post("/api/accounts/connect", { provider: "outlook" })).json();
  const state2 = new URL(url2).searchParams.get("state")!;
  const r = await fetch(`${base}/oauth/microsoft?code=ms-code&state=${state2}`, { redirect: "manual" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "../?added=me%40outlook.com");
  assert.equal((await fetch(`${base}/oauth/microsoft?code=ms-code&state=${state2}`)).status, 400, "used once");
  const { url: url3 } = await (await post("/api/accounts/connect", { provider: "outlook" })).json();
  assert.equal((await fetch(`${base}/oauth/microsoft?error=access_denied&error_description=No&state=${new URL(url3).searchParams.get("state")}`)).status, 400);
  const accounts = (await get("/api/me")).accounts;
  assert.deepEqual(accounts.map((a: any) => [a.email, a.provider]), [["me@outlook.com", "outlook"]]);
  assert.ok(!readFileSync(join(data, "accounts.json"), "utf8").includes("ms-rt-1"), "the token is sealed");
});

test("a rotated refresh token is saved, so the next start opens with it", async () => {
  const [a] = (await get("/api/me")).accounts;
  const list = await get(`/api/messages?account=${a.id}&folder=inbox`);
  assert.equal(list.messages[0].subject, "hi me@outlook.com");
  assert.equal(list.messages[0].id, "AAMk-x_y=", "Graph-style ids pass through");
  saveOutlook!("ms-rt-2");
  const store = new AccountStore(join(data, "accounts.json"), join(data, "key"));
  assert.equal(store.open(store.get("mi@marobotic.dev", a.id)!.token), "ms-rt-2");
});

test("Proton: password, then the 2FA step; every address is added; steps are the owner's and good once", async () => {
  assert.equal((await post("/api/accounts/login", { provider: "proton", email: "me@proton.me", password: "nope" })).status, 400);
  assert.equal((await post("/api/accounts/login", { provider: "tuta", email: "me@tuta.com", password: "pw" })).status, 400, "not loaded here");
  const s1 = await (await post("/api/accounts/login", { provider: "proton", email: "me@proton.me", password: "pw" })).json();
  assert.deepEqual({ ...s1, step: typeof s1.step }, { done: false, step: "string", need: "totp", url: null, prompt: "Enter the code" });
  // Someone else can't answer it, and trying spends it.
  assert.equal((await post("/api/accounts/login/next", { step: s1.step, answer: "123456" }, { ...W, ...friend })).status, 400);
  assert.equal((await post("/api/accounts/login/next", { step: s1.step, answer: "123456" })).status, 400, "gone");
  const s2 = await (await post("/api/accounts/login", { provider: "proton", email: "me@proton.me", password: "pw" })).json();
  const wrong = await post("/api/accounts/login/next", { step: s2.step, answer: "000000" });
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).error, "Wrong code");
  const s3 = await (await post("/api/accounts/login", { provider: "proton", email: "me@proton.me", password: "pw" })).json();
  const done = await (await post("/api/accounts/login/next", { step: s3.step, answer: "123456" })).json();
  assert.deepEqual(done, { done: true, added: ["me@proton.me", "alias@pm.me"] });
  const accounts = (await get("/api/me")).accounts;
  assert.deepEqual(accounts.map((a: any) => [a.email, a.provider]), [["me@outlook.com", "outlook"], ["me@proton.me", "proton"], ["alias@pm.me", "proton"]]);
  const raw = readFileSync(join(data, "accounts.json"), "utf8");
  assert.ok(!raw.includes("session-of-") && !raw.includes('"pw"'), "the session is sealed and the password never kept");
  // Both addresses list their own mail.
  const all = await get("/api/messages?account=all&folder=inbox");
  assert.equal(all.messages.length, 3);
});

test("removing Proton addresses ends the session only with the last one", async () => {
  const accounts = (await get("/api/me")).accounts.filter((a: any) => a.provider === "proton");
  assert.equal((await post("/api/accounts/remove", { id: accounts[0].id })).status, 200);
  assert.deepEqual(loggedOut, []);
  assert.equal((await post("/api/accounts/remove", { id: accounts[1].id })).status, 200);
  assert.deepEqual(loggedOut, ["session-of-me@proton.me"]);
});

test("upload and send go through the provider's own upload fields", async () => {
  const [a] = (await get("/api/me")).accounts;
  const up = await (await fetch(`${base}/api/upload?account=${a.id}&name=f.txt`, { method: "POST", headers: { ...me, "x-letterbox": "1" }, body: "x" })).json();
  assert.deepEqual(up, { name: "f.txt", ref: "r1" });
  const r = await post("/api/send", { account: a.id, to: "b@y.org", text: "x", attachments: [{ ...up, evil: { nested: 1 }, "bad key": "x" }] });
  assert.equal(r.status, 200);
  assert.deepEqual(sent.at(-1)!.attachments, [{ name: "f.txt", ref: "r1" }]);
});

test("Outlook by paste: the address the browser ended on finishes it, for the person who started it", async () => {
  const { url, paste } = await (await post("/api/accounts/connect", { provider: "outlook" })).json();
  assert.equal(paste, false, "this server's app redirects back here");
  const state = new URL(url).searchParams.get("state")!;
  assert.equal((await post("/api/accounts/connect/finish", { url: "https://localhost/?nothing=1" })).status, 400);
  // Someone else's paste doesn't spend it.
  assert.equal((await post("/api/accounts/connect/finish", { url: `https://localhost/?code=ms-code&state=${state}` }, { ...W, ...friend })).status, 400);
  const r = await post("/api/accounts/connect/finish", { url: `https://localhost/?code=ms-code&state=${state}` });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { done: true, added: ["me@outlook.com"] });
  assert.equal((await post("/api/accounts/connect/finish", { url: `https://localhost/?code=ms-code&state=${state}` })).status, 400, "used once");
  assert.equal((await get("/api/me")).accounts.filter((a: any) => a.provider === "outlook").length, 1, "the same mailbox again is still one account");
});

test("Microsoft's authorize URL: PKCE, and the public client pastes back", () => {
  const { verifier, challenge } = pkce();
  assert.notEqual(verifier, challenge);
  const u = new URL(msAuthorizeUrl(PUBLIC_APP, "st", challenge));
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("state"), "st");
  assert.equal(u.searchParams.get("client_id"), PUBLIC_APP.client_id);
  assert.equal(u.searchParams.get("code_challenge"), challenge);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("redirect_uri"), "https://localhost");
  assert.ok(pasteBack(PUBLIC_APP));
  assert.ok(!pasteBack({ client_id: "c", redirect_uri: "https://marobotic.dev/letterbox/oauth/microsoft" }));
});
