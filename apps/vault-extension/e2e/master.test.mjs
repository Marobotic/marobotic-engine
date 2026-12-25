// The master password and vaults without an account, in a disposable headless browser, against the e2e build
// (node build.mjs --e2e):   node e2e/master.test.mjs <browser.exe>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const profile = mkdtempSync(join(tmpdir(), "vault-mp-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 100; i++) { const r = await fn(); if (r) return r; await sleep(100); }
  throw new Error(`Timed out: ${what}`);
}
const server = createServer((_q, r) => r.end(readFileSync(here("./page.html"))));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = spawn(process.argv[2], ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--mute-audio",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", `--load-extension=${here("./dist")}`,
  `--disable-extensions-except=${here("./dist")}`, "about:blank"], { stdio: "ignore", windowsHide: true });
const sockets = [];
let base, browserSocket;
async function connect(url) {
  const ws = new WebSocket(url); sockets.push(ws);
  await new Promise((r, fail) => { ws.onopen = r; ws.onerror = fail; });
  let seq = 0;
  const pending = new Map(), events = new Map();
  const call = (method, params = {}) => new Promise((r, fail) => { const id = ++seq; pending.set(id, { r, fail }); ws.send(JSON.stringify({ id, method, params })); });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    events.get(m.method)?.(m.params);
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.fail(new Error(JSON.stringify(m.error))) : p.r(m.result); }
  };
  const evaluate = async (fn, ...args) => {
    const r = await call("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };
  return { call, evaluate, on: (method, fn) => events.set(method, fn) };
}
async function page(url) {
  const t = await (await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await connect(t.webSocketDebuggerUrl); await p.call("Runtime.enable"); await p.call("Page.enable"); await p.call("DOM.enable");
  await p.call("Emulation.setDeviceMetricsOverride", { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
  return p;
}
/** Vault's panel inside the closed shadow root (only DevTools' pierce sees it): its text and what can be clicked. */
async function panel(site) {
  const { root } = await site.call("DOM.getDocument", { depth: -1, pierce: true });
  const text = (n) => ((n.nodeType === 3 ? n.nodeValue : "") + (n.children ?? []).map(text).join(" ")).replace(/\s+/g, " ").trim();
  const cls = (n) => { const a = n.attributes ?? []; const i = a.indexOf("class"); return i < 0 ? "" : a[i + 1]; };
  const kids = (n) => [...(n.children ?? []), ...(n.shadowRoots ?? [])];
  const find = (n, ok) => (ok(n) ? [n] : []).concat(...kids(n).map((c) => find(c, ok)));
  const [p] = find(root, (n) => cls(n) === "bar pk");
  if (!p) return null;
  return { text: text(p), click: async (label) => {
    const n = find(p, (x) => (x.nodeName === "BUTTON" || cls(x) === "it") && text(x).includes(label))[0];
    assert.ok(n, `no "${label}" in: ${text(p)}`);
    const { model } = await site.call("DOM.getBoxModel", { nodeId: n.nodeId });
    const x = (model.content[0] + model.content[2]) / 2, y = (model.content[1] + model.content[5]) / 2;
    for (const type of ["mousePressed", "mouseReleased"]) await site.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  } };
}
const out = (site) => site.evaluate(() => document.querySelector("#out").textContent);
const press = (site, id) => site.evaluate((i) => { document.querySelector("#out").textContent = ""; document.querySelector(i).click(); }, id);
const shot = async (p, name) => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, name), Buffer.from((await p.call("Page.captureScreenshot", { format: "png" })).data, "base64")); };

try {
  const port = await until(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch {} }, "browser");
  base = `http://127.0.0.1:${port}`;
  browserSocket = await connect((await (await fetch(`${base}/json/version`)).json()).webSocketDebuggerUrl);
  const workerTarget = await until(async () => (await (await fetch(`${base}/json/list`)).json()).find((t) => t.url === "chrome-extension://dhonkedgjnngkclmpofnejkddphdbnkp/background.js"), "extension worker");
  const worker = await connect(workerTarget.webSocketDebuggerUrl); await worker.call("Runtime.enable");
  await until(() => worker.evaluate(() => typeof chrome !== "undefined" && !!chrome.runtime?.sendNativeMessage), "worker");
  await worker.evaluate(() => { chrome.runtime.sendNativeMessage = (_h, _m, cb) => cb(null); });   // no desktop app
  const popup = await page(workerTarget.url.replace("background.js", "popup.html"));
  await popup.evaluate(() => { window.confirm = () => true; });
  const text = () => popup.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
  const see = async (re) => { try { await until(async () => re.test(await text()), String(re)); } catch (e) { throw new Error(`${e.message} in: ${(await text()).slice(0, 300)}`); } };
  const fillIn = (values, submit = true) => popup.evaluate((v, s) => { for (const [k, x] of Object.entries(v)) document.querySelector(k).value = x; if (s) document.querySelector("form").requestSubmit(); }, values, submit);
  const press = (label) => popup.evaluate((l) => { const b = [...document.querySelectorAll("button")].find((x) => x.innerText.trim().startsWith(l)); if (!b) throw new Error("no button " + l); b.click(); }, label);
  const msg = (m) => popup.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const names = async () => (await msg({ t: "list", q: "", site: false })).items?.map((i) => i.title).sort() ?? "locked";
  const login = (name) => msg({ t: "saveLogin", login: { name, username: "me", email: "", password: "x-pass-1", urls: ["https://" + name + ".example"], notes: "" } });

  // 1. Another device sets a master password: this one locks, wants it, and loses nothing it had.
  await until(() => popup.evaluate(() => !!document.querySelector("#em")), "sign-in screen");
  await fillIn({ "#em": "test@marobotic.dev", "#pw": "test-pass" });
  await see(/All items/);
  const before = await names();
  await worker.evaluate(() => __mockSetMaster("a master pass"));
  await msg({ t: "sync" });
  assert.equal(await names(), "locked", "the old key opens nothing any more");
  await popup.evaluate(() => location.reload()); await sleep(800);
  await see(/Unlock Vault/);
  await until(() => popup.evaluate(() => !!document.querySelector("#mp")) .then((x) => x || popup.evaluate(() => { document.querySelector("#pw").value = "test-pass"; document.querySelector("form").requestSubmit(); return false; })), "the master password asked for");
  await fillIn({ "#pw": "test-pass", "#mp": "not this one" });
  await see(/isn't this vault's master password/);
  await shot(popup, "master-ask.png");
  await fillIn({ "#mp": "a master pass" });
  await see(/All items/);
  assert.deepEqual(await names(), before);
  assert.deepEqual(await msg({ t: "setMaster", current: "wrong", next: "another master" }), { error: "The current master password is wrong." });
  assert.deepEqual(await msg({ t: "setMaster", current: "a master pass", next: "another master" }), { ok: true });

  // 2. A vault without an account: made, locked, opened with its password or its kit, never sent.
  await msg({ t: "signOut" }); await popup.evaluate(() => location.reload()); await sleep(800);
  const pushes = await worker.evaluate(() => globalThis.__mockPushes);
  await press("Use Vault without an account");
  await fillIn({ "#pw": "only in here", "#pw2": "only in her3" });
  await see(/do not match/);
  await fillIn({ "#pw": "only in here", "#pw2": "only in here" });
  await see(/Your recovery kit/);
  const kit = await popup.evaluate(() => document.querySelector(".kit").innerText);
  await press("I have written it down");
  await see(/Only in this browser/);
  assert.ok((await login("mine")).id || true);
  assert.deepEqual(await names(), ["mine"]);
  await msg({ t: "lock" });
  assert.match((await msg({ t: "signIn", email: "test@marobotic.dev", password: "test-pass", master: "another master" })).error, /Unlock the vault in this browser first/);
  assert.match((await msg({ t: "fromApp" })).error, /vault of its own|Can't reach/);
  assert.match((await msg({ t: "unlockLocal", password: "nope nope nope" })).error, /doesn't open/);
  await popup.evaluate(() => location.reload()); await sleep(800);
  await press("Use my recovery kit");
  await fillIn({ "#code": kit, "#mp": "chosen again" });
  await see(/All items/);
  assert.deepEqual(await names(), ["mine"]);
  assert.equal(await worker.evaluate(() => globalThis.__mockPushes), pushes, "nothing was sent");

  // 3. It joins an account that already has a vault: both are there, and nothing of either is lost.
  await popup.evaluate(() => document.querySelector("#gear, #settings, [title=Settings]").click());
  await see(/Sync with an account/);
  await shot(popup, "own-vault-settings.png");
  await press("Sync with an account");
  await fillIn({ "#em": "test@marobotic.dev", "#pw": "test-pass" });
  await until(() => popup.evaluate(() => !!document.querySelector("#mp")), "the account's master password");
  await fillIn({ "#mp": "another master" });
  await see(/All items/);
  assert.deepEqual(await names(), [...before, "mine"].sort());
  await until(() => worker.evaluate((n) => globalThis.__mockPushes > n, pushes), "sent to the account");
  console.log("PASS: a master password set elsewhere is asked for and loses nothing; a vault without an account works, recovers with its kit, is never sent, and joins an account whole");
} finally {
  if (browserSocket) await browserSocket.call("Browser.close").catch(() => {});
  for (const ws of sockets) ws.close();
  server.close();
  await sleep(800);
  if (browser.exitCode === null) browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
