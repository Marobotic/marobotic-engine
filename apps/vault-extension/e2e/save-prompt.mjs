// End to end: the "Save password?" prompt survives a sign-in that redirects, and auto-login behaves.
//   node build.mjs --e2e
//   node --experimental-websocket e2e/save-prompt.mjs "C:\Program Files\Google\Chrome\Application\chrome.exe"
// A local site (/login -> POST -> 302 -> a page that reloads itself -> 302 -> /home) and a throwaway
// Chrome profile with e2e/dist loaded (the mock account, see mock-account.ts). Exits 1 on any failed check.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 9334, SITE = 8651;
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); if (!ok) failed++; };

// ---- the site
const posts = [];
const page = (body, head = "") => `<!doctype html><meta charset="utf-8">${head}<title>site</title>${body}`;
const form = (action, note = "") => page(`<p>${note}</p><form id="f" method="post" action="${action}">
  <input id="user" name="username" autocomplete="username" placeholder="Username">
  <input id="pass" name="password" type="password" autocomplete="current-password" placeholder="Password">
  <button id="go" type="submit">Sign in</button></form>`);
const server = createServer((q, r) => {
  const url = new URL(q.url, `http://localhost:${SITE}`);
  const send = (code, body, h = {}) => { r.writeHead(code, { "content-type": "text/html", ...h }); r.end(body); };
  if (q.method === "POST") {
    let data = "";
    q.on("data", (c) => (data += c));
    q.on("end", () => {
      const f = new URLSearchParams(data);
      posts.push({ path: url.pathname, user: f.get("username"), pass: f.get("password") });
      if (url.pathname === "/fail") return send(302, "", { location: "/fail?err=1" });
      send(302, "", { location: "/step1" });
    });
    return;
  }
  if (url.pathname === "/login") return send(200, form("/login"));
  if (url.pathname === "/fail") return send(200, form("/fail", url.search ? "Wrong password" : ""));
  if (url.pathname === "/step1") return send(200, page("<p>Signing you in...</p>", `<meta http-equiv="refresh" content="1;url=/step2">`));
  if (url.pathname === "/step2") return send(302, "", { location: "/home" });
  send(200, page("<h1>Home</h1>"));
});
await new Promise((ok) => server.listen(SITE, "127.0.0.1", ok));

