import { test, before } from "node:test";
import assert from "node:assert/strict";
import { init, KDF_V1 } from "@marobotic/crypto";
import { LOCAL, OtherKey, Vault, type VaultFile } from "../src/vault.ts";

const kdf = { ...KDF_V1, ops: 1, memBytes: 8 * 1024 * 1024 };
const note = (title: string) => ({ type: "note" as const, title, body: "" });
const titles = (v: Vault) => v.list("note").map((i) => (i.data as { title: string }).title).sort();
const copy = (f: VaultFile) => JSON.parse(JSON.stringify(f)) as VaultFile;
before(() => init());

test("a master password: the account password, and copies saved before, open nothing any more", () => {
  const { vault, recoveryCode } = Vault.create("mi@marobotic.dev", "account-pw", { kdf });
  vault.add(note("one"));
  const before = copy(vault.toFile());
  const oldKey = Vault.unlock(before, "account-pw").keyBytes();
  const kit = vault.setMaster("only on my devices");
  vault.add(note("two"));
  const now = copy(vault.toFile());
  assert.throws(() => Vault.unlock(now, "account-pw"), /wrong password/);
  assert.throws(() => Vault.withKey(now, oldKey), /wrong key/);                     // an old copy's key is worthless on the new one
  assert.throws(() => Vault.unlockWithRecovery(now, recoveryCode));
  assert.deepEqual(titles(Vault.unlock(now, "only on my devices")), ["one", "two"]);
  assert.deepEqual(titles(Vault.unlockWithRecovery(now, kit)), ["one", "two"]);
  assert.ok(vault.hasMaster && vault.opensWith("only on my devices") && !vault.opensWith("account-pw"));
  assert.ok(!JSON.stringify(now).includes("only on my devices"));
});

test("changing the master password, and going back to the account password", () => {
  const { vault } = Vault.create("mi@marobotic.dev", "account-pw", { kdf });
  vault.add(note("one"));
  const kit = vault.setMaster("first one");
  vault.changeMaster("second one");
  const f = copy(vault.toFile());
  assert.throws(() => Vault.unlock(f, "first one"));
  assert.deepEqual(titles(Vault.unlock(f, "second one")), ["one"]);
  assert.deepEqual(titles(Vault.unlockWithRecovery(f, kit)), ["one"]);                // the kit still works
  vault.setPassword("account-pw");
  assert.ok(!vault.hasMaster);
  assert.deepEqual(titles(Vault.unlock(copy(vault.toFile()), "account-pw")), ["one"]);
});

test("a vault without an account, joining one later", () => {
  const { vault, recoveryCode } = Vault.create(LOCAL, "just here", { kdf, master: true });
  vault.add(note("mine"));
  assert.ok(vault.isLocal && vault.hasMaster);
  const f = copy(vault.toFile());
  assert.equal(f.email, "local");
  assert.deepEqual(titles(Vault.unlock(f, "just here")), ["mine"]);
  const again = Vault.unlock(f, "just here");
  again.joinAccount("Mi@Marobotic.dev");
  const joined = copy(again.toFile());
  assert.equal(joined.email, "mi@marobotic.dev");
  assert.deepEqual(titles(Vault.unlock(joined, "just here")), ["mine"]);              // the same password after joining
  assert.deepEqual(titles(Vault.unlockWithRecovery(joined, recoveryCode)), ["mine"]);
});

test("two devices: a new recovery kit or password isn't put back by the other one's next save", () => {
  const { vault: a, recoveryCode: oldKit } = Vault.create("mi@marobotic.dev", "pw-one-1", { kdf });
  a.add(note("one"));
  const b = Vault.unlock(copy(a.toFile()), "pw-one-1");
  const newKit = a.newRecoveryKit();
  const server = copy(a.toFile());
  b.add(note("from b"));
  b.absorb(server);
  const saved = copy(b.toFile());
  assert.deepEqual(titles(Vault.unlockWithRecovery(saved, newKit)), ["from b", "one"]);
  assert.throws(() => Vault.unlockWithRecovery(saved, oldKit));
  // ...and a change made here wins over the server's until it was sent
  b.setPassword("pw-two-2");
  b.absorb(server);
  assert.ok(b.opensWith("pw-two-2"));
  b.sent(b.toFile());
  a.absorb(copy(b.toFile()));
  a.sent(a.toFile());
  a.absorb(copy(b.toFile()));
  assert.ok(a.opensWith("pw-two-2"));
});

test("a master password set on one device: the other has to sign in again, and loses nothing", () => {
  let now = 1000;
  const { vault: a } = Vault.create("mi@marobotic.dev", "account-pw", { kdf, clock: () => now++ });
  a.add(note("one"));
  const old = copy(a.toFile());
  const b = Vault.unlock(old, "account-pw", () => now++);
  b.add(note("offline on b"));
  a.setMaster("master pass");
  a.absorb(old);                                                                       // the server still had the old one: read with the old key
  const server = copy(a.toFile());
  assert.throws(() => b.absorb(server), OtherKey);
  assert.deepEqual(titles(b), ["offline on b", "one"]);                                // untouched by the refused one
  const again = Vault.unlock(server, "master pass", () => now++);
  again.takeFrom(Vault.unlock(copy(b.toFile()), "account-pw"));
  assert.deepEqual(titles(Vault.unlock(copy(again.toFile()), "master pass")), ["offline on b", "one"]);
});
