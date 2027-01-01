// The real phone apps, built for this test alone (VF_BASE=http://127.0.0.1:8970), against a server and an account made up here:
//   node e2e/phone.mjs config                      the app's settings with that server allowed
//   node e2e/phone.mjs android <apk> <mp4>         on the emulator adb sees
//   node e2e/phone.mjs iphone <app> <mp4>          in an iPhone simulator
//   node e2e/phone.mjs photo <app>             in an iPhone simulator: two fingers on a photo (APPIUM=<its address>)
//   node e2e/phone.mjs inject                      (iPhone) adds e2e/phone-page.js to the built page: nothing else reaches into it
// GitHub runs it (.github/workflows/vault-files.yml: droid-works, iphone-works).
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const [what, app, film] = process.argv.slice(2), ID = "dev.marobotic.vaultfiles";
if (what === "config") {
  const { csp } = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8")).app.security;
  console.log(JSON.stringify({ build: { beforeBuildCommand: "node build.mjs && node e2e/phone.mjs inject" }, app: { security: { csp: csp.replace("connect-src ", "connect-src http://127.0.0.1:* ") } } }));
  process.exit();
}
if (what === "inject") {
  if (process.env.VF_BASE !== "http://127.0.0.1:8970") throw new Error("only for the phone test");
  const main = new URL("../dist/main.js", import.meta.url);
  writeFileSync(main, readFileSync(main, "utf8") + "\n" + readFileSync(new URL("./phone-page.js", import.meta.url), "utf8"));
  process.exit();
}
const { createFilesServer } = await import("../server/server.ts");
const tmp = mkdtempSync(join(tmpdir(), "vfp-")), run = (c, ...a) => execFileSync(c, a, { encoding: "utf8", maxBuffer: 1e8 }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), step = (s) => console.log(`  ${s}`);
async function until(why, f, secs = 60) { const t = Date.now(); for (let last; ; await sleep(400)) { try { if (await f()) return; } catch (e) { last = e; } if (Date.now() - t > secs * 1000) throw new Error(`waited ${secs} s: ${why}${last ? ` (${last.message})` : ""}`); } }
mkdirSync("phone-shots", { recursive: true });

// accounts, signing in, the film, and what the page in the iPhone says
let go = ""; const reports = []; let where;
const side = createServer((q, r) => {
  const c = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
  if (q.method === "OPTIONS") { r.writeHead(204, c); return r.end(); }
  if (q.url === "/go") { r.writeHead(200, c); return r.end(go || "no"); }
  if (q.url === "/served") { r.writeHead(200, c); return r.end(String(served)); }
  if (q.url === "/report") { let b = ""; q.on("data", (d) => (b += d)); return void q.on("end", () => { console.log("   page:", b); reports.push(JSON.parse(b)); r.writeHead(200, c); r.end(); }); }
  if (q.url === "/where") { let b = ""; q.on("data", (d) => (b += d)); return void q.on("end", () => { where = JSON.parse(b); r.writeHead(200, c); r.end(); }); }
  if (q.url === "/film.mp4") { r.writeHead(200, c); return r.end(readFileSync(film)); }
  r.writeHead(200, { ...c, "content-type": "application/json" });
  r.end(JSON.stringify(q.url.endsWith("/account") ? { account: { email: "made-up@x.dev" } } : { session: "made-up" }));
}).listen(8971, "127.0.0.1");
const files = createFilesServer({ dataDir: join(tmp, "data"), blobDir: join(tmp, "blobs"), accountUrl: "http://127.0.0.1:8971", owners: ["made-up@x.dev"], keepFree: 0 });
let down = false, served = 0, bySystem = 0, byPage = 0;
files.on("connection", (s) => { if (down) s.destroy(); });
files.on("request", (q, r) => {
  if (q.method === "PUT" && /\/data$/.test(q.url)) { if (q.headers.origin) byPage++; else bySystem++; }
  if (q.method === "GET" && /\/data/.test(q.url)) { const w = r.write.bind(r); r.write = (b, ...a) => { served += b.length; return w(b, ...a); }; }
});
await new Promise((ok) => files.listen(8970, "127.0.0.1", ok));
const me = { authorization: "Bearer made-up" }, listed = async () => (await (await fetch("http://127.0.0.1:8970/api/files", { headers: me })).json()).files.filter((f) => !f.deleted);
const ofSize = (n) => listed().then((l) => l.find((f) => f.size > n && f.size < n + 1000)), spool = join(tmp, "data/spool", createHash("sha256").update("made-up@x.dev").digest("hex"));
const gotOf = (id) => { try { return readFileSync(join(spool, id)).length; } catch { return 0; } };

