import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { x25519 } from "@noble/curves/ed25519.js";
import * as c from "../server/tuta/crypto.ts";
import { encode, decode } from "../server/tuta/codec.ts";
import { call, setFetchForTests, resetSessionsForTests, sessionIdOf, sessionFor, parseSecret, parseBlobs, versionId } from "../server/tuta/session.ts";
import { tuta, normaliseFolders, page } from "../server/tuta.ts";
import type { LoginStep } from "../server/mail.ts";

const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");

afterEach(() => { c.setRandomForTests(null); setFetchForTests(null); resetSessionsForTests(); });

// ---------- Tuta's own compatibility vectors (test/tests/api/worker/crypto/CompatibilityTestData.json) ----------

test("AES-256 and AES-128(+MAC) match Tuta's vectors, keys included", () => {
  for (const t of V.aes256Tests) {
    c.setRandomForTests((n) => hex(t.seed).slice(0, n));
    const key = hex(t.hexKey);
    assert.equal(c.b64(c.aesEncrypt(key, c.unb64(t.plainTextBase64))), t.cipherTextBase64);
    assert.equal(c.b64(c.aesDecrypt(key, c.unb64(t.cipherTextBase64))), t.plainTextBase64);
    assert.equal(c.b64(c.encryptKey(key, hex(t.keyToEncrypt128))), t.encryptedKey128);
    assert.equal(c.b64(c.encryptKey(key, hex(t.keyToEncrypt256))), t.encryptedKey256);
    assert.equal(toHex(c.decryptKey(key, c.unb64(t.encryptedKey256))), t.keyToEncrypt256);
  }
  for (const t of V.aes128Tests) {
    const key = hex(t.hexKey);
    assert.equal(c.b64(c.aesDecrypt(key, c.unb64(t.cipherTextBase64))), t.plainTextBase64); // legacy, no MAC
    assert.equal(c.b64(c.encryptKey(key, hex(t.keyToEncrypt128))), t.encryptedKey128);
    assert.equal(toHex(c.decryptKey(key, c.unb64(t.encryptedKey256))), t.keyToEncrypt256);
  }
  for (const t of V.aes128MacTests) {
    c.setRandomForTests((n) => hex(t.seed).slice(0, n));
    assert.equal(c.b64(c.aesEncrypt(hex(t.hexKey), c.unb64(t.plainTextBase64))), t.cipherTextBase64);
  }
});

test("a tampered AES ciphertext fails its MAC; an unauthenticated one under a 256-bit key is refused", () => {
  const t = V.aes256Tests[0]!;
  const ct = c.unb64(t.cipherTextBase64);
  ct[20] = ct[20]! ^ 1;
  assert.throws(() => c.aesDecrypt(hex(t.hexKey), ct), /invalid mac/);
  assert.throws(() => c.aesDecrypt(hex(t.hexKey), new Uint8Array(32)), /unauthenticated/);
});

test("AEAD (AES-CTR then BLAKE3) and its key derivation match Tuta's vectors", () => {
  for (const t of V.aeadTests) {
    c.setRandomForTests((n) => hex(t.seed).slice(0, n));
    const keys = { version: 3 as const, enc: hex(t.encryptionKey), mac: hex(t.authenticationKey) };
    const ad = c.unb64(t.associatedData);
    assert.equal(c.b64(c.aeadEncrypt(keys, c.unb64(t.plaintextBase64), ad)), t.ciphertextBase64);
    assert.equal(c.b64(c.aeadDecrypt(keys, c.unb64(t.ciphertextBase64), ad)), t.plaintextBase64);
    assert.equal(toHex(c.aeadDecrypt(keys, c.unb64(t.encryptedKey), ad)), t.plaintextKey);
    assert.throws(() => c.aeadDecrypt(keys, c.unb64(t.ciphertextBase64), new Uint8Array([1])), /invalid mac/);
  }
  for (const t of V.aeadKeyDerivationTests) {
    const nonce = hex(t.kdfNonceHex);
    assert.equal(toHex(c.deriveInstanceKey(hex(t.groupKey256Hex), nonce)), t.instanceKeyFrom256Hex);
    assert.equal(toHex(c.deriveInstanceKey(hex(t.groupKey128Hex), nonce)), t.instanceKeyFrom128Hex);
    const g = c.aeadKeysFromGroupKey(hex(t.groupKey256Hex), 0, nonce, t.globalInstanceTypeId);
    assert.deepEqual([toHex(g.enc), toHex(g.mac)], [t.encryptionKeyFrom256Hex, t.authenticationKeyFrom256Hex]);
    const s = c.aeadKeysFromSessionKey(hex(t.sessionKeyHex), t.globalInstanceTypeId);
    assert.deepEqual([toHex(s.enc), toHex(s.mac)], [t.encryptionKeyFromSessionKeyHex, t.authenticationKeyFromSessionKeyHex]);
  }
  for (const t of V.blake3Tests) {
    assert.equal(toHex(c.blake3Mac(hex(t.keyHex), hex(t.dataHex))), t.tagHex);
    assert.equal(toHex(c.blake3Kdf(hex(t.keyHex), t.context, t.lengthInBytes)), t.kdfOutputHex);
  }
});

test("HMAC-SHA256, HKDF and Tuta's byte-array encoding match the vectors", () => {
  for (const t of V.hmacSha256Tests) assert.equal(toHex(c.hmacSha256(hex(t.keyHex), hex(t.dataHex))), t.hmacSha256TagHex);
  for (const t of V.hkdfTests) assert.equal(toHex(c.hkdf(hex(t.saltHex), hex(t.inputKeyMaterialHex), hex(t.infoHex), t.lengthInBytes)), t.hkdfHex);
  for (const t of V.byteArrayEncodingTests) {
    assert.equal(toHex(c.encodeByteArrays(t.byteArraysAsHex.map(hex))), t.encodedByteArrayAsHex);
    assert.deepEqual(c.decodeByteArrays(hex(t.encodedByteArrayAsHex), t.byteArraysAsHex.length).map(toHex), t.byteArraysAsHex);
  }
});

test("passphrase keys: Argon2id and Tuta's legacy bcrypt (128 and 256) match the vectors", async () => {
  for (const t of V.argon2idTests) assert.equal(toHex(await c.passphraseKey("1", t.password, hex(t.saltHex))), t.keyHex);
  for (const t of V.bcrypt128Tests) assert.equal(toHex(await c.passphraseKey("0", t.password, hex(t.saltHex))), t.keyHex);
  for (const t of V.bcrypt256Tests) assert.equal(toHex(c.bcrypt256(t.password, hex(t.saltHex))), t.keyHex);
});

test("LZ4 bodies from Tuta's Java and JS compressors decompress; our literal-only blocks round-trip", () => {
  for (const t of V.compressionTests) {
    assert.equal(c.unutf8(c.lz4Uncompress(c.unb64(t.compressedBase64TextJava))), t.uncompressedText);
    assert.equal(c.unutf8(c.lz4Uncompress(c.unb64(t.compressedBase64TextJavaScript))), t.uncompressedText);
    assert.equal(c.unutf8(c.lz4Uncompress(c.lz4Compress(c.utf8(t.uncompressedText)))), t.uncompressedText);
  }
  const long = "x".repeat(300) + "é";
  assert.equal(c.unutf8(c.lz4Uncompress(c.lz4Compress(c.utf8(long)))), long);
});

test("RSA-OAEP, Kyber (with Tuta's binding step) and TutaCrypt decrypt Tuta's vectors", () => {
  for (const t of V.rsaEncryptionTests) {
    assert.equal(toHex(c.rsaDecrypt(hex(t.privateKey), hex(t.result))), t.input);
    assert.equal(toHex(c.rsaDecrypt(hex(t.privateKey), c.rsaEncrypt(hex(t.publicKey), hex(t.input)))), t.input);
  }
  for (const t of V.kyberEncryptionTests) assert.equal(toHex(c.kyberDecapsulate(c.kyberPrivateKeyFromTuta(hex(t.privateKey)), hex(t.cipherText))), t.sharedSecret);
  for (const t of V.pqcryptEncryptionTests) {
    const keys = { x25519Private: hex(t.privateX25519Key), x25519Public: hex(t.publicX25519Key), kyberPrivateRaw: c.kyberPrivateKeyFromTuta(hex(t.privateKyberKey)), kyberPublicRaw: c.kyberPublicKeyFromTuta(hex(t.publicKyberKey)) };
    const opened = c.pqDecapsulate(hex(t.pqMessage), keys);
    assert.equal(toHex(opened.key), t.bucketKey);
    assert.equal(toHex(opened.senderIdentityPubKey), t.publicX25519Key);
    const sent = c.pqEncapsulate({ private: keys.x25519Private, public: keys.x25519Public }, keys.x25519Public, keys.kyberPublicRaw, hex(t.bucketKey));
    assert.equal(toHex(c.pqDecapsulate(sent, keys).key), t.bucketKey);
  }
});

// ---------- entity JSON ----------

test("entity values go out by attribute id and come back decrypted: AES-CBC, AEAD by session key and by group key", async () => {
  const sk = c.random(32), gk = c.random(32), nonce = c.random(32);
  const mail = {
    _id: ["LIST-------0", "ELEM-------1"], _ownerGroup: "group", _ownerKeyVersion: "3", _kdfNonce: nonce, subject: "Grüße", receivedDate: 1700000000000, unread: true,
    confidential: false, sender: { name: "Ann", address: "ann@tuta.io" }, firstRecipient: null, sets: [["S", "1"], ["S", "2"]], attachments: [], conversationEntry: ["C", "1"],
  };
  for (const keys of [{ kind: "cbc" as const, sessionKey: sk }, { kind: "aead-session" as const, sessionKey: sk }, { kind: "aead-instance" as const, groupKey: gk, groupKeyVersion: 3, kdfNonce: nonce }]) {
    const json = encode("tutanota", "Mail", mail, keys);
    assert.equal(json["109"], "1");                 // unread: plain boolean
    assert.equal(json["107"], "1700000000000");     // receivedDate: ms as a string
    assert.notEqual(json["105"], "Grüße");          // subject: encrypted
    assert.deepEqual(json["1465"], [["S", "1"], ["S", "2"]]);
    const versions = { cbc: 1, "aead-session": 3, "aead-instance": 2 };
    assert.equal(c.unb64(json["105"] as string)[0], versions[keys.kind]);
    const ownerKey = async (v: number) => { assert.equal(v, 3); return gk; };
    const back = await decode("tutanota", "Mail", json, { sessionKey: sk, ownerKey });
    assert.equal(back.subject, "Grüße");
    assert.equal(back.sender.name, "Ann");          // inside an aggregate: path "111/<id>/94"
    assert.equal(back.unread, true);
    assert.equal(back.receivedDate, 1700000000000);
    assert.equal(back._errors, undefined);
  }
});

test("a value moved to another attribute or instance fails AEAD; wrong keys leave defaults and an error", async () => {
  const sk = c.random(32);
  const json = encode("tutanota", "Mail", { subject: "a", sender: { name: "N", address: "n@x" }, sets: [], attachments: [], conversationEntry: ["C", "1"] }, { kind: "aead-session", sessionKey: sk });
  const moved = { ...json, "105": (json["111"] as any[])[0]["94"] };
  const back = await decode("tutanota", "Mail", moved, { sessionKey: sk });
  assert.equal(back.subject, "");
  assert.match(back._errors!.subject!, /invalid mac/);
  const wrong = await decode("tutanota", "Mail", json, { sessionKey: c.random(32) });
  assert.ok(wrong._errors?.subject);
  // "105:subject" keys (Tuta's network debugging) read the same
  const named = Object.fromEntries(Object.entries(json).map(([k, v]) => [k === "105" ? "105:subject" : k, v]));
  assert.equal((await decode("tutanota", "Mail", named, { sessionKey: sk })).subject, "a");
});

test("MailDetailsDraft values decrypt as MailDetailsBlob (Tuta's canonical type and path)", async () => {
  const sk = c.random(32);
  const details = { sentDate: 1, authStatus: "0", replyTos: [], recipients: { toRecipients: [], ccRecipients: [], bccRecipients: [] }, headers: null, body: { text: null, compressedText: "<p>hi</p>" } };
  const draft = encode("tutanota", "MailDetailsDraft", { details }, { kind: "aead-session", sessionKey: sk });
  const asBlob = { "1305": draft["1297"] }; // same ciphertext under MailDetailsBlob.details
  assert.equal((await decode("tutanota", "MailDetailsBlob", asBlob, { sessionKey: sk })).details.body.compressedText, "<p>hi</p>");
  assert.equal((await decode("tutanota", "MailDetailsDraft", draft, { sessionKey: sk })).details.body.compressedText, "<p>hi</p>");
});

// ---------- folders and paging ----------

test("Tuta's folder types become Letterbox's, custom ones get paths, labels and the ALL set are hidden", () => {
  const set = (id: string, folderType: string, name = "", parent: string | null = null) => ({ _id: ["L", id], folderType, name, parentFolder: parent ? ["L", parent] : null });
  const folders = normaliseFolders([
    set("1", "1", "inbox"), set("2", "2"), set("3", "3"), set("4", "4"), set("5", "5"), set("6", "6"), set("7", "7"), set("8", "8", "Important"), set("9", "9"), set("10", "10"),
    set("11", "0", "Work"), set("12", "0", "Clients", "11"), set("13", "0", "Receipts", "1"),
  ]);
  assert.deepEqual(folders.map((f) => [f.id, f.type, f.path, f.name]), [
    ["L:1", "Inbox", "/Inbox", "Inbox"], ["L:2", "Sent", "/Sent", "Sent"], ["L:3", "Trash", "/Trash", "Trash"], ["L:4", "Archive", "/Archive", "Archive"],
    ["L:5", "Spam", "/Spam", "Spam"], ["L:6", "Drafts", "/Drafts", "Drafts"], ["L:10", "Outbox", "/Outbox", "Outbox"],
    ["L:11", "Custom", "/Work", "Work"], ["L:12", "Custom", "/Work/Clients", "Clients"], ["L:13", "Custom", "/Inbox/Receipts", "Receipts"],
  ]);
});

