import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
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
