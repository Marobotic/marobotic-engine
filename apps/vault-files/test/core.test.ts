import { test, before } from "node:test";
import assert from "node:assert/strict";
import { init } from "@marobotic/crypto";
import * as c from "../src/crypto.ts";
import { Pace } from "../src/pace.ts";
import { mediaRange } from "../src/media-range.ts";

before(init);

test("a chunk opens only in its own place, in its own file, unchanged", async () => {
  const meta = { name: "a", type: "", size: 5, added: 0, key: c.newFileKey() }, key = await c.fileKey(meta), id = c.newId();
  const s = await c.sealChunk(key, id, 3, false, new TextEncoder().encode("hello"));
  assert.equal(s.length, 5 + c.TAG);
  assert.equal(new TextDecoder().decode(await c.openChunk(key, id, 3, false, s as Uint8Array<ArrayBuffer>)), "hello");
  const bad = s.slice(); bad[0]! ^= 1;
  for (const p of [() => c.openChunk(key, id, 4, false, s as any), () => c.openChunk(key, id, 3, true, s as any), () => c.openChunk(key, c.newId(), 3, false, s as any), () => c.openChunk(key, id, 3, false, bad as any)]) await assert.rejects(p, /damaged/);
  assert.equal(c.sealedSize(0), 16); assert.equal(c.sealedSize(c.CHUNK), c.CHUNK + 16); assert.equal(c.sealedSize(c.CHUNK + 1), c.CHUNK + 33);
});

test("the file key opens with the password or the recovery code, and a new password takes over", () => {
  const w = c.wrapKeyOf("a@b.c", "one"), { box, code, record } = c.newKeyRecord(w);
  assert.deepEqual(c.openByPassword(record, w), box);
  assert.deepEqual(c.openByRecovery(record, code.toLowerCase()), box);
  assert.equal(c.recoveryOf(record, box), code);
  const w2 = c.wrapKeyOf("a@b.c", "two");
  assert.throws(() => c.openByPassword(record, w2));
  const r2 = c.rewrap(record, box, w2);
  assert.deepEqual(c.openByPassword(r2, w2), box); assert.deepEqual(c.openByRecovery(r2, code), box);
});

test("the PIN alone, or the other half alone, opens nothing", async () => {
  const box = crypto.getRandomValues(new Uint8Array(32)), share = c.newShare(), p = c.pinParts("dev", "123456");
  const sealed = await c.sealBox(p.half, share, box);
  assert.deepEqual(await c.openBox(c.pinParts("dev", "123456").half, share, sealed), box);
  await assert.rejects(c.openBox(c.pinParts("dev", "123457").half, share, sealed));
  await assert.rejects(c.openBox(p.half, c.newShare(), sealed));
  await assert.rejects(c.openBox(c.pinParts("other", "123456").half, share, sealed));
});

test("the account's PIN is in the key record for an open device only", () => {
  const w = c.wrapKeyOf("a@b.c", "one"), { box, record } = c.newKeyRecord(w);
  assert.equal(c.pinOf(record, box), null);
  const r = c.withPin(record, box, "804215");
  assert.equal(c.pinOf(r, box), "804215"); assert.ok(!JSON.stringify(r).includes("804215"));
  assert.throws(() => c.pinOf(r, crypto.getRandomValues(new Uint8Array(32)))); assert.throws(() => c.pinOf(r, w));
  assert.equal(c.pinOf(c.rewrap(r, box, c.wrapKeyOf("a@b.c", "two")), box), "804215");   // a new password leaves it
});

test("no second ever carries more than the limit and one piece, also after a pause", async () => {
  let t = 0; const rate = 125_000, sent: [number, number][] = [];
  const pace = new Pace(() => rate, () => t, async (ms) => { t += ms; });
  for (let i = 0; i < 200; i++) { if (i === 100) t += 60_000; const n = pace.piece(); await pace.turn(n); sent.push([t, n]); }
  for (const [at] of sent) assert.ok(sent.filter(([x]) => x >= at && x < at + 1000).reduce((a, [, n]) => a + n, 0) <= rate + pace.piece());
  const first = sent.slice(0, 100), secs = (first.at(-1)![0] - first[0]![0]) / 1000;
  assert.ok(first.reduce((a, [, n]) => a + n, 0) / secs > rate * 0.95);
});

test("a player's range is read as the web does it", () => {
  assert.deepEqual(mediaRange(null, 10), [0, 9]); assert.deepEqual(mediaRange("bytes=0-1", 10), [0, 1]); assert.deepEqual(mediaRange("bytes=4-", 10), [4, 9]);
  assert.deepEqual(mediaRange("bytes=-2", 10), [8, 9]); assert.deepEqual(mediaRange("bytes=5-99", 10), [5, 9]);
  for (const bad of ["bytes=10-", "bytes=-", "bytes=3-1", "lines=1-2"]) assert.equal(mediaRange(bad, 10), null);
});
