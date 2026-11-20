// Build with --e2e, then run on the test laptop: node e2e/suggest.test.mjs <browser.exe>.
// The suggestion list under a page's fields, with real mouse and keyboard input: a click elsewhere hides
// it, a single click on that field keeps it hidden, a double-click brings it back, and picking a login
// (click or Enter) only fills the fields - the form is never submitted.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const profile = mkdtempSync(join(tmpdir(), "vault-suggest-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 100; i++) { const r = await fn(); if (r) return r; await sleep(100); }
  throw new Error(`Timed out: ${what}`);
}
const server = createServer((_, r) => r.end(readFileSync(here("./page.html"))));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = spawn(process.argv[2], ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", `--load-extension=${here("./dist")}`,
  `--disable-extensions-except=${here("./dist")}`, "about:blank"], { stdio: "ignore", windowsHide: true });
const sockets = [];
let base, browserSocket;
async function connect(url) {
  const ws = new WebSocket(url); sockets.push(ws);
  await new Promise((r, fail) => { ws.onopen = r; ws.onerror = fail; });
  let seq = 0;
  const pending = new Map();
  const call = (method, params = {}) => new Promise((r, fail) => {
    const id = ++seq; pending.set(id, { r, fail }); ws.send(JSON.stringify({ id, method, params }));
  });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.fail(new Error(JSON.stringify(m.error))) : p.r(m.result); }
  };
  const evaluate = async (fn, ...args) => {
    const r = await call("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };
  return { call, evaluate };
}
async function page(url) {
  const t = await (await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await connect(t.webSocketDebuggerUrl); await p.call("Runtime.enable"); await p.call("Page.enable"); await p.call("DOM.enable");
  return p;
}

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
  await site.call("Emulation.setDeviceMetricsOverride", { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
  await sleep(800);
  // The list lives in a closed shadow root: only DevTools (pierce) sees it.
  const items = async () => {
    const { root } = await site.call("DOM.getDocument", { depth: -1, pierce: true });
    const out = [];
    const walk = (n) => {
      const a = n.attributes ?? [];
      for (let i = 0; i < a.length; i += 2) if (a[i] === "class" && a[i + 1] === "it") out.push(n.nodeId);
      for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) walk(c);
    };
    walk(root);
    return out;
  };
  const centre = async (sel) => site.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, sel);
  const click = async ({ x, y }, clickCount = 1) => {
    for (let n = 1; n <= clickCount; n++) {
      await site.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: n });
      await site.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: n });
    }
  };
  const key = async (k, code = k, keyCode = 0) => {
    await site.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: keyCode });
    await site.call("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: keyCode });
  };
  const user = await centre("#user");

  // 1. Clicking the username field shows the list.
  await click(user);
  await until(async () => (await items()).length > 0, "list under the username field");
  // 2. A click elsewhere on the page hides it.
  await click({ x: 700, y: 600 });
  await until(async () => (await items()).length === 0, "list hidden after clicking away");
  // 3. One click back in the field keeps it hidden.
  await click(user);
  await sleep(700);
  assert.equal((await items()).length, 0, "a single click must not bring the list back");
  // 4. A double-click brings it back.
  await click(user, 2);
  await until(async () => (await items()).length > 0, "list back after a double-click");
  // 5. Picking a login with the mouse fills, and doesn't press Sign in.
  const [first] = await items();
  const { model } = await site.call("DOM.getBoxModel", { nodeId: first });
  await click({ x: (model.content[0] + model.content[2]) / 2, y: (model.content[1] + model.content[5]) / 2 });
  await until(() => site.evaluate(() => document.querySelector("#user").value === "tester" && !!document.querySelector("#pass").value), "fill by click");
  await sleep(1500);
  assert.equal(await site.evaluate(() => document.querySelector("#out").textContent), "", "a click on a suggestion must not submit");

  // 6. Arrow down + Enter on a fresh page: fills, doesn't submit.
  await site.call("Page.reload");
  await sleep(1200);
  await click(await centre("#user"));
  await until(async () => (await items()).length > 0, "list after reload");
  await key("ArrowDown", "ArrowDown", 40);
  await key("Enter", "Enter", 13);
  await until(() => site.evaluate(() => document.querySelector("#user").value === "tester" && !!document.querySelector("#pass").value), "fill by Enter");
  await sleep(1500);
  assert.equal(await site.evaluate(() => document.querySelector("#out").textContent), "", "Enter on a suggestion must not submit");

  // 7. The person's own Sign in still works after a fill.
  await click(await centre("#go"));
  await until(() => site.evaluate(() => document.querySelector("#out").textContent === "submitted tester"), "own submit");
  console.log("PASS: click-away hides, single click stays hidden, double-click reopens, click and Enter fill without submitting, own Sign in works");
} finally {
  if (browserSocket) await browserSocket.call("Browser.close").catch(() => {});
  for (const ws of sockets) ws.close();
  server.close();
  await sleep(800);
  if (browser.exitCode === null) browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
