import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, pendingStore, sameSiteUrls, PENDING_TTL, type PendingSave, type Store } from "../src/pending.ts";

const memory = (): Store & { data: Map<string, unknown> } => {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(k: string) { return data.get(k) as T | undefined; },
    async set(o) { for (const [k, v] of Object.entries(o)) data.set(k, v); },
    async del(k) { for (const x of Array.isArray(k) ? k : [k]) data.delete(x); },
  };
};
const pend = (over: Partial<PendingSave> = {}): PendingSave => ({
  id: "p1", tabId: 7, url: "https://accounts.example.com/login", origin: "https://accounts.example.com",
  username: "maro", password: "hunter2", state: "new", at: 1_000, ...over,
});

test("the same site: registrable domain, its own SSO hosts, groups; never a look-alike", () => {
  assert.ok(sameSiteUrls("https://login.example.com/x", "https://www.example.com/home"));
  assert.ok(sameSiteUrls("https://sso.example.co.uk/", "https://example.co.uk/"));
  assert.ok(sameSiteUrls("https://accounts.google.com/", "https://www.youtube.com/"));
  assert.ok(!sameSiteUrls("https://example.com/", "https://example.com.evil.io/"));
  assert.ok(!sameSiteUrls("https://example.com/", "https://examp1e.com/"));
  assert.ok(!sameSiteUrls("https://a.github.io/", "https://b.github.io/"));
});

test("a pending sign-in survives page after page on its site, and is never consumed by looking", async () => {
  let t = 1_000;
  const st = pendingStore(memory(), () => t);
  await st.put(pend());
  for (const url of ["https://accounts.example.com/callback", "https://www.example.com/", "https://example.com/home"]) {
    t += 5_000;
    assert.equal((await st.peek(7, url))?.id, "p1", url);
  }
  assert.equal(await st.peek(7, "https://other.org/"), undefined);       // another site: not asked there ...
  assert.equal((await st.peek(7, "https://example.com/"))?.id, "p1");   // ... and still kept for the way back
  assert.equal(await st.peek(8, "https://example.com/"), undefined);     // another tab
});

test("it expires after five minutes and is removed", async () => {
  let t = 1_000;
  const s = memory();
  const st = pendingStore(s, () => t);
  await st.put(pend());
  t = 1_000 + PENDING_TTL;
  assert.ok(await st.peek(7, "https://example.com/"));
  t = 1_000 + PENDING_TTL + 1;
  assert.equal(await st.peek(7, "https://example.com/"), undefined);
  assert.equal(s.data.size, 0);
});

test("Save and Never clear it; an answer for an older prompt does not", async () => {
  const st = pendingStore(memory(), () => 2_000);
  await st.put(pend());
  assert.equal(await st.byId(7, "old"), undefined);
  assert.equal((await st.byId(7, "p1"))?.password, "hunter2");
  await st.clear(7);
  assert.equal(await st.peek(7, "https://example.com/"), undefined);
  assert.equal(await st.byId(7, "p1"), undefined);
});

test("repeated captures keep the original prompt id and expiry across redirects", async () => {
  let t = 1_000;
  const st = pendingStore(memory(), () => t);
  await st.put(pend());
  t += 20_000;
  const repeated = await st.put(pend({ id: "p2", url: "https://www.example.com/home", username: " MARO ", at: t }));
  assert.equal(repeated.id, "p1");
  assert.equal(repeated.at, 1_000);
  assert.equal((await st.byId(7, "p1"))?.id, "p1");
  assert.equal(await st.byId(7, "p2"), undefined);
  t = 1_000 + PENDING_TTL + 1;
  assert.equal(await st.peek(7, "https://example.com/"), undefined);
});

