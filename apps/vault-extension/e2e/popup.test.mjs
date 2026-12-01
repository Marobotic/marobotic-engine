// Build with --e2e, then run on the test laptop: node e2e/popup.test.mjs <browser.exe>.
// A throwaway headless browser, real extension pages/messages, and the in-memory account only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const profile = mkdtempSync(join(tmpdir(), "vault-popup-"));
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
const errors = [];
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
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Page.javascriptDialogOpening") { void call("Page.handleJavaScriptDialog", { accept: true }); dialogs++; }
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
let dialogs = 0;
async function page(url) {
  const t = await (await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await connect(t.webSocketDebuggerUrl); await p.call("Runtime.enable"); await p.call("Page.enable");
  return p;
}
try {
  const port = await until(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch {} }, "browser");
  base = `http://127.0.0.1:${port}`;
  browserSocket = await connect((await (await fetch(`${base}/json/version`)).json()).webSocketDebuggerUrl);
  const site = await page(`http://localhost:${server.address().port}/`);
  const workerTarget = await until(async () => (await (await fetch(`${base}/json/list`)).json()).find((t) => t.url === "chrome-extension://dhonkedgjnngkclmpofnejkddphdbnkp/background.js"), "extension worker");
  const worker = await connect(workerTarget.webSocketDebuggerUrl); await worker.call("Runtime.enable");
  await until(() => worker.evaluate(() => typeof chrome !== "undefined" && !!chrome.runtime?.sendNativeMessage), "worker initialization");
  await worker.evaluate(() => { chrome.runtime.sendNativeMessage = (_host, _m, cb) => cb(globalThis.__testApp ?? null); });
  const root = workerTarget.url.replace("background.js", "popup.html");
  const popup = await page(root);
  await popup.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 580, deviceScaleFactor: 1, mobile: false });
  await until(() => popup.evaluate(() => !!document.querySelector("#em")), "sign-in screen");
  await popup.evaluate(() => { document.querySelector("#em").value = "test@marobotic.dev"; document.querySelector("#pw").value = "test-pass"; document.querySelector("form").requestSubmit(); });
  await until(() => popup.evaluate(() => !!document.querySelector("#q")), "sign in");
  await popup.evaluate(() => document.querySelector('[data-tab="all"]').click());
  await until(() => popup.evaluate(() => document.querySelectorAll(".row").length >= 4), "all items");
  await popup.evaluate(() => [...document.querySelectorAll(".row")].find((r) => r.textContent.includes("Local test") && !r.textContent.includes("(2)")).click());
  await until(() => popup.evaluate(() => !!document.querySelector("#pass")), "direct editor");
  assert.equal(await popup.evaluate(() => document.querySelector("#save").disabled), true);
  await browserSocket.call("Browser.grantPermissions", { origin: root.replace("/popup.html", ""), permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
  await popup.evaluate(() => document.querySelector('[data-copy-input="user"]').click());
  assert.equal(await popup.evaluate(() => navigator.clipboard.readText()), "tester");
  assert.deepEqual(await popup.evaluate(() => [document.body.offsetWidth, document.body.offsetHeight]), [390, 580]);
  await popup.evaluate(() => { const n = document.querySelector("#notes"); n.value = "Unsaved through code refresh"; n.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("[data-left]").dataset.left = "1"; });
  await sleep(1400);
  assert.equal(await popup.evaluate(() => document.querySelector("#notes").value), "Unsaved through code refresh");
  assert.equal(await popup.evaluate(() => document.querySelector("#save").disabled), false);
  await popup.evaluate(() => document.querySelector("#eye").click());
  assert.equal(await popup.evaluate(() => document.querySelector("#pass").type), "text");
  await popup.evaluate(() => document.querySelector("#gen").click());
  await until(() => popup.evaluate(() => document.querySelector("#pass").value.length === 20), "generator");
  await popup.evaluate(() => document.querySelector("#pin").click());
  assert.equal(await popup.evaluate(() => document.querySelector("#notes").value), "Unsaved through code refresh");
  await popup.evaluate(() => document.querySelector("#save").click());
  await until(() => popup.evaluate(() => document.querySelector("#save")?.disabled), "save login");
  await popup.evaluate(async () => { const tabs = await chrome.tabs.query({}); const t = tabs.find((t) => t.url?.startsWith("http://localhost:")); await chrome.tabs.update(t.id, { active: true }); });
  await popup.evaluate(() => document.querySelector("[data-open-tab]").click());
  const tabTarget = await until(async () => (await (await fetch(`${base}/json/list`)).json()).find((t) => t.url.includes("tab=1")), "Open in a tab");
  const manager = await connect(tabTarget.webSocketDebuggerUrl); await manager.call("Page.enable"); await manager.call("Runtime.enable");
  await manager.call("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await until(() => manager.evaluate(() => !!document.querySelector("#pass")), "manager detail");
  assert.equal(await manager.evaluate(() => getComputedStyle(document.querySelector(".list-pane")).display), "flex");
  assert.equal(await manager.evaluate(() => document.querySelector("#notes").value), "Unsaved through code refresh");
  await manager.evaluate(() => document.querySelector("#fill").click());
  await until(() => site.evaluate(() => document.querySelector("#user").value === "tester"), "fill original page from manager");
  assert.equal(await site.evaluate(() => document.querySelector("#out").textContent), "");
  assert.equal(await manager.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await manager.evaluate(() => document.fonts.ready);
  await manager.evaluate(() => { document.getElementById("toast").hidden = true; });
  writeFileSync(here("./popup-wide.png"), Buffer.from((await manager.call("Page.captureScreenshot", { format: "png" })).data, "base64"));
  await manager.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: false });
  assert.equal(await manager.evaluate(() => getComputedStyle(document.querySelector(".list-pane")).display), "none");
  assert.equal(await manager.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  writeFileSync(here("./popup-narrow.png"), Buffer.from((await manager.call("Page.captureScreenshot", { format: "png" })).data, "base64"));
  await manager.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await until(() => manager.evaluate(() => !!document.querySelector("#q") && !document.querySelector("#pass")), "Escape back");
  await manager.evaluate(() => document.querySelector("#settings").click());
  await until(() => manager.evaluate(() => !!document.querySelector("#out")), "settings");
  assert.equal(await manager.evaluate(() => !!document.querySelector('[data-key="autoSubmit"]')), false);
  await manager.evaluate(() => document.querySelector("#back").click());
  await until(() => manager.evaluate(() => !!document.querySelector("[data-more]")), "2FA row");
  await manager.evaluate(() => document.querySelector("[data-more]").click());
  await until(() => manager.evaluate(() => !!document.querySelector("#account")), "direct 2FA editor");
  assert.equal(await manager.evaluate(() => document.querySelector("#save").disabled), true);
  await manager.evaluate(() => { const n = document.querySelector("#name"); n.value = "Discord"; n.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#save").click(); });
  await until(() => manager.evaluate(() => document.querySelector("#save")?.disabled), "save 2FA");
  const before = dialogs;
  await manager.evaluate(() => document.querySelector("#del").click());
  await until(() => manager.evaluate(() => !document.querySelector("#account")), "delete 2FA");
  assert.equal(dialogs - before, 1);
  // Keep the app unlocked across explicit Lock and Sign out, as on Windows with Stay logged in.
  const open = await popup.evaluate(async () => (await chrome.storage.session.get("open")).open);
  await worker.evaluate((o) => { globalThis.__testApp = { app: true, unlocked: true, email: "test@marobotic.dev", key: o.key, session: o.session }; }, open);
  const state = await popup.evaluate(() => chrome.runtime.sendMessage({ t: "state" }));
  assert.deepEqual(Object.keys(state.app).sort(), ["email", "unlocked"]);
  assert.equal("autoSubmit" in state.settings, false);
  await popup.evaluate(() => chrome.runtime.sendMessage({ t: "lock" }));
  assert.equal(await popup.evaluate(async () => (await chrome.runtime.sendMessage({ t: "state" })).state), "locked");
  const guard = await popup.evaluate(async () => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url?.startsWith("http://localhost:"));
    return (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: async () => ({
      match: await chrome.runtime.sendMessage({ t: "match" }), fromApp: await chrome.runtime.sendMessage({ t: "fromApp" }),
    }) }))[0].result;
  });
  assert.equal(guard.match.locked, true); assert.equal(guard.fromApp.error, "not allowed");
  await popup.call("Page.addScriptToEvaluateOnNewDocument", { source: "globalThis.__fromAppCalls=0; const original=chrome.runtime.sendMessage.bind(chrome.runtime); chrome.runtime.sendMessage=(m,...a)=>{if(m.t==='fromApp')globalThis.__fromAppCalls++;return original(m,...a);};" });
  await popup.call("Page.reload");
  await until(() => popup.evaluate(() => !!document.querySelector("#q")), "automatic app reopen");
  assert.equal(await popup.evaluate(() => globalThis.__fromAppCalls), 1);
  assert.equal(await popup.evaluate(async () => (await chrome.storage.session.get("handLocked")).handLocked ?? false), false);
  await popup.evaluate(() => document.querySelector("#lock").click());
  await until(() => popup.evaluate(() => !!document.querySelector("#fromApp")), "app unlock button");
  assert.equal(await popup.evaluate(() => globalThis.__fromAppCalls), 1);
  await popup.evaluate(() => document.querySelector("#fromApp").click());
  await until(() => popup.evaluate(() => !!document.querySelector("#q")), "explicit app reopen");
  await popup.evaluate(() => chrome.runtime.sendMessage({ t: "lock" }));
  await worker.evaluate(() => { globalThis.__mockFetch = "offline"; });
  assert.equal((await popup.evaluate(() => chrome.runtime.sendMessage({ t: "fromApp" }))).ok, true);
  assert.equal((await popup.evaluate(() => chrome.runtime.sendMessage({ t: "state" }))).synced, "offline");
  await popup.evaluate(() => chrome.runtime.sendMessage({ t: "signOut" }));
  await worker.evaluate(() => { globalThis.__mockFetch = "offline"; });
  await popup.call("Page.reload");
  await until(() => popup.evaluate(() => document.querySelector(".err")?.textContent.includes("download")), "visible download failure");
  writeFileSync(here("./popup-bridge-error.png"), Buffer.from((await popup.call("Page.captureScreenshot", { format: "png" })).data, "base64"));
  assert.equal(await popup.evaluate(() => globalThis.__fromAppCalls), 1);
  for (const [fault, reason] of [["expired", "expired"], ["empty", "no vault"]]) {
    await worker.evaluate((f) => { globalThis.__mockFetch = f; }, fault);
    const r = await popup.evaluate(() => chrome.runtime.sendMessage({ t: "fromApp" })); assert.ok(r.error.includes(reason));
  }
  await worker.evaluate(() => { delete globalThis.__mockFetch; globalThis.__testApp.key = btoa("x".repeat(32)).replace(/=+$/, ""); });
  const mismatch = await popup.evaluate(() => chrome.runtime.sendMessage({ t: "fromApp" }));
  assert.ok(mismatch.error.includes("key doesn't open"));
  await worker.evaluate((o) => { globalThis.__testApp.key = o.key; }, open);
  assert.equal((await popup.evaluate(() => chrome.runtime.sendMessage({ t: "fromApp" }))).ok, true);
  await popup.evaluate(() => chrome.runtime.sendMessage({ t: "signOut" }));
  await popup.call("Page.reload");
  await until(() => popup.evaluate(() => !!document.querySelector("#q")), "app reopen without a local copy");
  assert.equal(await popup.evaluate(() => globalThis.__fromAppCalls), 1);
  assert.deepEqual(errors, []);
  console.log("PASS: editor/copy/generator/pin/save, code refresh, responsive manager, fill-only original page, settings/back, 2FA edit/delete, page lock guard, app reopen, visible bridge failures");
} catch (e) {
  console.error(e);
  console.error("Browser exceptions:", errors);
  if (base) {
    for (const t of await (await fetch(`${base}/json/list`)).json()) {
      console.error("Target:", t.type, t.url);
      if (t.url.includes("popup.html")) {
        const p = await connect(t.webSocketDebuggerUrl);
        console.error("Popup:", await p.evaluate(() => document.body.innerText));
      }
    }
  }
  throw e;
} finally {
  if (browserSocket) await browserSocket.call("Browser.close").catch(() => {});
  for (const ws of sockets) ws.close();
  server.close();
  await sleep(800);
  if (browser.exitCode === null) browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
