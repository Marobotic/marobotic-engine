// Passkey sign-ins in a disposable headless browser, against the e2e build (node build.mjs --e2e):
//   node e2e/passkeys.test.mjs <browser.exe>
// Vault's panel answers when it has no passkey for the site (never straight to the browser's QR code), a page
// waiting quietly for a passkey gets no panel, a passkey made in Vault then signs in, and one made on a
// subdomain signs in on the main address.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const profile = mkdtempSync(join(tmpdir(), "vault-pk-"));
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
  await until(() => popup.evaluate(() => !!document.querySelector("#em")), "sign-in screen");
  await popup.evaluate(() => { document.querySelector("#em").value = "test@marobotic.dev"; document.querySelector("#pw").value = "test-pass"; document.querySelector("form").requestSubmit(); });
  await until(() => popup.evaluate(() => !!document.querySelector("#q")), "sign in");
  const site = await page(`http://localhost:${server.address().port}/`);
  await sleep(500);

  // 1. A page waiting quietly (autofill passkeys) with none in Vault: no panel.
  await site.evaluate(() => {
    window.quietWait = new AbortController();
    void navigator.credentials.get({ mediation: "conditional", signal: window.quietWait.signal, publicKey: { challenge: new Uint8Array(32) } }).catch(() => {});
  });
  await sleep(700);
  assert.equal(await panel(site), null, "no panel for a quiet wait");
  await site.evaluate(() => window.quietWait.abort());
  await sleep(200);

  // 2. No passkey for this site: Vault says so, and Cancel ends it the way sites expect.
  await press(site, "#auth");
  const none = await until(() => panel(site), "panel with no passkeys");
  await shot(site, "passkey-none.png");
  assert.match(none.text, /No passkey in Vault for this site .*localhost/, none.text);
  assert.match(none.text, /Use another device or key/, none.text);
  await none.click("Cancel");
  assert.match(await until(() => out(site), "cancelled"), /^get error NotAllowedError/);
  assert.equal(await panel(site), null, "panel gone");

  // 3. A passkey saved in Vault then signs in, and the site can verify it.
  await press(site, "#reg");
  await (await until(() => panel(site), "save panel")).click("Save passkey");
  assert.match(await until(() => out(site), "created"), /^created /);
  await press(site, "#auth");
  const one = await until(() => panel(site), "panel with the passkey");
  await shot(site, "passkey-one.png");
  assert.match(one.text, /^Sign in with a passkey localhost tester/, one.text);
  await one.click("tester");
  assert.match(await until(() => out(site), "signed in"), /^signed in .*challengeOk=true .*verified=true$/);

  // 3b. A site that asks the passkey for a key (PRF) gets the same one when it is made and at every sign-in; another salt, another key.
  await site.evaluate(() => {
    const hex = (b) => b ? [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("") : "none", ask = (t) => ({ prf: { eval: { first: new TextEncoder().encode(t) } } }), got = (c) => hex(c.getClientExtensionResults().prf?.results?.first);
    window.prfNew = () => navigator.credentials.create({ publicKey: { challenge: new Uint8Array(32), rp: { name: "x" }, user: { id: new Uint8Array(3), name: "prf-user", displayName: "" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], extensions: ask("one") } }).then((c) => { document.querySelector("#out").textContent = "key " + got(c); });
    window.prfGet = (t) => navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), userVerification: "required", extensions: ask(t) } }).then((c) => { document.querySelector("#out").textContent = "key " + got(c); });
  });
  const keyFrom = async (fn, label) => { await site.evaluate(`() => { document.querySelector("#out").textContent = ""; void ${fn}; }`); await (await until(() => panel(site), "panel for a key")).click(label); return until(() => out(site), "a key"); };
  const k1 = await keyFrom('prfNew()', "Save passkey");
  assert.match(k1, /^key [0-9a-f]{64}$/);
  assert.equal(await keyFrom('prfGet("one")', "prf-user"), k1);
  assert.notEqual(await keyFrom('prfGet("two")', "prf-user"), k1);

  // 4. Made on webtest.example.com, used on example.com.
  const at = async (url) => {   // page.html as if served from this address
    const p = await page("about:blank");
    p.on("Fetch.requestPaused", (e) => void p.call("Fetch.fulfillRequest", { requestId: e.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body: readFileSync(here("./page.html")).toString("base64") }));
    await p.call("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });
    await p.call("Page.navigate", { url });
    await until(() => p.evaluate(() => !!document.querySelector("#auth")), url);
    await sleep(500);
    return p;
  };
  const old = await at("https://webtest.example.com/");
  await press(old, "#reg");
  await (await until(() => panel(old), "save panel on the subdomain")).click("Save passkey");
  const made = (await until(() => out(old), "created on the subdomain")).split(" ")[1];
  const main = await at("https://example.com/");
  await press(main, "#auth");
  const both = await until(() => panel(main), "panel on the main address");
  await shot(main, "passkey-domain.png");
  assert.match(both.text, /^Sign in with a passkey example\.com tester Passkey · webtest\.example\.com/, both.text);
  await both.click("tester");
  const done = await until(() => out(main), "signed in on the main address");
  assert.ok(done.startsWith(`signed in ${made} `) && done.includes("challengeOk=true origin=https://example.com "), done);
  console.log("PASS: no passkey -> Vault's own panel (Cancel = NotAllowedError), quiet waits get no panel, a saved passkey signs in, also from a subdomain on the main address");
} finally {
  if (browserSocket) await browserSocket.call("Browser.close").catch(() => {});
  for (const ws of sockets) ws.close();
  server.close();
  await sleep(800);
  if (browser.exitCode === null) browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
