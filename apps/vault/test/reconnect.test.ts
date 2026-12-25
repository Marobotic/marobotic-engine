import { before, test } from "node:test";
import assert from "node:assert/strict";
import { init } from "@marobotic/crypto";
import { Vault } from "../src/vault.ts";
import { mergeOfflineCopy } from "../src/reconnect.ts";

const kdf = { v: 1, alg: "argon2id13", ops: 1, memBytes: 8 * 1024 * 1024 } as const;
before(() => init());

test("reconnecting preserves offline edits and server edits and deletions", () => {
  let time = 1;
  const clock = () => time++;
  const local = Vault.create("a@b.c", "password", { kdf, clock }).vault;
  const deleted = local.add({ type: "note", title: "delete", body: "x" });
  const remote = Vault.unlock(local.toFile(), "password", clock);
  local.remove(deleted.id);
  const offline = local.add({ type: "note", title: "offline", body: "local" });
  const online = remote.add({ type: "note", title: "online", body: "remote" });
  const merged = mergeOfflineCopy(local, remote.toFile(), "password");
  assert.equal(merged.get(deleted.id), undefined);
  assert.deepEqual(merged.get(offline.id)?.data, offline.data);
  assert.deepEqual(merged.get(online.id)?.data, online.data);
});

test("a master password set meanwhile: both copies come together; a wrong password leaves the local copy intact", () => {
  const local = Vault.create("a@b.c", "password", { kdf }).vault;
  local.add({ type: "note", title: "offline", body: "keep" });
  const before = local.toFile();
  const other = Vault.unlock(before, "password");
  other.setMaster("a master one");
  assert.equal(mergeOfflineCopy(local, other.toFile(), "a master one").list("note").length, 1);
  assert.throws(() => mergeOfflineCopy(local, other.toFile(), "password"));
  assert.deepEqual(local.toFile(), before);
});