// ---- the browser
const profile = join(tmpdir(), `vault-save-e2e-${Date.now()}`);
mkdirSync(profile, { recursive: true });
const ext = here("./dist");
const chrome = spawn(process.argv[2], [`--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, `--load-extension=${ext}`, `--disable-extensions-except=${ext}`,
  "--disable-features=DisableLoadExtensionCommandLineSwitch", "--headless=new", "--no-first-run", "--no-default-browser-check", "--window-size=1200,900", "about:blank"], { stdio: "ignore" });
chrome.on("exit", (c) => console.log(`browser exited ${c}`));

const targets = async () => { try { return await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); } catch { return []; } };
async function waitTarget(match, ms = 15000) {
  for (let t = 0; t < ms; t += 250) { const x = (await targets()).find((y) => y.url.includes(match) && y.webSocketDebuggerUrl); if (x) return x; await sleep(250); }
  throw new Error(`no target ${match}`);
}
async function connect(t) {
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const call = (method, params = {}) => new Promise((ok) => { const i = ++id; pending.set(i, ok); ws.send(JSON.stringify({ id: i, method, params })); });
  return { call, close: () => ws.close(), id: t.id };
}
const evalIn = async (s, expression) => { const r = await s.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); return r.result?.result?.value ?? r.result?.exceptionDetails?.text; };

/** Walks the pierced DOM (closed shadow roots included) and returns the nodes matching `pick`. */
async function findNodes(s, pick) {
  const { result } = await s.call("DOM.getDocument", { depth: -1, pierce: true });
  const out = [];
  const walk = (n) => { if (pick(n)) out.push(n); for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? []), ...(n.contentDocument ? [n.contentDocument] : [])]) walk(c); };
  walk(result.root);
  return out;
}
const promptText = async (s) => {
  const nodes = await findNodes(s, (n) => n.nodeType === 3 && /^(Save this login to Vault\?|Update the password in Vault\?)$/.test(n.nodeValue));
  return nodes[0]?.nodeValue ?? null;
};
/** After a reload: waits up to 6 s for the prompt to show (a loaded machine is slow), null if it never does. */
const promptSoon = async (s, ms = 6000) => { for (let t = 0; t < ms; t += 400) { const p = await promptText(s); if (p) return p; await sleep(400); } return null; };
async function clickButton(s, attr) {
  const [btn] = await findNodes(s, (n) => n.nodeName === "BUTTON" && (n.attributes ?? []).includes(attr));
  if (!btn) return false;
  const q = (await s.call("DOM.getBoxModel", { nodeId: btn.nodeId, backendNodeId: btn.backendNodeId })).result.model.content;
  const [x, y] = [(q[0] + q[4]) / 2, (q[1] + q[5]) / 2];
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await s.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  return true;
}
async function openTab(url) {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const s = await connect(t);
  await s.call("DOM.enable"); await s.call("Page.enable");
  return s;
}
async function typeSignIn(s, user, pass) {
  await evalIn(s, `document.getElementById("user").focus()`);
  await s.call("Input.insertText", { text: user });
  await evalIn(s, `document.getElementById("pass").focus()`);
  await s.call("Input.insertText", { text: pass });
  await sleep(200);
  await evalIn(s, `document.getElementById("go").click()`);
}
/** Samples the tab for `ms`, reporting the pages it went through and whether the prompt showed at the end. */
async function watch(s, ms) {
  const seen = new Set();
  for (let t = 0; t < ms; t += 300) { seen.add(await evalIn(s, "location.pathname")); await sleep(300); }
  return { pages: [...seen], prompt: await promptText(s) };
}

try {
  const pop = await connect(await waitTarget("background.js"));   // the worker; the popup page signs in
  await sleep(500);
  const popup = await openTab("chrome-extension://dhonkedgjnngkclmpofnejkddphdbnkp/popup.html");
  await sleep(800);
  const sendBg = (m) => evalIn(popup, `chrome.runtime.sendMessage(${JSON.stringify(m)})`);
  await sendBg({ t: "signIn", email: "test@marobotic.dev", password: "test-pass" });
  await sleep(1500);
  const st = await sendBg({ t: "state" });
  check(st?.state === "open", `signed in to the mock account (${st?.state})`);
  await sendBg({ t: "setSettings", settings: { autoSubmit: true } });
  const logins = async () => (await sendBg({ t: "list", q: "", site: false })).items.filter((i) => i.kind === "login");

  // A. a new login: the prompt is there through every redirect page and after the last one
  let s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await typeSignIn(s, "newuser", "pw-new-1");
  let w = await watch(s, 5000);
  check(w.pages.includes("/step1") && w.pages.includes("/home"), `redirected through ${w.pages.join(" > ")}`);
  check((w.prompt ?? await promptSoon(s)) === "Save this login to Vault?", `prompt still showing on /home after the redirects (${w.prompt})`);
  check(posts.at(-1)?.user === "newuser" && posts.at(-1)?.pass === "pw-new-1", "the form was really submitted");
  await s.call("Page.reload"); await sleep(1500);
  check((await promptSoon(s)) === "Save this login to Vault?", "prompt survives a further reload");
  check(await clickButton(s, "data-save"), "Save clicked");
  for (let t = 0; t < 6000 && (await promptText(s)); t += 400) await sleep(400);
  const saved = (await logins()).find((l) => l.sub === "newuser" || l.title === "Localhost");
  check(!!saved, "login saved with its username");
  const d = saved && (await sendBg({ t: "item", id: saved.id }));
  check(d?.password === "pw-new-1" && (d?.username === "newuser" || d?.email === "newuser"), "saved username and password together");
  check((await promptText(s)) === null, "prompt gone after Save");
  await s.call("Page.reload"); await sleep(1500);
  check((await promptText(s)) === null, "and it does not come back");
  s.close();

  // B. the same login again: nothing to ask
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await typeSignIn(s, "newuser", "pw-new-1");
  w = await watch(s, 4500);
  check(w.prompt === null, `same password: no prompt (${w.prompt})`);
  s.close();

  // C. a changed password: Update prompt; Not now clears it for good
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await typeSignIn(s, "newuser", "pw-new-2");
  w = await watch(s, 4500);
  check((w.prompt ?? await promptSoon(s)) === "Update the password in Vault?", `changed password: update prompt (${w.prompt})`);
  check(await clickButton(s, "data-x"), "Not now clicked");
  await sleep(500);
  await s.call("Page.reload"); await sleep(1500);
  check((await promptText(s)) === null, "after Not now the prompt stays away");
  s.close();

  // D. five minutes: the stored sign-in expires (aged in storage, no waiting)
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await typeSignIn(s, "newuser", "pw-new-3");
  w = await watch(s, 4500);
  check((w.prompt ?? await promptSoon(s)) === "Update the password in Vault?", "a new attempt prompts again");
  await evalIn(popup, `chrome.storage.session.get(null).then((o) => { const k = Object.keys(o).filter((x) => x.startsWith("pending:")); const p = o[k[0]]; p.at -= 5 * 60_000 + 1000; return chrome.storage.session.set({ [k[0]]: p }); })`);
  await s.call("Page.reload"); await sleep(1500);
  check((await promptText(s)) === null, "older than five minutes: no prompt");
  s.close();

  // E. picking a login fills both fields and signs in
  const before = posts.length;
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await evalIn(popup, `chrome.tabs.query({}).then((t) => chrome.tabs.sendMessage(t.filter((x) => (x.url ?? "").endsWith("/login")).map((x) => x.id).sort((a, b) => b - a)[0], { t: "fillBest" }))`);
  await sleep(2500);
  check(posts.length === before + 1 && !!posts.at(-1).user && !!posts.at(-1).pass, `picking a login signed in with both fields (${JSON.stringify(posts.at(-1))})`);
  s.close();

  // F. "Sign in automatically": once per load, only when asked, never again on a failed-login page
  const all = await logins();
  const target = all.find((l) => l.title === "Local test");
  const det = await sendBg({ t: "item", id: target.id });
  await sendBg({ t: "saveLogin", login: { id: det.id, name: det.name, username: det.username, email: det.email, password: det.password, urls: det.urls, notes: det.notes, autoSignIn: true } });
  const other = (await logins()).filter((l) => l.id !== target.id);
  for (const l of other) { const x = await sendBg({ t: "item", id: l.id }); if (x.autoSignIn) check(false, "only the chosen login is automatic"); }
  const n0 = posts.length;
  s = await openTab(`http://localhost:${SITE}/login`);
  w = await watch(s, 5000);
  check(posts.length === n0 + 1 && posts.at(-1).user === "tester", `auto sign-in signed in once (${posts.length - n0} posts, ${posts.at(-1)?.user})`);
  check(w.pages.includes("/home"), "and landed on /home");
  s.close();
  const n1 = posts.length;
  s = await openTab(`http://localhost:${SITE}/fail`);
  w = await watch(s, 7000);
  check(posts.length === n1 + 1, `failed-login page: one attempt, no loop (${posts.length - n1} posts)`);
  s.close();
  await sendBg({ t: "saveLogin", login: { id: det.id, name: det.name, username: det.username, email: det.email, password: det.password, urls: det.urls, notes: det.notes, autoSignIn: false } });
  const n2 = posts.length;
  s = await openTab(`http://localhost:${SITE}/login`);
  await watch(s, 3500);
  check(posts.length === n2, "not marked automatic: nothing signs in by itself");
  s.close();
} catch (e) { console.log("ERROR", e); failed++; }
finally {
  console.log(failed ? `${failed} FAILED` : "ALL PASSED");
  chrome.kill();
  server.close();
  await sleep(800);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
}
