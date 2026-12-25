import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apnsJwt, cleanSettings, DEFAULT_SETTINGS, iosAlert, NotifiedStore, noteId, PushStore, quietNow, serviceJwt, watchMail,
  type ApnsEnv, type ApnsPush, type MailNote, type Sent,
} from "../server/push.ts";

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

const mail = (id: string, account = "box1", time = 1): MailNote => ({
  key: `${account}:${id}`, account, folderId: "f1", id, from: `Sender ${id}`, fromAddress: "s@x", subject: `Subject ${id}`,
  summary: "", time, to: `${account}@x`,
});

test("the APNs token is ES256 with the key id, raw r||s, verifiable by the key", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwt = apnsJwt({ key_id: "KEY123", team_id: "TEAM9" }, privateKey, 1000);
  const [h, b, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h!, "base64url").toString()), { alg: "ES256", kid: "KEY123" });
  assert.deepEqual(JSON.parse(Buffer.from(b!, "base64url").toString()), { iss: "TEAM9", iat: 1000 });
  const sig = Buffer.from(s!, "base64url");
  assert.equal(sig.length, 64);
  assert.ok(verify("sha256", Buffer.from(`${h}.${b}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, sig));
});

test("phone settings are cleaned; quiet hours run past midnight on the phone's clock", () => {
  assert.deepEqual(cleanSettings({ content: "weird", muted: ["a", 3], tz: 99999, quietFrom: "25:00" }), { ...DEFAULT_SETTINGS, muted: ["a"] });
  assert.equal(cleanSettings(null), undefined);
  const s = { ...DEFAULT_SETTINGS, quietOn: true, quietFrom: "22:00", quietTo: "07:00", tz: 300 };   // UTC-5
  assert.equal(quietNow(s, Date.UTC(2026, 0, 1, 4, 0)), true);    // 23:00 there
  assert.equal(quietNow(s, Date.UTC(2026, 0, 1, 11, 30)), true);  // 06:30 there
  assert.equal(quietNow(s, Date.UTC(2026, 0, 1, 13, 0)), false);  // 08:00 there
  assert.equal(quietNow({ ...s, quietOn: false }, Date.UTC(2026, 0, 1, 4, 0)), false);
});

test("an iPhone alert carries the mail, follows the content setting, is silent in quiet hours, skips muted", () => {
  const m = { ...mail("m1"), summary: "Hello there" };
  const full = iosAlert(m, DEFAULT_SETTINGS, { many: false, badge: 3 })!;
  assert.equal(full.type, "alert");
  assert.equal(full.collapseId, noteId("box1:m1"));
  assert.ok(full.collapseId!.length <= 64);
  const p = full.payload as { aps: Record<string, unknown>; mail: Record<string, string> };
  assert.deepEqual(p.aps.alert, { title: "Sender m1", body: "Subject m1\nHello there" });
  assert.equal(p.aps.sound, "default");
  assert.equal(p.aps.badge, 3);
  assert.deepEqual(p.mail, { account: "box1", folderId: "f1", id: "m1", from: "Sender m1", subject: "Subject m1" });
  const hidden = iosAlert(m, { ...DEFAULT_SETTINGS, content: "hidden" }, { many: false, badge: 1 })!.payload as { aps: { alert: object } };
  assert.deepEqual(hidden.aps.alert, { title: "New mail", body: "Open Letterbox to read it" });
  const quiet = iosAlert(m, { ...DEFAULT_SETTINGS, quietOn: true, quietFrom: "00:00", quietTo: "23:59" }, { many: false, badge: 1, now: Date.UTC(2026, 0, 1, 12) })!;
  const qa = (quiet.payload as { aps: Record<string, unknown> }).aps;
  assert.equal(qa.sound, undefined);
  assert.equal(qa["interruption-level"], "passive");
  assert.equal(iosAlert(m, { ...DEFAULT_SETTINGS, muted: ["box1"] }, { many: false, badge: 1 }), null);
});

test("notified ids survive a restart; a long gap only relearns", () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-push-"));
  try {
    const file = join(dir, "notified.json");
    const n = new NotifiedStore(file);
    assert.equal(n.knows("a@x"), false);
    n.mark("a@x", ["box1:m1"]);
    n.looking("a@x");
    const again = new NotifiedStore(file);
    assert.equal(again.knows("a@x"), true);
    assert.equal(again.has("a@x", "box1:m1"), true);
    assert.equal(again.knows("a@x", Date.now() + 31 * 60_000), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("each mail is notified once, on every phone, across restarts and read/unread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lb-push-"));
  try {
    const store = new PushStore(join(dir, "push.json"));
    store.add("a@x", T(1), "android");
    store.add("a@x", T(2), "android");
    store.add("a@x", T(3), "ios", { settings: { ...DEFAULT_SETTINGS }, topic: "dev.marobotic.letterbox.TEAM" });
    const fcm: [string, Record<string, string>][] = [];
    const apns: [string, ApnsEnv, ApnsPush][] = [];
    let list: MailNote[] | null = [mail("m1")];
    const make = () => watchMail({
      store, notified: new NotifiedStore(join(dir, "notified.json")), every: 1e9,
      unread: async () => list,
      fcm: { send: async (token, data): Promise<Sent> => { fcm.push([token, data]); return token === T(2) ? "gone" : "ok"; } },
      apns: { send: async (token, env, push): Promise<Sent> => { apns.push([token, env, push]); return env === "sandbox" ? "badtoken" : "ok"; } },
    });
    let w = make();
    await w.pass();                       // first look only learns
    await w.pass();                       // nothing changed
    list = null;                          // a mailbox failed: not "all read"
    await w.pass();
    assert.equal(fcm.length + apns.length, 0);

    list = [mail("m1"), mail("m2", "box1", 5), mail("m3", "box1", 3)];
    await w.pass();
    // Android: one message with both new mails, oldest first; the dead token goes
    assert.equal(fcm.length, 2);
    const data = fcm[0]![1];
    assert.equal(data.type, "mail");
    assert.equal(data.fresh, "2");
    assert.deepEqual(JSON.parse(data.mails!).map((m: { id: string }) => m.id), ["m3", "m2"]);
    assert.deepEqual(store.tokensOf("a@x"), [T(1), T(3)]);
    // iPhone: one alert per mail, to the phone's own topic; sandbox refused it, production took it and is kept
    const alerts = apns.filter(([, env, p]) => env === "production" && p.type === "alert");
    assert.deepEqual(alerts.map(([, , p]) => (p.payload as { mail: { id: string } }).mail.id), ["m3", "m2"]);
    assert.equal(alerts[0]![2].topic, "dev.marobotic.letterbox.TEAM");
    assert.equal(store.devicesOf("a@x").find((d) => d.token === T(3))!.env, "production");

    // a restart: the same unread mail is not news
    w.stop();
    w = make();
    const before = fcm.length + apns.length;
    await w.pass();
    assert.equal(fcm.length + apns.length, before);

    // m2 read elsewhere: Android clears it, the iPhone gets a quiet update with its alert id
    list = [mail("m1"), mail("m3", "box1", 3)];
    await w.pass();
    assert.deepEqual(JSON.parse(fcm.at(-1)![1].read!), ["m2"]);
    assert.equal(fcm.at(-1)![1].fresh, "0");
    const bg = apns.at(-1)![2];
    assert.equal(bg.type, "background");
    assert.deepEqual((bg.payload as { read: string[] }).read, [noteId("box1:m2")]);

    // m2 marked unread again: never notified a second time
    const sends = fcm.length + apns.length;
    list = [mail("m1"), mail("m3", "box1", 3), mail("m2", "box1", 5)];
    await w.pass();
    assert.equal(fcm.length + apns.length, sends);
    w.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
