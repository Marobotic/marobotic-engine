// Tuta's crypto, byte for byte as its client does it (src/platform-kit/crypto in tutao/tutanota). Every function
// here is checked against Tuta's own compatibility vectors in test/tuta.test.ts.
//   - AES-CBC with HMAC-SHA256 ("AesCbcThenHmac", version byte 1); legacy unauthenticated AES-128 for old keys.
//   - AEAD: AES-CTR then keyed BLAKE3 over the ciphertext and a path-bound associated data (versions 2 and 3).
//   - Passphrase keys: Argon2id (t=4, 32 MiB, p=1) or Tuta's legacy bcrypt.
//   - RSA-2048 OAEP-SHA256 and TutaCrypt (x25519 + ML-KEM-1024 with Tuta's Kyber binding step) for bucket keys.
// Node 22 has everything here (createCipheriv, hkdf via HMAC, RSA-OAEP with oaepHash); BLAKE3, x25519 and ML-KEM
// come from @noble.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, privateDecrypt, publicEncrypt, randomBytes, timingSafeEqual, constants } from "node:crypto";
import { blake3 } from "@noble/hashes/blake3.js";
import { sha3_256, shake256 } from "@noble/hashes/sha3.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { argon2id } from "hash-wasm";
import { bcryptRaw } from "./bcrypt.ts";

export type Bytes = Uint8Array;
const fail = (msg: string) => Object.assign(new Error(`Tuta crypto: ${msg}`), { status: 502 });

// ---------- encodings ----------
export const b64 = (b: Bytes) => Buffer.from(b).toString("base64");
export const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
export const b64url = (b: Bytes) => Buffer.from(b).toString("base64url");
export const unb64url = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
export const utf8 = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
export const unutf8 = (b: Bytes) => Buffer.from(b).toString("utf8");
export const concat = (...parts: Bytes[]) => new Uint8Array(Buffer.concat(parts));
const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const EXT = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
/** Tuta's sortable base64 ("base64ext"), used for generated ids. */
export const toB64Ext = (b: Bytes) => b64(b).replace(/=/g, "").replace(/./g, (c) => EXT[STD.indexOf(c)]!);
export const fromB64Ext = (s: string) => unb64(s.replace(/./g, (c) => STD[EXT.indexOf(c)]!));

/** Tuta's length-prefixed byte arrays: 2-byte big-endian length before each part. */
export function encodeByteArrays(parts: Bytes[]): Bytes {
  const out: Buffer[] = [];
  for (const p of parts) {
    if (p.length > 65535) throw new Error("byte array is to long for encoding");
    const len = Buffer.alloc(2); len.writeUInt16BE(p.length);
    out.push(len, Buffer.from(p));
  }
  return new Uint8Array(Buffer.concat(out));
}
export function decodeByteArrays(data: Bytes, expected: number): Bytes[] {
  const parts: Bytes[] = [];
  for (let i = 0; i < data.length;) {
    const len = (data[i]! << 8) | data[i + 1]!;
    i += 2;
    const part = data.slice(i, i + len);
    if (part.length !== len) throw new Error(`cannot read encoded byte array at pos:${i + len} expected bytes:${len} read bytes:${part.length}`);
    parts.push(part);
    i += len;
  }
  if (parts.length !== expected) throw new Error(`invalid amount of key parameters. Expected: ${expected} actual:${parts.length}`);
  return parts;
}

export const sha256 = (b: Bytes) => new Uint8Array(createHash("sha256").update(b).digest());
const sha512 = (b: Bytes) => new Uint8Array(createHash("sha512").update(b).digest());
export const hmacSha256 = (key: Bytes, data: Bytes) => new Uint8Array(createHmac("sha256", key).update(data).digest());
const same = (a: Bytes, b: Bytes) => a.length === b.length && timingSafeEqual(a, b);

/** HKDF-SHA256 as Tuta's sjcl version (a null salt is 32 zero bytes). */
export function hkdf(salt: Bytes | null, ikm: Bytes, info: Bytes, length: number): Bytes {
  const prk = hmacSha256(salt ?? new Uint8Array(32), ikm);
  const out: Buffer[] = [];
  let prev: Bytes = new Uint8Array(0);
  for (let i = 1; out.length * 32 < length; i++) {
    prev = new Uint8Array(createHmac("sha256", prk).update(prev).update(info).update(Uint8Array.of(i)).digest());
    out.push(Buffer.from(prev));
  }
  return new Uint8Array(Buffer.concat(out).subarray(0, length));
}