test("1-based paging over a newest-first list", () => {
  const all = Array.from({ length: 10 }, (_, i) => i);
  assert.deepEqual(page(all, 1, 3), [0, 1, 2]);
  assert.deepEqual(page(all, 4, 3), [3, 4, 5]);
  assert.deepEqual(page(all, 9, 5), [8, 9]);
  assert.deepEqual(page(all, 11, 5), []);
});

test("session ids come from the access token; blob responses parse", () => {
  const token = Buffer.concat([Buffer.alloc(9, 1), Buffer.from("secret-part")]).toString("base64url");
  const [list, element] = sessionIdOf(token);
  assert.equal(list, c.toB64Ext(new Uint8Array(9).fill(1)));
  assert.equal(element, c.b64url(c.sha256(c.utf8("secret-part"))));
  assert.equal(versionId(12), Buffer.from("12").toString("base64url"));
  const blob = (id: Uint8Array, data: Uint8Array) => { const b = Buffer.alloc(19 + data.length); b.set(id, 0); b.writeInt32BE(data.length, 15); b.set(data, 19); return b; };
  const id1 = new Uint8Array(9).fill(2), id2 = new Uint8Array(9).fill(3);
  const all = Buffer.concat([Buffer.from([0, 0, 0, 2]), blob(id1, c.utf8("ab")), blob(id2, c.utf8("cde"))]);
  const parsed = parseBlobs(new Uint8Array(all));
  assert.deepEqual([...parsed.keys()], [c.toB64Ext(id1), c.toB64Ext(id2)]);
  assert.equal(c.unutf8(parsed.get(c.toB64Ext(id2))!), "cde");
});

// ---------- a fake Tuta behind fetch ----------

type Route = (req: { method: string; url: URL; headers: Record<string, string>; body: any }) => unknown;
class FakeTuta {
  routes: [string, RegExp, Route][] = [];
  calls: string[] = [];
  binary: Uint8Array[] = [];
  mailLoads: number[] = [];   // how many mails each batch asked for
  on(method: string, path: RegExp, f: Route) { this.routes.push([method, path, f]); return this; }
  install() {
    setFetchForTests(async (u, init) => {
      const url = new URL(u);
      const headers = (init.headers ?? {}) as Record<string, string>;
      const raw = init.method === "GET" ? url.searchParams.get("_body") : typeof init.body === "string" ? init.body : null;
      if (init.body instanceof Uint8Array) this.binary.push(init.body);
      this.calls.push(`${init.method} ${url.host}${url.pathname}`);
      for (const [m, re, f] of this.routes) {
        if (m === init.method && re.test(url.pathname)) {
          let out: unknown;
          try { out = f({ method: init.method!, url, headers, body: raw ? JSON.parse(raw) : null }); } catch (e) { console.error("fake Tuta route failed:", e); return new Response("", { status: 500 }); }
          if (typeof out === "number") return new Response("", { status: out });
          if (out instanceof Uint8Array) return new Response(new Uint8Array(out), { status: 200 });
          return new Response(out == null ? "" : JSON.stringify(out), { status: 200 });
        }
      }
      return new Response("", { status: 404 });
    });
    return this;
  }
}

const PASSWORD = "correct horse", EMAIL = "Me@Tuta.io";
const salt = new Uint8Array(16).fill(7);
const ids = { user: "USER-------1", userGroup: "UGROUP-----1", mailGroup: "MGROUP-----1", mailGroup2: "MGROUP-----2", giList: "GILIST-----1", mailbox: "MAILBOX----1", mailbox2: "MAILBOX----2", setsList: "SETS-------1", entries: "ENTRIES----1", mailList: "MAILS------1", archive: "ARCHIVE----1" };

/** A whole account: user, mail groups with key pairs, folders, mails with bodies, and a session. */
async function account(opts: { totp?: boolean; twoMailboxes?: boolean; split?: boolean } = {}) {
  const pk = await c.passphraseKey("1", PASSWORD, salt);
  const userKey = c.random(32);
  const mailKeys = [c.random(32)];      // index = key version
  const mailKey2 = c.random(32);
  let rotated = false;
  const accessToken = c.b64url(c.random(30));
  let accessKey: Uint8Array | null = null;
  const kyber = ml_kem1024.keygen();
  const eccPriv = x25519.utils.randomSecretKey(), eccPub = x25519.getPublicKey(eccPriv);
  const kyberPrivTuta = c.encodeByteArrays([kyber.secretKey.subarray(0, 1536), kyber.secretKey.subarray(3104, 3136), kyber.secretKey.subarray(3136, 3168), kyber.secretKey.subarray(1536, 3072), kyber.secretKey.subarray(3072, 3104)]);
  const membership = (group: string, key: Uint8Array, version: number, gi: string) => ({ group, symEncGKey: c.encryptKey(userKey, key), groupKeyVersion: String(version), symKeyVersion: "0", groupType: "5", groupInfo: [ids.giList, gi], groupMember: ["GM", gi], admin: false, capability: null });
  const user = () => encode("sys", "User", {
    _id: ids.user, salt, verifier: c.sha256(c.sha256(pk)), accountType: "1", enabled: true, kdfVersion: "1", requirePasswordUpdate: false,
    userGroup: { group: ids.userGroup, symEncGKey: c.encryptKey(pk, userKey), groupKeyVersion: "0", symKeyVersion: "0", groupType: "0", groupInfo: [ids.giList, "GIUSER"], groupMember: ["GM", "U"], admin: false },
    memberships: [
      rotated ? membership(ids.mailGroup, mailKeys[1]!, 1, "GIMAIL1") : membership(ids.mailGroup, mailKeys[0]!, 0, "GIMAIL1"),
      ...(opts.twoMailboxes ? [membership(ids.mailGroup2, mailKey2, 0, "GIMAIL2")] : []),
    ],
    successfulLogins: "SL", failedLogins: "FL", secondFactorAuthentications: "SF",
  });
  const groupInfo = (gi: string, group: string, key: Uint8Array, address: string | null, name = "Me Myself") => {
    const sk = c.random(32);
    return encode("sys", "GroupInfo", { _id: [ids.giList, gi], _ownerGroup: group, _ownerEncSessionKey: c.encryptKey(key, sk), _ownerKeyVersion: "0", name, mailAddress: address, created: 1, group, mailAddressAliases: [] }, { kind: "cbc", sessionKey: sk });
  };
  const sealed = (type: string, key: Uint8Array, version: number, obj: Record<string, any>, aead = false) => {
    const sk = c.random(32);
    return { sk, json: encode("tutanota", type, { ...obj, _ownerGroup: ids.mailGroup, _ownerEncSessionKey: c.encryptKey(key, sk), _ownerKeyVersion: String(version) }, aead ? { kind: "aead-session", sessionKey: sk } : { kind: "cbc", sessionKey: sk }) };
  };
  // Folders: inbox, spam, trash, a custom folder whose name is sealed with the group key and a kdf nonce (version 2).
  const nonce = c.random(32);
  const sets = [
    sealed("MailSet", mailKeys[0]!, 0, { _id: [ids.setsList, "SET--------1"], folderType: "1", name: "", entries: ids.entries, parentFolder: null }).json,
    sealed("MailSet", mailKeys[0]!, 0, { _id: [ids.setsList, "SET--------2"], folderType: "5", name: "", entries: "ENTRIES----2", parentFolder: null }).json,
    sealed("MailSet", mailKeys[0]!, 0, { _id: [ids.setsList, "SET--------3"], folderType: "3", name: "", entries: "ENTRIES----3", parentFolder: null }).json,
    encode("tutanota", "MailSet", { _id: [ids.setsList, "SET--------4"], _ownerGroup: ids.mailGroup, _kdfNonce: nonce, folderType: "0", name: "Projects", entries: "ENTRIES----4", parentFolder: null }, { kind: "aead-instance", groupKey: mailKeys[0]!, groupKeyVersion: 0, kdfNonce: nonce }),
    sealed("MailSet", mailKeys[0]!, 0, { _id: [ids.setsList, "SET--------7"], folderType: "7", name: "", entries: "ENTRIES----7", parentFolder: null }).json,
  ];
  // Mails, newest first: #1 owner-encrypted, #2 through a TutaCrypt bucket key with an inline-image file, then plain ones.
  const mails = new Map<string, any>();
  const bodies = new Map<string, any>();
  const entries: { id: string; mail: string[] }[] = [];
  const addMail = (n: number, extra: Record<string, any>, sk: Uint8Array, json: Record<string, unknown>, body: string) => {
    const el = `MAIL-------${String.fromCharCode(64 + n)}`;
    mails.set(el, json);
    const details = { sentDate: 1000 + n, authStatus: "0", replyTos: [], recipients: { toRecipients: [{ name: "Me", address: "me@tuta.io" }], ccRecipients: [{ name: "", address: "cc@x.org" }], bccRecipients: [] }, headers: null, body: { text: null, compressedText: body } };
    bodies.set(`BLOB-------${String.fromCharCode(64 + n)}`, encode("tutanota", "MailDetailsBlob", { _id: [ids.archive, `BLOB-------${String.fromCharCode(64 + n)}`], _ownerGroup: ids.mailGroup, details }, { kind: "aead-session", sessionKey: sk }));
    entries.push({ id: `E${String(100 - n).padStart(3, "0")}`, mail: [ids.mailList, el] });
    return extra;
  };
  const mailObj = (n: number, extra: Record<string, any> = {}) => ({
    _id: [ids.mailList, `MAIL-------${String.fromCharCode(64 + n)}`], subject: `Subject ${n}`, receivedDate: 1_700_000_000_000 - n * 60_000, state: "2", unread: n % 2 === 1, confidential: false, replyType: "0",
    phishingStatus: "0", recipientCount: "2", processingState: "0", processNeeded: false, method: "0", listUnsubscribe: false,
    sender: { name: `Sender ${n}`, address: `s${n}@example.com` }, firstRecipient: { name: "Me", address: "me@tuta.io" }, attachments: [], conversationEntry: ["CONV", String(n)],
    mailDetails: [ids.archive, `BLOB-------${String.fromCharCode(64 + n)}`], sets: [[ids.setsList, "SET--------1"]], ...extra,
  });
  { const m = sealed("Mail", mailKeys[0]!, 0, mailObj(1), true); addMail(1, {}, m.sk, m.json, "<p>first</p>"); }
  // #2: no owner key yet, a bucket key for the mail group's TutaCrypt key pair, carrying the mail's and the file's session keys
  const bucketKey = c.random(32), mailSk = c.random(32), fileSk = c.random(32);
  const pq = c.pqEncapsulate({ private: eccPriv, public: eccPub }, eccPub, kyber.publicKey, bucketKey);
  const file = encode("tutanota", "File", { _id: ["FILES------1", "FILE-------1"], _ownerGroup: ids.mailGroup, name: "pic.png", size: "4", mimeType: "image/png", cid: "img1@x", blobs: [{ archiveId: ids.archive, blobId: "BLOBID-----1", size: "4" }] }, { kind: "cbc", sessionKey: fileSk });
  const mail2 = encode("tutanota", "Mail", { ...mailObj(2, { attachments: [["FILES------1", "FILE-------1"]] }), _ownerGroup: ids.mailGroup, bucketKey: {
    pubEncBucketKey: pq, groupEncBucketKey: null, protocolVersion: "2", recipientKeyVersion: "0", senderKeyVersion: "0", keyGroup: ids.mailGroup,
    bucketEncSessionKeys: [
      { instanceList: ids.mailList, instanceId: "MAIL-------B", symEncSessionKey: c.encryptKey(bucketKey, mailSk), symKeyVersion: "0", typeInfo: { application: "tutanota", typeId: "97" } },
      { instanceList: "FILES------1", instanceId: "FILE-------1", symEncSessionKey: c.encryptKey(bucketKey, fileSk), symKeyVersion: "0", typeInfo: { application: "tutanota", typeId: "13" } },
    ] } }, { kind: "cbc", sessionKey: mailSk });
  addMail(2, {}, mailSk, mail2, `<p>second <img src="cid:img1@x"></p>`);
  for (let n = 3; n <= 12; n++) { const m = sealed("Mail", mailKeys[0]!, 0, mailObj(n)); addMail(n, {}, m.sk, m.json, `<p>${n}</p>`); }
  const fileBlob = c.aesEncrypt(fileSk, Uint8Array.of(0x89, 0x50, 0x4e, 0x47));

  const fake = new FakeTuta()
    .on("GET", /^\/rest\/sys\/saltservice$/, ({ body }) => (body["418"] !== "0" ? 400 : body["419"] === "me@tuta.io" ? encode("sys", "SaltReturn", { salt, kdfVersion: "1" }) : 401))
    .on("POST", /^\/rest\/sys\/sessionservice$/, ({ body }) => {
      if (body["1214"] !== c.authVerifier(pk)) return 401;
      accessKey = c.unb64(body["1216"]);
      return encode("sys", "CreateSessionReturn", { accessToken, user: ids.user, challenges: opts.totp ? [{ type: "1", u2f: null, otp: { secondFactors: [] } }] : [] });
    })
    .on("POST", /^\/rest\/sys\/secondfactorauthservice$/, ({ body }) => (body["1243"] === "123456" && JSON.stringify(body["1232"]) === JSON.stringify([sessionIdOf(accessToken)]) ? null : 401))
    .on("GET", /^\/rest\/sys\/session\//, ({ headers }) => (headers.accessToken === accessToken ? encode("sys", "Session", { _id: sessionIdOf(accessToken), accessKey, user: ids.user, challenges: [], state: "0", lastAccessTime: 1 }) : 401))
    .on("DELETE", /^\/rest\/sys\/session\//, () => null)
    .on("GET", /^\/rest\/sys\/user\//, ({ headers }) => (headers.accessToken === accessToken ? user() : 401))
    .on("GET", /^\/rest\/sys\/groupinfo\//, ({ url }) => (url.pathname.endsWith("GIMAIL2") ? groupInfo("GIMAIL2", ids.mailGroup2, mailKey2, "shared@tuta.io")
      : url.pathname.endsWith("GIUSER") ? groupInfo("GIUSER", ids.userGroup, userKey, "me@tuta.io")
      : groupInfo("GIMAIL1", ids.mailGroup, mailKeys[0]!, null, "")))   // a personal mailbox: its address is only on the user's info
    .on("GET", /^\/rest\/sys\/group\//, ({ url }) => {
      const id = url.pathname.split("/").pop()!;
      const isUser = id === ids.userGroup, key = isUser ? userKey : mailKeys[0]!; // the user group has a key pair too: the TutaCrypt sender
      return encode("sys", "Group", {
        _id: id, type: isUser ? "0" : "5", enabled: true, external: false, groupKeyVersion: !isUser && rotated ? "1" : "0", formerGroupKeys: { list: "FORMER-----1" }, groupInfo: [ids.giList, "GIMAIL1"],
        user: id === ids.mailGroup || isUser ? ids.user : null, // the personal mailbox
        currentKeys: { pubEccKey: eccPub, symEncPrivEccKey: c.aesEncrypt(key, eccPriv), pubKyberKey: c.kyberPublicKeyToTuta(kyber.publicKey), symEncPrivKyberKey: c.aesEncrypt(key, kyberPrivTuta), pubRsaKey: null, symEncPrivRsaKey: null },
        invitations: "INV", members: "MEM", archives: [],
      });
    })
    .on("GET", /^\/rest\/sys\/groupkey\/FORMER-----1\//, ({ url }) => encode("sys", "GroupKey", { _id: ["FORMER-----1", url.pathname.split("/").pop()], ownerEncGKey: c.encryptKey(mailKeys[1]!, mailKeys[0]!), ownerKeyVersion: "1" }))
    .on("GET", /^\/rest\/tutanota\/mailboxgrouproot\//, ({ url }) => encode("tutanota", "MailboxGroupRoot", { _id: url.pathname.split("/").pop(), mailbox: url.pathname.endsWith("2") ? ids.mailbox2 : ids.mailbox, serverProperties: "SP" }))
    .on("GET", /^\/rest\/tutanota\/mailbox\//, ({ url }) => sealed("MailBox", mailKeys[0]!, 0, { _id: url.pathname.split("/").pop(), mailSets: { mailSets: ids.setsList }, sentAttachments: "A", receivedAttachments: "B", spamResults: { list: "S" }, importedAttachments: "C", importFileMailStates: "D", extractedFeatures: "E", clientSpamTrainingData: "F", modifiedClientSpamTrainingDataIndex: "G" }).json)
    .on("GET", /^\/rest\/tutanota\/mailset\//, () => sets)
    .on("GET", /^\/rest\/tutanota\/mailsetentry\/ENTRIES----1$/, ({ url }) => {
      const start = url.searchParams.get("start")!, count = Number(url.searchParams.get("count")), reverse = url.searchParams.get("reverse") === "true";
      assert.equal(reverse, true);
      const sorted = entries.filter((_, i) => !opts.split || i % 3 !== 1).sort((a, b) => (a.id < b.id ? 1 : -1)); // newest (largest id) first
      return sorted.filter((e) => e.id < start).slice(0, count).map((e) => encode("tutanota", "MailSetEntry", { _id: [ids.entries, e.id], mail: e.mail }));
    })
    // With `split`, every third mail is in the custom folder Projects instead of the Inbox.
    .on("GET", /^\/rest\/tutanota\/mailsetentry\/ENTRIES----4$/, ({ url }) => entries.filter((e, i) => opts.split && i % 3 === 1 && e.id < url.searchParams.get("start")!)
      .map((e) => encode("tutanota", "MailSetEntry", { _id: ["ENTRIES----4", e.id], mail: e.mail })))
    .on("GET", /^\/rest\/tutanota\/mailsetentry\//, () => [])
    .on("GET", /^\/rest\/tutanota\/mail\/MAILS------1(\/.*)?$/, ({ url }) => {
      const one = url.pathname.split("/")[5];
      if (one) return mails.get(one) ?? 404;
      const wanted = url.searchParams.get("ids")!.split(",");
      fake.mailLoads.push(wanted.length);
      return wanted.map((id) => mails.get(id)).filter(Boolean);
    })
    .on("GET", /^\/rest\/tutanota\/file\/FILES------1$/, () => [file])
    .on("POST", /^\/rest\/storage\/blobaccesstokenservice$/, () => encode("storage", "BlobAccessTokenPostOut", { blobAccessInfo: { blobAccessToken: "BLOBTOKEN", expires: Date.now() + 60_000, tokenKind: "0", servers: [{ url: "https://blob.test" }] } }))
    .on("GET", /^\/rest\/tutanota\/maildetailsblob\/ARCHIVE----1$/, ({ url }) => {
      assert.equal(url.host, "blob.test");
      assert.equal(url.searchParams.get("blobAccessToken"), "BLOBTOKEN");
      assert.equal(url.searchParams.get("accessToken"), accessToken);
      return url.searchParams.get("ids")!.split(",").map((id) => bodies.get(id));
    })
    .on("GET", /^\/rest\/storage\/blobservice$/, ({ url, body }) => {
      assert.equal(url.host, "blob.test");
      assert.equal(body["193"][0]["146"] ?? body["193"][0][Object.keys(body["193"][0]).find((k) => k !== "145")!], "BLOBID-----1");
      const out = Buffer.alloc(4 + 19 + fileBlob.length);
      out.writeInt32BE(1, 0); out.set(c.fromB64Ext("BLOBID-----1"), 4); out.writeInt32BE(fileBlob.length, 19); out.set(fileBlob, 23);
      return new Uint8Array(out);
    })
    .on("POST", /^\/rest\/tutanota\/unreadmailstateservice$/, () => null)
    .on("POST", /^\/rest\/tutanota\/movemailservice$/, () => encode("tutanota", "MoveMailPostOut", { movedMails: [] }))
    .install();
  return {
    fake, pk, accessToken, mailKeys, mails, sealed, mailObj,
    rotate() { mailKeys[1] = c.random(32); rotated = true; },
  };
}

async function signIn(step: LoginStep): Promise<Extract<LoginStep, { done: true }>> {
  assert.equal(step.done, true);
  return step as Extract<LoginStep, { done: true }>;
}

test("sign-in with TOTP: wrong code asks again, the right one finishes; the secret opens the mailbox later", async () => {
  const acc = await account({ totp: true });
  await assert.rejects(tuta.login(EMAIL, "wrong"), (e: any) => e.status === 400);
  const first = await tuta.login(EMAIL, PASSWORD);
  assert.equal(first.done, false);
  if (first.done) return;
  assert.equal(first.need, "totp");
  const again = await first.next("654321");
  assert.equal(again.done, false);
  if (again.done) return;
  assert.match(again.prompt ?? "", /didn't work/);
  const done = await signIn(await again.next("123 456"));
  assert.deepEqual(done.mailboxes, [{ id: ids.mailGroup, email: "me@tuta.io", name: "Me Myself" }]);
  const secret = parseSecret(done.secret);
  assert.equal(secret.accessToken, acc.accessToken);
  assert.equal(JSON.stringify(secret).includes(c.b64(acc.pk)), false); // the passphrase key itself is never stored

  // A later start: no password, the Session's accessKey opens the stored key.
  resetSessionsForTests();
  acc.fake.calls.length = 0;
  const box = tuta.open(done.secret, ids.mailGroup, () => {});
  const folders = await box.folders();
  assert.deepEqual(folders.map((f) => [f.type, f.path]), [["Inbox", "/Inbox"], ["Spam", "/Spam"], ["Trash", "/Trash"], ["Custom", "/Projects"]]);
  assert.ok(acc.fake.calls.some((x) => x.includes("/rest/sys/session/")));
  assert.equal((await box.accountInfo()).email, "me@tuta.io");
});

test("Tuta gets three requests at a time at most, and every one is answered", async () => {
  let now = 0, most = 0;
  setFetchForTests(async (u) => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 3)); now--; return String(u).includes("bad") ? new Response("", { status: 500 }) : new Response("1"); });
  const got = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => call({ method: "GET", path: i % 4 ? "/rest/x" : "/rest/bad" })));
  assert.equal(most, 3);
  assert.equal(got.filter((r) => r.status === "fulfilled").length, 9);
});

test("when Tuta can't be connected to, one call finds out and the rest fail at once for a while", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let tries = 0;
  const down = (code: string) => setFetchForTests(async () => { tries++; throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); });
  const ask = () => assert.rejects(tuta.login(EMAIL, PASSWORD), /could not be reached/);
  down("UND_ERR_SOCKET"); await ask(); await ask();
  assert.equal(tries, 2);                       // a dropped connection alone pauses nothing
  down("UND_ERR_CONNECT_TIMEOUT"); await ask(); await ask(); await ask();
  assert.equal(tries, 3);
  t.mock.timers.tick(20_000);
  await ask();
  await ask();
  assert.equal(tries, 4);                       // one tries again, for everybody
  t.mock.timers.tick(20_000); await ask();
  assert.equal(tries, 4);                       // the second wait is longer
  t.mock.timers.tick(20_000); await ask();
  assert.equal(tries, 5);
  down("ETIMEDOUT"); tries = 0;
  await Promise.all([ask(), ask(), ask()]);
  assert.equal(tries, 3);
  t.mock.timers.tick(20_000); await ask();
  assert.equal(tries, 4);                       // three side by side are one failure: still the short wait
  tries = 5;
  for (let i = 0; i < 12; i++) { t.mock.timers.tick(10 * 60_000); await ask(); }
  assert.equal(tries, 17);                      // and never over ten minutes
});

