// The whole app in real browsers against a local server with made-up accounts: node e2e/run.mjs [chromium|webkit] [picture folder] [more|explorer|moves|swipes]
// Four rounds, made to run side by side: the first; `more` (PDF, a file too big for memory, passkey, new PIN, recovery code);
// `explorer` (folders, move, copy, paste, keys, dragging, editing text files as they are); `moves` (saved first, pause and resume).
// Needs playwright-core (PW=<path to it>) and openssl; build the app first (node build.mjs).
import { createServer } from "node:https";
import { createServer as plain, request } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createFilesServer } from "../server/server.ts";

const pw = createRequire(import.meta.url)(process.env.PW || "playwright-core");
const round = process.argv[4];
const kind = process.argv[2] || "chromium", shots = process.argv[3];
const tmp = mkdtempSync(join(tmpdir(), "vfe-")), dist = new URL("../dist/", import.meta.url);
if (shots) mkdirSync(shots, { recursive: true });
const listen = (s) => new Promise((ok) => s.listen(0, "127.0.0.1", () => ok(s.address().port)));

const accounts = plain((q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ account: { email: Buffer.from((q.headers.authorization ?? "").slice(7), "hex").toString() } })); });
let api;
const makeFiles = async (webOrigin) => createFilesServer({ webOrigin, dataDir: join(tmp, "data"), blobDir: join(tmp, "blobs"), accountUrl: `http://127.0.0.1:${await listen(accounts)}`, owners: ["maro@x.dev"], keepFree: 0 });
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".woff2": "font/woff2" };
const arrived = [];   // [time, bytes] of upload pieces, as they come in
let down = false, slowly = false;     // marobotic.dev "unreachable"; downloads trickle
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(tmp, "k.pem"), "-out", join(tmp, "c.pem"), "-days", "2", "-subj", "/CN=localhost"], { stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
const site = createServer({ key: readFileSync(join(tmp, "k.pem")), cert: readFileSync(join(tmp, "c.pem")) }, (q, r) => {
  const path = new URL(q.url, "http://x").pathname;
  if (path.startsWith("/api/")) {
    if (down) return void q.socket.destroy();
    const up = request({ host: "127.0.0.1", port: api, path: q.url, method: q.method, headers: q.headers }, (a) => { r.writeHead(a.statusCode, a.headers); if (q.method !== "GET" || !/\/data$/.test(path)) return void a.pipe(r); r.setMaxListeners(0); void (async () => { for await (const c of a) { served += c.length; if (!r.write(c)) await new Promise((ok) => { r.once("drain", ok); r.once("close", ok); }); if (slowly) await new Promise((ok) => setTimeout(ok, 25)); if (r.destroyed) return void a.destroy(); } r.end(); })().catch(() => r.destroy()); });
    up.on("error", () => r.destroy());
    if (q.method === "PUT" && path.endsWith("/data")) q.on("data", (c) => arrived.push([performance.now(), c.length]));
    return void q.pipe(up);
  }
  if (path === "/auth/config") { r.writeHead(200, { "content-type": "application/json" }); return void r.end('{"recaptcha":null}'); }
  if (path === "/auth/login") { let b = ""; q.on("data", (c) => (b += c)); return void q.on("end", () => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ session: Buffer.from(JSON.parse(b).email).toString("hex") })); }); }
  const f = new URL(`.${path === "/" ? "/index.html" : path}`, dist);
  if (!existsSync(f)) { r.writeHead(404); return void r.end(); }
  r.writeHead(200, { "content-type": MIME[extname(f.pathname)] ?? "application/octet-stream", "content-security-policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-src 'self'" });
  r.end(readFileSync(f));
});
const url = `https://localhost:${await listen(site)}/`, files = await makeFiles(url.slice(0, -1));
api = await listen(files);