// ---------- AES-CBC (+HMAC) ----------
const FIXED_IV = new Uint8Array(16).fill(0x88);
let randomSource = (n: number): Bytes => new Uint8Array(randomBytes(n));
/** Tests pin the randomness to reproduce Tuta's vectors. */
export function setRandomForTests(f: ((n: number) => Bytes) | null) { randomSource = f ?? ((n) => new Uint8Array(randomBytes(n))); }
export const random = (n: number) => randomSource(n);

function cbcSubKeys(key: Bytes): { enc: Bytes; mac: Bytes } {
  if (key.length === 16) { const h = sha256(key); return { enc: h.subarray(0, 16), mac: h.subarray(16) }; }
  if (key.length === 32) { const h = sha512(key); return { enc: h.subarray(0, 32), mac: h.subarray(32) }; }
  throw fail(`bad key length ${key.length}`);
}
function cbc(encrypt: boolean, key: Bytes, iv: Bytes, data: Bytes, padding: boolean): Bytes {
  const algo = key.length === 16 ? "aes-128-cbc" : "aes-256-cbc";
  const c = encrypt ? createCipheriv(algo, key, iv) : createDecipheriv(algo, key, iv);
  c.setAutoPadding(padding);
  try { return new Uint8Array(Buffer.concat([c.update(data), c.final()])); } catch { throw fail("aes decryption failed"); }
}

/** AesCbcThenHmac: [1][iv][ciphertext][hmac]. `padding` is off only for keys. */
export function aesEncrypt(key: Bytes, plain: Bytes, padding = true): Bytes {
  const { enc, mac } = cbcSubKeys(key);
  const iv = random(16);
  const body = concat(iv, cbc(true, enc, iv, plain, padding));
  return concat(Uint8Array.of(1), body, hmacSha256(mac, body));
}

/** Any of Tuta's CBC ciphertexts. Unauthenticated ones are only accepted under a 128-bit key, as Tuta does. */
export function aesDecrypt(key: Bytes, data: Bytes, padding = true, fixedIv = false): Bytes {
  if (data.length % 2 === 1) {
    if (data[0] !== 1) throw fail(`cipher version ${data[0]} is not AES-CBC`);
    const body = data.subarray(1, data.length - 32), tag = data.subarray(data.length - 32);
    const { enc, mac } = cbcSubKeys(key);
    if (!same(hmacSha256(mac, body), tag)) throw fail("invalid mac");
    return fixedIv ? cbc(false, enc, FIXED_IV, body, padding) : cbc(false, enc, body.subarray(0, 16), body.subarray(16), padding);
  }
  if (key.length !== 16) throw fail("unauthenticated ciphertext under a 256-bit key");
  return fixedIv ? cbc(false, key, FIXED_IV, data, padding) : cbc(false, key, data.subarray(0, 16), data.subarray(16), padding);
}

/** A key encrypted with another key (group keys, session keys). 128-bit keys use the fixed IV and no MAC. */
export function decryptKey(key: Bytes, encrypted: Bytes): Bytes {
  const out = key.length === 16 ? aesDecrypt(key, encrypted, false, true) : aesDecrypt(key, encrypted, false);
  if (out.length !== 16 && out.length !== 32) throw fail(`decrypted key has ${out.length} bytes`);
  return out;
}
export function encryptKey(key: Bytes, toEncrypt: Bytes): Bytes {
  if (key.length === 16) return cbc(true, key, FIXED_IV, toEncrypt, false);
  return aesEncrypt(key, toEncrypt, false);
}

// ---------- AEAD (AES-CTR then BLAKE3) ----------
const US = "\x1f";
const DOMAIN = {
  instanceKey: `GK and nonce instanceKey${US}`,
  fromSessionKey: `SK instanceSessionKey${US}`,
  fromInstanceKey: `IK instanceInstanceKey${US}`,
  adInstance: `attributeEncIK${US}`,
  adSession: `attributeEncSK${US}`,
};
export const blake3Kdf = (ikm: Bytes, context: string, len: number) => blake3(ikm, { dkLen: len, context: utf8(context) });
export const blake3Mac = (key: Bytes, data: Bytes) => blake3(data, { dkLen: 32, key });
export type AeadKeys = { version: 2 | 3; enc: Bytes; mac: Bytes; groupKeyVersion?: number };
const split64 = (b: Bytes) => ({ enc: b.subarray(0, 32), mac: b.subarray(32, 64) });

