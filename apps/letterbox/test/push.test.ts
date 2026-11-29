import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PushStore, serviceJwt, watchMail, type Sent } from "../server/push.ts";

const T = (n: number) => `token-${String(n).padStart(20, "0")}`;

test("the service JWT is RS256, signed by the key, for FCM's scope", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = { project_id: "p", client_email: "sa@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  const jwt = serviceJwt(key, 1000);
  const [h, b, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h!, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  const body = JSON.parse(Buffer.from(b!, "base64url").toString());
  assert.equal(body.iss, key.client_email);
  assert.equal(body.scope, "https://www.googleapis.com/auth/firebase.messaging");
  assert.equal(body.aud, "https://oauth2.googleapis.com/token");
  assert.equal(body.exp - body.iat, 3600);
  assert.ok(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s!, "base64url")));
});

test("tokens: added once, moved to whoever registers them, removed, kept on disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-push-"));
  try {
    const file = join(dir, "push.json");
    const s = new PushStore(file);
    s.add("a@x", T(1));
    s.add("a@x", T(1));
    s.add("a@x", T(2));
    assert.deepEqual(s.tokensOf("a@x"), [T(1), T(2)]);
    s.add("b@x", T(1));
    assert.deepEqual(s.tokensOf("a@x"), [T(2)]);
    assert.deepEqual(s.tokensOf("b@x"), [T(1)]);
    s.remove(T(2), "b@x");                  // not b's: stays
    assert.deepEqual(s.tokensOf("a@x"), [T(2)]);
    s.remove(T(2), "a@x");
    assert.deepEqual(new PushStore(file).users(), ["b@x"]);
    for (let i = 0; i < 12; i++) s.add("c@x", T(100 + i));
    assert.equal(s.tokensOf("c@x").length, 10);
    assert.equal(s.tokensOf("c@x")[0], T(102));
    assert.ok(JSON.parse(readFileSync(file, "utf8")).tokens.length === 11);
    assert.ok(!PushStore.valid("short") && !PushStore.valid("a b".repeat(10)) && PushStore.valid(T(1)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the watcher pushes on new or read mail, skips failed looks, drops dead tokens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-push-"));
  try {
    const store = new PushStore(join(dir, "push.json"));
    store.add("a@x", T(1));
    store.add("a@x", T(2));
    const sent: [string, string][] = [];
    let ids: string[] | null = ["m1"];
    const w = watchMail({
      store, every: 1e9,
      unread: async () => ids,
      sender: { send: async (token, data): Promise<Sent> => { sent.push([token, data.fresh!]); return token === T(2) ? "gone" : "ok"; } },
    });
    await w.pass();                       // first look only learns
    assert.deepEqual(sent, []);
    await w.pass();                       // nothing changed
    assert.deepEqual(sent, []);
    ids = null;                           // a mailbox failed: not "all read"
    await w.pass();
    assert.deepEqual(sent, []);
    ids = ["m1", "m2", "m3"];
    await w.pass();
    assert.deepEqual(sent, [[T(1), "2"], [T(2), "2"]]);
    assert.deepEqual(store.tokensOf("a@x"), [T(1)]);
    ids = ["m3"];                         // read elsewhere: the phone clears its notifications
    await w.pass();
    assert.deepEqual(sent.at(-1), [T(1), "0"]);
    w.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
