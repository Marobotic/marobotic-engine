// vault-shot.mjs — render every Vault screen headlessly and save PNGs. No deps: it serves the built
// dist/ over http, launches a headless Edge/Chrome, and drives it over CDP (WebSocket).
//
//   node vault-shot.mjs <distDir> <outDir> [shotName]
//
// If a shotName is given, only that shot is captured (for quick iteration). Screens are the desktop
// app's own ?dev browser-only preview (a throwaway sample vault), plus the sign-in pages (no ?dev).
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

const distDir = resolve(process.argv[2] ?? "apps/vault/dist");
const outDir = resolve(process.argv[3] ?? ".shots");
const only = process.argv[4] ?? null;

const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

function serve(dir, port) {
  return new Promise((ok) => {
    const s = createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (p.endsWith("/")) p += "index.html";
      const file = join(dir, p);
      if (!file.startsWith(dir) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
      readFile(file).then((data) => { res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" }); res.end(data); }).catch(() => { res.writeHead(500); res.end(); });
    });
    s.listen(port, "127.0.0.1", () => ok(s));
  });
}

const BROWSERS = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
].filter(existsSync);

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.waiters = new Map();
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
      } else if (m.method) {
        const list = this.waiters.get(m.method);
        if (list) { list.forEach((w) => w(m.params)); this.waiters.delete(m.method); }
      }
    });
  }
  send(method, params = {}) { return new Promise((res, rej) => { const id = ++this.id; this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  once(method, ms = 15000) { return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`timeout waiting ${method}`)), ms); const list = this.waiters.get(method) ?? []; list.push((p) => { clearTimeout(t); res(p); }); this.waiters.set(method, list); }); }
}

async function connect(url, dbgPort) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  const c = new CDP(ws);
  await c.send("Page.enable");
  await c.send("Runtime.enable");
  await c.send("Emulation.setDeviceMetricsOverride", { width: 860, height: 780, deviceScaleFactor: 1, mobile: false });
  return c;
}

async function evalJS(c, expr) {
  const r = await c.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "eval failed");
  return r.result?.value;
}

async function waitFor(c, selector, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    if (await evalJS(c, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)) return;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${selector}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function navigate(c, url) {
  const loaded = c.once("Page.loadEventFired", 20000);
  await c.send("Page.navigate", { url });
  await loaded;
  await new Promise((r) => setTimeout(r, 450));   // a beat for async init(), the tick and TOTP codes to paint
}

async function shot(c, file) {
  const r = await c.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  writeFileSync(join(outDir, file), Buffer.from(r.data, "base64"));
  console.log("  ✓ " + file);
}

const click = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error("no " + ${JSON.stringify(sel)}); e.click(); return true; })()`;
const clickText = (sel, text) => `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.trim() === ${JSON.stringify(text)}); if (!e) throw new Error("no " + ${JSON.stringify(text)}); e.click(); return true; })()`;
const clickContains = (sel, text) => `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.includes(${JSON.stringify(text)})); if (!e) throw new Error("no contains " + ${JSON.stringify(text)}); e.click(); return true; })()`;

const screens = (base) => [
  { file: "01-unlock-signin.png", url: base, wait: ".signin" },
  { file: "02-unlock-create.png", url: base, wait: ".signin", prepare: (c) => evalJS(c, clickText("[data-mode]", "Create account")) },
  { file: "03-unlock-forgot.png", url: base, wait: ".signin", prepare: (c) => evalJS(c, click("#toForgot")) },
  { file: "04-home-totp.png", url: base + "?dev", wait: ".code-row" },
  { file: "05-home-passwords.png", url: base + "?dev", wait: ".item.login", prepare: (c) => evalJS(c, clickText("#filter button", "Passwords")) },
  { file: "06-login-edit.png", url: base + "?dev", wait: ".backdrop .m-modal", prepare: async (c) => { await evalJS(c, clickText("#filter button", "Passwords")); await waitFor(c, ".item.login"); await evalJS(c, click(".item.login [data-edit]")); } },
  { file: "07-login-new.png", url: base + "?dev", wait: ".backdrop .m-modal", prepare: async (c) => { await evalJS(c, clickText("#filter button", "Passwords")); await waitFor(c, ".item.login"); await evalJS(c, click("#import")); await waitFor(c, "#newLogin"); await evalJS(c, click("#newLogin")); } },
  { file: "08-code-edit.png", url: base + "?dev", wait: ".backdrop .m-modal", prepare: async (c) => { await waitFor(c, ".code-row"); await evalJS(c, click(".code-row [data-menu]")); await waitFor(c, ".m-menu .r"); await evalJS(c, clickContains(".m-menu .r", "Edit")); } },
  { file: "09-add2fa.png", url: base + "?dev", wait: ".backdrop .m-modal", prepare: async (c) => { await waitFor(c, ".code-row"); await evalJS(c, click("#import")); } },
  { file: "10-import.png", url: base + "?dev", wait: ".backdrop .m-modal", prepare: async (c) => { await evalJS(c, clickText("#filter button", "Passwords")); await waitFor(c, ".item.login"); await evalJS(c, click("#import")); } },
  { file: "11-settings.png", url: base + "?dev", wait: ".settings-page", prepare: async (c) => { await waitFor(c, ".code-row"); await evalJS(c, click("#settings")); } },
];

let server, browser;

try {
  await mkdir(outDir, { recursive: true });
  server = await serve(distDir, 0);
  const port = server.address().port;
  const dbgPort = 9300 + Math.floor(Math.random() * 500);
  const browserPath = BROWSERS[0];
  if (!browserPath) throw new Error("no Edge/Chrome found");
  browser = spawn(browserPath, [
    "--headless=new", `--remote-debugging-port=${dbgPort}`,
    `--user-data-dir=${join(outDir, "profile")}`, "--no-first-run", "--no-default-browser-check",
    "--disable-gpu", "--hide-scrollbars", "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "about:blank",
  ], { stdio: "ignore" });

  let up = false;
  for (let i = 0; i < 120; i++) { try { await fetch(`http://127.0.0.1:${dbgPort}/json/version`).then((x) => x.json()); up = true; break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  if (!up) throw new Error("browser debugger didn't come up");

  const list = only ? screens(`http://127.0.0.1:${port}/index.html`).filter((s) => s.file === only) : screens(`http://127.0.0.1:${port}/index.html`);
  for (const s of list) {
    console.log("· " + s.file);
    const tab = await fetch(`http://127.0.0.1:${dbgPort}/json/new?${encodeURIComponent(s.url)}`, { method: "PUT" }).then((x) => x.json());
    const c = await connect(tab.webSocketDebuggerUrl, dbgPort);
    try {
      await navigate(c, s.url);
      if (s.prepare) await s.prepare(c);
      if (s.wait) await waitFor(c, s.wait);
      await new Promise((r) => setTimeout(r, 3800));   // let startup toasts clear and codes settle
      await shot(c, s.file);
    } finally {
      c.ws.close();
    }
  }
  console.log("done: " + outDir);
} finally {
  if (browser) browser.kill();
  if (server) server.close();
}