test("Not now suppresses the same credentials for the remaining TTL, including after recreating the store", async () => {
  let t = 1_000;
  const s = memory();
  let st = pendingStore(s, () => t);
  await st.put(pend());
  await st.dismiss(7, "old");
  assert.ok(await st.peek(7, "https://example.com/"));
  await st.dismiss(7, "p1");
  st = pendingStore(s, () => t); // the service worker can restart
  assert.equal(await st.peek(7, "https://example.com/"), undefined);
  assert.equal(await st.byId(7, "p1"), undefined);
  t += 5_000;
  const repeated = await st.put(pend({ id: "p2", username: "MARO", at: t }));
  assert.equal(repeated.id, "p1");
  assert.equal(repeated.dismissed, true);
  assert.equal(repeated.at, 1_000);
  assert.equal(await st.peek(7, "https://example.com/"), undefined);
  t = 1_000 + PENDING_TTL + 1;
  await st.put(pend({ id: "p3", at: t }));
  assert.equal((await st.peek(7, "https://example.com/"))?.id, "p3");
});

test("dismissal allows a different password, account, site or tab immediately", async () => {
  for (const changed of [{ password: "different" }, { username: "someone" }, { url: "https://other.org/" }, { tabId: 8 }]) {
    const st = pendingStore(memory(), () => 2_000);
    await st.put(pend());
    await st.dismiss(7, "p1");
    const p = pend({ id: "p2", ...changed });
    await st.put(p);
    await st.dismiss(p.tabId, "p1"); // stale answers cannot hide a replacement
    assert.equal((await st.peek(p.tabId, p.url))?.id, "p2");
  }
});

test("a newer sign-in in the tab replaces the older one", async () => {
  const st = pendingStore(memory(), () => 2_000);
  await st.put(pend());
  await st.put(pend({ id: "p2", password: "new-pass" }));
  assert.equal(await st.byId(7, "p1"), undefined);
  assert.equal((await st.peek(7, "https://example.com/"))?.password, "new-pass");
});

test("classify: same password = no prompt, changed password = update, unknown = new", () => {
  const site = [{ id: "a", data: { name: "Example", username: "maro", email: "maro@mail.com", password: "hunter2" } }];
  assert.equal(classify(site, "maro", "hunter2"), null);
  assert.equal(classify(site, "MARO@mail.com", "hunter2"), null);
  assert.deepEqual(classify(site, "maro", "other")?.state, "changed");
  assert.equal(classify(site, "maro", "other")?.login?.id, "a");
  assert.deepEqual(classify(site, "someone", "x"), { state: "new" });
  assert.equal(classify(site, "", "hunter2"), null);                     // no name typed: the site's only login
  assert.equal(classify(site, "", "other")?.state, "changed");
  assert.deepEqual(classify([], "maro", "x"), { state: "new" });
});

test("classify normalizes identity casing and whitespace, including email aliases", () => {
  const site = [{ id: "a", data: { name: "Example", username: " Maro ", email: "Maro@Mail.com", password: "hunter2" } }];
  assert.equal(classify(site, "  MARO ", "hunter2"), null);
  assert.equal(classify(site, " maro@MAIL.com ", "hunter2"), null);
  assert.equal(classify(site, " MARO@MAIL.com ", "new")?.login?.id, "a");
  assert.deepEqual(classify(site, "different", "hunter2"), { state: "new" });
  assert.equal(classify(site, "maro", "HUNTER2")?.state, "changed");
});

test("classify checks all matching rows before offering an update on an already duplicated account", () => {
  const site = [
    { id: "old", data: { name: "Old", username: "maro", password: "old-password" } },
    { id: "current", data: { name: "Current", username: "MARO", password: "current-password" } },
  ];
  assert.equal(classify(site, "maro", "current-password"), null);
  assert.equal(classify(site, "maro", "old-password"), null);
});

test("a password-only step with several accounts never creates a blank login or guesses an update target", () => {
  const site = [
    { id: "a", data: { name: "First", username: "first", password: "first-password" } },
    { id: "b", data: { name: "Second", username: "second", password: "second-password" } },
  ];
  assert.equal(classify(site, "", "second-password"), null);
  assert.equal(classify(site, "   ", "unknown-password"), null);
  assert.equal(classify(site, "second", "new-password")?.login?.id, "b");
});