/** Instance key: BLAKE3-KDF of the group key and the instance's 32-byte `_kdfNonce`. */
export const deriveInstanceKey = (groupKey: Bytes, kdfNonce: Bytes) => blake3Kdf(concat(groupKey, kdfNonce), DOMAIN.instanceKey, 32);
/** `context` is "app/typeId" (see keyContext in codec.ts). */
export function aeadKeysFromSessionKey(sessionKey: Bytes, context: string): AeadKeys {
  return { version: 3, ...split64(blake3Kdf(sessionKey, DOMAIN.fromSessionKey + context, 64)) };
}
export function aeadKeysFromGroupKey(groupKey: Bytes, groupKeyVersion: number, kdfNonce: Bytes, context: string): AeadKeys {
  return { version: 2, groupKeyVersion, ...split64(blake3Kdf(deriveInstanceKey(groupKey, kdfNonce), DOMAIN.fromInstanceKey + context, 64)) };
}
/** The associated data binding a value to its place: domain + attribute path ("105", "1305/agg/1276", ...). */
export const valueAd = (version: 2 | 3, path: string) => utf8((version === 2 ? DOMAIN.adInstance : DOMAIN.adSession) + path);

const ctr = (key: Bytes, iv: Bytes, data: Bytes) => {
  const c = createCipheriv("aes-256-ctr", key, iv);
  return new Uint8Array(Buffer.concat([c.update(data), c.final()]));
};
const int32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return new Uint8Array(b); };

/** Parses the version and, for version 2, the group key version a value was encrypted under. */
export function cipherVersion(data: Bytes): { version: number; groupKeyVersion?: number } {
  if (data.length % 2 === 0) return { version: 0 };
  const version = data[0]!;
  if (version === 2) {
    if (data[1] !== 0) throw fail("only one byte is supported for group key versions");
    return { version, groupKeyVersion: data[2]! };
  }
  return { version };
}

export function aeadEncrypt(keys: AeadKeys, plain: Bytes, ad: Bytes): Bytes {
  const padLen = 4 - (plain.length % 4);
  const padded = new Uint8Array(plain.length + padLen);
  padded.set(plain);
  padded[plain.length] = 0x80;
  const iv = random(16);
  const body = concat(iv, ctr(keys.enc, iv, padded));
  const tag = blake3Mac(keys.mac, concat(int32(body.length), body, ad));
  const prefix = keys.version === 2 ? Uint8Array.of(2, 0, keys.groupKeyVersion ?? 0) : Uint8Array.of(3);
  return concat(prefix, body, tag);
}

export function aeadDecrypt(keys: AeadKeys, data: Bytes, ad: Bytes): Bytes {
  const head = keys.version === 2 ? 3 : 1;
  if (data[0] !== keys.version) throw fail("AEAD sub-keys have the wrong cipher version for decryption");
  if (data.length < head + 16 + 32) throw fail("AEAD ciphertext too short");
  const body = data.subarray(head, data.length - 32), tag = data.subarray(data.length - 32);
  if (!same(blake3Mac(keys.mac, concat(int32(body.length), body, ad)), tag)) throw fail("invalid mac");
  const padded = ctr(keys.enc, body.subarray(0, 16), body.subarray(16));
  let i = padded.length - 1;
  for (let zeros = 0; ; i--, zeros++) {
    if (i < 0 || zeros >= 4) throw fail("invalid padding");
    if (padded[i] === 0x80) break;
    if (padded[i] !== 0) throw fail("invalid padding");
  }
  return padded.subarray(0, i);
}