test("security-key-only accounts are refused with a clear reason", async () => {
  const acc = await account();
  acc.fake.routes.unshift(["POST", /^\/rest\/sys\/sessionservice$/, () => encode("sys", "CreateSessionReturn", { accessToken: acc.accessToken, user: ids.user, challenges: [{ type: "2", u2f: null, otp: null }] })]);
  await assert.rejects(tuta.login(EMAIL, PASSWORD), (e: any) => e.status === 400 && /security key/.test(e.message));
  assert.ok(acc.fake.calls.includes("DELETE app.tuta.com" + `/rest/sys/session/${sessionIdOf(acc.accessToken).join("/")}`));
});

test("listing pages through folder entries; unread, search, a body with its inline picture, and attachments", async () => {
  const acc = await account();
  const done = await signIn(await tuta.login(EMAIL, PASSWORD));
  const box = tuta.open(done.secret, ids.mailGroup, () => {});
  const inbox = (await box.folders())[0]!;
  const p1 = await box.messages({ folderId: inbox.id, start: 1, limit: 5 });
  assert.deepEqual(p1.map((m) => m.subject), ["Subject 1", "Subject 2", "Subject 3", "Subject 4", "Subject 5"]);
  assert.equal(p1[0]!.from, "Sender 1");
  assert.equal(p1[0]!.to, "Me <me@tuta.io> +1");
  assert.equal(p1[1]!.attachment, true);
  const p3 = await box.messages({ folderId: inbox.id, start: 11, limit: 5 });
  assert.deepEqual(p3.map((m) => m.subject), ["Subject 11", "Subject 12"]);
  const unread = await box.messages({ unread: true, limit: 50 });
  assert.deepEqual(unread.map((m) => m.subject), ["Subject 1", "Subject 3", "Subject 5", "Subject 7", "Subject 9", "Subject 11"]);
  assert.ok(unread.every((m) => m.folderId === inbox.id));
  assert.deepEqual((await box.search("sender 1")).map((m) => m.subject), ["Subject 1", "Subject 10", "Subject 11", "Subject 12"]);
  assert.deepEqual(await box.messages({ flagged: true }), []); // no Important label yet

  const m2 = await box.message(inbox.id, p1[1]!.id);
  assert.equal(m2.subject, "Subject 2");
  assert.match(m2.html, /<img src="data:image\/png;base64,iVBORw==">/);
  assert.deepEqual(m2.attachments, []); // the only file is the inline picture
  assert.equal(m2.to, "Me <me@tuta.io>");
  assert.equal(m2.cc, "cc@x.org");
  const m1 = await box.message(inbox.id, p1[0]!.id);
  assert.equal(m1.html, "<p>first</p>");
  const r = await box.attachment(inbox.id, p1[1]!.id, "FILES------1:FILE-------1");
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(await box.countFolder(inbox.id), 12);
  // ids are checked before anything is fetched
  await assert.rejects(box.message(inbox.id, "nonsense"), (e: any) => e.status === 400);
});

test("All mail merges the folders by age, pages without skips or repeats, and loads only the page asked for", async () => {
  const { fake } = await account({ split: true });
  const done = await signIn(await tuta.login(EMAIL, PASSWORD));
  const box = tuta.open(done.secret, ids.mailGroup, () => {});
  const folders = await box.folders();
  const seen: string[] = [];
  for (let start = 1; start <= 12; start += 5) {
    const p = await box.messages({ start, limit: 5 });
    seen.push(...p.map((m) => m.subject));
    for (const m of p) assert.equal(folders.find((f) => f.id === m.folderId)!.name, (Number(m.subject.split(" ")[1]) - 1) % 3 === 1 ? "Projects" : "Inbox");
  }
  assert.deepEqual(seen, Array.from({ length: 12 }, (_, i) => `Subject ${i + 1}`));
  assert.deepEqual(fake.mailLoads, [5, 5, 2]); // never the pages before it again
});

