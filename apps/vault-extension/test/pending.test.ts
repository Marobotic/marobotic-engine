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

test("Save, Never and Not now clear it; an answer for an older prompt does not", async () => {
  const st = pendingStore(memory(), () => 2_000);
  await st.put(pend());
  assert.equal(await st.byId(7, "old"), undefined);
  assert.equal((await st.byId(7, "p1"))?.password, "hunter2");
  await st.clear(7);
  assert.equal(await st.peek(7, "https://example.com/"), undefined);
  assert.equal(await st.byId(7, "p1"), undefined);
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