// a profile of its own per device: Safari has no file storage in the private windows a plain test context is
const open = [], launch = kind === "chromium" ? { channel: "chrome", args: ["--disable-gpu", "--ignore-certificate-errors"] } : {};
const problems = [], toasts = [];
let served = 0;   // bytes of files read from the server
async function device(viewport, name) {
  const cx = await pw[kind].launchPersistentContext(join(tmp, `profile-${name}`), { ...launch, viewport, ignoreHTTPSErrors: true, acceptDownloads: true, hasTouch: viewport.width < 500 });
  open.push(cx);
  const page = cx.pages()[0] ?? await cx.newPage();
  await cx.addInitScript(() => new MutationObserver((l) => l.forEach((m) => m.addedNodes.forEach((n) => { if (n.classList?.contains("m-toast")) console.info(`toast: ${n.textContent}`); }))).observe(document, { childList: true, subtree: true }));
  watch(page, name); cx.setDefaultTimeout(15_000);
  await page.goto(url);
  return page;
}
function watch(page, name) {
  page.on("console", (m) => { if (m.text().startsWith("toast: ")) toasts.push(`${name} ${m.text()}`); });
  page.on("pageerror", (e) => problems.push(`${name}: ${e.message}`));
  page.on("console", (m) => {   // Safari says "access control checks" of a request that a reload cut off; all of them are to the page's own address
  if (m.type() === "error" && !/Failed to load resource|ERR_|net::|localhost:\d+\/api\/\S+ due to access control checks/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
}
const shot = async (p, n) => { if (shots) await p.screenshot({ path: join(shots, `${n}.png`) }); };
const pin = async (p, digits) => { for (const d of digits) await p.locator(".pad").getByText(d, { exact: true }).click(); };
async function signIn(p) {
  await p.locator('input[type=email]').fill("maro@x.dev"); await p.locator('input[type=password]').fill(password);
  await p.getByRole("button", { name: "Sign in", exact: true }).click();
}
const twoPins = async (p, d) => { await p.getByText("Choose a PIN").waitFor(); await pin(p, d); await p.getByText("Once more").waitFor(); await pin(p, d); await p.locator(".bar.main").waitFor(); };
/** A new device: signed in with the password, it asks for the PIN the account has. */
const samePin = async (p, d) => { await p.getByText("Your PIN", { exact: true }).waitFor(); await pin(p, d); await p.locator(".bar.main").waitFor(); };
const put = async (p, menu, list) => { await p.getByRole("button", { name: "Add", exact: true }).click(); const [c] = await Promise.all([p.waitForEvent("filechooser"), p.getByRole("menuitem", { name: menu }).click()]); await c.setFiles(list); };
const card = (p, n) => p.locator(".file", { hasText: n });
/** A double click, or a tap on the phone. */
const enter = async (p, n) => ((await p.evaluate(() => innerWidth < 500)) ? card(p, n).locator(".pic").tap() : card(p, n).locator(".pic").dblclick());
const said = (p, n, re, timeout = 60_000) => card(p, n).locator("small").filter({ hasText: re }).waitFor({ timeout });
const step = (s) => console.log(`  ${s}`);
let code = 0, password = "correct horse";
async function second() {
  const a = await device({ width: 1100, height: 800 }, "C");
  if (kind === "chromium") {   // a made-up Windows Hello
    const cdp = await a.context().newCDPSession(a);
    await cdp.send("WebAuthn.enable"); await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true } });
  }
  await signIn(a); await a.getByText("Keep this code").waitFor();
  const recovery = (await a.locator(".code span").allTextContents()).join("-");
  await a.getByRole("button", { name: "I saved it" }).click(); await twoPins(a, "804215");
  if (kind === "chromium") {
    const settings = () => a.getByRole("button", { name: "Settings" }).click();
    await settings(); await a.getByRole("button", { name: "Add a passkey" }).click(); await a.getByText(/^Chrome on/).waitFor(); await a.waitForTimeout(200); await shot(a, "12-passkeys");
    await a.locator(".set", { hasText: "PIN" }).getByRole("button", { name: "Remove" }).click(); await a.getByRole("button", { name: "Continue" }).click(); await a.getByText("opens only with a passkey").waitFor(); await a.locator(".m-overlay").waitFor({ state: "detached" });
    assert.ok(!(await a.evaluate(() => localStorage.getItem("vf.me"))).includes('"pin"'));
    await a.goBack(); await a.getByRole("button", { name: "Lock" }).click(); await a.getByRole("button", { name: "Open with your passkey" }).waitFor(); await shot(a, "13-passkey-lock"); await a.getByRole("button", { name: "Open with your passkey" }).click(); await a.locator(".bar.main").waitFor();
    await settings(); await a.getByRole("button", { name: "Sign out" }).click(); await a.locator(".m-modal").getByRole("button", { name: "Sign out" }).click();
    await a.getByRole("button", { name: "Sign in with a passkey" }).click(); await a.locator(".bar.main").waitFor();
    await settings(); await a.getByRole("button", { name: "Set", exact: true }).click(); await samePin(a, "804215");
    step("a passkey signs in and opens, also with no PIN at all");
  }
  await a.evaluate(() => localStorage.setItem("vf.set", JSON.stringify({ rate: 0 }))); await a.reload(); await a.getByText("Forgot PIN").waitFor(); await pin(a, "804215"); await a.locator(".bar.main").waitFor();
  const objs = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>", "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<<>>>>", "<</Length 27>>stream\n1 0 0 rg 50 50 200 100 re f\n\nendstream"];
  let pdf = "%PDF-1.4\n"; const at = objs.map((o, i) => { const n = pdf.length; pdf += `${i + 1} 0 obj${o}endobj\n`; return n; }), x = pdf.length;
  pdf += `xref\n0 5\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size 5/Root 1 0 R>>\nstartxref\n${x}\n%%EOF`;
  const w = (n, d) => { const p = join(tmp, n); writeFileSync(p, d); return p; };
  const huge = randomBytes(60 * 1024 * 1024 + 7);
  await put(a, "Files", [w("Paper.pdf", pdf), w("Huge.bin", huge)]);
  await card(a, "Huge.bin").waitFor(); rmSync(join(tmp, "Huge.bin"));   // gone here the moment it shows there
  await said(a, "Huge.bin", /On this device/); await said(a, "Paper.pdf", /On this device/);
  const many = [1, 2, 3, 4].map((n) => w(`Lot ${n}.bin`, randomBytes(25 * 1024 * 1024)));
  await put(a, "Files", many); await a.getByText(/^Encrypting/).waitFor(); await a.getByRole("button", { name: "Lock" }).click(); await a.getByText("Forgot PIN").waitFor(); await pin(a, "804215");
  for (const n of [1, 2, 3, 4]) await card(a, `Lot ${n}.bin`).waitFor();
  step("a file is safe once it shows, and a lock while adding loses none");
  // closed in the middle, the way 0.2.0 left it: one whole but failed, one half saved
  const left = (ids) => a.evaluate(async (ids) => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("sealed"); return Promise.all(ids.map(async (id) => (await (await d.getFileHandle(id)).getFile()).size)).catch((e) => e.name); }, ids);
  const made = await a.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open("vault-files"); r.onsuccess = () => ok(r.result); }), d = await (await navigator.storage.getDirectory()).getDirectoryHandle("sealed");
    const all = (s) => new Promise((ok) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => ok(r.result); }), f = (await all("files")).find((x) => x.size > 1e7);
    const save = async (id, bytes, state) => { const w = await (await d.getFileHandle(id, { create: true })).createWritable(); await w.write(bytes); await w.close(); await new Promise((ok) => { const t = db.transaction("queue", "readwrite"); t.objectStore("queue").put({ id, size: f.size, meta: f.meta, thumb: null, state, got: 0, added: Date.now() }, id); t.oncomplete = ok; }); };
    const bytes = await (await (await d.getFileHandle(f.id)).getFile()).arrayBuffer(); await save("a".repeat(32), bytes, "failed"); await save("b".repeat(32), bytes.slice(0, 9e6), "sealing"); return f.size;
  });
  const sent = async () => (await (await fetch(`http://127.0.0.1:${api}/api/files`, { headers: { authorization: "Bearer " + Buffer.from("maro@x.dev").toString("hex") } })).json()).files;
  for (const again of [0, 1]) { await a.reload(); await a.getByText("Forgot PIN").waitFor(); await a.waitForTimeout(1500); assert.equal((await left(["b".repeat(32)]))[0], 9e6, "the half stays"); }
  for (let n = 0; ; n++) { if ((await sent()).find((f) => f.id === "a".repeat(32))?.done) break; assert.ok(n < 60, "the failed one goes up, still locked"); await a.waitForTimeout(250); }
  assert.ok(!(await sent()).some((f) => f.id === "b".repeat(32))); assert.ok(made); await pin(a, "804215"); await a.locator(".bar.main").waitFor();
  for (const n of [1, 2, 3, 4]) await said(a, `Lot ${n}.bin`, /On this device/);
  await a.getByRole("button", { name: "Settings" }).click(); await a.getByRole("button", { name: "Sign out" }).click(); await a.getByText("1 file isn't uploaded yet and would be lost.").waitFor(); await a.locator(".m-modal").getByRole("button", { name: "Cancel" }).click(); await a.locator(".m-modal").waitFor({ state: "detached" }); await a.goBack(); await a.locator(".bar.main").waitFor();
  step("after a stop in the middle: what failed goes up behind the PIN, and half a file is kept");
  // five minutes of sound, 53 MB
  const secs = 300, wav = Buffer.alloc(44 + secs * 176400); wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(176400, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let n = 44; n < wav.length; n += 4) { const v = Math.round(Math.sin(n / 400) * 3000); wav.writeInt16LE(v, n); wav.writeInt16LE(v, n + 2); }
  await put(a, "Files", [w("Long song.wav", wav)]); await said(a, "Long song.wav", /On this device/);
  await card(a, "Long song.wav").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Remove from this device" }).click(); await said(a, "Long song.wav", /Online only/);
  served = 0; await enter(a, "Long song.wav"); await a.waitForFunction(() => document.querySelector(".player audio")?.currentTime > 0.5);
  step(`music plays with ${(served / 1e6).toFixed(1)} of ${(wav.length / 1e6).toFixed(0)} MB here`); assert.ok(served < wav.length * 0.7, "it didn't wait for the whole file");
  await a.getByText(/\/ 5:00/).waitFor(); await a.getByLabel("Place in the music").fill("800"); await a.waitForFunction(() => { const v = document.querySelector(".player audio"); return v.currentTime > 240.3 && !v.paused; });
  await a.keyboard.press("ArrowLeft"); await a.waitForFunction(() => { const t = document.querySelector(".player audio").currentTime; return t > 229 && t < 239; });
  await a.keyboard.press("k"); await a.getByRole("button", { name: "Play", exact: true }).waitFor(); await shot(a, "21-music"); await a.goBack(); await a.locator(".player").waitFor({ state: "detached" });
  await said(a, "Long song.wav", /Online only/); step("it seeks, skips and pauses, and nothing was downloaded to keep");
  await enter(a, "Paper.pdf");
  await a.waitForFunction(() => { const c = document.querySelector(".pdf canvas"); if (!c?.width) return false; const d = c.getContext("2d").getImageData(c.width / 2, c.height / 2, 1, 1).data; return d[0] > 200 && d[1] < 60; });
  await a.goBack(); step("a PDF is drawn");
  // the copy here goes, so this is the download, and opening through the disk
  await card(a, "Huge.bin").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Remove from this device" }).click(); await said(a, "Huge.bin", /Online only/);
  await card(a, "Huge.bin").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Save outside" }).click();
  const [dl] = await Promise.all([a.waitForEvent("download"), a.getByRole("button", { name: "Save", exact: true }).click()]);
  assert.equal(createHash("sha256").update(readFileSync(await dl.path())).digest("hex"), createHash("sha256").update(huge).digest("hex"));
  step("60 MB comes back byte for byte");
  await a.getByRole("button", { name: "Settings" }).click(); await a.getByRole("button", { name: "Change" }).click(); await twoPins(a, "517390");
  await a.waitForTimeout(500); await a.getByRole("button", { name: "Lock" }).click(); await pin(a, "804215"); await a.getByText("Wrong PIN").waitFor(); await pin(a, "517390"); await a.locator(".bar.main").waitFor();
  step("a new PIN replaces the old one");
  password = "another password"; const b = await device({ width: 390, height: 800 }, "D");
  await signIn(b); await b.getByLabel("Recovery code").fill("AAAA"); await b.getByRole("button", { name: "Open my files" }).click(); await b.getByText("doesn\x27t open these files").waitFor();
  await b.getByLabel("Recovery code").fill(recovery); await b.getByRole("button", { name: "Open my files" }).click();
  await b.getByText("Your PIN", { exact: true }).waitFor(); await shot(b, "24-your-pin"); await pin(b, "804215"); await b.getByText("Wrong PIN").waitFor(); await samePin(b, "517390"); await said(b, "Paper.pdf", /Online only/);
  step("after a password reset the recovery code opens the files, and the PIN is the account's");
  await b.getByRole("button", { name: "Settings" }).click(); await b.getByRole("button", { name: "Change" }).click(); await twoPins(b, "739105");
  const lock = async () => { await a.getByRole("button", { name: "Lock" }).click(); await a.getByText("Forgot PIN").waitFor(); }, opens = async (d) => { await pin(a, d); await a.locator(".bar.main").waitFor(); };
  await lock(); await pin(a, "739105"); await a.getByText("still has its old one").waitFor(); await shot(a, "25-old-pin"); await opens("517390"); await a.getByText("same PIN as your others").waitFor();
  await lock(); await opens("739105"); await lock(); await pin(a, "517390"); await a.getByText("Wrong PIN", { exact: true }).waitFor(); await opens("739105"); step("a PIN changed on one device is the other's too, once it was open");
  // as 0.4.1 left it: the account has no PIN, each device its own
  const record = (drop) => a.evaluate(async (drop) => { const headers = { authorization: `Bearer ${JSON.parse(localStorage.getItem("vf.me")).session}`, "content-type": "application/json" }, r = await (await fetch("/api/key", { headers })).json(); if (drop) { delete r.key.pin; await fetch("/api/key", { method: "PUT", headers, body: JSON.stringify({ base: r.rev, key: r.key }) }); const me = JSON.parse(localStorage.getItem("vf.me")); delete me.same; localStorage.setItem("vf.me", JSON.stringify(me)); } return JSON.stringify(r.key); }, drop);
  await record(true); await a.reload(); await a.getByText("Forgot PIN").waitFor(); await opens("739105"); for (let n = 0; !(await record()).includes('"pin"'); n++) { assert.ok(n < 50, "the account has it now"); await a.waitForTimeout(200); }
  assert.ok(!(await record()).includes("739105")); await said(a, "Paper.pdf", /./); step("a PIN from before becomes the account's, sealed, and every file is still there");
  await lock(); await a.getByRole("button", { name: "Forgot PIN" }).click(); await signIn(a); await twoPins(a, "264915"); step("a forgotten PIN is replaced after signing in");
  assert.deepEqual(problems, []); console.log(`${kind}, second round: all good`);
}
/** Photos side by side: they go with the finger, and the next one is here before it is asked for. */
async function swipes() {
  const a = await device({ width: 390, height: 800 }, "S");
  await signIn(a); await a.getByRole("button", { name: "I saved it" }).click(); await twoPins(a, "804215");
  const unlock = async () => { await a.getByText("Forgot PIN").waitFor(); await pin(a, "804215"); await a.locator(".bar.main").waitFor(); };
  await a.evaluate(() => localStorage.setItem("vf.set", JSON.stringify({ rate: 0, keep: false }))); await a.reload(); await unlock();   // only online once uploaded
  const shots = await a.evaluate(async () => { const out = []; for (let n = 1; n <= 5; n++) { const c = document.createElement("canvas"), x = c.getContext("2d"); c.width = 1200; c.height = 1600; for (let i = 0; i < 400; i++) { x.fillStyle = `hsl(${n * 70 + (i % 9) * 3} 60% ${30 + (i % 7) * 5}%)`; x.fillRect((i % 20) * 60, Math.floor(i / 20) * 80, 60, 80); } x.fillStyle = "#fff"; x.font = "600px sans-serif"; x.fillText(String(n), 400, 1000); const b = await new Promise((r) => c.toBlob(r, "image/png")); out.push(await new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result.split(",")[1]); f.readAsDataURL(b); })); } return out; });
  await put(a, "Files", shots.map((b, n) => { const p = join(tmp, `P${n + 1}.png`); writeFileSync(p, Buffer.from(b, "base64")); return p; }));
  for (let n = 1; n <= 5; n++) await said(a, `P${n}.png`, /Online only/);
  const title = (n) => a.locator(".page.media h1", { hasText: `P${n}.png` }).waitFor({ timeout: 6000 }).catch(async (e) => { console.log("   fingers:", await a.evaluate(() => JSON.stringify(globalThis.fingers?.slice(-12)))); throw e; }), drawn = (n) => a.waitForFunction((n) => { const i = document.querySelector(".stage img.pswp__img"); return i?.alt === `P${n}.png` && i.naturalWidth === 1200 && !document.querySelector(".stage > .beside"); }, n);
  // every frame, whether a picture is in the stage at all
  await a.evaluate(() => { globalThis.empty = 0; globalThis.frames = 0; const look = () => { if (document.querySelector(".page.media") && globalThis.watch) { frames++; if (![...document.querySelectorAll(".stage :is(.beside img, .beside canvas, img.pswp__img)")].some((i) => i.tagName === "CANVAS" || i.complete && i.naturalWidth)) empty++; } requestAnimationFrame(look); }; look(); });
  const here = async (n) => { for (let t = 0; !/On this device/.test(await card(a, `P${n}.png`).locator("small").textContent()); t++) { assert.ok(t < 60, `P${n} is loaded ahead`); await a.waitForTimeout(100); } };
  await enter(a, "P2.png"); await title(2); await drawn(2); await here(3); await here(1); await a.waitForTimeout(400);
  assert.match(await card(a, "P4.png").locator("small").textContent(), /Online only/, "only the ones beside it"); step("the one after and the one before are loaded while a photo is open");
  down = true; await a.evaluate(() => { globalThis.watch = true; const t0 = performance.now(); globalThis.fingers = []; for (const n of ["touchstart", "touchmove", "touchend", "touchcancel"]) addEventListener(n, (e) => { fingers.push([n.slice(5), Math.round(e.timeStamp - t0), Math.round(performance.now() - t0), Math.round(e.changedTouches[0].clientX), document.querySelector(".stage")?.className].join(" ")); }, true); });
  if (kind === "chromium") {
    const cdp = await a.context().newCDPSession(a), touch = (type, ...p) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: p.map(([x, y], id) => ({ x, y, id })) });
    const drag = async (by, steps = 10) => { await touch("touchStart", [195, 400]); for (let n = 1; n <= steps; n++) { await touch("touchMove", [195 + (by * n) / steps, 400]); await a.waitForTimeout(16); } };
    const left = (s) => a.evaluate((s) => Math.round(document.querySelector(s).getBoundingClientRect().left), s);
    await drag(-60); await a.waitForTimeout(150); assert.ok(Math.abs(await left(".stage .pswp") + 52) <= 1, `it goes with the finger: ${await left(".stage .pswp")}`); await touch("touchEnd"); await a.waitForTimeout(400); assert.equal(await left(".stage .pswp"), 0); await title(2); assert.equal(await a.locator(".beside").count(), 0);
    await drag(-170); await a.waitForTimeout(60); assert.ok(Math.abs(await left(".stage .beside") - (390 + 24 - 162)) <= 1, "the next one right behind it"); assert.ok(await a.evaluate(() => document.querySelector(".beside canvas").width >= 390), "the picture itself, not the small one"); await shot(a, "40-swipe"); await touch("touchEnd");
    const t = Date.now(); await title(3); await drawn(3); step(`a swipe: it goes with the finger and the next photo is there ${Date.now() - t} ms after letting go, with no line`);
    await drag(60, 3); await touch("touchEnd"); await title(2); await drawn(2); step("a short quick one is enough, back too");
    // a busy phone: one movement is told of, and the rest as the finger leaves
    await a.evaluate(() => { const s = document.querySelector(".stage"), at = (type, x) => { const t = new Touch({ identifier: 1, target: s, clientX: x, clientY: 400 }); s.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === "touchend" ? [] : [t], changedTouches: [t] })); }; at("touchstart", 300); at("touchmove", 285); at("touchend", 120); }); await title(3); await drawn(3);
    await a.evaluate(() => { const s = document.querySelector(".stage"), at = (type, x) => { const t = new Touch({ identifier: 1, target: s, clientX: x, clientY: 400 }); s.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === "touchend" ? [] : [t], changedTouches: [t] })); }; at("touchstart", 100); at("touchend", 280); }); await title(2); await drawn(2); step("also when a busy phone tells of it late");
    await drag(40, 4); await touch("touchMove", [235, 400]); await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 235, y: 400, id: 0 }, { x: 295, y: 400, id: 1 }] }); for (let n = 1; n <= 12; n++) { await touch("touchMove", [235 - n * 5, 400], [295 + n * 5, 400]); await a.waitForTimeout(16); } await touch("touchEnd"); await a.waitForTimeout(500);
    await title(2); assert.ok(await a.evaluate(() => document.querySelector(".stage.near") && !document.querySelector(".beside") && !document.querySelector(".stage.moving")), "a second finger makes it a pinch"); await a.getByRole("button", { name: /%$/ }).click(); await a.waitForTimeout(400); step("a second finger makes it a pinch");
  } else { await a.getByRole("button", { name: "Next" }).click(); await title(3); await drawn(3); await a.getByRole("button", { name: "Previous" }).click(); await title(2); await drawn(2); }
  down = false; await a.getByRole("button", { name: "Previous" }).click(); await title(1); await drawn(1); assert.equal(await a.getByRole("button", { name: "Previous" }).count(), 0);
  for (const n of [2, 3, 4]) { await a.getByRole("button", { name: "Next" }).click(); await title(n); }   // faster than they load
  await drawn(4); await here(5); { const [f, e] = await a.evaluate(() => [frames, empty]); assert.ok(f > 30 && e === 0, `${e} of ${f} frames without a picture`); step(`${f} frames, none of them empty`); }
  await a.evaluate(() => { globalThis.watch = false; }); await a.goBack(); await a.locator(".page.media").waitFor({ state: "detached" });
  const before = served; await enter(a, "P3.png"); await drawn(3); await a.getByRole("button", { name: "Back", exact: true }).click(); await a.locator(".page.media").waitFor({ state: "detached" }); assert.equal(served, before, "nothing twice");
}
async function moves() {
  const a = await device({ width: 390, height: 800 }, "M"), w = (n, mb) => { const p = join(tmp, n); writeFileSync(p, randomBytes(mb * 1e6)); return p; };
  await signIn(a); await a.getByRole("button", { name: "I saved it" }).click(); await twoPins(a, "804215");
  const back = async () => { await a.goBack(); await a.locator(".page .bar h1", { hasText: "Transfers" }).waitFor({ state: "detached" }); }, open = async () => { await a.getByRole("button", { name: "Transfers", exact: true }).first().click(); await a.locator("h1", { hasText: "Transfers" }).waitFor(); };
  await open(); await a.getByText("Everything is uploaded").waitFor(); await shot(a, "30-transfers-empty"); await back();
  const settings = (o) => a.evaluate((o) => localStorage.setItem("vf.set", JSON.stringify(o)), o).then(() => a.reload()).then(() => a.getByText("Forgot PIN").waitFor()).then(() => pin(a, "804215")).then(() => a.locator(".bar.main").waitFor());
  // all of them here, and to be opened, before a byte of any goes up; a note among them doesn't go ahead either
  await settings({ rate: 0 }); arrived.length = 0;
  await put(a, "Files", [w("Big 1.bin", 40), w("Big 2.bin", 40), w("Note.txt", 0.001), w("Big 3.bin", 40)]);
  for (let n = 0; ; n++) { const sent = arrived.length, here = await a.locator(".file").count(); if (here === 4) break; assert.equal(sent, 0, `uploading with ${here} of 4 saved`); assert.ok(n < 3000); await a.waitForTimeout(5); }
  for (const n of ["Big 1.bin", "Big 2.bin", "Note.txt", "Big 3.bin"]) await said(a, n, /On this device/);
  step("all files are saved here before the first is uploaded");

  // one paused, the other goes on; then all
  await settings({ rate: 1000 }); await put(a, "Files", [w("One.bin", 1.5), w("Two.bin", 1.2)]); await said(a, "One.bin", /Uploading [1-9]/); await open();
  const row = (n) => a.locator(".move", { hasText: n }), says = (n, re) => row(n).locator("small").filter({ hasText: re }).waitFor({ timeout: 40_000 });
  await row("Two.bin").waitFor(); await shot(a, "31-transfers");
  await a.getByRole("button", { name: "Pause One.bin" }).click(); await says("One.bin", /Paused/); await a.waitForTimeout(600); const at = await row("One.bin").locator("small").textContent();
  await says("Two.bin", /^[1-9].* of .*kbps/); await shot(a, "32-one-paused"); assert.equal(await row("One.bin").locator("small").textContent(), at, "the paused one stands still");
  await a.reload(); await a.getByText("Forgot PIN").waitFor(); await pin(a, "804215"); await said(a, "One.bin", /Upload paused at [1-9]/); await open();   // also after the app was closed
  await a.getByRole("button", { name: "Pause all" }).click(); await says("Two.bin", /Uploads are paused/); await a.waitForTimeout(600); const n = arrived.length; await a.waitForTimeout(900); assert.equal(arrived.length, n, "nothing goes up");
  await a.getByRole("button", { name: "Resume all" }).click(); await row("Two.bin").waitFor({ state: "detached", timeout: 40_000 }); assert.match(await row("One.bin").locator("small").textContent(), /Paused/);
  await a.getByRole("button", { name: "Resume One.bin" }).click(); await a.getByText("Everything is uploaded").waitFor({ timeout: 40_000 }); await back(); await said(a, "One.bin", /On this device/);
  step("each upload pauses and resumes, and all of them together");

  // a download keeps what it has
  await card(a, "Big 1.bin").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Remove from this device" }).click(); await said(a, "Big 1.bin", /Online only/);
  slowly = true; served = 0; await card(a, "Big 1.bin").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Keep on this device" }).click(); await said(a, "Big 1.bin", /Downloading [1-9]/); await open();
  await a.getByRole("button", { name: "Pause Big 1.bin" }).click(); await says("Big 1.bin", /Paused/); await shot(a, "33-download-paused"); slowly = false; await a.waitForTimeout(300); const had = served; assert.ok(had < 39e6, "not all of it");
  await a.getByRole("button", { name: "Resume Big 1.bin" }).click(); await a.getByText("Everything is uploaded").waitFor(); await back(); await said(a, "Big 1.bin", /On this device/); assert.ok(served < 48e6, `it went on, not again: ${served}`);
  step("a download pauses and goes on from there");
}
async function explorer() {
  const a = await device({ width: 1200, height: 800 }, "E"), w = (n, d) => { const p = join(tmp, n); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, d); return p; };
  await signIn(a); await a.getByRole("button", { name: "I saved it" }).click(); await twoPins(a, "804215");
  const names = () => a.locator(".file b").allTextContents(), has = (list) => a.waitForFunction((l) => [...document.querySelectorAll(".file b")].map((x) => x.textContent).join("|") === l, list.join("|"));
  const key = (k) => a.keyboard.press(k), one = (n) => a.locator(".file").filter({ has: a.getByText(n, { exact: true }) }), pic = (n) => one(n).locator(".pic");
  const folder = async (n) => { await a.getByRole("button", { name: "Add", exact: true }).click(); await a.getByRole("menuitem", { name: "New folder" }).click(); await a.getByRole("textbox", { name: "Name" }).fill(n); await a.getByRole("button", { name: "Create" }).click(); await one(n).waitFor(); await a.locator(".m-overlay").waitFor({ state: "detached" }); };
  await folder("Work"); await folder("Home");
  await put(a, "Files", [w("b.bin", randomBytes(3000)), w("a10.bin", randomBytes(2000)), w("a9.bin", randomBytes(1000))]);
  await has(["Home", "Work", "a9.bin", "a10.bin", "b.bin"]); await said(a, "b.bin", /On this device/);
  // two steps back in one (Safari makes one step of two back() in a row), and one forward: the screen and the history stay together
  await pic("Work").dblclick(); await a.getByText("This folder is empty").waitFor(); await a.getByRole("button", { name: "Add", exact: true }).click(); await a.locator(".m-menu").waitFor();
  await a.evaluate(() => history.go(-2)); await has(["Home", "Work", "a9.bin", "a10.bin", "b.bin"]); await a.locator(".m-menu").waitFor({ state: "detached" });
  await a.evaluate(() => history.forward()); await a.waitForTimeout(300); await has(["Home", "Work", "a9.bin", "a10.bin", "b.bin"]);
  // cut and paste with the keyboard, into a folder in a folder
  await pic("Work").dblclick(); await a.getByText("This folder is empty").waitFor(); await folder("2026"); await a.goBack(); await has(["Home", "Work", "a9.bin", "a10.bin", "b.bin"]);
  await pic("a9.bin").click(); await pic("b.bin").click({ modifiers: ["Shift"] }); await a.getByText("3 selected").waitFor(); await shot(a, "14-selected");
  await pic("a10.bin").click({ modifiers: ["ControlOrMeta"] }); await key("Control+x"); await pic("Work").dblclick(); await pic("2026").dblclick(); await a.getByText("This folder is empty").waitFor(); await key("Control+v"); await has(["a9.bin", "b.bin"]); await shot(a, "15-in-a-folder");
  await a.locator(".crumbs").getByText("Work").click(); await has(["2026"]); await one("2026").getByText("2 items").waitFor(); await a.locator(".crumbs").getByText("All files").click(); await has(["Home", "Work", "a10.bin"]);
  await pic("Work").dblclick(); await pic("2026").dblclick(); await has(["a9.bin", "b.bin"]); await a.getByRole("button", { name: "Up one folder" }).click(); await has(["2026"]); await a.getByRole("button", { name: "Up one folder" }).click(); await has(["Home", "Work", "a10.bin"]);
  // a folder copied, without an upload; the copy lives on when the first is deleted
  await a.waitForTimeout(300); arrived.length = 0;
  await pic("Work").click(); await key("Control+c"); await key("Control+v"); await has(["Home", "Work", "Work (2)", "a10.bin"]); assert.equal(arrived.length, 0);
  await key("Escape"); await key("Escape");
  await pic("Work").click(); await key("Delete"); await a.getByRole("button", { name: "Delete" }).last().click(); await has(["Home", "Work (2)", "a10.bin"]);
  await pic("Work (2)").dblclick(); await pic("2026").dblclick(); await has(["a9.bin", "b.bin"]);
  await one("b.bin").getByLabel("More").click(); if (await a.getByRole("menuitem", { name: "Remove from this device" }).isVisible()) await a.getByRole("menuitem", { name: "Remove from this device" }).click(); else await key("Escape"); await said(a, "b.bin", /Online only/);
  await one("b.bin").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Save outside" }).click(); const [dl] = await Promise.all([a.waitForEvent("download"), a.getByRole("button", { name: "Save", exact: true }).click()]);
  assert.deepEqual(readFileSync(await dl.path()), readFileSync(join(tmp, "b.bin")));
  step("folders, cut, copy, paste; a copy needs no upload and outlives its original");
  // a folder can't go into itself; F2; up with Backspace
  await key("Backspace"); await has(["2026"]); await key("Backspace"); await has(["Home", "Work (2)", "a10.bin"]);
  await pic("Work (2)").click(); await key("Control+x"); await pic("Work (2)").dblclick(); await key("Control+v"); await a.getByText("can't be moved into itself").waitFor(); await key("Escape"); await key("Backspace"); await has(["Home", "Work (2)", "a10.bin"]);
  await pic("a10.bin").click(); await key("F2"); await a.getByRole("textbox", { name: "Name" }).fill("z.bin"); await a.getByRole("button", { name: "Save" }).click(); await has(["Home", "Work (2)", "z.bin"]);
  await pic("z.bin").dragTo(pic("Home")); await has(["Home", "Work (2)"]); await one("Home").getByText("1 item").waitFor();
  // a picture is dragged as a file of the vault, not as a picture of the page: nothing is added, no "Drop to add", no box left behind
  const png = await a.evaluate(() => { const c = document.createElement("canvas"); c.width = 900; c.height = 300; const x = c.getContext("2d"); x.fillStyle = "#4a8"; x.fillRect(0, 0, 900, 300); return c.toDataURL("image/png").split(",")[1]; });
  await put(a, "Pictures", [w("wide.png", Buffer.from(png, "base64"))]); await said(a, "wide.png", /On this device/); await one("wide.png").locator("img").waitFor(); await a.waitForTimeout(300);
  await a.evaluate(() => { globalThis.seenBox = false; setInterval(() => { if (document.querySelector(".drop:not([hidden])")) globalThis.seenBox = true; }, 5); });
  const from = await one("wide.png").locator("img").boundingBox(), to = await pic("Home").boundingBox();
  await a.mouse.move(from.x + 60, from.y + 60); await a.mouse.down(); await a.mouse.move(from.x + 40, from.y + 70, { steps: 4 }); await a.mouse.move(to.x + 60, to.y + 60, { steps: 12 }); await a.waitForTimeout(300); await shot(a, "18-dragging"); await a.mouse.up();
  await has(["Home", "Work (2)"]); await one("Home").getByText("2 items").waitFor(); assert.equal(await a.evaluate(() => globalThis.seenBox), false, "no box while dragging within the vault"); assert.equal(await a.locator(".drop").isVisible(), false);
  await one("Home").locator(".shots img").waitFor(); assert.equal(await one("Home").locator(".shots img").evaluate((i) => i.draggable), false);
  await a.getByRole("button", { name: "Settings" }).click(); await a.getByRole("switch", { name: "Thumbnails on folders" }).click(); await a.goBack(); await one("Home").locator(".shots").waitFor({ state: "detached" });
  await a.getByRole("button", { name: "Settings" }).click(); await a.getByRole("switch", { name: "Thumbnails on folders" }).click(); await a.goBack(); await one("Home").locator(".shots img").waitFor(); await a.waitForTimeout(250); await shot(a, "20-folder-thumbnails");
  // files from outside: the folders stay in sight and take them; the box goes even when the browser never says the drag ended
  const outsideDrag = (sel, types) => a.evaluate(([sel, types]) => { const d = new DataTransfer(); d.items.add(new File(["from outside"], "outside.txt", { type: "text/plain" })); for (const t of types) document.querySelector(sel).dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: d })); }, [sel, types]);
  await outsideDrag(".grid", ["dragenter", "dragover"]); await a.locator(".drop").waitFor(); await shot(a, "19-from-outside"); await a.locator(".drop").waitFor({ state: "hidden", timeout: 3000 });
  await outsideDrag(".file.dir", ["dragenter", "dragover", "drop"]); await one("Home").getByText("3 items").waitFor(); await a.locator(".drop").waitFor({ state: "hidden", timeout: 3000 }); await has(["Home", "Work (2)"]);
  step("dragging, renaming, the keys; no folder inside itself");
  // text files, exactly as they were but for the edit
  await put(a, "Files", [w("page.html", "\uFEFF<h1>Hi</h1>\r\n<p>one</p>\r\n"), w("bad.txt", Buffer.from([0x41, 0xff, 0xfe, 0x42]))]); await said(a, "page.html", /On this device/);
  await pic("page.html").dblclick(); await a.getByText("<h1>Hi</h1>").waitFor(); await a.getByRole("button", { name: "Edit" }).click(); await a.waitForFunction(() => document.querySelector("textarea")?.value === "<h1>Hi</h1>\n<p>one</p>\n"); await a.getByLabel("Text", { exact: true }).fill("<h1>Hi</h1>\n<p>two</p>\n"); await a.waitForTimeout(250); await shot(a, "16-edit-html"); await key("Control+s"); await a.locator("textarea").waitFor({ state: "detached" });
  await said(a, "page.html", /On this device/); assert.equal((await names()).filter((n) => n === "page.html").length, 1);
  await one("page.html").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Save outside" }).click(); const [d2] = await Promise.all([a.waitForEvent("download"), a.getByRole("button", { name: "Save", exact: true }).click()]);
  assert.equal(readFileSync(await d2.path(), "utf8"), "\uFEFF<h1>Hi</h1>\r\n<p>two</p>\r\n");
  for (let i = 0; i < 12; i++) {
    await one("page.html").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Edit" }).click(); await a.getByLabel("Text", { exact: true }).fill(`round ${i}`); await key("Control+s"); await a.locator("textarea").waitFor({ state: "detached" });
    await one("page.html").locator(".pic").dblclick(); await a.locator("pre", { hasText: `round ${i}` }).waitFor({ timeout: 5000 }); await a.goBack(); await a.locator("pre").waitFor({ state: "detached" });
  }
  await one("bad.txt").getByLabel("More").click(); await a.getByRole("menuitem", { name: "Edit" }).click(); await a.getByText("would damage it").waitFor();
  // what is being written survives the lock
  await a.getByRole("button", { name: "Add", exact: true }).click(); await a.getByRole("menuitem", { name: "New text file" }).click(); await a.getByRole("textbox", { name: "Name" }).fill("half.md"); await a.getByLabel("Text", { exact: true }).fill("half a tho");
  await a.evaluate(() => { const t = Date.now; Date.now = () => t() + 6 * 60_000; }); await a.getByText("Forgot PIN").waitFor({ timeout: 25_000 }); await pin(a, "804215"); await one("half.md").waitFor();
  step("html and text keep their ending, line breaks and marks; the lock saves what was being written");
  await a.getByRole("button", { name: "Show as a list" }).click(); await a.waitForTimeout(300); await shot(a, "17-list");
  assert.deepEqual(problems, []); console.log(`${kind}, explorer: all good`);
}
try {
  if (round) { await ({ more: second, moves, swipes }[round] ?? explorer)(); throw null; }
  let a = await device({ width: 1200, height: 800 }, "A");
  await a.getByText("Sign in with your marobotic").waitFor(); await shot(a, "1-signin");
  await signIn(a);
  await a.getByText("Keep this code").waitFor(); await shot(a, "2-recovery");
  await a.getByRole("button", { name: "I saved it" }).click();
  await a.getByText("Choose a PIN").waitFor(); await pin(a, "123456"); await a.getByText("harder to guess").waitFor();
  await twoPins(a, "804215");
  await a.getByText("Nothing here yet").waitFor(); await shot(a, "3-empty");
  step("signed in, recovery code, PIN");

  // pictures and a video made in the browser
  const made = await a.evaluate(async () => {
    const c = document.createElement("canvas"); c.width = 1280; c.height = 960; const x = c.getContext("2d");
    const paint = (t) => { const g = x.createLinearGradient(0, 0, 1280, 960); g.addColorStop(0, `hsl(${190 + t} 45% 30%)`); g.addColorStop(1, `hsl(${30 + t} 70% 62%)`); x.fillStyle = g; x.fillRect(0, 0, 1280, 960); x.fillStyle = "#fff8"; x.beginPath(); x.arc(300 + t * 6, 420, 130, 0, 7); x.fill(); };
    const b64 = async (b) => { const u = new Uint8Array(await b.arrayBuffer()); let s = ""; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s); };
    paint(0); const png = await b64(await new Promise((r) => c.toBlob(r, "image/png")));
    let webm = null;
    if (globalThis.MediaRecorder && MediaRecorder.isTypeSupported("video/webm")) { const rec = new MediaRecorder(c.captureStream(20), { mimeType: "video/webm" }), parts = []; rec.ondataavailable = (e) => parts.push(e.data); rec.start(); for (let t = 0; t < 40; t++) { paint(t * 3); await new Promise((r) => setTimeout(r, 50)); } await new Promise((r) => { rec.onstop = r; rec.stop(); }); webm = await b64(new Blob(parts)); }
    return { png, webm };
  });
  const w = (n, d) => { const p = join(tmp, n); writeFileSync(p, d); return p; };
  const secret = randomBytes(24).toString("hex"), big = Buffer.concat([Buffer.from(secret), randomBytes(1_500_000 - 48)]);
  await put(a, "Pictures", [w("Beach.png", Buffer.from(made.png, "base64")), ...(made.webm ? [w("Waves.webm", Buffer.from(made.webm, "base64"))] : [])]);
  await said(a, "Beach.png", /On this device/); if (made.webm) await said(a, "Waves.webm", /On this device/);
  await card(a, "Beach.png").locator("img").waitFor();
  await a.waitForTimeout(500); arrived.length = 0;
  await put(a, "Files", [w("Backup.bin", big)]);
  await said(a, "Backup.bin", /Uploading [1-9]/); await shot(a, "4-uploading");
  await said(a, "Backup.bin", /On this device/);
  const t0 = arrived[0][0], secs = (arrived.at(-1)[0] - t0) / 1000, sum = arrived.reduce((n, [, b]) => n + b, 0);
  const worst = Math.max(...arrived.map(([t]) => arrived.filter(([u]) => u >= t && u < t + 1000).reduce((n, [, b]) => n + b, 0)));
  step(`limit 1000 kbps: average ${Math.round((sum * 8) / secs / 1000)}, fastest second ${Math.round((worst * 8) / 1000)}`);
  // up to four pieces of an eighth of a second each are on their way at once, and a busy computer may see them arrive together
  assert.ok((worst * 8) / 1000 <= 1500 && (sum * 8) / secs / 1000 > 700, "the limit holds");

  // text
  await a.getByRole("button", { name: "Add", exact: true }).click(); await a.getByRole("menuitem", { name: "New text file" }).click();
  await a.getByRole("textbox", { name: "Name" }).fill("Shopping"); await a.getByLabel("Text", { exact: true }).fill("Milk\nBread"); await shot(a, "5-write"); await a.getByRole("button", { name: "Save" }).click();
  await said(a, "Shopping.txt", /On this device/);
  await files.settle(); await files.settle();

  // the server has nothing readable
  const all = [], walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : all.push(readFileSync(p)); } }; walk(tmp + "/data"); walk(tmp + "/blobs");
  for (const word of [secret, "Beach", "Shopping", "Bread", "Backup.bin"]) assert.ok(!all.some((b) => b.includes(word)), `${word} is readable on the server`);
  step("nothing readable on the server");

  // a second device
  const b = await device({ width: 390, height: 800 }, "B");
  await signIn(b); await samePin(b, "804215");
  await said(b, "Backup.bin", /Online only/); await card(b, "Beach.png").locator("img").waitFor(); await b.waitForTimeout(400); await shot(b, "6-phone");
  await enter(b, "Beach.png"); await b.locator(".stage img.pswp__img").waitFor(); await b.waitForFunction(() => document.querySelector(".stage img.pswp__img").naturalWidth === 1280); await b.waitForTimeout(300); await shot(b, "7-phone-picture");
  const at = () => b.evaluate(() => { const r = document.querySelector(".stage img.pswp__img").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }), fit = (await at()).w;
  const sized = async (why, ok) => { for (let n = 0; n < 40; n++) { if (ok((await at()).w / fit)) return; await b.waitForTimeout(50); } assert.fail(`${why}: ${(await at()).w / fit}`); }, whole = async () => { await b.getByRole("button", { name: /%$/ }).click(); await sized("fits again", (z) => Math.abs(z - 1) < 0.01); await b.waitForTimeout(300); };
  const held = async (why, x, y, u, v) => { const r = await at(), dx = (x - r.x) / r.w - u, dy = (y - r.y) / r.h - v; assert.ok(Math.hypot(dx * r.w, dy * r.h) < 3, `${why}: ${Math.round(dx * r.w)}, ${Math.round(dy * r.h)} px off`); };
  if (made.webm) { await b.waitForFunction(() => performance.getEntriesByType("resource").some((e) => /\/media\//.test(e.name))); step("the film beside an open photo begins to load"); }
  // the whole screen, and one tap for the controls
  const shown = async (yes) => { await b.waitForFunction((yes) => [".bar", ".media-tools"].every((s) => { const c = getComputedStyle(document.querySelector(`.page.media ${s}`)); return yes ? c.visibility === "visible" && c.opacity === "1" : c.visibility === "hidden" && c.opacity === "0"; }), yes); };
  const full = () => b.evaluate(() => { const r = document.querySelector(".stage").getBoundingClientRect(); return [r.x, r.y, r.width - innerWidth, r.height - innerHeight].map((n) => Math.round(n) + 0); });
  assert.deepEqual(await full(), [0, 0, 0, 0]); { const r = await at(); assert.ok(Math.abs(r.w - 390) < 1 && Math.abs(r.y + r.h / 2 - 400) < 1, "as wide as the screen, in its middle"); }
  await shown(true); await b.touchscreen.tap(195, 400); await shown(false); await shot(b, "7b-only-the-picture"); await b.touchscreen.tap(195, 120); await shown(true);
  { const was = (await at()).w; await b.touchscreen.tap(195, 400); await b.touchscreen.tap(195, 400); await sized("two taps zoom", (z) => Math.abs(z - 2.5) < 0.01); await b.waitForTimeout(500); await shown(true); await whole(); assert.ok(Math.abs((await at()).w - was) < 1); }
  step("a photo has the whole screen, one tap hides the controls and the next shows them");
  await b.getByRole("button", { name: "Zoom in" }).click(); await sized("the button zooms", (z) => Math.abs(z - 1.5) < 0.01); await whole();
  { const r = await at(), x = r.x + 60, y = r.y + r.h / 2; await b.mouse.dblclick(x, y); await sized("two clicks zoom", (z) => Math.abs(z - 2.5) < 0.01); await shot(b, "22-zoomed"); await b.waitForTimeout(400); await b.mouse.dblclick(x, y); await sized("and back", (z) => Math.abs(z - 1) < 0.01); await b.waitForTimeout(400); }
  { const r = await at(), x = r.x + 290, y = r.y + 200; await b.mouse.move(x, y); for (let n = 0; n < 6; n++) await b.mouse.wheel(0, -120); await sized("the wheel zooms", (z) => z > 2.5); const w = await at(); assert.ok(Math.abs((x - w.x) / w.w - 290 / r.w) * w.w < 3, "around the mouse"); await whole(); }
  if (kind === "chromium") {   // fingers as the browser itself gets them; on an iPhone: e2e/phone.mjs
    const cdp = await b.context().newCDPSession(b), touch = (type, ...p) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: p.map(([x, y], id) => ({ x, y, id })) });
    const move = async (from, to, steps = 12) => { for (let n = 1; n <= steps; n++) { await touch("touchMove", ...from.map(([x, y], i) => [x + ((to[i][0] - x) * n) / steps, y + ((to[i][1] - y) * n) / steps])); await b.waitForTimeout(16); } await b.waitForTimeout(120); };
    const pinch = async (why, from, to, steps) => { const r = await at(), mid = (p, i) => (p[0][i] + p[1][i]) / 2; await touch("touchStart", ...from); await move(from, to, steps); await held(why, mid(to, 0), mid(to, 1), (mid(from, 0) - r.x) / r.w, (mid(from, 1) - r.y) / r.h); };
    const r = await at(), y = r.y + r.h * 0.4;
    await touch("touchStart", [260, y]); await pinch("the place between two fingers stays there", [[260, y], [300, y]], [[185, y + 20], [305, y + 20]]); await touch("touchEnd", [185, y + 20]); await touch("touchEnd"); await b.waitForTimeout(500);
    await sized("three times as far apart", (z) => Math.abs(z - 3) < 0.15); await shot(b, "22b-pinched");
    for (const by of [-120, 150, -60]) { const was = (await at()).x; await touch("touchStart", [200, 500]); await move([[200, 500]], [[200 + by, 500]]); await touch("touchEnd"); await b.waitForTimeout(600); const went = (await at()).x - was; assert.ok(Math.abs(went - by) < 25, `one finger moves it: ${went} for ${by}`); }
    assert.ok(await b.getByText("Beach.png").first().isVisible(), "no other file while it is zoomed"); await whole();
    {   // the first finger slides a little before the second is down, as hands do
      const r = await at(), y = r.y + r.h / 2; await touch("touchStart", [180, y]); await move([[180, y]], [[150, y]], 6); await pinch("a finger that slid first", [[150, y], [210, y]], [[100, y], [260, y]], 30); await b.evaluate(() => { globalThis.seen = []; for (const n of ["pointerdown", "pointerup", "pointercancel"]) addEventListener(n, (e) => seen.push(`${n.slice(7)} ${Math.round(e.clientX)}`), true); });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ x: 260, y, id: 1 }] }); await b.waitForTimeout(400);
      const was = await at(); await move([[100, y]], [[170, y]]); await touch("touchEnd"); await b.waitForTimeout(600); const went = (await at()).x - was.x; assert.deepEqual(await b.evaluate(() => seen), ["up 260", "up 170"]); assert.ok(Math.abs(went - 70) < 15 && Math.abs((await at()).w - was.w) < 2, `the finger that stays moves it: ${went} for 70`);
      await sized("it still zooms", (z) => Math.abs(z - 2.67) < 0.2); await whole();
    }
    {   // few and long steps, as from a slow phone: nothing of the first one is lost
      const r = await at(), y = r.y + r.h * 0.4; await touch("touchStart", [230, y]); await pinch("long steps", [[230, y], [280, y]], [[175, y + 20], [335, y + 20]], 3); await touch("touchEnd"); await b.waitForTimeout(500); await sized("as far as the fingers went", (z) => Math.abs(z - 3.2) < 0.05); await whole();
    }
    if (made.webm) {   // one finger comes down on the arrow; then a swipe
      const arrow = await b.locator(".stage .side").first().boundingBox(), ax = arrow.x + arrow.width / 2, ay = arrow.y + arrow.height / 2, in1 = ax > 195 ? -1 : 1;
      await touch("touchStart", [ax, ay]); await pinch("also from an arrow", [[ax, ay], [ax + in1 * 60, ay]], [[ax, ay], [ax + in1 * 120, ay]], 40); await touch("touchEnd", [ax, ay]); await touch("touchEnd"); await b.waitForTimeout(500); await whole();
      await touch("touchStart", [195, 600]); await move([[195, 600]], [[195 + in1 * 120, 600]], 5); await touch("touchEnd"); await b.waitForFunction(() => document.querySelector(".stage .player video")?.currentTime > 0.2); await b.waitForTimeout(200); step("a film that was loaded ahead plays after a swipe");
      await b.locator(".stage .side").first().click(); await b.locator(".stage img.pswp__img").waitFor();
    }
    step("fingers zoom where they are and move the picture");
  }
  await b.goBack(); await said(b, "Beach.png", /On this device/);
  if (made.webm) { await enter(b, "Waves.webm"); await b.waitForFunction(() => document.querySelector(".stage video")?.currentTime > 0.2); assert.deepEqual(await full(), [0, 0, 0, 0]); await shot(b, "23-video");
    await b.evaluate(() => { const v = document.querySelector(".stage video"); v.loop = true; v.pause(); }); await b.touchscreen.tap(195, 300); await shown(false); await shot(b, "23b-only-the-video"); await b.touchscreen.tap(195, 300); await shown(true); await b.evaluate(() => document.querySelector(".stage video").play()); await shown(false); step("and a video, where they also go by themselves");
    await b.goBack(); await b.locator(".player").waitFor({ state: "detached" }); await said(b, "Waves.webm", /Online only/); }
  await enter(b, "Shopping.txt"); await b.getByText("Milk").waitFor(); await b.goBack();
  await card(b, "Backup.bin").getByLabel("More").click(); await shot(b, "8-phone-menu"); await b.getByRole("menuitem", { name: "Save outside" }).click();
  const [dl] = await Promise.all([b.waitForEvent("download"), b.getByRole("button", { name: "Save", exact: true }).click()]);
  assert.equal(createHash("sha256").update(readFileSync(await dl.path())).digest("hex"), createHash("sha256").update(big).digest("hex"));
  step("the second device shows, plays and saves them, byte for byte");

  // changes travel both ways
  await card(b, "Shopping.txt").getByLabel("More").click(); await b.getByRole("menuitem", { name: "Edit" }).click();
  await b.getByLabel("Text", { exact: true }).fill("Milk\nEggs"); await b.getByRole("button", { name: "Save" }).click(); await said(b, "Shopping.txt", /On this device/);
  await card(b, "Backup.bin").getByLabel("More").click(); await b.getByRole("menuitem", { name: "Delete" }).click(); await b.getByRole("button", { name: "Delete" }).click();
  await card(a, "Backup.bin").waitFor({ state: "detached", timeout: 40_000 }); await a.waitForFunction(() => document.querySelectorAll(".file").length === (globalThis.n ?? 3) || document.querySelectorAll(".file").length === 2);
  await enter(a, "Shopping.txt"); await a.getByText("Eggs").waitFor(); await a.goBack();
  assert.equal(await card(a, "Shopping.txt").count(), 1);
  step("an edit and a delete reach the first device");

  // cut off in the middle: the network, then the app itself; goes on behind the PIN
  const more = randomBytes(900_000); await put(a, "Files", [w("Long.bin", more)]);
  await said(a, "Long.bin", /Uploading [1-9]/); down = true; await a.getByText("can't be reached").waitFor({ timeout: 20_000 }); await shot(a, "9-offline"); down = false;
  await said(a, "Long.bin", /Uploading [3-9]\d/);
  await a.reload(); await a.getByText("Forgot PIN").waitFor(); await shot(a, "10-locked");
  await said(b, "Long.bin", /Online only/, 60_000);
  step("an upload survives a dead line and a restart, and finishes while locked");
  if (kind === "chromium") {
    await pin(a, "804215"); await put(a, "Files", [w("Closed.bin", randomBytes(900_000))]); await said(a, "Closed.bin", /Uploading [1-9]/);
    const rest = await a.context().newPage(); await a.close(); await said(b, "Closed.bin", /Online only/, 60_000);
    step("an upload goes on after the page is closed");
    a = rest; watch(a, "A"); await a.goto(url); await a.getByText("Forgot PIN").waitFor();
  }
  await pin(a, "111222"); await a.getByText("Wrong PIN").waitFor(); assert.equal(await a.locator(".file").count(), 0);
  await pin(a, "804215"); await said(a, "Long.bin", /On this device/);
  await card(b, "Long.bin").getByLabel("More").click(); await b.getByRole("menuitem", { name: "Keep on" }).click(); await said(b, "Long.bin", /On this device/);
  await a.getByRole("button", { name: "Settings" }).click(); await a.getByText("Upload limit").waitFor(); await a.waitForTimeout(300); await shot(a, "11-settings"); await a.goBack();
  await a.getByRole("button", { name: "Lock" }).click(); await a.getByText("Forgot PIN").waitFor(); assert.equal(await a.locator(".file").count(), 0);
  for (let i = 0; i < 10; i++) { await pin(a, "111222"); await a.waitForFunction((n) => document.querySelector(".wrong")?.textContent || document.querySelector("input[type=password]"), i); await a.waitForTimeout(100); if (await a.locator("input[type=password]").count()) { assert.equal(i, 9); break; } await a.evaluate(() => { document.querySelector(".wrong").textContent = ""; }); }
  await a.getByText("Sign in with your marobotic").waitFor();
  await signIn(a); await twoPins(a, "804215"); await said(a, "Long.bin", /On this device/);
  step("wrong PINs, ten of them, back in with the password");
  assert.deepEqual(problems, []); assert.deepEqual(toasts.filter((t) => /toast: $/.test(t)), [], "no empty message");
  console.log(`${kind}: all good`);
} catch (e) { if (e) { code = 1; console.error(e, problems, toasts.slice(-8)); for (const c of open) for (const p of c.pages()) await p.screenshot({ path: join(shots ?? tmp, `failed-${c.pages().indexOf(p)}-${Date.now()}.png`) }).catch(() => {}); } }
await Promise.all(open.map((c) => c.close())); site.close(); files.close(); accounts.close();
try { rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows holds it a moment */ }
process.exit(code);
