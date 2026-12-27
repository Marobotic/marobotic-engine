// Press and hold in Letterbox's page, with real touches in Safari on an iPhone simulator (.github/workflows/letterbox-hold.yml).
//   node hold.mjs <dist to check> [<older dist to compare, only reported>]
import http from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { spawn } from "node:child_process";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json" };
const folder = (id, n) => ({ id, name: n, type: n, path: "/" + n });
const mail = (i) => ({ account: "a1", id: "m" + i, folderId: "1", threadId: null, threadCount: 0, from: "Sender " + i, fromAddress: "s@example.com", to: "me", subject: "Subject " + i, summary: "", time: Date.now() - i * 6e4, unread: true, attachment: false, flagged: false });
function serve(dist, port) {
  http.createServer((q, s) => {
    const p = new URL(q.url, "http://x").pathname;
    if (p.startsWith("/api/")) {
      s.setHeader("content-type", "application/json");
      if (p === "/api/me") return s.end(JSON.stringify({ email: "test@example.com", accounts: [{ id: "a1", email: "me@example.com", name: "Test", color: 1, provider: "tuta" }], canAdd: true, providers: ["tuta"] }));
      if (p === "/api/folders") return s.end(JSON.stringify([{ account: "a1", folders: [folder("1", "Inbox"), folder("2", "Sent"), folder("4", "Spam"), folder("3", "Trash")] }]));
      return s.end(JSON.stringify({ messages: p === "/api/messages" ? [1, 2, 3].map(mail) : [], errors: [] }));
    }
    const f = join(dist, p === "/" ? "index.html" : p);
    if (!existsSync(f)) { s.statusCode = 404; return s.end(); }
    s.setHeader("content-type", TYPES[extname(f)] ?? "application/octet-stream");
    s.end(readFileSync(f));
  }).listen(port);
}
const driver = spawn("safaridriver", ["-p", "4799"], { stdio: "inherit" });
const wd = async (method, path, body) => {
  const r = await fetch("http://localhost:4799" + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(j.value).slice(0, 400)}`);
  return j.value;
};
for (let i = 0; ; i++) {
  try { await wd("GET", "/status"); break; } catch (e) { if (i > 60) throw e; await sleep(500); }
}
const open = () => wd("POST", "/session", { capabilities: { alwaysMatch: { browserName: "Safari", platformName: "iOS", "safari:useSimulator": true, "safari:deviceType": "iPhone" } } });
// A fresh simulator's Safari can take longer to start than the driver waits.
let session;
for (let i = 1; !session; i++) {
  try { session = await open(); } catch (e) { console.log(`Safari, try ${i}: ${e.message.slice(0, 160)}`); if (i === 5) { driver.kill(); throw e; } await sleep(5000); }
}
console.log("Safari", session.capabilities.browserVersion, "on", session.capabilities["safari:deviceName"] ?? "a simulator");
const S = "/session/" + session.sessionId;
const js = (script, ...args) => wd("POST", S + "/execute/sync", { script, args });
/** Touches the middle of what `find` finds for `ms`, `drift` px sideways before lifting, and comes back once the page has the lift. */
const touch = async (find, ms, drift = 0) => {
  await js(`window.lifts = 0`);
  const at = await js(`const e = (${find})(); const r = e.getBoundingClientRect(); return [Math.round(r.left + Math.min(r.width / 2, 120)), Math.round(r.top + r.height / 2)];`);
  await wd("POST", S + "/actions", { actions: [{ type: "pointer", id: "f", parameters: { pointerType: "touch" }, actions: [
    { type: "pointerMove", duration: 0, x: at[0], y: at[1], origin: "viewport" }, { type: "pointerDown", button: 0 }, { type: "pause", duration: ms },
    ...(drift ? [{ type: "pointerMove", duration: 200, x: at[0] + drift, y: at[1], origin: "viewport" }] : []), { type: "pointerUp", button: 0 }] }] });
  // The simulator hands the lift to the page only with the next request: looking before it says nothing about what the lift does.
  await wd("DELETE", S + "/actions").catch(() => {});
  for (let i = 0; i < 40 && !(await js("return window.lifts")); i++) await sleep(250);
  if (!(await js("return window.lifts"))) throw new Error("the finger never lifted");
  await sleep(900);
};
/** Waits until `what` holds in the page (a slow simulator takes its time). */
const until = async (what, why) => {
  for (let i = 0; i < 60; i++) { if (await js(`return Boolean(${what})`)) return; await sleep(500); }
  throw new Error(`never happened: ${why}. Page: ${await js("return document.title + ' ' + innerWidth + ' ' + document.body.innerText.slice(0, 200)")}`);
};
const nav = (n) => `() => [...document.querySelectorAll("#folders .m-nav")].find((r) => r.querySelector(".name").textContent === "${n}")`;
const look = () => js(`const s = window.seen; window.seen = []; return { menu: !document.getElementById("ctx").hidden, drawer: document.querySelector(".m-sidebar").classList.contains("drawer-open"), title: document.getElementById("mobile-title").textContent, events: s };`);
async function run(name, port) {
  const bad = [];
  const want = (what, got, menu, drawer, title) => {
    const ok = got.menu === menu && got.drawer === drawer && (!title || got.title.toLowerCase() === title);
    console.log(`${name}: ${ok ? "ok  " : "FAIL"} ${what}: menu ${got.menu}, drawer ${got.drawer}, folder "${got.title}", events ${got.events.join(" ")}`);
    if (!ok) bad.push(what);
  };
  const load = async () => {
    await wd("POST", S + "/url", { url: `http://localhost:${port}/` });
    await until(`document.querySelectorAll("#folders .m-nav").length > 4 && document.querySelectorAll("#list .mail").length`, "the mail loads");
    await sleep(500);
    await js(`window.seen = []; for (const t of ["touchend", "touchcancel"]) addEventListener(t, () => window.lifts++, { capture: true, passive: true }); for (const t of ["touchstart", "touchend", "touchcancel", "click", "contextmenu", "blur", "resize"]) addEventListener(t, (e) => window.seen.push(t + (e.pointerType ? ":" + e.pointerType : "") + (e.isTrusted ? "" : "(own)")), { capture: true, passive: true });`);
  };
  for (const ms of [550, 800, 1500]) {
    await load();
    await js(`document.getElementById("mobile-menu").click()`);   // opening it isn't what is tested
    await until(`document.querySelector(".m-sidebar").getBoundingClientRect().left >= 0`, "the drawer opens");
    await sleep(400);
    await look();
    await touch(nav("Spam"), ms);
    want(`hold Spam ${ms} ms`, await look(), true, true, "inbox");
    if (ms === 800) writeFileSync(`/tmp/hold-${name}.png`, Buffer.from(await wd("GET", S + "/screenshot"), "base64"));
  }
  await load();
  await js(`document.getElementById("mobile-menu").click()`);
  await until(`document.querySelector(".m-sidebar").getBoundingClientRect().left >= 0`, "the drawer opens");
  await sleep(400);
  await look();
  await touch(nav("Spam"), 800, -40);
  want("hold Spam, the finger drifts left", await look(), true, true, "inbox");
  // the lines below only make sense with the menu and the drawer still there
  if (bad.length) return bad;
  await touch(`() => [...document.querySelectorAll("#ctx .r")][0]`, 60);
  want("then a tap on the menu's first line", await look(), false, true);
  await touch(nav("Spam"), 60);
  want("a plain tap on Spam", await look(), false, false, "spam");
  await touch(`() => document.querySelector("#list .mail")`, 800);
  want("hold a mail", await look(), true, false);
  return bad;
}
let bad = ["did not run"];
try {
  serve(process.argv[2], 8801);
  if (process.argv[3]) { serve(process.argv[3], 8802); console.log("before the fix:", JSON.stringify(await run("before", 8802))); }
  bad = await run("now", 8801);
} finally {
  await wd("DELETE", S).catch(() => {});
  driver.kill();
}
console.log(bad.length ? "FAILED: " + bad.join(", ") : "all good");
process.exit(bad.length ? 1 : 0);
