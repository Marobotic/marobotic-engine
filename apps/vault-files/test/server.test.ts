import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createFilesServer } from "../server/server.ts";

const dir = mkdtempSync(join(tmpdir(), "vf-")), blobs = join(dir, "blobs");
const accounts = createServer((q, r) => { const who = /^Bearer (\w+)$/.exec(q.headers.authorization ?? "")?.[1]; r.writeHead(who === "bad" ? 401 : 200, { "content-type": "application/json" }); r.end(JSON.stringify({ account: { email: `${who}@x.dev` } })); });
await new Promise<void>((ok) => accounts.listen(0, "127.0.0.1", ok));
const srv = createFilesServer({ dataDir: join(dir, "data"), blobDir: blobs, accountUrl: `http://127.0.0.1:${(accounts.address() as AddressInfo).port}`, owners: ["maro@x.dev"], limitGb: 0.001, keepFree: 0 });
await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
after(async () => { await srv.settle(); srv.close(); srv.closeAllConnections(); accounts.close(); accounts.closeAllConnections(); setTimeout(() => rmSync(dir, { recursive: true, force: true }), 50); });

const call = async (who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const raw = body instanceof Uint8Array;
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${who}`, ...headers }, body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) });
  return { status: r.status, j: (await r.clone().json().catch(() => ({}))) as any, b: Buffer.from(await r.arrayBuffer()) };
};
const id = () => randomBytes(16).toString("hex");
const acct = (who: string) => createHash("sha256").update(`${who}@x.dev`).digest("hex");

test("pieces sent side by side land in order, move to the blob store, and come back from any place", async () => {
  const f = id(), data = randomBytes(300_000);
  assert.deepEqual((await call("maro", "POST", "/api/files", { id: f, size: data.length, meta: "m" })).j, { got: 0, done: false });
  const at = [200_000, 100_000, 0];   // the last one first
  const got = await Promise.all(at.map((o) => call("maro", "PUT", `/api/files/${f}/data`, data.subarray(o, o + 100_000), { "x-at": String(o) })));
  assert.deepEqual(got.map((r) => r.status), [200, 200, 200]);
  await srv.settle(); await srv.settle();
  assert.ok(existsSync(join(blobs, acct("maro"), f)) && !existsSync(join(dir, "data/spool", acct("maro"), f)));
  assert.deepEqual((await call("maro", "GET", `/api/files/${f}/data`)).b, data);
  assert.deepEqual((await call("maro", "GET", `/api/files/${f}/data?from=123456`)).b, data.subarray(123_456));
});

test("an upload carries on where it stopped, and a repeated piece is not written twice", async () => {
  const f = id(), data = randomBytes(1000);
  await call("maro", "POST", "/api/files", { id: f, size: 1000, meta: "m" });
  await call("maro", "PUT", `/api/files/${f}/data`, data.subarray(0, 400), { "x-at": "0" });
  const again = await call("maro", "PUT", `/api/files/${f}/data`, data.subarray(0, 400), { "x-at": "0" });
  assert.equal(again.status, 409); assert.equal(again.j.got, 400);
  assert.deepEqual((await call("maro", "POST", "/api/files", { id: f, size: 1000, meta: "m" })).j, { got: 400, done: false });
  assert.equal((await call("maro", "GET", `/api/files/${f}/data`)).status, 409);
  assert.equal((await call("maro", "PUT", `/api/files/${f}/data`, randomBytes(601), { "x-at": "400" })).status, 400);
  assert.equal((await call("maro", "PUT", `/api/files/${f}/data`, data.subarray(400), { "x-at": "400" })).j.done, true);
  assert.deepEqual((await call("maro", "GET", `/api/files/${f}/data`)).b, data);
});

test("other devices see what changed since, deletions too; other accounts see nothing", async () => {
  const f = id();
  const start = (await call("maro", "GET", "/api/files")).j.rev;
  await call("maro", "POST", "/api/files", { id: f, size: 3, meta: "one" });
  await call("maro", "PUT", `/api/files/${f}/data`, Buffer.from("abc"), { "x-at": "0" });
  await call("maro", "PUT", `/api/files/${f}/meta`, { meta: "two" });
  await call("maro", "PUT", `/api/files/${f}/thumb`, Buffer.from("tt"));
  const seen = (await call("maro", "GET", `/api/files?since=${start}`)).j;
  assert.equal(seen.files.length, 1);
  assert.deepEqual({ ...seen.files[0], created: 0 }, { id: f, size: 3, done: true, meta: "two", thumb: true, created: 0 });
  assert.equal((await call("mido", "GET", `/api/files/${f}/data`)).status, 404);
  assert.equal((await call("mido", "DELETE", `/api/files/${f}`)).status, 404);
  assert.equal((await call("mido", "GET", "/api/files")).j.files.length, 0);
  await call("maro", "DELETE", `/api/files/${f}`);
  assert.deepEqual((await call("maro", "GET", `/api/files?since=${seen.rev}`)).j.files, [{ id: f, deleted: true }]);
  assert.equal((await call("maro", "POST", "/api/files", { id: f, size: 3, meta: "x" })).status, 410);
});

test("accounts have a limit, owners don't; no session, no answer", async () => {
  assert.equal((await call("mido", "POST", "/api/files", { id: id(), size: 2_000_000, meta: "m" })).status, 413);
  assert.equal((await call("maro", "POST", "/api/files", { id: id(), size: 2_000_000, meta: "m" })).status, 200);
  assert.equal((await call("bad", "GET", "/api/files")).status, 401);
  assert.equal((await call("maro", "POST", "/api/files", { id: "../../etc/passwd", size: 1, meta: "m" })).status, 400);
});

test("ten wrong PINs and the half key is gone; a right one starts the count again", async () => {
  await call("maro", "POST", "/api/pin", { device: "d1", verifier: "right", share: "half" });
  for (let i = 0; i < 9; i++) assert.equal((await call("maro", "POST", "/api/pin/open", { device: "d1", verifier: "no" })).j.left, 9 - i);
  assert.equal((await call("maro", "POST", "/api/pin/open", { device: "d1", verifier: "right" })).j.share, "half");
  for (let i = 0; i < 9; i++) await call("maro", "POST", "/api/pin/open", { device: "d1", verifier: "no" });
  assert.equal((await call("maro", "POST", "/api/pin/open", { device: "d1", verifier: "no" })).status, 410);
  assert.equal((await call("maro", "POST", "/api/pin/open", { device: "d1", verifier: "right" })).status, 410);
});

test("the key record is never overwritten from an old copy; the records are backed up", async () => {
  assert.equal((await call("maro", "GET", "/api/key")).status, 404);
  assert.equal((await call("maro", "PUT", "/api/key", { base: 0, key: { a: 1 } })).j.rev, 1);
  const no = await call("maro", "PUT", "/api/key", { base: 0, key: { a: 2 } });
  assert.equal(no.status, 409); assert.deepEqual(no.j.key, { a: 1 });
  srv.backup();
  const f = readdirSync(join(blobs, "records")); assert.equal(f.length, 1);
  assert.equal(readFileSync(join(blobs, "records", f[0]!)).subarray(0, 6).toString(), "SQLite");
});

test("a copy needs no upload, outlives the file it came from, and the bytes go with the last one", async () => {
  const f = id(), c = id(), data = randomBytes(5000);
  await call("maro", "POST", "/api/files", { id: f, size: 5000, meta: "a" });
  assert.equal((await call("maro", "POST", `/api/files/${f}/copy`, { id: c, meta: "b" })).status, 409);
  await call("maro", "PUT", `/api/files/${f}/data`, data, { "x-at": "0" }); await call("maro", "PUT", `/api/files/${f}/thumb`, Buffer.from("tt"));
  assert.equal((await call("mido", "POST", `/api/files/${f}/copy`, { id: c, meta: "b" })).status, 404);
  assert.equal((await call("maro", "POST", `/api/files/${f}/copy`, { id: c, meta: "b" })).status, 200);
  const row = (await call("maro", "GET", "/api/files")).j.files.find((x: any) => x.id === c);
  assert.deepEqual([row.meta, row.blob, row.done, row.thumb], ["b", f, true, true]);
  await srv.settle(); await srv.settle();
  await call("maro", "DELETE", `/api/files/${f}`); await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual((await call("maro", "GET", `/api/files/${c}/data`)).b, data);
  assert.equal((await call("maro", "GET", `/api/files/${c}/thumb`)).b.toString(), "tt");
  const c2 = id(); await call("maro", "POST", `/api/files/${c}/copy`, { id: c2, meta: "c" }); await call("maro", "DELETE", `/api/files/${c}`);
  assert.deepEqual((await call("maro", "GET", `/api/files/${c2}/data`)).b, data);
  await call("maro", "DELETE", `/api/files/${c2}`); await new Promise((r) => setTimeout(r, 50));
  assert.ok(!existsSync(join(blobs, acct("maro"), f)));
});

test("a passkey signs in only with our challenge, once, for our page, with its owner there; removing it ends its sessions", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pid = randomBytes(16).toString("base64url"), key = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  assert.equal((await call("maro", "POST", "/api/passkeys", { id: pid, key: "bm8", sealed: "s", name: "PC" })).status, 400);
  assert.equal((await call("maro", "POST", "/api/passkeys", { id: pid, key, sealed: "sealed-box", name: "PC" })).status, 200);
  assert.equal((await call("mido", "POST", "/api/passkeys", { id: pid, key, sealed: "x", name: "PC" })).status, 409);
  const post = async (path: string, b: unknown) => { const r = await fetch(base + path, { method: "POST", body: JSON.stringify(b) }); return { status: r.status, j: (await r.json()) as any }; };
  const go = async (o: { challenge?: string; origin?: string; rp?: string; flags?: number; type?: string; by?: typeof privateKey } = {}) => {
    const challenge = o.challenge ?? (await post("/api/passkey/begin", {})).j.challenge;
    const client = Buffer.from(JSON.stringify({ type: o.type ?? "webauthn.get", challenge, origin: o.origin ?? "https://files.marobotic.dev" }));
    const auth = Buffer.concat([createHash("sha256").update(o.rp ?? "files.marobotic.dev").digest(), Buffer.from([o.flags ?? 5, 0, 0, 0, 0])]);
    const sig = sign("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), o.by ?? privateKey);
    return { challenge, ...(await post("/api/passkey/login", { id: pid, client: client.toString("base64url"), auth: auth.toString("base64url"), sig: sig.toString("base64url") })) };
  };
  const good = await go();
  assert.equal(good.status, 200); assert.equal(good.j.sealed, "sealed-box");
  assert.equal((await go({ challenge: good.challenge })).status, 403);
  for (const bad of [{ challenge: "made-up" }, { origin: "https://evil.dev" }, { rp: "marobotic.dev" }, { flags: 1 }, { type: "webauthn.create" }, { by: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }]) assert.equal((await go(bad)).status, 403, JSON.stringify(Object.keys(bad)));
  assert.equal((await call(good.j.session, "GET", "/api/files")).j.rev, (await call("maro", "GET", "/api/files")).j.rev);
  assert.equal((await call(`${good.j.session}x`, "GET", "/api/files")).status, 401);
  assert.deepEqual((await call("mido", "GET", "/api/passkeys")).j, []);
  await call("mido", "DELETE", `/api/passkeys/${pid}`); assert.equal((await go()).status, 200);
  await call("maro", "DELETE", `/api/passkeys/${pid}`);
  assert.equal((await call(good.j.session, "GET", "/api/files")).status, 401); assert.equal((await go()).status, 404);
});

test("a phone's parts land whole in any order, twice, and on top of what the app had sent; one slice can be read back", async () => {
  const f = id(), data = randomBytes(50_000), step = 10_000;
  const head = (at: number, rate = "0") => ({ "x-at": String(at), "x-vf-size": String(data.length), "x-vf-meta": "m", "x-vf-rate": rate });
  const send = (at: number, rate?: string) => call("maro", "PUT", `/api/files/${f}/data`, data.subarray(at, at + step), head(at, rate));
  assert.deepEqual((await send(30_000)).j, { got: 0, done: false });                    // nobody had begun it
  await call("maro", "PUT", `/api/files/${f}/data`, data.subarray(0, 4_000), { "x-at": "0" });   // the app itself, a little
  assert.equal((await send(40_000)).j.done, false);
  assert.equal((await send(30_000)).j.done, false);
  assert.equal((await send(0)).j.got, 10_000);
  assert.equal((await send(0)).j.got, 10_000);
  assert.equal((await send(20_000)).j.got, 10_000);
  assert.deepEqual((await send(10_000)).j, { got: 50_000, done: true });
  assert.deepEqual((await send(10_000)).j, { got: 50_000, done: true });
  assert.ok(!existsSync(join(dir, "data/spool", acct("maro"), `${f}.parts`)));
  assert.deepEqual((await call("maro", "GET", `/api/files/${f}/data`)).b, data);
  assert.deepEqual((await call("maro", "GET", `/api/files/${f}/data?from=12345&length=678`)).b, data.subarray(12_345, 13_023));
  assert.equal((await call("maro", "GET", `/api/files/${f}/data?from=49999&length=2`)).status, 416);
  const g = id(), slow = (at: number) => call("maro", "PUT", `/api/files/${g}/data`, data.subarray(at, at + 25_000), head(at, "400")), t = Date.now();
  await Promise.all([slow(25_000), slow(0)]);   // 50 KB at 400 kbps: a second, both together
  assert.ok(Date.now() - t > 900, "the limit holds across parts");
  // on mobile data there is none, from there only, and not once the same place is Wi-Fi
  const took = async (ip: string) => { const k = id(), t = Date.now(); await Promise.all([0, 25_000].map((at) => call("maro", "PUT", `/api/files/${k}/data`, data.subarray(at, at + 25_000), { ...head(at, "400"), "x-real-ip": ip }))); return Date.now() - t; };
  await call("maro", "GET", "/api/files", undefined, { "x-real-ip": "10.1.1.1", "x-vf-net": "mobile" });
  assert.ok(await took("10.1.1.1") < 500, "mobile data"); assert.ok(await took("10.9.9.9") > 900, "home");
  await call("maro", "GET", "/api/files", undefined, { "x-real-ip": "10.1.1.1" }); assert.ok(await took("10.1.1.1") > 900, "the same place, now Wi-Fi");
  const h = id();
  assert.equal((await call("maro", "PUT", `/api/files/${h}/data`, data.subarray(0, 10), { ...head(49_995), "x-vf-size": "50000" })).status, 400);
  await call("maro", "PUT", `/api/files/${h}/data`, data.subarray(0, 10), head(20_000));
  await call("maro", "DELETE", `/api/files/${h}`);
  assert.equal((await call("maro", "PUT", `/api/files/${h}/data`, data.subarray(0, 10), head(0))).status, 410);   // deleted: the phone stops
});
