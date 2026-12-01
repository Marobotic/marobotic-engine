import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const port = 9333;
const extensionId = "dhonkedgjnngkclmpofnejkddphdbnkp";
const extensionUrl = `chrome-extension://${extensionId}/popup.html`;
const readyFile = process.argv[2] ?? "C:/build/vault-overlay-session/extension-ready.txt";
const base = `http://127.0.0.1:${port}`;

async function json(url, init) {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

async function waitFor(label, read, accepts, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (accepts(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let nextId = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const finish = pending.get(message.id);
      pending.delete(message.id);
      message.error ? finish.reject(new Error(message.error.message)) : finish.resolve(message);
    }
  };
  return {
    call(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { socket.close(); },
  };
}

if (process.argv[2] === "--close") {
  const version = await json(`${base}/json/version`);
  const browser = await connect(version.webSocketDebuggerUrl);
  await browser.call("Browser.close");
  browser.close();
  console.log("Closed the temporary Edge profile through CDP.");
  process.exit(0);
}

const targets = await json(`${base}/json/list`);
let page = targets.find((target) => target.url === extensionUrl);
if (!page) page = await json(`${base}/json/new?${encodeURIComponent(extensionUrl)}`, { method: "PUT" });

const pageCdp = await connect(page.webSocketDebuggerUrl);
await pageCdp.call("Runtime.enable");
await pageCdp.call("Page.enable");

async function evaluate(expression) {
  const response = await pageCdp.call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (response.result?.exceptionDetails) {
    throw new Error(response.result.exceptionDetails.exception?.description ?? "popup page evaluation failed");
  }
  return response.result?.result?.value;
}

await waitFor("extension popup page", evaluate.bind(null, "document.readyState"), (value) => value === "complete");
await waitFor(
  "extension popup state",
  evaluate.bind(null, "Boolean(document.querySelector('#pw') || document.querySelector('#list'))"),
  Boolean,
);
const needsLogin = await evaluate("Boolean(document.querySelector('#pw'))");
console.log(`Extension popup sign-in screen: ${needsLogin}`);
if (needsLogin) {
  const submitted = await evaluate(`(() => {
    const email = document.querySelector('#em');
    const password = document.querySelector('#pw');
    if (!password) return false;
    if (email) { email.value = 'test@marobotic.dev'; email.dispatchEvent(new Event('input', { bubbles: true })); }
    password.value = 'test-pass';
    password.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('form').requestSubmit();
    return true;
  })()`);
  console.log(`Submitted E2E sign-in form: ${submitted}`);
}

try {
  await waitFor("extension item list", evaluate.bind(null, "Boolean(document.querySelector('#list'))"), Boolean);
} catch (error) {
  const state = await evaluate(`({title: document.title, body: document.body.innerText, app: document.querySelector('#app')?.innerHTML.slice(0, 1200)})`);
  console.error(`Extension popup state before failure: ${JSON.stringify(state)}`);
  throw error;
}
await evaluate(`(() => {
  const all = document.querySelector('[data-tab="all"]');
  if (all && !all.classList.contains('on')) all.click();
  const search = document.querySelector('#q');
  if (search) {
    search.value = 'Local test';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return true;
})()`);
await waitFor(
  "the two test login rows",
  evaluate.bind(null, `Array.from(document.querySelectorAll('#list .row .txt b')).map((e) => e.textContent)`),
  (rows) => rows?.some((row) => row === "Local test") && rows?.some((row) => row === "Local test (2)"),
);

const version = await json(`${base}/json/version`);
const browserCdp = await connect(version.webSocketDebuggerUrl);
const { result: { windowId } } = await browserCdp.call("Browser.getWindowForTarget", { targetId: page.id });
await browserCdp.call("Browser.setWindowBounds", {
  windowId,
  bounds: { left: 480, top: 30, width: 440, height: 700, windowState: "normal" },
});
await pageCdp.call("Page.bringToFront");
mkdirSync(dirname(readyFile), { recursive: true });
writeFileSync(readyFile, JSON.stringify({ extensionUrl, windowId, ready: true }));
console.log(`Extension popup is ready: ${extensionUrl}`);
pageCdp.close();
browserCdp.close();