test("two mailboxes from one secret share one session; a key rotation reloads the user once for both", async () => {
  const acc = await account({ twoMailboxes: true });
  const done = await signIn(await tuta.login(EMAIL, PASSWORD));
  assert.deepEqual(done.mailboxes.map((m) => m.email).sort(), ["me@tuta.io", "shared@tuta.io"]);
  resetSessionsForTests();
  const saved: string[] = [];
  const a = tuta.open(done.secret, ids.mailGroup, (s) => saved.push(s));
  const b = tuta.open(done.secret, ids.mailGroup2, (s) => saved.push(s));
  await Promise.all([a.folders(), b.mailboxes()]);
  const session = sessionFor(parseSecret(done.secret));
  assert.equal(session.userLoads, 1);
  assert.equal(acc.fake.calls.filter((x) => x.includes("/rest/sys/session/")).length, 1);

  // The mail group key is rotated: a new mail is sealed with version 1, which this session hasn't seen.
  acc.rotate();
  const newer = acc.sealed("Mail", acc.mailKeys[1]!, 1, acc.mailObj(1, { subject: "After rotation" }));
  acc.mails.set("MAIL-------A", newer.json);
  session.forget("");
  const inbox = (await a.folders())[0]!, inboxB = (await b.folders())[0]!;
  const [la, lb] = await Promise.all([a.messages({ folderId: inbox.id, limit: 1 }), b.messages({ folderId: inboxB.id, limit: 1 })]);
  assert.equal(la[0]!.subject, "After rotation");
  assert.equal(lb[0]!.subject, "After rotation");
  assert.equal(session.userLoads, 2);           // one reload for everyone
  // and older mail (version 0) still opens through the former key
  assert.equal((await a.messages({ folderId: inbox.id, start: 3, limit: 1 }))[0]!.subject, "Subject 3");
  assert.deepEqual(saved, []);                  // Tuta tokens don't rotate, so nothing to save

  // Logging out an older secret of the same user leaves the current session alone.
  await tuta.logout(JSON.stringify({ ...parseSecret(done.secret), accessToken: c.b64url(c.random(30)) }));
  assert.equal(sessionFor(parseSecret(done.secret)), session);
  await tuta.logout(done.secret);
  assert.ok(acc.fake.calls.some((x) => x.startsWith("DELETE") && x.includes("/rest/sys/session/")));
  assert.notEqual(sessionFor(parseSecret(done.secret)), session); // the shared entry was dropped
});

test("read/unread, spam and not-spam go to Tuta's own services", async () => {
  const acc = await account();
  const sent: any[] = [];
  acc.fake.routes.unshift(["POST", /^\/rest\/tutanota\/(unreadmailstateservice|movemailservice)$/, ({ url, body }) => { sent.push([url.pathname.split("/").pop(), body]); return url.pathname.endsWith("movemailservice") ? encode("tutanota", "MoveMailPostOut", { movedMails: [] }) : null; }]);
  const done = await signIn(await tuta.login(EMAIL, PASSWORD));
  const box = tuta.open(done.secret, ids.mailGroup, () => {});
  const id = `${ids.mailList}:MAIL-------A`;
  await box.update("read", [id]);
  await box.update("spam", [id]);
  await box.update("notspam", [id]);
  assert.deepEqual(sent.map(([s, b]) => [s, b["1477"] ?? b["447"]]), [
    ["unreadmailstateservice", "0"], ["movemailservice", [[ids.setsList, "SET--------2"]]], ["movemailservice", [[ids.setsList, "SET--------1"]]],
  ]);
  assert.deepEqual(sent[0][1]["1476"], [[ids.mailList, "MAIL-------A"]]);
  await assert.rejects(box.update("read", ["bad id"]), (e: any) => e.status === 400);
});

test("sending: to an outside address the keys go to Tuta; to Tuta addresses the bucket key goes to their public keys", async () => {
  const acc = await account();
  // A Tuta recipient with a TutaCrypt key pair; anyone else is unknown to Tuta (404).
  const friendKyber = ml_kem1024.keygen();
  const friendEccPriv = x25519.utils.randomSecretKey(), friendEccPub = x25519.getPublicKey(friendEccPriv);
  const friend = { x25519Private: friendEccPriv, x25519Public: friendEccPub, kyberPrivateRaw: friendKyber.secretKey, kyberPublicRaw: friendKyber.publicKey };
  const uploaded: Uint8Array[] = [], drafts: any[] = [], sends: any[] = [];
  const files = new Map<string, any>();
  acc.fake.routes.unshift(
    ["GET", /^\/rest\/sys\/publickeyservice$/, ({ body }) => (body["411"] === "friend@tuta.io" ? encode("sys", "PublicKeyGetOut", { pubKeyVersion: "0", pubEccKey: friendEccPub, pubKyberKey: c.kyberPublicKeyToTuta(friendKyber.publicKey), pubRsaKey: null }) : 404)],
    ["POST", /^\/rest\/storage\/blobservice$/, ({ url }) => { assert.equal(url.host, "blob.test"); return encode("storage", "BlobPostOut", { blobReferenceToken: `REF${uploaded.length}` }); }],
    ["POST", /^\/rest\/tutanota\/draftservice$/, ({ body }) => {
      drafts.push(body);
      const draftData = body["515"][0];
      const mailOesk = c.unb64(draftData["2069"][0]["2060"]);
      const fileAggs = draftData["506"].map((a: any) => a["494"][0]["2068"][0]);
      const fileIds = fileAggs.map((f: any, i: number) => {
        const id = `DFILE------${i}`;
        files.set(id, encode("tutanota", "File", { _id: ["DFILES-----1", id], _ownerGroup: ids.mailGroup, _ownerEncSessionKey: c.unb64(f["2023"]), _ownerKeyVersion: "0", name: "notes.txt", size: "3", blobs: [] }, { kind: "cbc", sessionKey: c.decryptKey(acc.mailKeys[0]!, c.unb64(f["2023"])) }));
        return ["DFILES-----1", id];
      });
      acc.mails.set(`DRAFT------${drafts.length}`, encode("tutanota", "Mail", { ...acc.mailObj(1), _id: [ids.mailList, `DRAFT------${drafts.length}`], _ownerGroup: ids.mailGroup, _ownerEncSessionKey: mailOesk, _ownerKeyVersion: "0", attachments: fileIds }, { kind: "cbc", sessionKey: c.decryptKey(acc.mailKeys[0]!, mailOesk) }));
      return encode("tutanota", "DraftCreateReturn", { draft: [ids.mailList, `DRAFT------${drafts.length}`] });
    }],
    ["GET", /^\/rest\/tutanota\/file\/DFILES-----1$/, ({ url }) => url.searchParams.get("ids")!.split(",").map((id) => files.get(id))],
    ["POST", /^\/rest\/tutanota\/senddraftservice$/, ({ body }) => { sends.push(body); return encode("tutanota", "SendDraftReturn", { messageId: "<m@tuta>", sentDate: 1, notifications: [], sentMail: [ids.mailList, "SENT"] }); }],
    ["GET", /^\/rest\/tutanota\/conversationentry\/CONV\/1$/, () => encode("tutanota", "ConversationEntry", { _id: ["CONV", "1"], messageId: "<orig@example.com>", conversationType: "0" })],
  );
  const done = await signIn(await tuta.login(EMAIL, PASSWORD));
  const box = tuta.open(done.secret, ids.mailGroup, () => {});
  const up = await box.upload("notes.txt", Buffer.from("hey"));
  assert.deepEqual(Object.keys(up).sort(), ["name", "upload"]); // the file's key stays on the server
  await box.send({ to: "Bob <bob@example.com>", cc: "friend@tuta.io", subject: "Hello", html: "<p>Hi</p>", attachments: [up], replyTo: `${ids.mailList}:MAIL-------A` });

  // Outside recipient: not confidential, the mail and file session keys go to Tuta in the clear.
  const draft = drafts[0], send = sends[0];
  const mailKey = c.decryptKey(acc.mailKeys[0]!, c.unb64(draft["515"][0]["2069"][0]["2060"]));
  const readBack = await decode("tutanota", "DraftCreateData", draft, { sessionKey: mailKey });
  assert.equal(readBack.previousMessageId, "<orig@example.com>");
  assert.equal(readBack.conversationType, "1");
  assert.equal(readBack.draftData.mail.subject, "Hello");
  assert.equal(readBack.draftData.mail.confidential, false);
  assert.equal(readBack.draftData.mail.sender.address, "me@tuta.io");
  assert.equal(readBack.draftData.mailDetailsBlob.details.body.compressedText, "<p>Hi</p>");
  assert.deepEqual(readBack.draftData.mailDetailsBlob.details.recipients.toRecipients.map((r: any) => [r.name, r.address]), [["Bob", "bob@example.com"]]);
  assert.equal(readBack.draftData.addedAttachments[0].newFile.referenceTokens[0].blobReferenceToken, "REF0");
  const sentData = await decode("tutanota", "SendDraftData", send);
  assert.deepEqual([...sentData.mailSessionKey], [...mailKey]);
  assert.equal(sentData.bucketEncMailSessionKey, null);
  assert.equal(sentData.internalRecipientKeyData.length, 0);
  const fileKey = sentData.attachmentKeyData[0].fileSessionKey as Uint8Array;
  assert.equal((await decode("tutanota", "DraftCreateData", draft, { sessionKey: fileKey })).draftData.addedAttachments[0].newFile.file.name, "notes.txt");
  assert.equal(c.unutf8(c.aesDecrypt(fileKey, acc.fake.binary[0]!)), "hey"); // the blob server only ever saw ciphertext

  // Only Tuta recipients: confidential, and only the recipient's private key opens the bucket key.
  await box.send({ to: "friend@tuta.io", subject: "Secret", html: "<p>psst</p>" });
  const send2 = await decode("tutanota", "SendDraftData", sends[1]);
  assert.equal(send2.mailSessionKey, null);
  assert.equal(send2.internalRecipientKeyData.length, 1);
  const rk = send2.internalRecipientKeyData[0];
  assert.deepEqual([rk.mailAddress, rk.protocolVersion, rk.recipientKeyVersion], ["friend@tuta.io", "2", "0"]);
  const opened = c.pqDecapsulate(rk.pubEncBucketKey, friend);
  const mailKey2 = c.decryptKey(acc.mailKeys[0]!, c.unb64(drafts[1]["515"][0]["2069"][0]["2060"]));
  assert.deepEqual([...c.decryptKey(opened.key, send2.bucketEncMailSessionKey)], [...mailKey2]);
  assert.equal(c.unutf8(c.aesDecrypt(mailKey2, send2.sessionEncEncryptionAuthStatus)), "4");
  assert.equal((await decode("tutanota", "DraftCreateData", drafts[1], { sessionKey: mailKey2 })).draftData.mail.confidential, true);

  await assert.rejects(box.send({ to: "not an address", subject: "s", html: "h" }), (e: any) => e.status === 400);
});