// ---------- passphrase keys ----------
/** KdfType "1": Argon2id → 256-bit key. "0": Tuta's bcrypt over SHA-256(passphrase) → 128-bit key. */
export async function passphraseKey(kdfVersion: string, passphrase: string, salt: Bytes): Promise<Bytes> {
  if (kdfVersion === "1") {
    return argon2id({ password: utf8(passphrase), salt, iterations: 4, memorySize: 32 * 1024, parallelism: 1, hashLength: 32, outputType: "binary" });
  }
  if (kdfVersion === "0") return bcryptRaw(sha256(utf8(passphrase)), salt, 8).slice(0, 16);
  throw fail(`unknown KDF version ${kdfVersion}`);
}
/** The bcrypt variant Tuta uses for 256-bit keys (only seen in its tests now). */
export const bcrypt256 = (passphrase: string, salt: Bytes) => sha256(bcryptRaw(sha256(utf8(passphrase)), salt, 8));
/** What the server checks at login: SHA-256 of the passphrase key, base64url. */
export const authVerifier = (passphraseKey: Bytes) => b64url(sha256(passphraseKey));

// ---------- RSA ----------
/** Tuta's RSA key bytes: hex of [4-hex-digit length in hex chars][value hex]... (1 value public, 7 private). */
function rsaParams(bytes: Bytes): bigint[] {
  const hex = Buffer.from(bytes).toString("hex");
  const out: bigint[] = [];
  for (let pos = 0; pos < hex.length;) {
    const len = parseInt(hex.slice(pos, pos + 4), 16);
    pos += 4;
    out.push(BigInt("0x" + (hex.slice(pos, pos + len) || "0")));
    pos += len;
  }
  if (out.length !== 1 && out.length !== 7) throw fail("invalid RSA key params");
  return out;
}
const bigToB64url = (n: bigint) => { let h = n.toString(16); if (h.length % 2) h = "0" + h; return Buffer.from(h, "hex").toString("base64url"); };
function rsaJwk(bytes: Bytes) {
  const [n, d, p, q, dp, dq, qi] = rsaParams(bytes);
  const jwk: Record<string, string> = { kty: "RSA", n: bigToB64url(n!), e: "AQAB" };
  if (d !== undefined) Object.assign(jwk, { d: bigToB64url(d), p: bigToB64url(p!), q: bigToB64url(q!), dp: bigToB64url(dp!), dq: bigToB64url(dq!), qi: bigToB64url(qi!) });
  return jwk;
}
/** OAEP with SHA-256 and MGF1-SHA256, empty label: what Tuta's own padding produces. */
export function rsaDecrypt(privateKeyBytes: Bytes, data: Bytes): Bytes {
  const key = createPrivateKey({ key: rsaJwk(privateKeyBytes), format: "jwk" });
  try { return new Uint8Array(privateDecrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, data)); } catch { throw fail("failed RSA decryption"); }
}
export function rsaEncrypt(publicKeyBytes: Bytes, data: Bytes): Bytes {
  const key = createPublicKey({ key: rsaJwk(publicKeyBytes), format: "jwk" });
  return new Uint8Array(publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, data));
}

