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
  if (url.pathname === "/user-step") return send(200, page(`<form action="/password-step">
    <input id="user" name="username" autocomplete="username"><button id="go">Next</button></form>`));
  if (url.pathname === "/password-step") return send(200, form("/login").replace(/  <input id="user"[^>]+>/, ""));
  if (url.pathname === "/spa") return send(200, form("/spa").replace('<form id="f"', '<form onsubmit="event.preventDefault()" id="f"'));
  if (url.pathname === "/otp") return send(200, page(`<form onsubmit="event.preventDefault()">
    <input id="user" name="username" autocomplete="username">
    <label for="pass">${url.searchParams.get("label") || "Code"}</label>
    <input id="pass" name="${url.searchParams.get("name") || "otp"}" type="password" autocomplete="${url.searchParams.get("ac") || "off"}">
    <button id="go">Verify</button></form>`));
  if (url.pathname === "/mixed") return send(200, form("/mixed").replace('<form id="f"', '<form onsubmit="event.preventDefault()" id="f"').replace('<button', '<label for="otp">One-Time Password</label><input id="otp" name="otppw" type="password"><button'));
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
const promptId = async (s) => {
  const [bar] = await findNodes(s, (n) => n.nodeName === "DIV" && (n.attributes ?? []).includes("data-id"));
  return bar?.attributes[bar.attributes.indexOf("data-id") + 1];
};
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
  // Closing a CDP socket alone leaves the tab alive (and able to affect later cases).
  return { ...s, close: async () => { await s.call("Page.close"); s.close(); } };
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
  const pop = await connect(await waitTarget("background.js"));
  await evalIn(pop, `chrome.runtime.sendNativeMessage = (_h, _m, cb) => cb(null)`);   // the worker; the popup page signs in
  await sleep(500);
  const popup = await openTab("chrome-extension://dhonkedgjnngkclmpofnejkddphdbnkp/popup.html");
  await sleep(800);
  const sendBg = (m) => evalIn(popup, `chrome.runtime.sendMessage(${JSON.stringify(m)})`);
  await sendBg({ t: "signIn", email: "test@marobotic.dev", password: "test-pass" });
  await sleep(1500);
  const st = await sendBg({ t: "state" });
  check(st?.state === "open", `signed in to the mock account (${st?.state})`);
  const logins = async () => (await sendBg({ t: "list", q: "", site: false })).items.filter((i) => i.kind === "login");

  // Regression cases: same-document captures and password-shaped OTP inputs.
  for (const query of ["ac=one-time-code", "name=otppw&label=One-Time%20Password", "name=password&label=Security%20code"]) {
    const otp = await openTab(`http://localhost:${SITE}/otp?${query}`);
    await sleep(800);
    await typeSignIn(otp, "otp-user", "123456");
    await sleep(1800);
    check(await promptText(otp) === null, `OTP never offers to save (${query})`);
    await otp.call("Page.navigate", { url: `http://localhost:${SITE}/home` });
    await sleep(1800);
    check(await promptText(otp) === null, "OTP pagehide never offers to save");
    await otp.close();
  }
  const spa = await openTab(`http://localhost:${SITE}/spa`);
  await sleep(800);
  await typeSignIn(spa, "dismiss-me", "pw-dismiss");
  check(await promptSoon(spa) === "Save this login to Vault?", "SPA submission prompts");
  const firstPromptId = await promptId(spa);
  await sleep(4300);
  await evalIn(spa, `document.querySelector('#go').click()`);
  await sleep(1800);
  check(await promptId(spa) === firstPromptId, "repeated SPA capture keeps the prompt id");
  check(await clickButton(spa, "data-x"), "SPA Not now clicked");
  await sleep(4300); // beyond the old four-second capture debounce
  await evalIn(spa, `document.querySelector('#go').click()`);
  await sleep(1800);
  check(await promptText(spa) === null, "unchanged SPA credentials stay dismissed after repeated captures");
  await spa.call("Page.navigate", { url: `http://localhost:${SITE}/home` });
  await sleep(1800);
  check(await promptText(spa) === null, "dismissed SPA credentials stay dismissed on pagehide");
  await spa.close();

  const mixed = await openTab(`http://localhost:${SITE}/mixed`);
  await sleep(800);
  await evalIn(mixed, `document.querySelector('#otp').focus()`);
  await mixed.call("Input.insertText", { text: "654321" });
  await typeSignIn(mixed, "mixed-user", "real-password");
  check(await promptSoon(mixed) === "Save this login to Vault?", "password alongside OTP prompts for the login");
  check(await clickButton(mixed, "data-save"), "mixed login saved");
  await sleep(800);
  const mixedRow = (await logins()).find((l) => l.sub === "mixed-user");
  check(!!mixedRow && (await sendBg({ t: "item", id: mixedRow.id })).password === "real-password", "saved the password, never the OTP");
  await mixed.close();

  // Two outstanding prompts for one account must not create duplicate vault rows.
  const concurrent = await Promise.all([openTab(`http://localhost:${SITE}/spa`), openTab(`http://localhost:${SITE}/spa`)]);
  await sleep(800);
  for (const tab of concurrent) {
    await typeSignIn(tab, "two-prompts", "one-password");
    check(await promptSoon(tab) === "Save this login to Vault?", "each tab has an outstanding prompt");
  }
  check(await clickButton(concurrent[0], "data-save"), "first outstanding prompt saved");
  for (let t = 0; t < 6000 && await promptText(concurrent[0]); t += 200) await sleep(200);
  check(await clickButton(concurrent[1], "data-save"), "second outstanding prompt answered");
  for (let t = 0; t < 6000 && await promptText(concurrent[1]); t += 200) await sleep(200);
  check((await logins()).filter((l) => l.sub === "two-prompts").length === 1, "two Save answers create exactly one login");
  for (const tab of concurrent) await tab.close();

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
  const saved = (await logins()).find((l) => l.sub === "newuser");
  check(!!saved, "login saved with its username");
  const d = saved && (await sendBg({ t: "item", id: saved.id }));
  check(d?.password === "pw-new-1" && (d?.username === "newuser" || d?.email === "newuser"), "saved username and password together");
  check((await promptText(s)) === null, "prompt gone after Save");
  await s.call("Page.reload"); await sleep(1500);
  check((await promptText(s)) === null, "and it does not come back");
  await s.close();

  // B. Repeat sign-in: still exactly one saved row, also with different username casing.
  const countBeforeRepeat = (await logins()).length;
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await typeSignIn(s, "newuser", "pw-new-1");
  w = await watch(s, 4500);
  check(w.prompt === null, `same password: no prompt (${w.prompt})`);
  check((await logins()).length === countBeforeRepeat && (await logins()).filter((l) => l.sub === "newuser").length === 1, "repeat sign-in leaves exactly one login for the account");
  await s.close();

  for (const user of ["NEWUSER", " NewUser "]) {
    s = await openTab(`http://localhost:${SITE}/login`);
    await sleep(800);
    await typeSignIn(s, user, "pw-new-1");
    w = await watch(s, 3500);
    check(w.prompt === null && (await logins()).length === countBeforeRepeat, `username casing/whitespace keeps one login (${user})`);
    await s.close();
  }
  // The same saved account accepts its email alias as well as its username.
  await sendBg({ t: "saveLogin", login: { id: d.id, name: d.name, username: d.username, email: "newuser@example.com", password: d.password, urls: d.urls, notes: d.notes } });
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(800);
  await typeSignIn(s, "NEWUSER@EXAMPLE.COM", "pw-new-1");
  w = await watch(s, 3500);
  check(w.prompt === null && (await logins()).length === countBeforeRepeat, "email alias sign-in keeps one login");
  await s.close();

  // A multi-step sign-in, with several saved accounts, must not create a blank row.
  for (const rememberUser of [true, false]) {
    s = await openTab(`http://localhost:${SITE}/${rememberUser ? "user-step" : "password-step"}`);
    await sleep(800);
    if (rememberUser) {
      await evalIn(s, `document.querySelector('#user').focus()`);
      await s.call("Input.insertText", { text: "NEWUSER@EXAMPLE.COM" });
      await evalIn(s, `document.querySelector('#go').click()`);
      await sleep(800);
    }
    await evalIn(s, `document.querySelector('#pass').focus()`);
    await s.call("Input.insertText", { text: "pw-new-1" });
    await evalIn(s, `document.querySelector('#go').click()`);
    w = await watch(s, 3500);
    check(w.prompt === null && (await logins()).length === countBeforeRepeat, `password-only step with multiple accounts creates no blank login (remembered username: ${rememberUser})`);
    await s.close();
  }

  // C. a changed password: Update prompt; Not now hides it for the remaining TTL
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await typeSignIn(s, "newuser", "pw-new-2");
  w = await watch(s, 4500);
  check((w.prompt ?? await promptSoon(s)) === "Update the password in Vault?", `changed password: update prompt (${w.prompt})`);
  check(await clickButton(s, "data-x"), "Not now clicked");
  await sleep(500);
  await s.call("Page.reload"); await sleep(1500);
  check((await promptText(s)) === null, "after Not now the prompt stays away");
  await s.close();

  // D. five minutes: the stored sign-in expires (aged in storage, no waiting)
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await typeSignIn(s, "newuser", "pw-new-3");
  w = await watch(s, 4500);
  check((w.prompt ?? await promptSoon(s)) === "Update the password in Vault?", "a new attempt prompts again");
  const expiringId = await promptId(s);
  check(!!expiringId, "expiry test found its prompt id");
  await evalIn(popup, `chrome.storage.session.get(null).then((o) => { const k = Object.keys(o).find((x) => x.startsWith("pending:") && o[x].id === ${JSON.stringify(expiringId)}); if (!k) throw new Error("pending prompt missing"); const p = o[k]; p.at -= 5 * 60_000 + 1000; return chrome.storage.session.set({ [k]: p }); })`);
  await s.call("Page.reload"); await sleep(1500);
  check((await promptText(s)) === null, "older than five minutes: no prompt");
  await s.close();

  // E. picking a login fills both fields; the person still presses Sign in.
  const before = posts.length;
  s = await openTab(`http://localhost:${SITE}/login`);
  await sleep(1500);
  await evalIn(popup, `chrome.tabs.query({}).then((t) => chrome.tabs.sendMessage(t.filter((x) => (x.url ?? "").endsWith("/login")).map((x) => x.id).sort((a, b) => b - a)[0], { t: "fillBest" }))`);
  await sleep(2500);
  const filled = await evalIn(s, `({ user: document.querySelector('#user').value, pass: document.querySelector('#pass').value })`);
  check(posts.length === before && !!filled.user && !!filled.pass, "picking a login fills both fields without submitting");
  await evalIn(s, `document.querySelector('#go').click()`);
  await sleep(2500);
  check(posts.length === before + 1 && posts.at(-1).user === filled.user && posts.at(-1).pass === filled.pass, "Sign in submits the picked credentials");
  await s.close();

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
  await s.close();
  const n1 = posts.length;
  s = await openTab(`http://localhost:${SITE}/fail`);
  w = await watch(s, 7000);
  check(posts.length === n1 + 1, `failed-login page: one attempt, no loop (${posts.length - n1} posts)`);
  await s.close();
  await sendBg({ t: "saveLogin", login: { id: det.id, name: det.name, username: det.username, email: det.email, password: det.password, urls: det.urls, notes: det.notes, autoSignIn: false } });
  const n2 = posts.length;
  s = await openTab(`http://localhost:${SITE}/login`);
  await watch(s, 3500);
  check(posts.length === n2, "not marked automatic: nothing signs in by itself");
  await s.close();
} catch (e) { console.log("ERROR", e); failed++; }
finally {
  console.log(failed ? `${failed} FAILED` : "ALL PASSED");
  chrome.kill();
  server.close();
  await sleep(800);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
}
