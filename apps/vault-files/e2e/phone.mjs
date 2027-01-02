// The real phone apps, built for this test alone (VF_BASE=http://127.0.0.1:8970), against a server and an account made up here:
//   node e2e/phone.mjs config                      the app's settings with that server allowed
//   node e2e/phone.mjs android <apk> <mp4>         on the emulator adb sees
//   node e2e/phone.mjs release <apk>             on the emulator: the app as people get it
//   node e2e/phone.mjs iphone <app> <mp4>          in an iPhone simulator
//   node e2e/phone.mjs photo <app>             in an iPhone simulator: two fingers on a photo (APPIUM=<its address>)
//   node e2e/phone.mjs inject                      (iPhone) adds e2e/phone-page.js to the built page: nothing else reaches into it
// GitHub runs it (.github/workflows/vault-files.yml: droid-works, iphone-works).
import { createServer, request } from "node:http";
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
let go = "", release = false; const reports = []; let where, fingersSeen = [];
const side = createServer((q, r) => {
  const c = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
  if (q.method === "OPTIONS") { r.writeHead(204, c); return r.end(); }
  if (q.url === "/go") { r.writeHead(200, c); return r.end(go || "no"); }
  if (q.url === "/release") { r.writeHead(200, c); return r.end(release ? "yes" : "no"); }
  if (q.url === "/served") { r.writeHead(200, c); return r.end(String(served)); }
  if (q.url === "/report") { let b = ""; q.on("data", (d) => (b += d)); return void q.on("end", () => { console.log("   page:", b); reports.push(JSON.parse(b)); r.writeHead(200, c); r.end(); }); }
  if (q.url === "/where") { let b = ""; q.on("data", (d) => (b += d)); return void q.on("end", () => { { const { touches, ...w } = JSON.parse(b); where = w; fingersSeen = touches ?? []; } r.writeHead(200, c); r.end(); }); }
  if (q.url === "/film.mp4") { if (!film) return;   // the round without one is over by now
    r.writeHead(200, c); return r.end(readFileSync(film)); }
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
    sh(`am start -n ${ID}/.MainActivity`); let ws2;
    await until("the app's page", async () => {
      adb("forward", "tcp:9333", `localabstract:webview_devtools_remote_${pid()}`);
      // the one on the screen: after a swipe and a new start the web view from before can still be on the list
      const pages = (await (await fetch("http://127.0.0.1:9333/json")).json()).filter((p) => p.type === "page"), seen = [];
      for (const page of pages) {
        const s = new WebSocket(page.webSocketDebuggerUrl); await new Promise((ok, no) => { s.onopen = ok; s.onerror = no; });
        const said = await Promise.race([new Promise((ok) => { s.onmessage = ({ data }) => { const d = JSON.parse(data); if (d.id === 1) ok(d.result?.result?.value); }; s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { returnByValue: true, expression: `({ url: location.href, on: document.visibilityState, age: Math.round(performance.now()), me: (() => { try { return !!localStorage.getItem("vf.me"); } catch (e) { return String(e); } })(), text: document.body.innerText.slice(0, 40), frame: [innerWidth, innerHeight] })` } })); }), sleep(3000)]);
        seen.push(said); if (said?.on === "visible" && said.frame[0] && !ws2) ws2 = s; else s.close();
      }
      console.log("   pages:", JSON.stringify(seen)); if (!ws2) return false;
      ws = ws2; return true;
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
  const pin = async () => { await until("the PIN pad", async () => { const s = await js(`document.querySelector(".pad") ? "" : document.body.innerText.slice(0, 200)`); if (s) throw new Error(s); return !(await js(`!document.querySelector(".pad")`)); }, 30); for (const d of "804215") await js(`[...document.querySelectorAll(".pad button")].find((b) => b.textContent === "${d}").click()`); };
  const card = (n) => js(`[...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === ${JSON.stringify(n)})?.querySelector("small").textContent ?? ""`);
  const add = (name, from) => js(`(async () => { const d = new DataTransfer(); d.items.add(new File([${from}], ${JSON.stringify(name)})); dispatchEvent(new DragEvent("drop", { dataTransfer: d, bubbles: true, cancelable: true })); })()`);
  const random = (mb) => `await (async () => { const b = new Uint8Array(${mb} * 1048576); for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536)); return b; })()`;

  sh("svc wifi enable"); sh("svc data disable");   // on mobile data there is no upload limit, and this emulator moves there when it likes
  await until("it is on Wi-Fi", () => /WIFI/.test(sh("dumpsys connectivity | grep -m1 -A1 'Active default network' ; dumpsys connectivity | grep -m3 'NetworkAgentInfo.*CONNECTED'")), 60);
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
  await open();
  const again = async (set) => { await js(`localStorage.setItem("vf.set", JSON.stringify(${JSON.stringify(set)})), location.reload()`).catch(() => {}); await sleep(2500); await until("the lock", () => js(`!!document.querySelector(".pad")`)); await pin(); await until("the files", () => js(`!!document.querySelector(".bar.main")`)); };
  await again({ rate: 0 });
  await until("the second one is done", async () => /On this device/.test(await card("Killed.bin")), 30);
  await again({ rate: 0, paused: true }); await add("Held.bin", random(9)); await until("it waits", async () => /Waiting/.test(await card("Held.bin"))); await click("Transfers"); await click("Pause Held.bin"); await click("Resume all"); await sleep(6000);
  assert.ok(!(await ofSize(9 * 1048576))?.done, "paused by hand, it stays here"); shot("4-transfers"); await click("Resume Held.bin"); await until("resumed, it goes up", async () => (await ofSize(9 * 1048576))?.done, 60); await until("the page says so", () => js(`document.body.textContent.includes("Everything is uploaded")`), 30); await js("history.back()"); await sleep(600); step("one upload pauses and resumes in Android's own uploader");
  await again({ rate: 2000 }); await add("Middle.bin", random(8)); await until("it is going out", async () => { const f = await ofSize(8 * 1048576); return f && gotOf(f.id) > 3e5; }); await add("Next.bin", random(3)); await until("the next one waits", async () => /./.test(await card("Next.bin"))); await sleep(1500);
  await click("Transfers"); await click("Pause Middle.bin"); const m = Date.now(); await until("the next one begins", async () => { const f = await ofSize(3 * 1048576); return f && (f.done || gotOf(f.id) > 1e5); }, 20); step(`paused in the middle, the next one goes on after ${((Date.now() - m) / 1000).toFixed(1)} s`);
  await click("Resume Middle.bin"); await until("and both end", async () => (await ofSize(8 * 1048576))?.done && (await ofSize(3 * 1048576))?.done, 90); await js("history.back()"); await sleep(600); await again({ rate: 0 });
  await add("Film.mp4", `await (await fetch("http://127.0.0.1:8971/film.mp4")).arrayBuffer()`); await until("the film is uploaded", async () => /On this device/.test(await card("Film.mp4")), 90);
  const more = (n, go) => js(`[...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === "${n}").querySelector("[aria-label=More]").click()`).then(() => sleep(400)).then(() => js(`[...document.querySelectorAll("[role=menuitem]")].find((b) => b.textContent === "${go}").click()`));
  await more("Film.mp4", "Remove from this device"); await until("only online", async () => /Online only/.test(await card("Film.mp4")));
  served = 0; await js(`[...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === "Film.mp4").focus(), document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
  const size = readFileSync(film).length, t = Date.now(); await until("it plays", () => js(`document.querySelector(".player video")?.currentTime > 0.5`), 40); const early = served; step(`a film plays after ${((Date.now() - t) / 1000).toFixed(1)} s with ${(served / 1e6).toFixed(1)} of ${(size / 1e6).toFixed(1)} MB here`);
  // the whole screen: the page is as high as the phone, and says where the bars are; they go with the controls
  const page = () => js(`JSON.stringify({ high: Math.round(innerHeight * devicePixelRatio), stage: Math.round(document.querySelector(".stage").getBoundingClientRect().height * devicePixelRatio), top: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--top")), bare: !!document.querySelector(".page.media.bare") })`).then(JSON.parse), [wide, high] = /(\d+)x(\d+)\s*$/.exec(sh("wm size").trim()).slice(1).map(Number);
  await until("the controls go by themselves", async () => (await page()).bare, 15); await sleep(800); shot("2-film-bare"); sh(`input tap ${wide >> 1} ${high >> 1}`); await until("one tap shows them", async () => !(await page()).bare, 2); await sleep(600); shot("2-film"); { const p = await page(); assert.ok(Math.abs(p.stage - high) <= 2 && p.top > 10, `the whole screen: ${JSON.stringify(p)} of ${high}`); step("the film has the whole screen, its controls go and come"); }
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
  assert.match(src, /^http:\/\/127\.0\.0\.1:\d+\//); assert.ok(early < size * 0.8, "it didn't wait for the whole film");
  // photos as big as a camera's, one swipe after another, and a film beside one of them
  await js("history.back()"); await sleep(1500); await until("the files again", () => js(`!document.querySelector(".page.media")`));
  for (let n = 1; n <= 8; n++) await add(`Cam${n}.jpg`, `await (async () => { const c = document.createElement("canvas"), x = c.getContext("2d"); c.width = 4000; c.height = 3000; for (let i = 0; i < 3000; i++) { x.fillStyle = \`hsl(${n * 40 + 7} \${30 + Math.random() * 60}% \${20 + Math.random() * 60}%)\`; x.fillRect(Math.random() * 4000, Math.random() * 3000, 200, 200); } return new Promise((r) => c.toBlob(r, "image/jpeg", 0.95)); })()`);
  await until("the photos are up", async () => /On this device/.test(await card("Cam8.jpg")), 120); const born = await js("performance.timeOrigin"), h1 = () => js(`document.querySelector(".page.media h1")?.textContent ?? ""`), key = (n) => js(`[...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === "${n}").focus(), document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
  await js(`(() => { globalThis.fingers = []; globalThis.held = []; const t0 = performance.now(); for (const n of ["touchstart", "touchmove", "touchend", "touchcancel"]) addEventListener(n, (e) => fingers.push([n.slice(5), Math.round(performance.now() - t0), Math.round(e.changedTouches[0].clientX)].join(" ")), true); new PerformanceObserver((l) => l.getEntries().forEach((e) => held.push([Math.round(e.startTime - t0), Math.round(e.duration)]))).observe({ entryTypes: ["longtask"] }); })()`);
  served = 0; await key("Cam8.jpg"); await sleep(8000); step(`with a film beside the open photo ${(served / 1e6).toFixed(1)} MB of it came`); assert.ok(served < 9e6, "no more than its beginning");
  const swipe = (by) => sh(`input swipe ${(wide >> 1) - by / 2} ${high >> 1} ${(wide >> 1) + by / 2} ${high >> 1} 180`), slow = [];
  for (const [by, names] of [[500, [7, 6, 5, 4, 3, 2, 1]], [-500, [2, 3, 4, 5, 6, 7, 8]]]) for (const n of names) { const t = Date.now(); swipe(by); await until(`photo ${n}`, async () => (await h1()) === `Cam${n}.jpg` && (await js(`!!document.querySelector(".stage img.pswp__img")?.complete && !document.querySelector(".stage > .beside")`)), 20).catch(async (e) => { console.log("   fingers:", await js("JSON.stringify([fingers.slice(-40), held])")); throw e; }); slow.push(Date.now() - t); if (n === 4) shot("5-camera"); }
  swipe(-500); await until("the film beside them plays", async () => (await h1()) === "Film.mp4" && (await js(`document.querySelector(".player video")?.currentTime > 0.3`)), 30);
  assert.equal(await js("performance.timeOrigin"), born, "the page was never started again"); step(`14 swipes over photos of 12 megapixels, each there after ${Math.min(...slow)} to ${Math.max(...slow)} ms, then the film plays; the page held up for at most ${await js("Math.max(0, ...held.map((h) => h[1]))")} ms`);
  const crash = sh("logcat -d -b crash"); assert.ok(!crash.includes(ID), crash);
}

const sim = (...a) => run("xcrun", "simctl", ...a), anIphone = () => Object.values(JSON.parse(sim("list", "devices", "available", "-j")).devices).flat().filter((d) => /^iPhone/.test(d.name)).at(-1);

/** Fingers as iOS itself gives them to the app, through Appium: where they are must be where it zooms, and then one moves the picture. */
async function photo() {
  const phone = Object.values(JSON.parse(sim("list", "devices", "available", "-j")).devices).flat().filter((d) => /^iPhone \d+( Pro)?$/.test(d.name)).at(-1); step(phone.name);   // one with Face ID
  sim("boot", phone.udid); sim("bootstatus", phone.udid, "-b"); sim("install", phone.udid, app); go = "photo";
  await until("it is installed", () => { try { return sim("get_app_container", phone.udid, ID); } catch { sim("install", phone.udid, app); return false; } });   // right after a first start iOS can forget it
  // not fetch: that gives up after five minutes, and the first start can take longer
  const ask = (path, body) => new Promise((ok, no) => { const q = request(process.env.APPIUM + path, { method: "POST", headers: { "content-type": "application/json" } }, (r) => { let t = ""; r.on("data", (d) => (t += d)); r.on("end", () => { const v = JSON.parse(t).value; if (v?.error) no(new Error(v.message)); else ok(v); }); }); q.on("error", no); q.end(JSON.stringify(body)); });
  const { sessionId } = await ask("/session", { capabilities: { alwaysMatch: { platformName: "iOS", "appium:automationName": "XCUITest", "appium:udid": phone.udid, "appium:bundleId": ID, "appium:noReset": true, "appium:isHeadless": true, "appium:simulatorStartupTimeout": 400_000, "appium:wdaLaunchTimeout": 400_000, "appium:wdaConnectionTimeout": 400_000, "appium:newCommandTimeout": 300 } } });
  const script = (script, args) => ask(`/session/${sessionId}/execute/sync`, { script, args: [args] }), shot = (n) => sim("io", phone.udid, "screenshot", `phone-shots/${n}.png`);
  const told = (k, secs, each) => until(k, async () => { const bad = reports.find((r) => r.error); if (bad) throw new Error(bad.error); await each?.(); return reports.some((r) => k in r); }, secs);
  // Face ID, as at every opening: turned on, the app closed, opened again
  await script("mobile: enrollBiometric", { isEnabled: true }); await told("faceOn", 300).catch((e) => { shot("face-0-never"); throw e; }); await script("mobile: terminateApp", { bundleId: ID }); await script("mobile: launchApp", { bundleId: ID });
  await told("locked", 60); assert.ok(reports.find((r) => r.locked).button, "a button for Face ID"); await sleep(1500); shot("face-1-asks"); 
  // "Do you want to allow Face ID?" the first time; its sheet has buttons as well, and those are left alone
  const allow = async () => { const b = await script("mobile: alert", { action: "getButtons" }).catch(() => []); if (b.length) console.log("   asked:", b); const yes = b.find((n) => /^(OK|Allow)$/.test(n)); if (yes) { await script("mobile: alert", { action: "accept", buttonLabel: yes }); await sleep(1500); shot("face-2-asks"); } };
  await told("faced", 60, async () => { await allow(); await script("mobile: sendBiometricMatch", { type: "faceId", match: true }); await sleep(1500); }).catch((e) => { shot("face-3-never"); throw e; }); assert.deepEqual(reports.find((r) => r.faced).toasts, []); step("Face ID opens the app when it is opened again");
  await until("the photo is open", () => { const bad = reports.find((r) => r.error); if (bad) throw new Error(bad.error); return where; }, 300).catch((e) => { sim("io", phone.udid, "screenshot", "phone-shots/photo-0-never.png"); throw e; });
  const rest = async () => { let was; do { was = JSON.stringify(where); await sleep(700); } while (was !== JSON.stringify(where)); return where; };
  // a finger: where it comes down, after how long (ms), and where it goes; [x, y, ms] is a place to move to, [ms] is holding still
  const fingers = (...all) => ask(`/session/${sessionId}/actions`, { actions: all.map(([x, y, after, ...path], i) => ({ type: "pointer", id: `f${i}`, parameters: { pointerType: "touch" }, actions: [
    { type: "pointerMove", duration: 0, x: Math.round(x), y: Math.round(y) }, { type: "pause", duration: after }, { type: "pointerDown", button: 0 }, ...path.map((p) => (p.length === 1 ? { type: "pause", duration: p[0] } : { type: "pointerMove", duration: p[2], x: Math.round(p[0]), y: Math.round(p[1]) })), { type: "pointerUp", button: 0 }] })) });
  let read = 0; const seen = () => { const l = fingersSeen.slice(read); read = fingersSeen.length; const key = l.filter((t, n) => t[0] !== "move" || n < 8 || n % 12 === 0 || l[n + 1]?.[0] !== "move"); console.log("   touches:", key.map((t) => t.join(" ")).join(" | ").slice(0, 1500)); };
  const fit = await rest(), wrong = []; console.log("   fit:", JSON.stringify(fit)); shot("photo-1-fit"); const check = (ok, what) => { step(`${ok ? "ok" : "WRONG"}: ${what}`); if (!ok) wrong.push(what); };
  const px = (n) => Math.round(n);
  // a place in the picture that was between the fingers at the start: how far from between them it is at the end
  const held = (what, was, now, from, to) => { const x = now.x + ((from[0] - was.x) / was.w) * now.w - to[0], y = now.y + ((from[1] - was.y) / was.h) * now.h - to[1]; check(Math.hypot(x, y) < 20, `${what}: ${(now.w / was.w).toFixed(2)} times as big, the place under the fingers is ${px(x)}, ${px(y)} px off`); console.log("   asked:", from.map(px), to.map(px)); seen(); };

  // Both fingers of a pair come down and leave together here: with anything else the tool sends one of them to the corner of the
  // screen. One after the other, one sliding first, one staying: e2e/run.mjs, in Chrome.
  // 0: the whole screen, and one tap for the controls (and the clock: look at the pictures)
  { const { screen, stage } = reports.find((r) => r.open); check(stage.x === 0 && stage.y === 0 && stage.width === screen[0] && stage.height === screen[1] && screen[1] === screen[3], `the stage is the screen: ${stage.width} x ${stage.height} of ${screen}`);
    const tap = () => script("mobile: tap", { x: px(fit.x + fit.w / 2), y: px(fit.y + fit.h / 2) }); await tap(); await sleep(1200); check((await rest()).bare, "one tap hides the controls"); shot("photo-1b-bare"); await tap(); await sleep(1200); check(!(await rest()).bare, "the next shows them"); }
  // 1: right of the middle, both drift down
  { const x = fit.x + fit.w * 0.68, y = fit.y + fit.h * 0.4; await fingers([x - 20, y, 0, [150], [x - 85, y + 20, 700], [300]], [x + 20, y, 0, [150], [x + 85, y + 20, 700], [300]]); held("pinch", fit, await rest(), [x, y], [x, y + 20]); shot("photo-2-pinch"); }
  // 2: one finger moves it, at once and after holding still
  for (const [by, hold] of [[140, 50], [-140, 50], [-90, 900], [80, 900]]) { const was = await rest(), x = by > 0 ? 110 : 270; await fingers([x, 480, 0, [hold], [x + by, 480, 500], [300]]); const now = await rest(); check(Math.abs(now.x - was.x - by) < 30 && Math.abs(now.w - was.w) < 2, `one finger ${by} after ${hold} ms: the picture went ${px(now.x - was.x)}, size ${px(now.w - was.w)}`); }
  // 3: a little closer together again, on the left, so that no edge of the picture comes into view (it would go to the screen's)
  { const was = await rest(); await fingers([60, 300, 0, [150], [69, 300, 600], [300]], [180, 300, 0, [150], [171, 300, 600], [300]]); held("closing two fingers", was, await rest(), [120, 300], [120, 300]); shot("photo-3-closer"); }
  // 4: two taps put it back; then a finger that comes down on the arrow
  await ask(`/session/${sessionId}/execute/sync`, { script: "mobile: doubleTap", args: [{ x: px(fit.x + fit.w / 2), y: px(fit.y + fit.h / 2) }] }); { const was = await rest(); check(Math.abs(was.w - fit.w) < 2, "two taps make it fit again"); const a = was.arrow, x = a.x + a.w / 2, y = a.y + a.h / 2, side = x > fit.x + fit.w / 2 ? -1 : 1;
    await fingers([x, y, 0, [150], [x, y, 700], [300]], [x + side * 70, y, 0, [150], [x + side * 175, y, 700], [300]]); held("one finger on the arrow", was, await rest(), [x + side * 35, y], [x + side * 87.5, y]); shot("photo-4-arrow"); }
  // 5: back to the whole picture, a little swipe that returns, and one that goes on
  await script("mobile: doubleTap", { x: px(fit.x + fit.w / 2), y: px(fit.y + fit.h / 2) }); await rest(); if ((await rest()).w > fit.w + 2) await script("mobile: doubleTap", { x: px(fit.x + fit.w / 2), y: px(fit.y + fit.h / 2) });
  { const was = (await rest()).name; await fingers([200, 480, 0, [60], [240, 480, 300], [400]]); check((await rest()).name === was && Math.abs((await rest()).x - fit.x) < 2, "a little swipe comes back"); const to = was === "Grid.png" ? "Other.png" : "Grid.png";
    for (const x of [300, 90]) if ((await rest()).name === was) await fingers([x, 480, 0, [60], [390 - x, 480, 250], [50]]); await sleep(900); check((await rest()).name === to && Math.abs((await rest()).x - fit.x) < 2, `a swipe goes to ${to}: ${where.name}, ${px(where.x)}`); shot("photo-5-swiped"); }
  assert.deepEqual(wrong, []);
}

async function iphone() {
  assert.ok(readdirSync(app).some((n) => { try { return readFileSync(join(app, n)).includes("http://127.0.0.1:8970"); } catch { return false; } }), "this app was not built for the test: it would talk to the real server");
  const phone = anIphone(); step(phone.name); sim("shutdown", "all");   // the photo round may have left it on, and the app signed in without a limit
  sim("boot", phone.udid); sim("bootstatus", phone.udid, "-b"); sim("uninstall", phone.udid, ID); sim("install", phone.udid, app); sim("launch", phone.udid, ID); await sleep(8000); sim("io", phone.udid, "screenshot", "phone-shots/iphone.png"); sim("terminate", phone.udid, ID);
  const dir = join(sim("get_app_container", phone.udid, ID, "data"), "Library/Application Support", ID, "vault-uploads"); mkdirSync(dir, { recursive: true });
  // as src/upload.rs leaves it
  const queue = (size) => { const id = randomBytes(16).toString("hex"), data = randomBytes(size), up = join(dir, `${id}.up`); mkdirSync(up); for (let at = 0; at < size; at += 4194304) writeFileSync(join(up, String(at)), data.subarray(at, at + 4194304)); writeFileSync(join(up, "head.json"), JSON.stringify({ size: String(size), meta: "m" })); return { id, data, up }; };
  const a = queue(20_000_003), b = queue(3_000_000); writeFileSync(join(dir, "config.json"), JSON.stringify({ session: "made-up", paused: false, rate: 4000, rev: 1 }));
  const done = async (x) => (await listed()).find((f) => f.id === x.id)?.done, came = async (x) => assert.ok(Buffer.from(await (await fetch(`http://127.0.0.1:8970/api/files/${x.id}/data`, { headers: me })).arrayBuffer()).equals(x.data), "byte for byte");
  sim("launch", phone.udid, ID); await until("parts arrive", () => bySystem > 0, 40); await sleep(3000);   // on the list only once a whole part is there, and they may all come side by side
  assert.ok(!(await done(a)), "not done before it is closed"); sim("terminate", phone.udid, ID); step("closed in the middle");
  down = true; files.closeAllConnections(); await sleep(4000); down = false;
  await until("iOS finishes without the app", async () => await done(a) && await done(b), 400);   // a simulator on a busy machine is slow
  await came(a); await came(b); step("iOS uploaded both without the app, byte for byte");
  sim("launch", phone.udid, ID); await until("the app hears of it", () => [a, b].every((x) => existsSync(join(dir, `${x.id}.status`)) && !existsSync(x.up)), 40);
  assert.deepEqual([a, b].map((x) => readFileSync(join(dir, `${x.id}.status`), "utf8")), ["200", "200"]); step("and the app hears of it when it opens");

  // the app itself: phone-page.js signs in, adds a file, adds a film and plays it while it is only online
  sim("terminate", phone.udid, ID); sim("uninstall", phone.udid, ID); sim("install", phone.udid, app); go = "yes"; bySystem = byPage = 0; sim("launch", phone.udid, ID);
  const heard = (k) => { const bad = reports.find((r) => r.error); if (bad) { sim("io", phone.udid, "screenshot", "phone-shots/iphone-failed.png"); throw Object.assign(new Error(bad.error), { stop: true }); } return reports.find((r) => k in r); };
  const wait = async (k, secs) => { const t = Date.now(); while (!heard(k)) { if (Date.now() - t > secs * 1000) { sim("io", phone.udid, "screenshot", "phone-shots/iphone-failed.png"); throw new Error(`the page never said: ${k}`); } await sleep(400); } return heard(k); };
  await wait("added", 90); await wait("uploaded", 90); assert.ok(bySystem > 0 && byPage === 0, `iOS uploads, not the page (${bySystem}, ${byPage})`); step("what is added in the app is handed to iOS and uploaded");
  await wait("held", 60); await sleep(6000); assert.ok(!(await ofSize(9 * 1048576))?.done, "paused by hand, it stays here"); sim("io", phone.udid, "screenshot", "phone-shots/iphone-transfers.png"); release = true; await wait("resumed", 90); assert.ok((await ofSize(9 * 1048576))?.done); step("one upload pauses and resumes in iOS's own uploader");
  const p = await wait("plays", 150); sim("io", phone.udid, "screenshot", "phone-shots/iphone-film.png"); const size = readFileSync(film).length;
  step(`a film plays after ${p.plays} s with ${(p.served / 1e6).toFixed(1)} of ${(size / 1e6).toFixed(1)} MB here`); assert.match(p.src, /^http:\/\/127\.0\.0\.1:\d+\//, "from pieces"); assert.ok(p.served < size * 0.8, "it didn't wait for the whole film");
  await wait("moved", 60); step("and from where it is moved to");
}
/** The app as people get it, shrunk: opens, signs in, and Android's own uploader takes a file. The page does it (phone-page.js): nothing can look into this build. */
async function asReleased() {
  const adb = (...a) => run("adb", ...a), sh = (c) => adb("shell", c), shot = (n) => writeFileSync(`phone-shots/${n}.png`, execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1e8 }));
  adb("wait-for-device"); adb("install", "-r", app); adb("reverse", "tcp:8970", "tcp:8970"); adb("reverse", "tcp:8971", "tcp:8971"); adb("logcat", "-b", "crash", "-c");
  go = typeof go === "string" ? "yes" : true; sh(`am start -n ${ID}/.MainActivity`);
  const alive = () => { const crash = sh("logcat -d -b crash"); if (crash.includes(ID)) throw Object.assign(new Error(crash.slice(0, 3000)), { stop: true }); const bad = reports.find((r) => r.error); if (bad) throw Object.assign(new Error(bad.error), { stop: true }); };
  const said = async (k, secs) => { for (const t = Date.now(); !reports.some((r) => k in r); await sleep(500)) { alive(); if (Date.now() - t > secs * 1000) { shot("release-failed"); throw new Error(`the page never said: ${k}`); } } };
  await sleep(6000); alive(); step("the shrunk app opens"); await said("added", 240); await said("uploaded", 180); shot("release"); alive();
  assert.ok(bySystem > 0 && byPage === 0, `Android uploads, not the page (${bySystem}, ${byPage})`); step("and Android's own uploader works in it");
}
let bad = 0;
try { await (({ android, photo, release: asReleased })[what] ?? iphone)(); console.log(`${what}: all good`); }
catch (e) {
  bad = 1; console.error(e, { bySystem, byPage }); console.error(await listed().catch(() => "no list"));
  try { if (what === "android" || what === "release") { writeFileSync("phone-shots/failed.png", execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1e8 })); console.error(run("adb", "shell", "logcat -d | grep -iE 'vaultfiles|WM-|AndroidRuntime' | grep -vE 'NetworkFactory|ConnectivityService|AppsFilter|tiktok|dialer' | tail -130")); } else console.error(run("xcrun", "simctl", "spawn", "booted", "log", "show", "--last", "4m", "--style", "compact", "--predicate", `process CONTAINS[c] "vault" OR (process == "nsurlsessiond" AND eventMessage CONTAINS "vaultfiles")`).split("\n").slice(-60).join("\n")); } catch { /* nothing more to tell */ }
}
process.exit(bad);