// ---------- TutaCrypt (x25519 + ML-KEM-1024) ----------
const POLYVEC = 4 * 384, SYM = 32;
/** Tuta stores Kyber keys as length-prefixed parts in its own order; ML-KEM wants the FIPS 203 layout. */
export function kyberPrivateKeyFromTuta(bytes: Bytes): Bytes {
  const [s, hpk, nonce, t, rho] = decodeByteArrays(bytes, 5);
  return concat(s!, t!, rho!, hpk!, nonce!);
}
export function kyberPublicKeyFromTuta(bytes: Bytes): Bytes {
  const [t, rho] = decodeByteArrays(bytes, 2);
  return concat(t!, rho!);
}
export const kyberPublicKeyToTuta = (raw: Bytes) => encodeByteArrays([raw.subarray(0, POLYVEC), raw.subarray(POLYVEC, POLYVEC + SYM)]);
/** Tuta keeps Kyber round 3's extra step: SHAKE256(ss || SHA3-256(ciphertext)). */
const bindToCiphertext = (ss: Bytes, ct: Bytes) => shake256(concat(ss, sha3_256(ct)), { dkLen: 32 });
export const kyberDecapsulate = (privateRaw: Bytes, ct: Bytes) => bindToCiphertext(ml_kem1024.decapsulate(ct, privateRaw), ct);
export function kyberEncapsulate(publicRaw: Bytes): { cipherText: Bytes; sharedSecret: Bytes } {
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(publicRaw);
  return { cipherText, sharedSecret: bindToCiphertext(sharedSecret, cipherText) };
}
function shared(priv: Bytes, pub: Bytes): Bytes {
  const s = x25519.getSharedSecret(priv, pub);
  if (s.every((b) => b === 0)) throw fail("can't get shared secret: bad key inputs");
  return s;
}
function pqKek(senderPub: Bytes, ephPub: Bytes, recipientX25519Pub: Bytes, recipientKyberPubRaw: Bytes, kyberCt: Bytes, kyberSs: Bytes, ephSs: Bytes, authSs: Bytes): Bytes {
  const context = concat(senderPub, ephPub, recipientX25519Pub, kyberPublicKeyToTuta(recipientKyberPubRaw), kyberCt, Uint8Array.of(2));
  return hkdf(context, concat(ephSs, authSs, kyberSs), utf8("kek"), 32);
}
export type PqKeyPair = { x25519Private: Bytes; x25519Public: Bytes; kyberPrivateRaw: Bytes; kyberPublicRaw: Bytes };
/** Opens a TutaCrypt message: [senderIdentityPub][ephemeralPub][kyberCiphertext][kekEncBucketKey]. */
export function pqDecapsulate(message: Bytes, keys: PqKeyPair): { key: Bytes; senderIdentityPubKey: Bytes } {
  const [senderPub, ephPub, kyberCt, kekEnc] = decodeByteArrays(message, 4);
  const kyberSs = kyberDecapsulate(keys.kyberPrivateRaw, kyberCt!);
  const kek = pqKek(senderPub!, ephPub!, keys.x25519Public, keys.kyberPublicRaw, kyberCt!, kyberSs, shared(keys.x25519Private, ephPub!), shared(keys.x25519Private, senderPub!));
  return { key: aesDecrypt(kek, kekEnc!), senderIdentityPubKey: senderPub! };
}
export function pqEncapsulate(sender: { private: Bytes; public: Bytes }, recipientX25519Pub: Bytes, recipientKyberPubRaw: Bytes, bucketKey: Bytes): Bytes {
  const ephPriv = random(32);
  ephPriv[31] = (ephPriv[31]! & 0x7f) | 0x40;
  ephPriv[0] = ephPriv[0]! & 0xf8;
  const ephPub = x25519.getPublicKey(ephPriv);
  const { cipherText, sharedSecret } = kyberEncapsulate(recipientKyberPubRaw);
  const kek = pqKek(sender.public, ephPub, recipientX25519Pub, recipientKyberPubRaw, cipherText, sharedSecret, shared(ephPriv, recipientX25519Pub), shared(sender.private, recipientX25519Pub));
  return encodeByteArrays([sender.public, ephPub, cipherText, aesEncrypt(kek, bucketKey)]);
}

// ---------- LZ4 (Tuta's CompressedString) ----------
/** Raw LZ4 block decompression, as Tuta's Compression.ts. */
export function lz4Uncompress(input: Bytes): Bytes {
  let out = new Uint8Array(Math.max(16, input.length * 6));
  let j = 0;
  const grow = (need: number) => { if (out.length < need) { const n = new Uint8Array(Math.max(out.length * 2, need)); n.set(out); out = n; } };
  for (let i = 0; i < input.length;) {
    const token = input[i++]!;
    let lit = token >> 4;
    if (lit > 0) {
      for (let l = lit + 240; l === 255;) { l = input[i++]!; lit += l; }
      grow(j + lit);
      out.set(input.subarray(i, i + lit), j);
      i += lit; j += lit;
      if (i >= input.length) break;
    }
    const offset = input[i++]! | (input[i++]! << 8);
    if (offset === 0 || offset > j) throw fail("invalid LZ4 offset");
    let match = token & 0xf;
    for (let l = match + 240; l === 255;) { l = input[i++]!; match += l; }
    const end = j + match + 4;
    grow(end);
    for (let pos = j - offset; j < end;) out[j++] = out[pos++]!;
  }
  return out.slice(0, j);
}
/** A valid LZ4 block of literals only. Tuta decompresses it like any other; size is not a concern for a mail body. */
export function lz4Compress(input: Bytes): Bytes {
  if (input.length === 0) return new Uint8Array(0);
  const head: number[] = [];
  if (input.length >= 15) {
    head.push(0xf0);
    let n = input.length - 15;
    for (; n >= 255; n -= 255) head.push(255);
    head.push(n);
  } else head.push(input.length << 4);
  return concat(Uint8Array.from(head), input);
}
