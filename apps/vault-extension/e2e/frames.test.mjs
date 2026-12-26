// The list under a field in a frame too low to hold it (Proton's username box), in a disposable headless browser, against
// the e2e build (node build.mjs --e2e):   node e2e/frames.test.mjs <browser.exe>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const profile = mkdtempSync(join(tmpdir(), "vault-fr-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 100; i++) { const r = await fn(); if (r) return r; await sleep(100); }
  throw new Error(`Timed out: ${what}`);
}
const PAGE = `<!doctype html><title>Sign up</title><style>body{font:14px sans-serif;margin:120px 60px}iframe{display:block;border:0;width:470px;height:66px;margin:4px 0 12px}button{display:block;height:50px;width:460px}</style>
<h1>Create an account</h1><label>Username</label><iframe id=name src="http://localhost:PORT/name"></iframe><button id=go>Create</button><p id=else>Something else to click</p>
<label>New password</label><iframe id=pw src="http://localhost:PORT/pw"></iframe>`;
const serve = (q, r) => { r.setHeader("content-type", "text/html"); r.end(q.url === "/name" ? "<style>body{margin:6px}input{width:440px;height:36px}</style><input name=username id=username><script>onmessage=e=>parent.postMessage(document.querySelector('input').value,'*')</script>" : q.url === "/pw" ? "<style>body{margin:6px}input{width:440px;height:36px}</style><input type=password name=pw autocomplete=new-password><script>onmessage=e=>parent.postMessage(document.querySelector('input').value,'*')</script>" : PAGE.replaceAll("PORT", frames.address().port)); };
const server = createServer(serve), frames = createServer(serve);
await new Promise((r) => frames.listen(0, "127.0.0.1", r));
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
  const msg = (m) => popup.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const url = `http://localhost:${server.address().port}/`, shop = await page(url); await sleep(900);
  const inFrame = (id) => shop.evaluate((i) => new Promise((done) => { onmessage = (e) => done(e.data); document.getElementById(i).contentWindow.postMessage(1, "*"); }), id);
  /** Vault's list on the page (in any frame), and a real click on a row. */
  async function list() {
    const { root } = await shop.call("DOM.getDocument", { depth: -1, pierce: true });
    const text = (n) => ((n.nodeType === 3 ? n.nodeValue : "") + (n.children ?? []).map(text).join(" ")).replace(/\s+/g, " ").trim(), cls = (n) => { const x = n.attributes ?? [], i = x.indexOf("class"); return i < 0 ? "" : x[i + 1]; };
    const all = (n) => [n, ...[...(n.children ?? []), ...(n.shadowRoots ?? []), ...(n.contentDocument ? [n.contentDocument] : [])].flatMap(all)];
    return all(root).filter((n) => cls(n) === "it" || cls(n) === "it sel" || cls(n) === "bar").map((n) => ({ text: text(n), id: n.nodeId, n, find: (label) => all(n).find((x) => x.nodeName === "BUTTON" && text(x) === label)?.nodeId }));
  }
  async function tap(row, label) {
    await sleep(450); let nodeId = row;
    if (typeof row === "object") { const now = await until(async () => (await list()).find((x) => x.text === row.text), "still there: " + row.text); nodeId = label ? now.find(label) : now.id; }
    const { model } = await shop.call("DOM.getBoxModel", { nodeId }); const x = (model.content[0] + model.content[2]) / 2, y = (model.content[1] + model.content[5]) / 2; for (const type of ["mousePressed", "mouseReleased"]) await shop.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }); }
  const focus = async (sel) => { await sleep(700); await shop.evaluate((s) => { document.activeElement?.blur(); const e = document.querySelector(s); e.scrollIntoView({ block: "center" }); e.focus(); }, sel); };
  const open = (n, what) => until(async () => { const l = await list(); return l.length >= n && l; }, what);

  const node = async (sel) => (await shop.call("DOM.querySelector", { nodeId: (await shop.call("DOM.getDocument", { depth: 1 })).root.nodeId, selector: sel })).nodeId;
  const rows = () => list().then((l) => l.filter((x) => !/Save this/.test(x.text)));
  const none = () => until(async () => !(await rows()).length, "no list");
  const key = async (k, code) => { for (const type of ["keyDown", "keyUp"]) await shop.call("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: code }); };
  const empty = async () => { await shop.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2, commands: ["selectAll"] }); await key("Delete", 46); };
  const click2 = async (sel) => { const { model } = await shop.call("DOM.getBoxModel", { nodeId: await node(sel) }), x = model.content[0] + 60, y = (model.content[1] + model.content[5]) / 2; for (const n of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await shop.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: n }); };

  // 1. The saved logins, whole, under the frame
  await tap(await node("#name"));
  const l1 = await until(async () => { const l = await rows(); return l.length >= 2 && l; }, "the list outside the frame"); await shot(shop, "frame-login.png");
  assert.ok(l1.some((x) => /^tester Local test/.test(x.text)), l1.map((x) => x.text).join(" | "));
  const frame = (await shop.call("DOM.getBoxModel", { nodeId: await node("#name") })).model.border, last = (await shop.call("DOM.getBoxModel", { nodeId: (await rows()).at(-1).id })).model.border;
  assert.ok(last[1] >= frame[5] && last[5] - last[1] > 30, "below the frame, not in it: " + [frame[5], last[1], last[5]]);

  // 2. A click fills the box in the frame
  await tap(l1.find((x) => /^tester/.test(x.text)));
  await until(async () => (await inFrame("name")) === "tester", "the username in the frame"); await none();

  // 3. Typing narrows it, the arrow keys and Enter pick
  await sleep(1700); await click2("#name"); await empty(); await until(async () => (await inFrame("name")) === "", "emptied");
  await shop.call("Input.insertText", { text: "maro" });
  await until(async () => { const l = await rows(); return l.length === 1 && /maro@marobotic\.dev/.test(l[0].text); }, "only what fits");
  await key("ArrowDown", 40); await until(async () => (await rows())[0]?.n.attributes.join(" ").includes("it sel"), "marked"); await key("Enter", 13);
  await until(async () => /maro@marobotic\.dev/.test(await inFrame("name")), "picked with Enter"); await none();

  // 4. Clicked away: closed, and only a double-click brings it back
  await sleep(1700); await click2("#name"); await empty(); await until(async () => (await rows()).length >= 2, "open again");
  await tap(await node("#else")); await none(); await tap(await node("#name")); await sleep(700); assert.equal((await rows()).length, 0, "a click leaves it closed");
  await click2("#name"); await until(async () => (await rows()).length >= 2, "a double-click opens it"); await key("Escape", 27); await none();

  // 5. A new password, picked outside, goes into its frame
  await tap(await node("#pw")); const l5 = await until(async () => { const l = await rows(); return l.length && l; }, "a strong password");
  assert.match(l5[0].text, /Use a strong password/); await shot(shop, "frame-password.png"); await tap(l5[0]);
  await until(async () => (await inFrame("pw")).length === 20, "the password in its frame");
  console.log("PASS: a frame too low for a list has it shown below, whole; click, typing, arrow keys, Escape, clicking away and new passwords work through it");
} finally {
  if (browserSocket) await browserSocket.call("Browser.close").catch(() => {});
  for (const ws of sockets) ws.close();
  server.close(); frames.close();
  await sleep(800);
  if (browser.exitCode === null) browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
