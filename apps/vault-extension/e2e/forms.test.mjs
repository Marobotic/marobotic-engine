// Cards and addresses on a checkout page, in a disposable headless browser, against the e2e build
// (node build.mjs --e2e):   node e2e/forms.test.mjs <browser.exe>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const profile = mkdtempSync(join(tmpdir(), "vault-fm-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 100; i++) { const r = await fn(); if (r) return r; await sleep(100); }
  throw new Error(`Timed out: ${what}`);
}
const SHOP = `<!doctype html><title>Shop</title><style>body{font:14px sans-serif;width:560px;margin:20px}input,select{display:block;margin:2px 0 8px;width:260px;height:26px}.trap{position:absolute;left:-4000px;opacity:0}.b input{display:inline;width:60px}iframe{display:block;border:1px solid #ccc;height:44px;width:280px}</style>
<form id=ship onsubmit="return false"><h3>Delivery</h3><label>Full name<input name=fullName></label><label>Street address<input name=address1></label><label>City<input name=city></label>
<label>Country<select name=country><option value="">Choose<option value=US>United States<option value=EG>Egypt</select></label><label>Governorate<select name=region><option value="">Choose</select></label><label>Postal code<input name=postal></label><label>Phone<input name=phone type=tel></label>
<div class=trap><label>Card number<input name=cardNumber></label><label>Email<input name=email></label></div><div style="opacity:0"><label>Company<input name=company></label></div><div style="width:1px;height:1px;overflow:hidden"><label>Apartment<input name=address2></label></div>
<h3>Billing</h3><label>Name<input autocomplete="billing name" name=bname></label><label>Address<input autocomplete="billing address-line1" name=b1></label><label>City<input autocomplete="billing address-level2" name=bcity></label></form>
<form id=pay onsubmit="return false"><h3>Card</h3><label>Card number<input name=cc_number inputmode=numeric></label><label>Name on card<input name=cc_name></label><label>Month<select name=exp_month><option value="">MM<option value=07>07<option value=08>08</select></label><label>Year<select name=exp_year><option value="">YY<option value=28>2028<option value=29>2029</select></label><label>Security code<input name=code maxlength=4></label><button id=payBtn>Pay now</button></form>
<form id=four class=b onsubmit="return false"><h3>Four boxes</h3><input name=cardnumber1 aria-label="Card number" maxlength=4><input name=cardnumber2 aria-label="Card number" maxlength=4><input name=cardnumber3 aria-label="Card number" maxlength=4><input name=cardnumber4 aria-label="Card number" maxlength=4><input name=cvv maxlength=4 placeholder=CVV><input name=expiry placeholder="MM/YY"></form>
<iframe id=f1 src="http://localhost:PORT/el?cc-number"></iframe><iframe id=f2 src="http://localhost:PORT/el?cc-exp"></iframe><iframe id=f3 src="http://localhost:PORT/el?cc-csc"></iframe>
<form id=signup><input name=email type=email placeholder=Email><input type=password name=pw autocomplete=new-password></form>
<script>document.querySelector("[name=country]").onchange=e=>setTimeout(()=>{document.querySelector("[name=region]").innerHTML=e.target.value==="EG"?'<option value="">Choose<option value=CAI>Cairo<option value=ALX>Alexandria Governorate':'<option>California'},300)</script>`;
/** A shop whose security code box hides its digits, like a password: named cvv, or only labelled. */
const PW = (name) => `<!doctype html><title>Shop</title><form id=login onsubmit="return false"><label>Email<input name=email type=email></label><label>Password<input name=pass type=password></label><button id=in>Sign in</button></form>
<form id=pay onsubmit="return false"><label>Card number<input name=cc_number></label><label>Name on card<input name=cc_name></label><label>Expiry<input name=expiry placeholder="MM/YY"></label><label>Security code<input type=password name=${name} maxlength=4></label><button id=payBtn>Pay now</button></form>`;
const serve = (q, r) => { r.setHeader("content-type", "text/html"); const u = q.url; r.end(u.startsWith("/el?") ? `<style>body{margin:4px}</style><input autocomplete="${u.slice(4)}" style="height:28px;width:250px"><script>onmessage=e=>parent.postMessage([location.search,document.querySelector("input").value],"*")</script>` : u.startsWith("/pw") ? PW(u.slice(4)) : u === "/thanks" ? "<title>Thanks</title><h1>Order placed</h1>" : SHOP.replaceAll("PORT", frames.address().port)); };
const server = createServer(serve), frames = createServer(serve);   // the card's frames come from another origin, like Stripe's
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
  assert.match((await msg({ t: "saveForm", item: { type: "card", name: "x", holder: "x", number: "4242 4242 4242 4241" } })).error, /isn't right/);
  const card = await msg({ t: "saveForm", item: { type: "card", name: "Everyday", holder: "June Reed", number: "4242 4242 4242 4242", month: 8, year: 2029, cvc: "123" } });
  await msg({ t: "saveForm", item: { type: "card", name: "Old one", holder: "June Reed", number: "5555 5555 5555 4444", month: 1, year: 2020 } });
  const home = await msg({ t: "saveForm", item: { type: "address", name: "Home", first: "June", last: "Reed", line1: "12 Corniche Rd", line2: "Apt 4", city: "Alexandria", state: "Alexandria", zip: "21500", country: "EG", company: "Reed Ltd", phone: "+20 100 123 4567", email: "june@example.com" } });
  assert.ok(card.ok && home.ok);
  const url = `http://localhost:${server.address().port}/`, shop = await page(url); await sleep(900);
  const val = (sel) => shop.evaluate((s) => Object.fromEntries([...document.querySelectorAll(s + " input, " + s + " select")].map((e) => [e.name, e.value])), sel);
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

  // 1. An address, from the street box: its own fields only, the country first, then the state it brings
  await focus("[name=address1]");
  const addr = await open(1, "address list"); await shot(shop, "form-address.png");
  assert.equal(addr[0].text, "June Reed Home · 12 Corniche Rd, Apt 4, Alexandria, Alexandria, 21500");
  await tap(addr[0]);
  await until(async () => (await val("#ship")).region === "ALX", "the governorate, once the shop loaded it");
  let v = await val("#ship");
  assert.deepEqual([v.fullName, v.address1, v.city, v.country, v.postal, v.phone], ["June Reed", "12 Corniche Rd, Apt 4", "Alexandria", "EG", "21500", "+20 100 123 4567"]);
  assert.deepEqual([v.cardNumber, v.email, v.company, v.address2], ["", "", "", ""], "what nobody can see is never filled");
  assert.deepEqual([v.bname, v.b1, v.bcity], ["", "", ""], "the billing address is another one");

  // 2. A card: masked until it is picked, the expired one last and marked; dropdowns and the unlabelled security code
  await focus("[name=cc_number]");
  const cards = await open(2, "card list"); await shot(shop, "form-card.png");
  assert.deepEqual(cards.map((c) => c.text), ["Visa •••• 4242 Everyday · expires 08/29", "Mastercard •••• 4444 Old one · expires 01/20 EXPIRED"]);
  await tap(cards[0]); await sleep(500);
  assert.deepEqual(await val("#pay"), { cc_number: "4242424242424242", cc_name: "June Reed", exp_month: "08", exp_year: "29", code: "123" });

  // 3. Four boxes, and the date in one
  await focus("[name=cardnumber1]"); await tap((await open(2, "four boxes"))[0]); await sleep(500);
  v = await val("#four"); assert.deepEqual([v.cardnumber1, v.cardnumber2, v.cardnumber3, v.cardnumber4, v.cvv, v.expiry], ["4242", "4242", "4242", "4242", "123", "08/29"]);

  // 4. Number, date and code each in a frame of another site (Stripe): one pick fills all three
  await sleep(1700); await shop.evaluate(() => { document.activeElement?.blur(); document.querySelector("#f1").scrollIntoView({ block: "center" }); });
  const f1 = await shop.call("DOM.querySelector", { nodeId: (await shop.call("DOM.getDocument", { depth: 1 })).root.nodeId, selector: "#f1" }); await tap(f1.nodeId);
  const inFrame = await until(async () => { const l = await list(); return l.some((x) => /4242/.test(x.text)) && l; }, "the list inside the frame");
  {
    await sleep(200); await shot(shop, "form-frame.png"); await tap(inFrame.find((x) => /4242/.test(x.text))); await sleep(700);
    const got = await shop.evaluate(() => new Promise((done) => { const m = {}; onmessage = (e) => { m[e.data[0]] = e.data[1]; if (Object.keys(m).length === 3) done(m); }; for (const f of document.querySelectorAll("iframe")) f.contentWindow.postMessage(1, "*"); }));
    assert.deepEqual(got, { "?cc-number": "4242424242424242", "?cc-exp": "08/29", "?cc-csc": "123" });
  }

  // 5. A sign-up is no address form; a page's own script can't pick
  await focus("#signup [name=email]"); await sleep(500); assert.ok(!(await list()).some((x) => /Corniche|4242/.test(x.text)), "no address on a sign-up");

  // 6. A new card typed and paid with: asked once, saved without its security code, and not asked again
  await shop.evaluate(() => { for (const [k, x] of Object.entries({ cc_number: "3782 822463 10005", cc_name: "June Reed", exp_month: "07", exp_year: "28", code: "1234" })) document.querySelector("[name=" + k + "]").value = x; document.querySelector("#payBtn").click(); });
  await shop.call("Page.navigate", { url: url + "thanks" });
  const bar = (await until(async () => { const b = (await list()).filter((x) => /Save this card/.test(x.text)); return b.length && b; }, "offer to save the card"))[0]; await shot(shop, "form-save.png");
  assert.match(bar.text, /Amex •••• 0005 · The security code isn't saved/);
  await tap(bar, "Save");
  const saved = await until(async () => (await msg({ t: "list", q: "0005", site: false })).items?.find((i) => i.kind === "card"), "the saved card");
  const d = await msg({ t: "item", id: saved.id });
  assert.deepEqual([d.item.number, d.item.month, d.item.year, d.item.cvc], ["378282246310005", 7, 2028, undefined]);

  // A security code that hides its digits is no password: never "Save this login?", and it is nowhere in what waits
  for (const [name, number] of [["cvv", "6011111111111117"], ["code", "5105105105105100"]]) {
    await shop.call("Page.navigate", { url: url + "pw?" + name }); await sleep(900);
    await shop.evaluate((o) => { for (const [k, x] of Object.entries(o)) document.querySelector("#pay [name=" + k + "]").value = x; document.querySelector("#payBtn").click(); }, { cc_number: number, cc_name: "June Reed", expiry: "05/30", [name]: "987" });
    const b2 = (await until(async () => { const b = (await list()).filter((x) => /Save this/.test(x.text)); return b.length && b; }, "an offer after paying with a hidden code: " + name))[0];
    assert.match(b2.text, /Save this card/);
    const waiting = JSON.stringify(await popup.evaluate(() => chrome.storage.session.get(null)));
    assert.ok(!/"987"/.test(waiting) && !/"password":"987/.test(waiting), "the code isn't kept: " + name);
    await tap(b2, "Save"); await until(async () => (await msg({ t: "list", q: number.slice(-4), site: false })).items?.some((i) => i.kind === "card"), "saved: " + name);
  }
  // On the same page the sign-in is still one
  await shop.evaluate(() => { document.querySelector("[name=email]").value = "june@example.com"; document.querySelector("[name=pass]").value = "correct horse"; document.querySelector("#in").click(); });
  const b3 = (await until(async () => { const b = (await list()).filter((x) => /Save this login/.test(x.text)); return b.length && b; }, "offer to save the login"))[0];
  assert.match(b3.text, /june@example.com/); await tap(b3, "Save");
  const login = await until(async () => (await msg({ t: "list", q: "june@", site: false })).items?.find((i) => i.kind === "login"), "the saved login");
  assert.equal((await msg({ t: "item", id: login.id })).password, "correct horse");

  // 7. The popup: lists them, edits one
  await popup.call("Page.bringToFront");
  await popup.evaluate(() => { localStorage.setItem("view", JSON.stringify({ tab: "all", kind: "card" })); location.reload(); }); await sleep(900);
  await until(() => popup.evaluate(() => document.querySelectorAll("#list .row").length === 5), "all five cards in the popup"); await shot(popup, "popup-cards.png");
  await popup.evaluate(() => [...document.querySelectorAll("#list .row")].find((r) => /Everyday/.test(r.innerText)).click());
  await until(() => popup.evaluate(() => !!document.querySelector("#exp")), "card editor"); await shot(popup, "popup-card.png");
  await popup.evaluate(() => { const e = document.querySelector("#exp"); e.value = "09/30"; e.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#save").click(); });
  await until(async () => { const x = await msg({ t: "item", id: card.id }); return x.item.month === 9 && x.item.year === 2030 && x.item.number === "4242424242424242" && x.item.cvc === "123"; }, "the new date, the rest kept");
  console.log("PASS: addresses and cards fill their own visible fields, dropdowns, boxes and frames; a new card is offered once and saved without its code; the popup edits them");
} finally {
  if (browserSocket) await browserSocket.call("Browser.close").catch(() => {});
  for (const ws of sockets) ws.close();
  server.close(); frames.close();
  await sleep(800);
  if (browser.exitCode === null) browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
