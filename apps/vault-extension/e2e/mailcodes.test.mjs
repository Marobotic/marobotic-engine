// Build with --e2e, then: node e2e/mailcodes.test.mjs <browser.exe>. Headless.
// Codes and links from new mail (Letterbox, faked in the worker): a code field lists this site's emailed
// code first (another site's code marked so) and picking it fills the field and tells Letterbox it's used;
// a "check your email" page shows the link bar, and Open link opens the mail's link in a new tab.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const profile = mkdtempSync(join(tmpdir(), "vault-mail-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 150; i++) { const r = await fn(); if (r) return r; await sleep(100); }
  throw new Error(`Timed out: ${what}`);
}
const CHECK = `<!doctype html><title>Check</title><h1>Check your email</h1><p>We sent a verification link to t***@marobotic.dev.</p>`;
const server = createServer((q, r) => r.end(q.url === "/check" ? CHECK : readFileSync(here("./page.html"))));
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
  await p.call("Emulation.setDeviceMetricsOverride", { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
  return p;
}
/** Everything with this class inside the closed shadow root (only DevTools' pierce sees it), with its text. */
async function shadowNodes(site, cls) {
  const { root } = await site.call("DOM.getDocument", { depth: -1, pierce: true });
  const out = [];
  const text = (n) => (n.nodeType === 3 ? n.nodeValue : "") + (n.children ?? []).map(text).join(" ");
  const walk = (n) => {
    const a = n.attributes ?? [];
    for (let i = 0; i < a.length; i += 2) if (a[i] === "class" && a[i + 1] === cls) out.push({ id: n.nodeId, text: text(n).replace(/\s+/g, " ").trim() });
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) walk(c);
  };
  walk(root);
  return out;
}
async function clickNode(site, nodeId) {
  const { model } = await site.call("DOM.getBoxModel", { nodeId });
  const x = (model.content[0] + model.content[2]) / 2, y = (model.content[1] + model.content[5]) / 2;
  await site.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await site.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

const { writeFileSync } = await import("node:fs");
const shot = async (p, name) => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, name), Buffer.from((await p.call("Page.captureScreenshot", { format: "png" })).data, "base64")); };
try {
  const port = await until(() => { try { return readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch {} }, "browser");
  base = `http://127.0.0.1:${port}`;
  browserSocket = await connect((await (await fetch(`${base}/json/version`)).json()).webSocketDebuggerUrl);
  const workerTarget = await until(async () => (await (await fetch(`${base}/json/list`)).json()).find((t) => t.url === "chrome-extension://dhonkedgjnngkclmpofnejkddphdbnkp/background.js"), "extension worker");
  const worker = await connect(workerTarget.webSocketDebuggerUrl); await worker.call("Runtime.enable");
  await until(() => worker.evaluate(() => typeof chrome !== "undefined" && !!chrome.runtime?.sendNativeMessage), "worker");
  // No desktop app; Letterbox answers from here: one code and one link from this site, one code from another.
  await worker.evaluate((now) => {
    chrome.runtime.sendNativeMessage = (_h, _m, cb) => cb(null);
    globalThis.__lb = { asked: [], used: [] };
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith("https://marobotic.dev/letterbox/api/codes/used")) { __lb.used.push(JSON.parse(init.body).key); return new Response('{"ok":true}'); }
      if (String(url).startsWith("https://marobotic.dev/letterbox/api/codes")) {
        __lb.asked.push(init.headers?.authorization ?? "");
        const codes = [
          { key: "b1:1", from: "Local", fromAddress: "no-reply@localhost", domain: "localhost", subject: "Your code", time: now - 60_000, code: "482913" },
          { key: "b1:2", from: "Other", fromAddress: "x@other-shop.com", domain: "other-shop.com", subject: "Your code", time: now - 30_000, code: "777111" },
          { key: "b1:3", from: "Local", fromAddress: "no-reply@localhost", domain: "localhost", subject: "Confirm your email", time: now - 10_000, link: "https://localhost/verify?token=abc", linkText: "Confirm email" },
        ].filter((c) => !__lb.used.includes(c.key));
        return new Response(JSON.stringify({ codes }));
      }
      return real(url, init);
    };
  }, Date.now());
  const popup = await page(workerTarget.url.replace("background.js", "popup.html"));
  await until(() => popup.evaluate(() => !!document.querySelector("#em")), "sign-in screen");
  await popup.evaluate(() => { document.querySelector("#em").value = "test@marobotic.dev"; document.querySelector("#pw").value = "test-pass"; document.querySelector("form").requestSubmit(); });
  await until(() => popup.evaluate(() => !!document.querySelector("#q")), "sign in");

  // 0. A page can't pick for itself: focus and made-up ArrowDown/Enter from the page's own script fill nothing.
  const evil = await page(`http://localhost:${server.address().port}/`);
  await sleep(1000);
  await evil.evaluate(() => document.querySelector("#otp").focus());
  await until(async () => (await shadowNodes(evil, "it")).length >= 3, "list on the page that tries");
  await evil.evaluate(async () => {
    const f = document.querySelector("#otp");
    for (const k of ["ArrowDown", "ArrowDown", "ArrowDown", "Enter"]) {
      f.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, composed: true }));
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  await sleep(1500);
  assert.equal(await evil.evaluate(() => document.querySelector("#otp").value), "", "made-up keys must not fill");
  assert.deepEqual(await worker.evaluate(() => __lb.used), [], "nothing used");
  assert.deepEqual(await worker.evaluate(async () => (await chrome.storage.local.get("mailPairs")).mailPairs ?? {}), {}, "nothing learned");
  await evil.call("Page.close").catch(() => {});

  // 1. The code field: this site's emailed code first, then its 2FA code, then another site's code, marked.
  const site = await page(`http://localhost:${server.address().port}/`);
  await sleep(1000);
  await site.evaluate(() => document.querySelector("#otp").focus());
  const rows = await until(async () => { const r = await shadowNodes(site, "it"); return r.length >= 3 && r; }, "code list with the emailed codes");
  await shot(site, "mail-code-list.png");
  assert.match(rows[0].text, /localhost From your email .* 482 913 EMAIL/, rows[0].text);
  assert.match(rows[1].text, /^tester Local test/, rows[1].text);
  assert.match(rows[2].text, /other-shop\.com Email for another site .* 777 111 EMAIL/, rows[2].text);
  assert.equal(await worker.evaluate(() => __lb.asked[0]), "Bearer session-test@marobotic.dev");
  await clickNode(site, rows[0].id);
  await until(() => site.evaluate(() => document.querySelector("#otp").value === "482913"), "the emailed code filled");
  await until(() => worker.evaluate(() => __lb.used.includes("b1:1")), "Letterbox told it's used");

  // 2. "Check your email": the link bar; Open link opens the mail's link next to this tab.
  const check = await page(`http://localhost:${server.address().port}/check`);
  const bar = await until(async () => (await shadowNodes(check, "bar"))[0], "link bar");
  await sleep(300);
  await shot(check, "mail-link-bar.png");
  assert.match(bar.text, /Verification link from your email localhost/, bar.text);
  const before = (await (await fetch(`${base}/json/list`)).json()).length;
  const buttons = await check.call("DOM.querySelectorAll", { nodeId: bar.id, selector: "button" });
  const labels = [];
  for (const id of buttons.nodeIds) labels.push((await check.call("DOM.getOuterHTML", { nodeId: id })).outerHTML);
  assert.ok(labels.some((h) => />Confirm email</.test(h)), labels.join(" "));
  await clickNode(check, buttons.nodeIds[labels.findIndex((h) => />Confirm email</.test(h))]);
  const opened = await until(async () => (await (await fetch(`${base}/json/list`)).json()).find((t) => t.url.startsWith("https://localhost/verify")), "the link opened in a tab");
  assert.ok(opened);
  assert.ok((await (await fetch(`${base}/json/list`)).json()).length > before);
  await until(() => worker.evaluate(() => __lb.used.includes("b1:3")), "link marked used");
  await until(async () => (await shadowNodes(check, "bar")).length === 0, "bar gone");
  console.log("PASS: emailed codes listed (own site first, others marked), picked one fills and is marked used; link bar opens the link in a new tab");
} finally {
  if (browserSocket) await browserSocket.call("Browser.close").catch(() => {});
  for (const ws of sockets) ws.close();
  server.close();
  await sleep(800);
  if (browser.exitCode === null) browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