async function android() {
  const adb = (...a) => run("adb", ...a), sh = (c) => adb("shell", c);
  adb("wait-for-device"); adb("install", "-r", app); adb("reverse", "tcp:8970", "tcp:8970"); adb("reverse", "tcp:8971", "tcp:8971");
  const pid = () => { try { return sh(`pidof ${ID}`); } catch { return ""; } };
  const shot = (n) => writeFileSync(`phone-shots/${n}.png`, execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1e8 }));
  let ws, call = 0; const waits = new Map();
  async function open() {
    sh(`am start -n ${ID}/.MainActivity`);
    await until("the app's page", async () => {
      adb("forward", "tcp:9333", `localabstract:webview_devtools_remote_${pid()}`);
      const page = (await (await fetch("http://127.0.0.1:9333/json")).json()).find((p) => p.type === "page");
      ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
      return true;
    });
    ws.onmessage = ({ data }) => { const d = JSON.parse(data); if (d.method === "Runtime.consoleAPICalled" || d.method === "Log.entryAdded") console.log("   page:", JSON.stringify(d.params.entry?.text ?? d.params.args.map((a) => a.value ?? a.description)).slice(0, 400)); waits.get(d.id)?.(d); waits.delete(d.id); };
    for (const method of ["Runtime.enable", "Log.enable"]) ws.send(JSON.stringify({ id: ++call, method }));
    await until("the first screen", () => js(`!!document.querySelector(".gate, .bar.main")`));
  }
  async function js(expression) {
    const id = ++call, p = new Promise((ok) => waits.set(id, ok));
    ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
    const d = await Promise.race([p, sleep(40_000).then(() => { throw new Error("the page doesn't answer"); })]);
    if (d.result?.exceptionDetails) throw new Error(d.result.exceptionDetails.exception?.description ?? "page error");
    return d.result.result.value;
  }
  const click = (name) => until(`button ${name}`, () => js(`(() => { const b = [...document.querySelectorAll("button")].filter((b) => (b.getAttribute("aria-label") || b.textContent).trim() === ${JSON.stringify(name)} && !b.disabled).at(-1); b?.click(); return !!b; })()`));
  const pin = async () => { for (const d of "804215") await js(`[...document.querySelectorAll(".pad button")].find((b) => b.textContent === "${d}").click()`); };
  const card = (n) => js(`[...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === ${JSON.stringify(n)})?.querySelector("small").textContent ?? ""`);
  const add = (name, from) => js(`(async () => { const d = new DataTransfer(); d.items.add(new File([${from}], ${JSON.stringify(name)})); dispatchEvent(new DragEvent("drop", { dataTransfer: d, bubbles: true, cancelable: true })); })()`);
  const random = (mb) => `await (async () => { const b = new Uint8Array(${mb} * 1048576); for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536)); return b; })()`;

  await open();
  await js(`localStorage.setItem("vf.set", JSON.stringify({ rate: 3000 })), location.reload()`).catch(() => {}); await sleep(2500);
  await until("signing in", () => js(`!!document.querySelector("input[type=email]")`));
  await js(`(() => { const f = fetch; globalThis.fetch = (u, o) => f(String(u).replace("https://marobotic.dev", "http://127.0.0.1:8971"), o); const set = (s, v) => { document.querySelector(s).value = v; }; set("input[type=email]", "made-up@x.dev"); set("input[type=password]", "correct horse"); })()`);
  await click("Sign in"); await click("I saved it"); await until("the PIN", () => js(`!!document.querySelector(".pad")`)); await pin(); await until("the PIN again", () => js(`document.body.textContent.includes("Once more")`)); await pin();
  await until("the files", () => js(`!!document.querySelector(".bar.main")`)); step("signed in");

  // 1: swiped away, and the line drops meanwhile
  await add("Swiped.bin", random(12)); await until("it shows", async () => /./.test(await card("Swiped.bin")));
  let f; await until("it begins", async () => (f = await ofSize(12 * 1048576)) && gotOf(f.id) > 1e6); shot("1-uploading");
  sh("input keyevent KEYCODE_HOME");
  const task = /#(\d+) type=standard[^\n]*vaultfiles/.exec(sh("dumpsys activity activities"))?.[1] ?? /taskId=(\d+)[^\n]*vaultfiles/.exec(sh("dumpsys activity recents"))?.[1];
  assert.ok(task, "its task"); sh(`am stack remove ${task}`);
  await until("the screen is gone", () => !sh("dumpsys activity activities").includes(`${ID}/.MainActivity`), 15); const at = gotOf(f.id); assert.ok(at < f.size, "not done before it was closed");
  const alive = pid(); down = true; files.closeAllConnections(); await sleep(6000); down = false;
  await until("the upload ends without the app", async () => (await ofSize(12 * 1048576))?.done, 120); assert.ok(alive && pid() === alive, "the app went on all the while, Android didn't have to start it again");
  step(`swiped away at ${Math.round((at / f.size) * 100)}%, cut off for 6 seconds: it finished by itself`);

  // 2: killed
  await open(); await pin(); await until("the files", () => js(`!!document.querySelector(".bar.main")`)); await until("the first one is done", async () => /On this device/.test(await card("Swiped.bin")), 30);
  await add("Killed.bin", random(14)); let g; await until("it begins", async () => (g = await ofSize(14 * 1048576)) && gotOf(g.id) > 1e6);
  sh("input keyevent KEYCODE_HOME"); await sleep(1000); const was = pid(), had = gotOf(g.id); sh(`run-as ${ID} kill -9 ${was}`); await sleep(1500); assert.notEqual(pid(), was);
  await until("Android carries on", async () => (await ofSize(14 * 1048576))?.done, 300); step(`killed at ${Math.round((had / g.size) * 100)}%: Android started it again and it finished`);
  assert.ok(bySystem > 20 && byPage < 5, `the system uploads, not the page (${bySystem}, ${byPage})`);

  // 3: a film that is only online
  await open(); await js(`localStorage.setItem("vf.set", JSON.stringify({ rate: 0 })), location.reload()`).catch(() => {}); await sleep(2500); await until("the lock", () => js(`!!document.querySelector(".pad")`)); await pin(); await until("the files", () => js(`!!document.querySelector(".bar.main")`));
  await until("the second one is done", async () => /On this device/.test(await card("Killed.bin")), 30);
  await add("Film.mp4", `await (await fetch("http://127.0.0.1:8971/film.mp4")).arrayBuffer()`); await until("the film is uploaded", async () => /On this device/.test(await card("Film.mp4")), 90);
  const more = (n, go) => js(`[...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === "${n}").querySelector("[aria-label=More]").click()`).then(() => sleep(400)).then(() => js(`[...document.querySelectorAll("[role=menuitem]")].find((b) => b.textContent === "${go}").click()`));
  await more("Film.mp4", "Remove from this device"); await until("only online", async () => /Online only/.test(await card("Film.mp4")));
  served = 0; await js(`[...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === "Film.mp4").focus(), document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
  const size = readFileSync(film).length, t = Date.now(); await until("it plays", () => js(`document.querySelector(".player video")?.currentTime > 0.5`), 40); step(`a film plays after ${((Date.now() - t) / 1000).toFixed(1)} s with ${(served / 1e6).toFixed(1)} of ${(size / 1e6).toFixed(1)} MB here`); shot("2-film");
  await js(`(() => { const r = document.querySelector(".seek"); r.value = 800; r.dispatchEvent(new Event("input")); })()`); await until("it goes on from there", () => js(`document.querySelector(".player video").currentTime > 48.5`), 30); step("and from where it is moved to");
  const src = await js(`document.querySelector(".player video").src`);
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(src)) {   // which step gave up
    console.log("   WebView", sh("dumpsys webviewupdate | grep -m1 'Current WebView package'"));
    console.log("   probe", await js(`(async () => { const out = [], t = __TAURI__, at = (n, p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("no answer")), 6000))]).then((v) => { out.push(n + ": " + JSON.stringify(v)); return v; }, (e) => { out.push(n + " FAILED: " + (e?.message ?? e)); });
      let heard; const asked = new Promise((ok) => { heard = ok; });
      await at("listen", t.event.listen("vf-media-piece", (e) => heard(e.payload)).then(() => "ok"));
      const url = await at("open", t.core.invoke("media_open", { token: "a".repeat(32), size: 1000, mime: "video/mp4" }));
      const v = document.createElement("video"); v.onerror = () => out.push("video error " + v.error.code + " " + v.error.message); addEventListener("securitypolicyviolation", (e) => out.push("csp " + e.effectiveDirective + " " + e.blockedURI)); v.src = url; v.load();
      await at("asked for a piece", asked); await at("piece sent", t.core.invoke("media_piece", { text: "AAAA" }, { headers: { "x-vf-piece": "1" } }).then(() => "ok")); await new Promise((r) => setTimeout(r, 1500)); return out.join(" | "); })()`));
  }
  assert.match(src, /^http:\/\/127\.0\.0\.1:\d+\//); assert.ok(served < size * 0.8, "it didn't wait for the whole film");
  const crash = sh("logcat -d -b crash"); assert.ok(!crash.includes(ID), crash);
}

const sim = (...a) => run("xcrun", "simctl", ...a), anIphone = () => Object.values(JSON.parse(sim("list", "devices", "available", "-j")).devices).flat().filter((d) => /^iPhone/.test(d.name)).at(-1);

/** Fingers as iOS itself gives them to the app, through Appium: where they are must be where it zooms, and then one moves the picture. */
async function photo() {
  const phone = anIphone(); step(phone.name); sim("boot", phone.udid); sim("bootstatus", phone.udid, "-b"); sim("install", phone.udid, app); go = "photo";
  const ask = async (path, body) => { const r = await (await fetch(process.env.APPIUM + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json(); if (r.value?.error) throw new Error(r.value.message); return r.value; };
  const { sessionId } = await ask("/session", { capabilities: { alwaysMatch: { platformName: "iOS", "appium:automationName": "XCUITest", "appium:udid": phone.udid, "appium:bundleId": ID, "appium:noReset": true, "appium:isHeadless": true, "appium:simulatorStartupTimeout": 400_000, "appium:wdaLaunchTimeout": 400_000, "appium:wdaConnectionTimeout": 400_000, "appium:newCommandTimeout": 300 } } });
  await until("the photo is open", () => { const bad = reports.find((r) => r.error); if (bad) throw new Error(bad.error); return where; }, 90);
  const shot = (n) => sim("io", phone.udid, "screenshot", `phone-shots/${n}.png`), rest = async () => { let was; do { was = JSON.stringify(where); await sleep(700); } while (was !== JSON.stringify(where)); return where; };
  const fingers = (...paths) => ask(`/session/${sessionId}/actions`, { actions: paths.map((p, i) => ({ type: "pointer", id: `f${i}`, parameters: { pointerType: "touch" }, actions: [
    { type: "pointerMove", duration: 0, x: Math.round(p[0][0]), y: Math.round(p[0][1]) }, { type: "pointerDown", button: 0 }, { type: "pause", duration: 100 }, { type: "pointerMove", duration: 700, x: Math.round(p[1][0]), y: Math.round(p[1][1]) }, { type: "pause", duration: 300 }, { type: "pointerUp", button: 0 }] })) });
  const fit = await rest(), wrong = []; shot("photo-1-fit"); const check = (ok, what) => { step(`${ok ? "ok" : "WRONG"}: ${what}`); if (!ok) wrong.push(what); };
  // right of the middle, a bit above it: three times as far apart, twice, with a look at the place between the fingers
  for (const round of [1, 2]) {
    const was = await rest(), x = fit.x + fit.w * 0.68, y = fit.y + fit.h * 0.5, u = (x - was.x) / was.w, far = round === 1 ? 2.5 : 1.6;
    await fingers([[x - 25, y], [x - 25 * far, y]], [[x + 25, y], [x + 25 * far, y]]); const now = await rest(); shot(`photo-2-pinch-${round}`);
    check(now.w / was.w > far * 0.75, `pinch ${round}: ${(now.w / was.w).toFixed(2)} times as big`); const off = now.x + u * now.w - x; check(Math.abs(off) < 15, `pinch ${round}: the place under the fingers went ${Math.round(off)} px`);
  }
  for (const by of [140, -140, -90]) { const was = await rest(), x = by > 0 ? 110 : 290; await fingers([[x, 420], [x + by, 420]]); const now = await rest(); check(Math.abs(now.x - was.x - by) < 45 && Math.abs(now.w - was.w) < 2, `one finger ${by}: the picture went ${Math.round(now.x - was.x)}, size ${Math.round(now.w - was.w)}`); }
  shot("photo-3-moved"); assert.deepEqual(wrong, []);
}

async function iphone() {
  assert.ok(readdirSync(app).some((n) => { try { return readFileSync(join(app, n)).includes("http://127.0.0.1:8970"); } catch { return false; } }), "this app was not built for the test: it would talk to the real server");
  const phone = anIphone(); step(phone.name);
  sim("boot", phone.udid); sim("bootstatus", phone.udid, "-b"); sim("install", phone.udid, app); sim("launch", phone.udid, ID); await sleep(8000); sim("io", phone.udid, "screenshot", "phone-shots/iphone.png"); sim("terminate", phone.udid, ID);
  const dir = join(sim("get_app_container", phone.udid, ID, "data"), "Library/Application Support", ID, "vault-uploads"); mkdirSync(dir, { recursive: true });
  // as src/upload.rs leaves it
  const queue = (size) => { const id = randomBytes(16).toString("hex"), data = randomBytes(size), up = join(dir, `${id}.up`); mkdirSync(up); for (let at = 0; at < size; at += 4194304) writeFileSync(join(up, String(at)), data.subarray(at, at + 4194304)); writeFileSync(join(up, "head.json"), JSON.stringify({ size: String(size), meta: "m" })); return { id, data, up }; };
  const a = queue(20_000_003), b = queue(3_000_000); writeFileSync(join(dir, "config.json"), JSON.stringify({ session: "made-up", paused: false, rate: 4000, rev: 1 }));
  const done = async (x) => (await listed()).find((f) => f.id === x.id)?.done, came = async (x) => assert.ok(Buffer.from(await (await fetch(`http://127.0.0.1:8970/api/files/${x.id}/data`, { headers: me })).arrayBuffer()).equals(x.data), "byte for byte");
  sim("launch", phone.udid, ID); await until("parts arrive", async () => bySystem > 0 && (await listed()).length > 0, 40); await sleep(2000);
  assert.ok(!(await done(a)), "not done before it is closed"); sim("terminate", phone.udid, ID); step("closed in the middle");
  down = true; files.closeAllConnections(); await sleep(4000); down = false;
  await until("iOS finishes without the app", async () => await done(a) && await done(b), 150); await came(a); await came(b); step("iOS uploaded both without the app, byte for byte");
  sim("launch", phone.udid, ID); await until("the app hears of it", () => [a, b].every((x) => existsSync(join(dir, `${x.id}.status`)) && !existsSync(x.up)), 40);
  assert.deepEqual([a, b].map((x) => readFileSync(join(dir, `${x.id}.status`), "utf8")), ["200", "200"]); step("and the app hears of it when it opens");

  // the app itself: phone-page.js signs in, adds a file, adds a film and plays it while it is only online
  sim("terminate", phone.udid, ID); sim("uninstall", phone.udid, ID); sim("install", phone.udid, app); go = "yes"; bySystem = byPage = 0; sim("launch", phone.udid, ID);
  const heard = (k) => { const bad = reports.find((r) => r.error); if (bad) { sim("io", phone.udid, "screenshot", "phone-shots/iphone-failed.png"); throw Object.assign(new Error(bad.error), { stop: true }); } return reports.find((r) => k in r); };
  const wait = async (k, secs) => { const t = Date.now(); while (!heard(k)) { if (Date.now() - t > secs * 1000) { sim("io", phone.udid, "screenshot", "phone-shots/iphone-failed.png"); throw new Error(`the page never said: ${k}`); } await sleep(400); } return heard(k); };
  await wait("added", 90); await wait("uploaded", 90); assert.ok(bySystem > 0 && byPage === 0, `iOS uploads, not the page (${bySystem}, ${byPage})`); step("what is added in the app is handed to iOS and uploaded");
  const p = await wait("plays", 150); sim("io", phone.udid, "screenshot", "phone-shots/iphone-film.png"); const size = readFileSync(film).length;
  step(`a film plays after ${p.plays} s with ${(p.served / 1e6).toFixed(1)} of ${(size / 1e6).toFixed(1)} MB here`); assert.match(p.src, /^http:\/\/127\.0\.0\.1:\d+\//, "from pieces"); assert.ok(p.served < size * 0.8, "it didn't wait for the whole film");
  await wait("moved", 60); step("and from where it is moved to");
}
let bad = 0;
try { await (({ android, photo })[what] ?? iphone)(); console.log(`${what}: all good`); }
catch (e) {
  bad = 1; console.error(e, { bySystem, byPage }); console.error(await listed().catch(() => "no list"));
  try { if (what === "android") { writeFileSync("phone-shots/failed.png", execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1e8 })); console.error(run("adb", "shell", "logcat -d | grep -iE 'vaultfiles|WM-|AndroidRuntime' | grep -vE 'NetworkFactory|ConnectivityService|AppsFilter|tiktok|dialer' | tail -130")); } else console.error(run("xcrun", "simctl", "spawn", "booted", "log", "show", "--last", "4m", "--style", "compact", "--predicate", `process CONTAINS[c] "vault" OR (process == "nsurlsessiond" AND eventMessage CONTAINS "vaultfiles")`).split("\n").slice(-60).join("\n")); } catch { /* nothing more to tell */ }
}
process.exit(bad);