// Trimmed from Tuta's CompatibilityTestData.json (the smallest entries of each kind).
const V: any = {"aes256Tests":[{"plainTextBase64":"","cipherTextBase64":"AUtv31cDIykqIg0j272rxEFzUyTW9B/A6666Tz/4b+xAm129Py92+isSzGaKrpoqQciLAy0qzOqeHrJRGO0MSc4=","hexKey":"719fa13882080758812eb99306456b4dc0f71366a9bbe0d4e32e282917200b74","keyToEncrypt256":"a58a1b28d831d6474fa2513089f58b7234732b1d7be779b84a29f53a65120ad1","keyToEncrypt128":"5773327a412e4e4916089cc97d13fffd","encryptedKey256":"AUtv31cDIykqIg0j272rxEEIblmmGh3nlYLotqrI3Z7fOAQOzeRDenysmk5OAyZRVZxygxt5PH62UOzh1ZPHfjL/u2/1R+1iwCcX2w5JKwAi","encryptedKey128":"AUtv31cDIykqIg0j272rxEE9sDHfpVvpRUy8KntkHF1C/2v15gdvma8hnlAiCiCvOoYAyrsJvKVQSHu7Pe55BYw=","seed":"4b6fdf570323292a220d23dbbdabc4411682f15c697c02ec4c1c2d9e9832d3be"},{"plainTextBase64":"TA==","cipherTextBase64":"AUtv31cDIykqIg0j272rxEGxIgG1Q3FDXwsIYiEUWZ4ghkHVdeQ9sBLrLyw6VeVMNvPxb47gRCYS1WpXCIBcpX4=","hexKey":"bd9df131c0de4dff2e2905d5f827e38a20a69dfa09543abc29a7b3ad75553617","keyToEncrypt256":"5e5df5db842296ef874d8eb628df52e63567a65f6737419458a247cd24168f88","keyToEncrypt128":"6dfe6cb7d9d6366d01024dace2e1acec","encryptedKey256":"AUtv31cDIykqIg0j272rxEEBwVPylEgIqgwzv5VxQBZAyzsit5MZtYj4kt0levZSv7I9vujWJ7IdqSE6v+QIGPxlZoDEkjHNALWRB3yhwA3k","encryptedKey128":"AUtv31cDIykqIg0j272rxEH4nhZwaPTk4HAGd37lNgLkUe5s7FK6QktGo9alXmQGFFtcTEbX/Yr5nuKh55NXEBQ=","seed":"4b6fdf570323292a220d23dbbdabc4411682f15c697c02ec4c1c2d9e9832d3be"}],"aes128Tests":[{"plainTextBase64":"","cipherTextBase64":"S2/fVwMjKSoiDSPbvavEQRXrt+DxDAYhWGXIve7jaYA=","hexKey":"19568dd8be67c1594e021fdd10a39b26","keyToEncrypt256":"a99477d390b678eb770ff75e81d3752beca27f0d626b4a758350d4ae3613ef8f","keyToEncrypt128":"b12c042ad5e3c12887cac62114aa6fcf","encryptedKey256":"z6QWA9+HNQuJaoPO3mFhvnWB8JQuBDNTUgHg/sGmmMg=","encryptedKey128":"hhs8hL507M+Rmm2GhWV4+Q==","seed":"4b6fdf570323292a220d23dbbdabc4411682f15c697c02ec4c1c2d9e9832d3be"},{"plainTextBase64":"Qw==","cipherTextBase64":"S2/fVwMjKSoiDSPbvavEQf6Eg5bTsI8NrG7eeNhvqWA=","hexKey":"8933d5cf521fd1f7c3df80ef501ceaff","keyToEncrypt256":"ac6fbb912ac72b6cec67629163c3f3dbebd122db3526c717bda8452da0d5b2cd","keyToEncrypt128":"63e579fb10fa75c49f2c7ec3dfecd868","encryptedKey256":"BfGfTlafvy2+f7pXNEXcf4vH37Sdv1Tnae/18j+jwVw=","encryptedKey128":"p9BjNKFCJHp4po5ZWrlJsg==","seed":"4b6fdf570323292a220d23dbbdabc4411682f15c697c02ec4c1c2d9e9832d3be"}],"aes128MacTests":[{"plainTextBase64":"","cipherTextBase64":"AUtv31cDIykqIg0j272rxEFjoNF/ICvmS3ZSBHSHL48VellU+1Arf2nWdgZW/wy1r48XwvmmORG2mbPHCM6Vhh4=","hexKey":"9b989e63c454b670fe76ae69ccbadaab","keyToEncrypt256":null,"keyToEncrypt128":null,"encryptedKey256":null,"encryptedKey128":null,"seed":"4b6fdf570323292a220d23dbbdabc4411682f15c697c02ec4c1c2d9e9832d3be"},{"plainTextBase64":"Sg==","cipherTextBase64":"AUtv31cDIykqIg0j272rxEHVLnj5oS+jMD5XWTBOZx+2QTTqlyi9BeEuAWj4jQZbK7mDDSzSxwcdllBUp8xs5Ms=","hexKey":"b52985c867598aae291876c6a55e110b","keyToEncrypt256":null,"keyToEncrypt128":null,"encryptedKey256":null,"encryptedKey128":null,"seed":"4b6fdf570323292a220d23dbbdabc4411682f15c697c02ec4c1c2d9e9832d3be"}],"bcrypt128Tests":[{"password":"?","keyHex":"8ed5da5044a50d0c86ec9debcdc9d38e","saltHex":"c86e9ed454acede09237b9f4fbe4581f"},{"password":"%","keyHex":"5681e09b2d1c6522befb9adf08a5b767","saltHex":"c86e9ed454acede09237b9f4fbe4581f"}],"bcrypt256Tests":[{"password":"?","keyHex":"0e5cb75f57bba9a8bb7a04cea69d5b993503895e10e59df033ced4ca2046cf6d","saltHex":"8df90d0c6f2e686329e03db9528eee70"},{"password":"%","keyHex":"9cb1838343269e9d0c7e8033407c7f6e9d5036f629d755915bff98690482f2c2","saltHex":"8df90d0c6f2e686329e03db9528eee70"}],"argon2idTests":[{"password":"?","keyHex":"308121d790f9db5b5da74f3cf08563ae7dde1037894d7d5c1046c954140092aa","saltHex":"aca009b0d305008d17d83c6ca08f5ae4"},{"password":"%","keyHex":"ed6d3e4f797e58126d8a029abd9f952ca0cbc62784e7879f0d586f7439fc0cf2","saltHex":"aca009b0d305008d17d83c6ca08f5ae4"}],"compressionTests":[{"uncompressedText":"aba","compressedBase64TextJava":"MGFiYQ==","compressedBase64TextJavaScript":"MGFiYQ=="},{"uncompressedText":"abab","compressedBase64TextJava":"QGFiYWI=","compressedBase64TextJavaScript":"QGFiYWI="},{"uncompressedText":"ababa","compressedBase64TextJava":"UGFiYWJh","compressedBase64TextJavaScript":"UGFiYWJh"},{"uncompressedText":"ö()€ Τούτανοτα Тутасота 图塔诺塔 ツタノタ نخاعö()€ Τούτανοτα Тутасота 图塔诺塔 ツタノタ ö()€ Τούτανοτα Тутасота 图塔诺塔 ツタノタ نخاعنخاع","compressedBase64TextJava":"8AfDtigp4oKsIM6kzr/Pjc+EzrHOvc6/CADQINCi0YPRgtCw0YHQvggA/xQg5Zu+5aGU6K+65aGUIOODhOOCv+ODjuOCvyDZhtiu2KfYuU4AMw9GADMElACA2YbYrtin2Lk=","compressedBase64TextJavaScript":"8AfDtigp4oKsIM6kzr/Pjc+EzrHOvc6/CADQINCi0YPRgtCw0YHQvggA/xQg5Zu+5aGU6K+65aGUIOODhOOCv+ODjuOCvyDZhtiu2KfYuU4AMw9GADPwAdmG2K7Yp9i52YbYrtin2Lk="}],"byteArrayEncodingTests":[{"encodedByteArrayAsHex":"000101","byteArraysAsHex":["01"],"encodingError":null},{"encodedByteArrayAsHex":"000102000202020003020202000402020202","byteArraysAsHex":["02","0202","020202","02020202"],"encodingError":null},{"encodedByteArrayAsHex":"00ff050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505","byteArraysAsHex":["050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505050505"],"encodingError":null},{"encodedByteArrayAsHex":"010006060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606","byteArraysAsHex":["06060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606060606"],"encodingError":null}],"hkdfTests":[{"saltHex":"17af678a3ce1e90ace081a023f3d70cd","inputKeyMaterialHex":"130bdfe4be1591ed7c9ae1fc9507877ed78ec5206a0b3b157b0145abb93522c4b037285a12062043854660ccff7336dd002cce02b80c2f6883dfa619e1919d22","infoHex":"b3daa689a5c7e34e","lengthInBytes":8,"hkdfHex":"2a769b9e02e47044"},{"saltHex":"3131d59fd815771242537499ec451aae","inputKeyMaterialHex":"56f4ea68d23102dcaf504d5573e549c74431c180ec80ecdb484beaf031909465b55a00bc93d88970dab1a7b03f5639b9f4916ef4ae5caf5d687d3080069ce00b","infoHex":"38c1ddda63c1fa0d","lengthInBytes":9,"hkdfHex":"1b4fac2004a7cbc2c4"}],"hmacSha256Tests":[{"keyHex":"b12eecd1dad88fe253c30ccb73fd7de5694eef527938aa89ff0d9f24170535e4","dataHex":"7208bb5721e670a18d10503a028b7716db80d8f091f3a1012cb84b778bf928dfbf87e93e49860ab68d420fe62603ace328ef8b6747c9c6332fd4fcffbb399875","hmacSha256TagHex":"190bc558e682fc923412fbec4aa643cf61401973abaf465fbac6e4ac71ee7c09"},{"keyHex":"10e469aa5beee4aaa78225b52e3cfdafd3cbdeb5b52fc5eefe34799bde8d431d","dataHex":"80af514d924750e58ff46ad2ee13a6a6eb1a19c8ff597d68c78ff759b1585121cf069b74bfa4106c1c794330882a00209c5c3167533e9461e3972915dc16a67f","hmacSha256TagHex":"3f0f17b9527dc69a663ce2dde407fd4c1b5e8fee0b5f289d30c2806f6599ad1c"}],"aeadTests":[{"plaintextBase64":"","ciphertextBase64":"A0tv31cDIykqIg0j272rxEHx9rDO6NbzYor00vrO4bwO0ZPSWAvYMFaRpu9kIynanbg1VZM=","plaintextKey":"bc922081e0459b993e3f8d684b280af4d0cd58782bab24f01c2d7baa6e5e3882","encryptionKey":"223263466d1da092ea9e23df65cd8074233b7bd0e2e8900acf75c8bfe9af3050","authenticationKey":"1cda0bc1dc24f38caa185480942d5798e1313badaf17ae0515259bca9bbeac0a","encryptedKey":"A0tv31cDIykqIg0j272rxEHNZJBPkIUgmSD03iKC09UVMinTK4EhO90fdS4jZBNH9els/YeQV9WGt65Kq6yCWs/zjs+o0fXIdmZs77oOfF9oy3uU+w==","seed":"4b6fdf570323292a220d23dbbdabc4411682f15c697c02ec4c1c2d9e9832d3be","associatedData":"H7LTuYqGhFAlT5YOma2Hs7NrZbtz/5g/p2l2gau/DreCFKVOONsXnmDvrXy2zwm2+W1pxaEd41d80UKNDdi52EjEGlZq3gSYtvNKeES5/kqTQ4GQHVeSmwBfoirR9XtctbH3"},{"plaintextBase64":"W6ho","ciphertextBase64":"A0tv31cDIykqIg0j272rxEFWAex1wBKoo9jTcojlTKOm5L6wiIJPd9ECYB2Gyu9M9Sqss9s=","plaintextKey":"4a35bfd764137fca2432f7635d23e07e2d4b67ac22fb323699db90af2e5ae0c5","encryptionKey":"d2479caea2d66ffe15e7f6f28d1010d8e0f03b70f45f280ac70db238cbccaa57","authenticationKey":"56b9bbe518dc3c66d96912171e9db1d89f32df30c6ea29cf30cafdab92f59aa6","encryptedKey":"A0tv31cDIykqIg0j272rxEFHnDsi6Os0f3dsQcBvzllk239+PIaTz9zn4Kb3CSF83GfaQ1oPzyF6fD+WJxOktG0NBzX1nJxGv6BVn+wnXUGuXCuVtg==","seed":"4b6fdf570323292a220d23dbbdabc4411682f15c697c02ec4c1c2d9e9832d3be","associatedData":"c3Fo3Fo1FQHTJ2zrjCQgfaUsL0gGnyWAcNY8zQy7b5PEIl2Fqm4v+PqbUv8JwOdDjhBIcVah7URDiBuCAmq8qn0ulbZfcsgOfCs7xfY1IDhql0NmGfcS2GYN2UV86okI"}],"blake3Tests":[{"keyHex":"c471a4c762ebe147219cae205ef1a5cc90543c2d1e041887481ec483c81a4ef1","context":"Di��P��A","lengthInBytes":32,"kdfOutputHex":"60fa2b1b3fff6d515525a6477bec2691f4f8e7291d74cf96cc2981e8794d5198","dataHex":"","tagHex":"f24909037d258f32f0e83238de291052e6c48669da9e65dc2d1c25c42a0d1fdd","digestHex":"af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"},{"keyHex":"e87e7f334d02d3de13aaed2bb10c743d8cc6d677a389fa5bb81a0b5799ddaf23","context":"6�2��z#~","lengthInBytes":33,"kdfOutputHex":"dc75e178eda8a8b4e0de2cd80f05d8bee18b0ea052327923066cc0875cedcbf13c","dataHex":"f461afc883054c25ac849945b6b1444c422a4d42271edf2042396d0c83fd54b6c7599f238ac47f651292f1d38e651a3bf600c0691e2f575ebd88fc7bb19413e9","tagHex":"bb9b65d9d429a7c588803744d964e1ab616e15c0a681fa0be62fa5e674321eee","digestHex":"d8669f6b4edf80f9605b7805abf8e5057811d59cce02bd0c53d46bfa3d969c8c"}],"aeadKeyDerivationTests":[{"groupKey256Hex":"cdba43f4e89426ca4c81b4c98d3798aede1923819d0ea45aba7e01d70ca80aec","instanceKeyFrom256Hex":"18711af0983455903cd5247044dc400eb50190939d126f3313e504ddc6994998","groupKey128Hex":"7b31566ebeea6721cc4ca3a7f2c0bc69","instanceKeyFrom128Hex":"c30177bed8ed59ffb2ec6c1ad6ab87f67954c88aef6cbacc14a10bd4f2205bd9","sessionKeyHex":"d854a8c678d85f636b0e9fd1e27be542a907ae29fd8e33f10c6c31ca75c53dbe","kdfNonceHex":"0fb832be666f640d1c1190ba04c778376fbefdfed819f036c57eb5cd65ca89d9","globalInstanceTypeId":"applicationName/111","encryptionKeyFrom256Hex":"a3014ee48f4bbe85a74950226cce7fcb1f5655763c9c23c6968bff3ef21141a5","authenticationKeyFrom256Hex":"cca69b5599dcb90543cff411374440a7fa53fa08bdbc8d84cf25f7648730f99c","encryptionKeyFrom128Hex":"e5c35c60f0abd1b263425a2f01bb0f3b558d98fa281d8319801286b16544cc8c","authenticationKeyFrom128Hex":"4f826089502b994769b6d4d85e930abab8c4d1c7d7eb6cd05cca6ab651442b18","encryptionKeyFromSessionKeyHex":"b1a051af5761c926f6f54e5c755e841ff9e0180df1d92db2fdaa402dfab02cf5","authenticationKeyFromSessionKeyHex":"b55069e727b871d5a39f95628d8e356d50cfe9c3c9c6ed3721ba3f326b0a2c61"},{"groupKey256Hex":"0afbd1bd793d83b17c62739c5df089218f5d68426d04661f9a982c354736b694","instanceKeyFrom256Hex":"87f2dd3b0e2f1e44b35b7c07c32ac78ce48fb7e3177034cbc1de31b8bef34fe5","groupKey128Hex":"a86ef373efea212fd5385a5b15b8631e","instanceKeyFrom128Hex":"912a6547d947622f02cf3ddb3d6410d21cb09752c5fc64bceb7f7a551d9ebf84","sessionKeyHex":"9122ec771abb004f96d51ce08b7e6fdba65326900d4372ff9af1a824f0d2545f","kdfNonceHex":"1fa096729c8962e4004d4febdb9e470230a3fd54de0f49116273493741fc2825","globalInstanceTypeId":"applicationName/222","encryptionKeyFrom256Hex":"a79473a7b2003cb6a9853186c880b3cc71ccaecca1deba6adf6f4198471cff84","authenticationKeyFrom256Hex":"e81fc24fc23b958c2315f2da4d89d8915f9198d1ed90e9e9e81e54afc13f6030","encryptionKeyFrom128Hex":"24ec9b261408a3463bf1532a69434705b5ea7e832a61a3f2a0ac347537de0fab","authenticationKeyFrom128Hex":"b3f4079768e127c0ff71e590aaf1722b1a5fc66f6f79e6557a350b75b151a8eb","encryptionKeyFromSessionKeyHex":"d3fb547cc397440848b2dc70b6a47edf023dbcf19dcd42da383d8cde3176776e","authenticationKeyFromSessionKeyHex":"16f4b67feda9874a0160cc8c36066e42bcc30e0557b22451080334dac2c35160"}],"rsaEncryptionTests":[{"publicKey":"02008bb1bbcb2c6915c182b0c7cc93e1d8210181ffee4be4ae81f7a98fdba2d6e37cea72e2124ebb6b05d330ab1ddfbc6d85c9d1c90fc3b65bd9634c3b722fe77ab98f33cc28af975d51609e1c308324501d615cbb82836c33c2a240e00826ddf09460cee7a975c0607579d4f7b707e19287a1c754ba485e04aab664e44cae8fcab770b9bb5c95a271786aa79d6fa11dd21bdb3a08b679bd5f29fc95ab573a3dabcbd8e70aaec0cc2a817eefbc886d3eafea96abd0d5e364b83ccf74f4d18b3546b014fa24b90134179ed952209971211c623a2743da0c3236abd512499920a75651482b43b27c18d477e8735935425933d8f09a12fbf1950cf8a381ef5f2400fcf9","privateKey":"02008bb1bbcb2c6915c182b0c7cc93e1d8210181ffee4be4ae81f7a98fdba2d6e37cea72e2124ebb6b05d330ab1ddfbc6d85c9d1c90fc3b65bd9634c3b722fe77ab98f33cc28af975d51609e1c308324501d615cbb82836c33c2a240e00826ddf09460cee7a975c0607579d4f7b707e19287a1c754ba485e04aab664e44cae8fcab770b9bb5c95a271786aa79d6fa11dd21bdb3a08b679bd5f29fc95ab573a3dabcbd8e70aaec0cc2a817eefbc886d3eafea96abd0d5e364b83ccf74f4d18b3546b014fa24b90134179ed952209971211c623a2743da0c3236abd512499920a75651482b43b27c18d477e8735935425933d8f09a12fbf1950cf8a381ef5f2400fcf90200816022249104e1f94e289b6284b36d8f63ee1a31806852965be0d632fc25389ac02795e88eb254f4181bc2def00f7affa5627d6bf43e37e2a56c3cc20c4bbe058cf2d3e9fa759d1f78f3f5f797fd5195644e95fad1ecac235e51e72aa59476f374952b486e9db4b818157d362e3e638ee9edca329c4336df43fd3cd327f8542d1add9798af1d6a9e8cf8f54dd0b6a6f9ed9c3f5d803c220716757871e1442ef407ffe5df44c364bf57a60551b681173747b8df8e4138101f1d048cc1941a5d4c1fd3eda5bc96496eb1892477d811b845a7c9b3333e700989a1134e8f65edbf3a8332baa7195eb6aa33591b6ab41ec8215c6487979df5cf1b9736fd4fea73eee102000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000e7a2e7a5cc651614fd17eb10765ef63462e5767745fc849e97095319d42f8cbb1485aba0f590b33208e666e949db0465e483a122467f771a986da6855abb148d0b5c1eefb08636d0aeb36b8ec161497cc9a64704f0976aceb33d09af5408ded1aec771b534f9a27fd9dc3303146ce98872915ed730ed9661eec46b8c0d6b6d37020000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000009a632cb2e0a17ee6e363e3e056e5170480a3790023e342cb221431be37d63e692ce572390a379cf470c8a9fa4251a0af84d746b79ff91f6dcf168417137150d93049098ef747a601825982cbbd1ac1c20b3f3ee97b25e1739c31b43e78fc1cd53134dc4e82ebf98c720c34852fbd2288370421b848575f4d054e1d1e66b47f4f02000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000b09e8b48e56fd2859072135f4b129f62546228914b80fed239d1f756436f3a3c4faa98b2336bf0e6ded86771cc49beb1beab0b4b2a3bf8e20385e029e083b368d4579a9322a343da9ccadbe14edc527f5ef6754273fcd088e92c4a5d30934eeaccfcf05bbe17f66acc0055b92c72db229a50f3e2db40dda0b0c17e4b9cd3e3c30200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000088861ee6e7e1a7f8c1287a40ce56b3ae159b79caf7f166057fd35fd1984aead1d313eb982942d897088d4a52b606bd13b9632d7400112b0bcdcf596b9693e42ccb982acdb43a35c0abe63fd5af1a54312604fdbb365d5f2afefaad2b798d6869d6a3aa15fb8c75170f5b5fae4f72ef7089462c136c55673f12ebeab0119e97dd02000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000d8538fe6ebe9514412692fc985f8fd62b237c51c160c3d49aeeafffa057f2feff8f29040a205895b61dfa3f6188851021dc9e50152f3ea69746f5eb491af4a6dde21db9fa2c6fa61198ea02d6b600ed4267c3871af686c8db12e4bcbaaaa552e157e66fda90d34fce11cfd0f5eea6fbb236818070fb3a13751ad408e4231f499","input":"458e81dcfe886a07c8f9f620a3409238","seed":"8f3d80f94e68c9edf164e069afa09337e9892ee34dd28e47b3d3051aac5cefdc","result":"24cee734d931a57e9d4b926c9d91b012b8e59b79e2a85268a9a93ef05a84302208e2efb8de4854009f8e9dbfa3c4dabde95c26abf5a0856b61cc283320bdd14adacd2b6ff45c3707fc985982bd34d0d76f7751698de0547c479e464babcb489c691748a425d05bdc0bad002bf12bc7ac2c9d2e6b3515b1e432ac2a6983d52f34434b61f8ea07ee855cd2b7e7c8c44b655bf0b148fac8e2173ec92c124c32161991b4eefc9d1a97282fbbeeb65c08b7fdffc24e04515a0ab3a27f1a6b67b99fb665412d5fbdac4763f649bf8e8d3eb26ec4e3776c3fbd2b94ea0533e1dc1c95031e8fe2d7454036d8893aed397a68da02352d12aacdd24c620453fb66bb23a94e"}],"kyberEncryptionTests":[{"privateKey":"06004c04453f7506f72038b5c2a4f8f92c130a8e5bdc95f8f324a618ad66c65e8071014b62176957309aea5a921c5b09567b65c62231994da401306886126c25037f50a635360758217f7c6b1de0e65af134b88bf400ee9401c38382649a9c8790910ac679521a68a1f0958db310c9190120fa925a4c69de2b2772e10a01208e2276af79b82ddf7a8f46592ee9357be2661ca189742645aafbb507de439a3ae6c6030b872c2a96dbf38643338bc1f61ac797ac09aabcd1d6bc0830956668afc90ac3457401cf2a2cf129981cb5248a163393ea12cbd0b7ebda1aa1560cb2463111ecb9e7d88460c049d0084807e8128a361da69481063287c08a857f8c5553400c67e40724a8a2e54807c8bac508434cc6ccc70fe90ddff007f27647b3799a4aac5c8b5090d368c5bb3294cb67c3a636128d0c1e38a196bf446a12c6459cb2a5dc752394fc7f20942915f4b99758a969d356e551156292897db34be6565ce843bbe0b055b1970c06836523d6b2e447454b513e87564238d8984468482952a4154968a2f2cb5e43c1490a3b9ee91157ab6cdb64064e3cabab299a6b19614437c399589452889869ea7b5ed68eb82056b4a54789b034c8612615a2597f539348255c859b9d144bc4c9889b06579abc6b19b2968b962a08bf093ad5b7325f665ea6d58a60349d94a52149f198b20295b497173949929436a81ee46af5125db56183706aa576224947b804143658c196a1b62a6530814618743af7c02a06e03993b74bd98635ede3642a2c216688002aa90872f40395190a3c3a7efdfaa2b3b326d4806f55039cabb5166b3c8b88dbc963a90812298ae2307e134449e848c481b568a0064db2aa7c9c16cb8464acfd538e84bb494de5b99bf8b48fdb65e8c78f3797adcf1b9f72516ab391ce69306289f5af93647177573c8f1877c9601613823f97c025b35bc6bccc57d9f40f3e0113854694317b9a5a7766cd9ca6552b7be82caa3f284fb228c906164addc486b5670772906a152a580ea73fe6b6060c8627e7690232467c3c17cd430b077216089d1b630278948718c65e608f66979d90c28dad1398866732b5437b5646c6f251c63f152046305a227b5abf91a0aab1b9ef191a97cb5929c00a92495ec3b42771f958b450797a95476e9c5331b715274b894f073d671b553d699de84c361ae253aa69caa4677f63920fbfccc195fc5ae4529b353668c04c120295a937c2129ad0a0894175f004b88081a9b4a73848b13f18502f3ba5a0c78b05e7c85cf70450cf30345721701ba5cafc94885c4449987118501973ffaa6f6a73236945600027a4b7500734e03fb2d5b0fd03a3907a0ba37a65cdc6ccf44277a046c8e4f27b2bac3b576965aeb3100cb94a3c19168a666b153c1d2e74cc25e42db45079aa1c099ae397edb2235224ab1cc852a547b29d500e7a182b945b267fabb84d941a1888a627621042814a929141637873e309c04ef92c90501e0486cfe4353959072912723996609442c1a66b2045810994227aa2c263c13fba221a987a662c7d299808b29543bc678880700971b9a9412822a27b2156ca64d305a15af882d668705ca76490687ab979815ac70ecda47f394319c54487716405c2c99d4aa30ce988686bf510d16a9790b2425be12b26b2cb92aa3de6f59ebc0497b46764771a52663225c75670e551ae8a42250f396a990bc849f07a33239eb0ecc5a3ca06268bc39237a995443a45a62f4b27ca41e336ea044469a69f0a8a77f7a9bc669730f2b150c17a2ed949798c259a49e4715f906ac8c35dc5040e7c8089fc448c9e87b37a16601fc37b4c94b5cfc2ce6a12ce0a074e29449271ab9f801a5879b2c9e7c051ef42050ad08ced647f30263c85e4ca9a6cc5bcd6afd9eb32887707711c06dfc8a2e57963db2b30b1a718299186932a7d89207c7c6a030fabb738215b939358791496d7a72008c280c9867971f73823d6a72a635ab422183b04bd85602ed935085232cd7726bde1f78b6c7221a0e9cbd4e24a51c36d6c1634983a5d004a3a91fbc395c7b2c1142a2d49763fe3b4d7940ee4ba98a5b4c71ff63151975e87003a1752257c2a4b0d1b5612155abf064b1c20755c877625a8c176cbab3aeb96142658a01794db17a513b48bbcb747005602161a480b78430d6b1800206a0057312f5dc38c04a0b0190fee88c7f6f96f5f453e3bbf5a98ada10b64145600206bb0b827e28469737931032a75d8219ea09889824ef61cd69097e9f7eb9fd43306001ca3c52629b5161c0ed6f100efe9650f7983652865a2e00049c7c840741238022170a89b7e4a001f014a62223e29d6693712428e415520487155078be8a78c6b92c628d667241174f7f2acc333bfe7db667063ce5d45b69afcc9f16b64d9a2ad48784b133963268a1ab2c9a8f76638de4280b3733c1752a09929203fb237a5dac0d5b37387181edcf3500755bb34f37b5cf7bb31266a7c49853276c95bb179595ca5833b25d4726b9014affafb2b074338885abdbe8c7915a12576565370c181f24b31cbb66ae4ca69c0452b9db632f0bc4179972922fb932c0364cc8763f6d7bbcf7531b7981442f583904937ab33bbd528754fc425e422b22eb66f45e16208ec49cdb0472829361e30af5dd24bccdca6cca7811bac40c0095fa128c60b202eda22435692aa67177f0e02c381f220249059e79b75aba5b04d39055b6cc9324641fef2bb978abe09ec9960b35bc8a94a1cd4445b702bca11a4336c261ed4738af0a7588c748bc1590f335757c8a4fc0a58ffe15c84691551f2c9f1202548e595c39b73d0c422557b34161813d93b4463a020db27c490aa6095f43cdab0b2d21b4bea66c09c9a5e56d2a79b8c7e958712b56996a67631514b7e97d849cc3a81b7a1bd4579930310a56b43a8654c7606d8c28acb8f2ac3b93b5857a43712f9193f65d2cf76fc422deb4ff85c6f4775a4b49cab655c3a5c5916707bc37525c43a914bbe22ae1c7b96143bab620189bcd98e52137950539526f5818a0a7a3919040e9790710b1eb5f73ed3359dfd1790491b492d38212c43a1ec30cdca66c46d98a80f957e9823084c6697219027a54b98d37811cc0a20bcac336eb85c3b3a2b31a26a28f6cabad7a13fa73887364d2993c2753a8dcfc0a769e2cb03025db349607e3c1a6f54861b79823943cbf091070fc3895d775a68441b41ea3d584c360546808cd3252a7b2baf7808930a7cf003718a30854d57450595a9f374236eb3a0d358396b972f05fc9ea9164abc3aa4e6b3a70679c4224479a5d84a4777041238278a4b657163b013667d7be35081c645e0fb4a07a20173f54dd92a6b64469f21f146530723c62503d2b331a7262b60540f50775eb5e06f1a0401e48072b3a736af250fea149a32f421cf560000fc7ed2e50bb6d096c2aa4f1fcc7680513699bcbedc59c8bfeabe05a9626b904fe9ac9cba19cd9704bf92c82380134f010322f90b78b23ca858215cb07b6bbdd434cd440af015844ef27b58297922a24d3d531de35734cbf552aed02963f1076785949301457035a5c51874a1b4ca2805cb0b07bd44f77a59a7c48e0a1dd7e69d4baa4f07472be82c58ee5b4fff093cdbbc6bfdd37aa8c5cb79dcbfda589cae8c8f6d3490386c531b98b83d008f440388418308211c6e48fc1153493d56f915e85aabd0052ed01b210a143c073cbef96192aa04a544330c87c5a344521f7d44835cba1b3ae1303fc215bcd99a20fa00395bc9edf74502981766f56e7b97398185915edb7c95dcc4859b9798d25f1eb5cfad85c698bcafe0b11744f1283c536188757c3ad505f05650320c2021667f4f978fb120635c036b4a34732f67a7017aa740ba7b7f269fa0e940c7d51bbe6b0cf7d4370dd4872831b3258b803a64cff331b6b880925fc260ba63930e3164d153285c5a45db620efad208104087653852e667af48aa5884a1660ce8519533851340c8286372b2eaaf7d5c20c2b84ae0b33acdf827960a73bdfa68c28bb2c8a6475998673f2c2c3ae4bf2740c925d556fdd259d2eab5b2204faac71109ec9e261a9825dc49c03c2b10b5a72b9ca003e02f948acc00393d51282e92c61f991a606a88438ddcb6be73b4341b1ada180dc1620390b033a5bc536e8b96ce9a89a7d5276913c19de78bd0c393a74c6c2bdbb0bd307d2ff5ad608bc0424230706915d563009f05422f595a0d51083b17253b12470f503e84058b32a290ded39d14d1136f0570fa43c174acb726293940f848186b85a2fc22d7cb103a08cbed438537a42cb495841b457c2901b179530105563288d6578ed81ec4d988a5b9b8c10898bef7bdef4300e694801fa3c8e9e90b7ae30eec349d6934668a4ba843203b86bb4745d5281870b9ee83547309268c9740e02001560409fcf4cb54c67bafb417be366d810c7854f9750020bd58d5134911f959fe588af8e73aefa60ed00a55e8acc8451f837be565e2e719","cipherText":"a807b3fa2af05596610d6300572a703fdc0a935d264e1d62c4948389598e17e96e54b0d949743cc96119d5b506e6773de362d443eff95a1f1f6380537b12c73bd839565d32c037118f4a6c7188b1414f04a44221299aec7f619939e332f1940ef54c88bec633d6235fde8f8baac2f645e720c568e9ef739a85ad3dcae4684e5ffa938b43ef419a9c92afb486be061edc8543e71c1ff10170f80c9bf3601144330352a3c44a9563c3c155f968a790d9babb9311e564069911ccbb41fbfb5bbad3049a6368202791abc6bf12d9bf8505dccc3e1ee477c8edce232b2cd6b7e7a7506efdc5e9c22e042752e8d99f3d0948a010b6b31005d325721e3093a04d583e3d6d469d14d3739dda856c9622e652368cbdc9b3f05f9ee8f05107710a842c4875d3e7b87b17588da9547de972f861cd974d222639e8f3ae850ff344cd2b979e24d4a39da1456fe280721b516d2e306a845d79ddd887bf1074111edddc4be53e1aa561ccf177c5dcbc69fe2b4e5c1e52a55a33872a9c320d0d2d19e70d3658ca4c24c6d8f3cb24a2875ab6c40fbfbfdfc6c25411b801a13f4539e7b8fcf43615c71edba747e97a7b477edcc067c3d146ea26dc4bd4c03f84362c303d1a5a2dc8be80ecf4ab7b7a6cce93a59059fbf4f009e556fd2bbc7e1615fd8c2f6ec0d085ee84d5c8f1f14f8277ba5b23ebabc13b4a4a478b3819e1772826d7b5633b5097493d3f5458687d66846e29f2ecf12b2ae25532e64915c29204703ebb6c6f3d0a88a2b4e851fea5164cdaf2c6889b64dfac0e0a0cc843d60695a4fd24ce6b8596284e50091e6df5f6fc0901c1b16d46aed3bb9946fcfeb45555297cfef0dba87ef0268db6f067f52378f3c5aef4e472f95ddaff9aeea051df08949bcc3f8cfa356f30980186b0ece604c8c22844c316dfef15eeba67a643b6cda956c64e70bb4f2e19304f546f7d6897524a79b13e5fdccd050af8f0130a782a5ce30d5edcb0f9e9c706af08ab461eb8b9939638c2eb1c5b199f160c3ddd1cae7657bbc92900a2d0e8bdcd6e08836f8b168599702993c0f7426dc3ea83b9adf5a0686ac12549866f3efa03559a68703c7dd94f4200a1368bf66a129ff245be9eee5d06c08851210d0a98f0fe965e58192bca25b32fe225f2af2c3ebd3d6ce6e9269865a5e4c6f789ed2a8c961ac0d2adbba4379e71573349d55f221a489c2dbc2998a7cce78454b24ae78a767825bb3489ff4f4433d7638d34c29db02635c8a10b3a0620b79006565d3126b1068fe5e856c0dfd665cd7c493052119627a1f4aa4be47667672688e0cd695c72bd7e7681a0cca31357844b6b62cd21ed4619bf19873f7c49a21d1db717f40359cb25c45d1d61adcccdba2cb1ac5689c80f9cb454e689b98cf02c57e19209a7c1dd9f4bc1422f472c35a580de725956e6b96595194fcea6deb50ce44fb84da51be9dd0880d34aab5265c104908ca4340bb0472d158624b0f7aac9412eac1aa8cdd0ecfe7a469eb61b62bda1aa66c07392bc146e66b844b7b8d989de26c803795c77d23cfa6bbeaac4104d31234e4094d327fea131618b260ed74ac843cdba9fce67b5460bca65293fbf16100e4cc8dc281d0967a27626edae23dd4fe32bd0be30df9cbc9e4363ce795b530ffebbe497b9837286b72b3e9d2090f2d05a2c0a086b19ae99613f5d1b3f2ba31f84160c46bacc14be992ab6aa0eebbbf77b77eb47e73dadbe2d029361f715010549a209c9e1352fbe4dd1c3b3cedb3c8f81cf1238e4d6889ff8b7fb243ba8cfe817e6a4e4d4f6e090e1e2ef2cd1f58c94fef4787bf5564d81a512bd99f81c481220864021e53e811d2db8da1eba0bcae9a55032f977d1e7c4f6d706a698a9de7dec55ece9e7780d973e9bdd99d64670300bc7cc59208ad5d898f771167f6820d6987e3d9fd34e09aa3be61ca78c8edd4db66c295c2838d0fa24ea4ae99e04763454156b2741ba68149c4ae6822a59d4c0a80784d35046eeb9e0d40f66406e38662067e5d6525b7384cf390ff96832d3c006c361a6fb6e8df6ff388ff5300ca951acc02d28d0d11254228de3166484803285e0ff3d67ade6c7d20a311959cbec840d1325e78fa86b64ee2fd53df71408041e96897b3cc1e12cac81022488c33b356017d4f51865d1bca561c71403663cf91c46e78c2fd14b504d63cc8b46250be57c49fa85cd837152b8ac63326a1df93d2f","sharedSecret":"dd2f644699213517ffdc1623d9da69aa9a1a17111232b4c70003f22ac45851b6"}],"pqcryptEncryptionTests":[{"privateKyberKey":"0600a33a4372525f6609743b5cc009fbc25d48821be191a2ba734360733bc7b91413439f180aaae82ee74a494d22b69c43879fbb6bac61918523584385c792014d07a083123b9045a8c56f6495aa8a85113b24ff227452ec265e9c9cad82707b1bcef0b0222dab22f001b8ff57c429fa46c52c57ed217b33a4588761bf030842366350ceb0ab8f0166e0b24ce2d02b600579b40897744c7f12868fd3d68506d971b6ac3472062a76904412d2a96a574da5046947f84a17a796b896b522569c5324a049167b42465067e898c54931d13576b9a67045c08e92790ccdf995c32b3fab2c99fbdac1cf6860b9604e5c12683c831d1c9a552b001002566efea409769856674592778361ffc1cb44ea8b403c4cbd79341b2a167d34bbc0ca814c06177c20cd69504c8a880432cb7b3a8198f9e1b0faab33aa120f4bac28026cce0cd9c864a7a00c89b5f099b5b9402efb7a7627aa4147811aba011afd4c7547552ba03c8544cbcbac838fdfea36ed493ecac33b20468af493434e77a284e846d898bae28570dfb1720bf13a8d0bab4a0b506f88b0006544456a002d3773cdf18776ab0adb2c862055a83b948af3661b92e7a4d2f774bbc884c9a31f9acc2a63c45153803c55d27d86ba6959f1c208628fda82a433fb6e8be545fb0466230746d7860e78b49eb9b85246202bb0d146ccc71422c6750636953c017a0d1629654c877f0007fc5462ee36b3a53008d4f33b522a1fd69a83b6373f3a5a98bbd30bb639959e79165ee9294224369821b26e1c9d5ddccc412826736c143223872f630dd2464f742cada1bab0a9f039d0673ffb5795cb26796b30787b212f9f4247d3931501313010c06eaaa6b71b4a6577e19cc1228b0df566ea93c14ad68ce10c4e58b56087b6be3c737744fa858ce1603c93205e4b500267974dca6f1d762539014c3f0336fb510f163574c92b25dfc988f4f55478a7be45979424ab1e9e57a538f44b58ab5f64a008a90b03a4b2c87fe22e18e51d7fe32391692b826207d6d934f31592c0acaf5ad11010a509148c1adde2878c7538e8481d1ac3723b3028158122c5f23e0f1689393cc83166a7df73625abc66dd7095e8969b3845b020495a8f2b730b408ce0834014347b4538b87e4c1a5acaa9cd9097005a98129783b792b6d03b2b550973ba00c0971488d4da000cc525b4999c91227f9366223a19010ca100c2e20f51335faddb6a80381771d32b97b5a545d46c1c14c97d9091d626bd0e129f53c023b0928058da6884a7722039b0985ab1752892f376a1bfba66995263664106aa63c1d5c682a2fa1a71c77f4dd28d51dacfb391263632c3d9a55ce2913aff08c730a2904a80ab437b172f3b64396344b4854d88bc43f06b3b20d63a31cc2824aa27d33c3b49d8517bb20ad05562b64330883877bb105d08c9b2e6c99c21e1293fc54ec7491500d8142b9c33252230b47b90d9cb81195b837c83c843982a7b842a6f2cc67d913d7052627ecc09d9a6c6c2a018033c232948896f9a8a1467936c569f22445a72865ab7d30e0709cc8b094dcff35fbfcc404ce2031ca5c50e7876ac8b86e781068ad4a74a9c10cc01aceb5335e938977e97b016c026118659eba8823fea0fe467bbb00a0a6a108a877273318c88b5298fe7e4975c3506c1b7b3fae0a3ba13c88ee44a84186336c8b9bb61afa3861bf9573201e44789840af72125cfc6a0ce78bebcc25d487ba794a49c0fdcad05b6cd280789883612766a6e3c9813a9769d76c4965a574b06d790ab58146fa233f2e05649e087acfa164520cbbd765840023e2e44682e1b4aab6b273dd732d832ad2cf58f6e993e7257b19ac37870e65b0f5c6c770b8dcf87c840e279fac91005b55674219112b3c6de29a27f570406f73cf9bb1985b86262e03bbdaa59b718275629998f2a26e0f08e44b18e314c496afa97598088a997176881b98fd4960ccbaf3544788a66aa63f32311f44c0b39860240c6dcb15d39b906271c5a0d7b046fcc5568c7ca08fa5304e9a1cff7abfaca35e7102b67975e6689cc44e817409c7a1da96291335621ba7ae4f867fd0ba94e3a9ea6fa65ac0ccb1f825bd3a0065cb4112f654765f99e40f5beeb0cbf23833c9c2c2db360bf2af79c031448f810a15f701f2c88bc3b867373a8008ffa723de8610020a152ee4287963ab1542026c625a72b9f4b907a7341c1b943b8e509e92d594447002012be6005de69c472644a1085e01a3db85dbaccf78ae8b7444435e4650f33b6090600125294a81ab2a31b22cbe64fabd9a0f46a1564794cd302799a314ce21135a0d25c1933051a06c2e786178bd33a6309c49de3c0cfec61aeb288e3b76ab1a373557c47f4433899461fc9182712cc7a1b2b39649336dd31a4b1612fee93ccdba758500065e19418d45b55104747ae28ca0eaba8912c5e8b4241c058831ce49e2ba722b8291eeb0b67886c80d4196d96a50a1495a211a15e9b38c95d073e2a0c7eb4bcce8363ab2829c714ca87ddb4728f410282d8636fc33807acb9e27b1a142a45f6298c43a14d45208898b5ac5c3a00c0da07315848a47a830570c62b2431883753c784be487a6e9175bd05d62a8ef785b6ba04dd0a7cbab79acaac693d44af81954b337caf3cdb8acdd426e6acbf4ff80b3a803a33c759e8c87e667048eaa8209bd127e6b05f08d53a8dd07612c54aa33cc7b5d040b369a58713c358f12340a216b61b71634221e7777dcf191209035a1844b103ea28043335b9a280d2918abc0a94d8845cca15bbff6cce1bc3954642acf9a3093c10aaeaa6bba49c45892390d80c39f7724e19401dc7d116459a10a1aa9df812533742280521850c3051866128976273f66b902487a604ba840466c8ddf700fab31cc557223385838f61c31866c5fc4289aef79f95f2cf4d2b9e6400ad96b259271c81786b37e3216ed3f20e46550ffd044c0758c449b713e7a9bd339b54db52ac5bb344dec8800acc2c1240c0e3e42e4f300f79221774773346c631361c2163f733efc44c345815e68c37b8e4cc6523833270a0b2a8c6ddd78b87fcc6255b7348448848f5865f03bb5248b75627b5c4fa9e06fb315e5883eb62557732c79b1c0cc9f4a696865f0254b3f0764f32d198cff3c5c8b54a96fa3882da5d580a2996b20d97c6ba24825da1d412815bb7e57948072a1a39d3450ce6cac86b235101c7b4c439c2e57bab347890f35ca1636258a9458c8168afa575238c2552d3a7a63aa77f9280186acf99554ad24b8393d033f3d3319841c4f3d7b81f9492363305c4b024b436b2aebc889ff882c4d31b9144c6dd937813ac761628c938957a95b19f44d20df2a11ac4a665aa02918bd659abec1ac6987e832ca94cb135e282723bc1410814b6dda6604ba0b9ccf387516a93de9bb62e6649cb87b0f2d600ae44b047c06864baac2c23cda09c4abd0ca6e097903be473b4cb9bc7f3cd4e7c4ad430732b495faf653496060c16f425aa4153a36255d80c4e03cc63c812ae7f70150c27628227201b130f89692bff5b658dc660e166474d5839699cce86a1413da75682430746ac3d7b4962414812b7c2c2ca8513bf868863e2a803797c48516273441b9f9b43dec40c40339e426782b24767ed778c76c6a5a3163c469b0805619e72a88870c48a934cba8d1bb7bb8765bd57bf79558c14537fe6667597fa564a6906f4c916532b0e9f527ea66c306ef359c70ca1611a6df3b719fb485577762ba25c11d8724a9d11429d828c0d9724302334f8d03664d2a16b651bfde43e03200344d9c1c1c4622ebb9bc5fb37fd6b006687c9c012035abbc3f10c2f4923ae7f6010fa15242204cc4a4a5cae15b9cbba34e46a781622ca3741b260979d7f77774227a43ef86df8237a29e80651e5ad9cf53f5d72abee490c6aa698d6f9735c532093833db99c89e7e6bae755274840380572862dcbc95b950ac2b4cdff7a352d80cdc57bcc2c382c18a56796619b584798179c9c01a0ba6ff8b0f70c62499b7d6788736f8003fa623032349b16aaab6b66c725429882885c57f6c7db6ba9f04920da6096a0c443dec342b57581ba01c918ec7809f48b7003ae2109a6a71055ab2316b7982abaa945425040f71626ff135851b4926ac52063361b87125cd2db531397c4c91408a4627043d1a420aba3fbba722a24a4f9716a4f8aae3c82834fd2760f2a147ba71d829a8c7a29b4f123b42f391934ac4ee06b081e918fb48b888b65c790d4754f4c0662087e6934442ef09638fb954098245cd94fa08893382b4c3e0b274cdb77d8daa65b7126f867b37746a9c4cc46a04c66fe893b06fc201399683f1121b9141422f433dbf7aaaefa786536a77fd57b4b9a85162324eca54e3e303af5367a72a08737d3ac8f2ab34f0a74cc682174d16632617579e1894886c5bb24c5ba57b57c981b54968ef110160020f3a2efdae27247e3816ebe1eb7cdb382db6101412ff48014372aa7753ad76d79","publicKyberKey":"0600125294a81ab2a31b22cbe64fabd9a0f46a1564794cd302799a314ce21135a0d25c1933051a06c2e786178bd33a6309c49de3c0cfec61aeb288e3b76ab1a373557c47f4433899461fc9182712cc7a1b2b39649336dd31a4b1612fee93ccdba758500065e19418d45b55104747ae28ca0eaba8912c5e8b4241c058831ce49e2ba722b8291eeb0b67886c80d4196d96a50a1495a211a15e9b38c95d073e2a0c7eb4bcce8363ab2829c714ca87ddb4728f410282d8636fc33807acb9e27b1a142a45f6298c43a14d45208898b5ac5c3a00c0da07315848a47a830570c62b2431883753c784be487a6e9175bd05d62a8ef785b6ba04dd0a7cbab79acaac693d44af81954b337caf3cdb8acdd426e6acbf4ff80b3a803a33c759e8c87e667048eaa8209bd127e6b05f08d53a8dd07612c54aa33cc7b5d040b369a58713c358f12340a216b61b71634221e7777dcf191209035a1844b103ea28043335b9a280d2918abc0a94d8845cca15bbff6cce1bc3954642acf9a3093c10aaeaa6bba49c45892390d80c39f7724e19401dc7d116459a10a1aa9df812533742280521850c3051866128976273f66b902487a604ba840466c8ddf700fab31cc557223385838f61c31866c5fc4289aef79f95f2cf4d2b9e6400ad96b259271c81786b37e3216ed3f20e46550ffd044c0758c449b713e7a9bd339b54db52ac5bb344dec8800acc2c1240c0e3e42e4f300f79221774773346c631361c2163f733efc44c345815e68c37b8e4cc6523833270a0b2a8c6ddd78b87fcc6255b7348448848f5865f03bb5248b75627b5c4fa9e06fb315e5883eb62557732c79b1c0cc9f4a696865f0254b3f0764f32d198cff3c5c8b54a96fa3882da5d580a2996b20d97c6ba24825da1d412815bb7e57948072a1a39d3450ce6cac86b235101c7b4c439c2e57bab347890f35ca1636258a9458c8168afa575238c2552d3a7a63aa77f9280186acf99554ad24b8393d033f3d3319841c4f3d7b81f9492363305c4b024b436b2aebc889ff882c4d31b9144c6dd937813ac761628c938957a95b19f44d20df2a11ac4a665aa02918bd659abec1ac6987e832ca94cb135e282723bc1410814b6dda6604ba0b9ccf387516a93de9bb62e6649cb87b0f2d600ae44b047c06864baac2c23cda09c4abd0ca6e097903be473b4cb9bc7f3cd4e7c4ad430732b495faf653496060c16f425aa4153a36255d80c4e03cc63c812ae7f70150c27628227201b130f89692bff5b658dc660e166474d5839699cce86a1413da75682430746ac3d7b4962414812b7c2c2ca8513bf868863e2a803797c48516273441b9f9b43dec40c40339e426782b24767ed778c76c6a5a3163c469b0805619e72a88870c48a934cba8d1bb7bb8765bd57bf79558c14537fe6667597fa564a6906f4c916532b0e9f527ea66c306ef359c70ca1611a6df3b719fb485577762ba25c11d8724a9d11429d828c0d9724302334f8d03664d2a16b651bfde43e03200344d9c1c1c4622ebb9bc5fb37fd6b006687c9c012035abbc3f10c2f4923ae7f6010fa15242204cc4a4a5cae15b9cbba34e46a781622ca3741b260979d7f77774227a43ef86df8237a29e80651e5ad9cf53f5d72abee490c6aa698d6f9735c532093833db99c89e7e6bae755274840380572862dcbc95b950ac2b4cdff7a352d80cdc57bcc2c382c18a56796619b584798179c9c01a0ba6ff8b0f70c62499b7d6788736f8003fa623032349b16aaab6b66c725429882885c57f6c7db6ba9f04920da6096a0c443dec342b57581ba01c918ec7809f48b7003ae2109a6a71055ab2316b7982abaa945425040f71626ff135851b4926ac52063361b87125cd2db531397c4c91408a4627043d1a420aba3fbba722a24a4f9716a4f8aae3c82834fd2760f2a147ba71d829a8c7a29b4f123b42f391934ac4ee06b081e918fb48b888b65c790d4754f4c0662087e6934442ef09638fb954098245cd94fa08893382b4c3e0b274cdb77d8daa65b7126f867b37746a9c4cc46a04c66fe893b06fc201399683f1121b9141422f433dbf7aaaefa786536a77fd57b4b9a85162324eca54e3e303af5367a72a08737d3ac8f2ab34f0a74cc682174d16632617579e1894886c5bb24c5ba57b57c981b54968ef110160020f3a2efdae27247e3816ebe1eb7cdb382db6101412ff48014372aa7753ad76d79","publicX25519Key":"a8d53650c17ff977b8feb91d1bea440e7c2a65a4b929584e0b5faec101c1114d","privateX25519Key":"50b0e1adcf1033d0cf301efad5d975785d2b8eb1d43e96fd5d0051b946a67e4c","epheremalPublicX25519Key":"d7969a5305d629342acb87aee481830505bc27c8f33efaf6e9fc6d0d5346da4f","epheremalPrivateX25519Key":"8852c1a4ec51399b0b25da27b729bbdce246182b24210704b319e7976175a17d","bucketKey":"92eaa5ed0d2124bd6f5340202899d0a6aac6c9a6f30aa7fe80be6f8dcfae84fb","pqMessage":"0020a8d53650c17ff977b8feb91d1bea440e7c2a65a4b929584e0b5faec101c1114d0020d7969a5305d629342acb87aee481830505bc27c8f33efaf6e9fc6d0d5346da4f062000186a0495b83689d214e4993cba00b50aa65c0e13be8c5aa9171878b57054075fe2cf343e5b7fc15da71b833a611b86f8908110ca60b7694f409a4f106ab47d3ba1e86897c8a711adcb23c8c58ff64117be8abcce0e02c3624361e6857b69f6b0fcf3e51eea399433c1badd2cf813d51a683c5ad70867addad4f47f5752aca64e24d567bdb4bb990f92cabe42943ccdec36083ca2a8b0c49b2181b6ea081d408a6bab6bebe94f8df3428dc7be0dada68bc46c2acb78834e18c964ef5183dc2f6d4d56a52cc4bf9fb9348e56a963d0f9eb6366775a4e00250e350ba8629da8ed381d6bb3c3bcdd4d1b9f8f7f4276f69ba0815085ad3270d7e3cd67b6a6b1ff45692a69256eed35e00aef8a248f8749d846a103955b2eff690568c9532d5ccd35792b5f35d21e05bbe50a2229729f85a1f9b3f8e1fa773f556235b0f4849ab92a7fa1f5672b489175c91ee8073c6f5700e76e3c020e243dbe5be75df6fde5562f7e189be0d0ff833d31375c68cd250c3445be20b88d2ae6877a85c7cd427d3c392ce3b6be25ed4d9181eae31ec1bfcf247f78c3b808e250ce1cf2f33bfa29dc7d693880b506ed97224ed687405f106c16e71f45e91b3e1b2241c15032eef4e475ede375e92ffea508c4a8d2a979889084d4f9e9d00e10faf0c6b895cdca702f80be471cde8f18e8d12f5f49cfce24fb6394d2b3d3422ebb6bea32eb4ccd0bd9b939ce7e24bc4a8b6bfeab020c1cedaed624aeca43d6b6f7d27fa78e075352b1673ab8606642f2654cbd71d530708df6454aaeec9bfbb87380a5cf2579984d54cf49141161fd560abfdc3e6318c4ff8eea921b1751ffeef8bd620224afb0b7de981b05354de0ec48758cc3fe537e42e76a9dcdd4cfae1b4b5e7699e9b46df87477dfc39b9a3009524284b13723cf03711d9c72bcd17fdad8868dfa44d7737dd3b626484e09a6dd773f26fd1560f0a64adc2b9033bcd66c7916a89cda5d87774b7525b0a92f89beb57619bf030e2dd33dccec9ae8d6ccab911d9a8f8ebd10937604ad1326f3b70e9c07dd73792006ec0ecc2490decb45533b5695df0a391dccd985ded4677a307bfebedea9ee1e72a4f275e681a2228f3bdc50f92544ad0ae5ba11e3892aaeedf99f22fe28c8d72fdd23227253ca9527c840a93b045ae5be9f82c877a9c1d11ecddec7d2c57592600c5536462836bbaa22eac2b01a44ebf71756d99f51bc467e32f38d6a1a7e8c42e82efe110d9f4c559611cdf2bac091b515d23a369974159e00bbeb024ec94bd4dc2a497b04387c26188032d1f12f0928dec6c560830a9eac2cad48b482ebd5edd37b58e018ba10cc4fd0be746c5c1cbc95240b830799233c1cd5e90ff17731a9aa4edea38c15213d86610788e376683155c0c28e7d9caf9c609ebb653cf13f0a1443660c43135cbe2d6516314f892dc7587f5af986806d237ff458ac98af26837ef4a83f159cd3e462f43c04305b422d2524c5778da5c8cab4b304389103900331277e100ab015036e983a0fbf3973b4928a416a38637d3ed90ff4ad1bce8bdef42975f767f32ad83aacfab50b54a1605a5feb8fdc87c74c894c97cba3007074c99c79a1821d6298aae0a3c859c74095c4be65d5f5fba17681369cda5b01a418806a237a180e4cd244bfdfec2e6683b67a21af1c189084bb2b8e191dc8e476a115e1fa2acf18011ca20ff7c907bac7b24507008516f538c6893cc7d8cb2565a1f58fdc321a29667ec3a2588ba2f6266a6cb26128f9c7177b0a04ded1aa0896dc59d44bdfa63a4974270c8a20af280bb97a1006e32d01dd80c74f34d776d4b8fb18895211957b6c7c6ee362b87bf50fa880aac5ffd9b868a53c628d79fd78a843be2a3d7bc2f5c23fcda282eaf5f64096116f144acea9ce26e83446f15d09fd87f8f808db8ebd7904fe834c651f63519de242e40728823c1db06173680019ac457728ed14c3ae61710d75df2beae7ccc94d223c69d8151b80d1c0103eecb8e56e9298a67c46dc53e1b000d64aaa49861c4707054b97431a52ee2d9a781f588ca60a7b661d88c6252b85e6460f2ad3f8d8f0acd891626320c8ebbc856694f35b40ab975b1c9380cb0d8f5f43fb0b9e1955a3cd922014dfc7f7d5be9bee9b3c45c13fb6cf595197c4983a6968988ea8ad8e27bbcbae70beabefb4340f5127f81120f77b2aed390aeb4b1783d4c216d4522b2ce3ba006101e71ec5ce72dc6d5189bfc900bf0fd6c826127b2332b68caab852820ff38fbf59276210086a11f38b3928d9ce851e6957be39d47b6203201f2837a49a5eb7b4d8a95bbf521daef5c23162af7941fbda76f2117bae8316c41f76dd6ab1a00b6523"}],"x25519Tests":[{"alicePrivateKeyHex":"98ef9f67cc4090fc2df9de53aa080b36d69680c2622ef65eeffa820d81935875","alicePublicKeyHex":"15ac6544fa50472015ca0baff2818bcd963a1e8e6deae136a419318425da6f1f","ephemeralPrivateKeyHex":"e0f82cb17031f378d4da4ffa77f6da9de517aa9c8745f1d1dd5456788619bb5d","ephemeralPublicKeyHex":"34a17e5b01b4d376a3b491ea508ebaba4e87b66f521dba06b66054bfc4be2b2c","bobPrivateKeyHex":"e8138f7f5caabf887e5e795107fddb37e00816d6d5b84c74316575f33ad9dd50","bobPublicKeyHex":"2f0e0e7d03aa236fa0d2712a4ab3dea0c6b4982e93d61dd596367c6a6681c307","ephemeralSharedSecretHex":"d1e21b5aa03ee9721d9db74f5b4f875cf3241b6c52a3205cf164ae513bb7b45c","authSharedSecretHex":"a055ed875b057274196c906248dfd8872f64387462ec956bc713eb830ba5382d"}]};
