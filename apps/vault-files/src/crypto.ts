// How a file is sealed. Each file has its own random key; that key, its name and its size sit in a small record sealed
// with the account's file key (`box`). The contents are cut into 1 MB chunks, each AES-256-GCM through WebCrypto (the
// processor's own instructions: a phone does hundreds of MB a second). Any chunk opens on its own; one that was moved,
// changed or cut off at the end doesn't.
//
// A chunk's nonce is its number, which is safe only because a key is never used for two contents: a file is sealed once,
// kept sealed until it is uploaded, and an edit is a new file with a new key.
import { deriveKeys, fromBase64, newRecoveryCode, newVaultKey, open, openText, randomKey, recoveryKeyFrom, seal, toBase64, unwrapVaultKey } from "@marobotic/crypto";

export const CHUNK = 1024 * 1024;
export const TAG = 16;
export const chunksOf = (size: number) => Math.max(1, Math.ceil(size / CHUNK));
export const sealedSize = (size: number) => size + chunksOf(size) * TAG;

/** `in`: the folder it is in (none: the top). `dir`: it is a folder, an empty file that others point at. */
export type Meta = { name: string; in?: string; dir?: boolean; type: string; size: number; added: number; key: string; w?: number; h?: number; secs?: number };

const utf8 = (t: string) => new TextEncoder().encode(t);
const importKey = (raw: Uint8Array) => crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, "AES-GCM", false, ["encrypt", "decrypt"]);
export const fileKey = (meta: Meta) => importKey(fromBase64(meta.key));
export const newFileKey = () => toBase64(randomKey());
export const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

function how(id: string, i: number, last: boolean) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, i);
  iv[0] = last ? 1 : 0;
  return { name: "AES-GCM", iv, additionalData: utf8(`vault-files:${id}`) };
}
export const sealChunk = async (key: CryptoKey, id: string, i: number, last: boolean, data: BufferSource) => new Uint8Array(await crypto.subtle.encrypt(how(id, i, last), key, data));
export async function openChunk(key: CryptoKey, id: string, i: number, last: boolean, data: BufferSource): Promise<Uint8Array<ArrayBuffer>> {
  try { return new Uint8Array(await crypto.subtle.decrypt(how(id, i, last), key, data)); }
  catch { throw new Error("This file is damaged and can't be opened."); }
}
// The small picture shares the file's key; no chunk can have its number.
const THUMB = 0xffffffff;
export const sealThumb = (key: CryptoKey, id: string, data: BufferSource) => sealChunk(key, id, THUMB, true, data);
export const openThumb = (key: CryptoKey, id: string, data: BufferSource) => openChunk(key, id, THUMB, true, data);

export const sealMeta = (box: Uint8Array, id: string, m: Meta) => seal(box, JSON.stringify(m), `vault-files:${id}`);
export const openMeta = (box: Uint8Array, id: string, sealed: string) => JSON.parse(openText(box, sealed, `vault-files:${id}`)) as Meta;

/** The account's file key as the server keeps it: sealed by the password, by the recovery code, and the code by the key.
 *  `pin`: the account's PIN, sealed by the file key like the code, so marobotic.dev can't read it. */
export type KeyRecord = { v: 1; byPassword: string; byRecovery: string; recovery: string; pin?: string };
export const wrapKeyOf = (email: string, password: string) => deriveKeys(email, password).wrapKey;
export function newKeyRecord(wrapKey: Uint8Array) {
  const r = newRecoveryCode(), k = newVaultKey(wrapKey, r.key);
  return { box: k.vaultKey, code: r.code, record: { v: 1, byPassword: k.byPassword, byRecovery: k.byRecovery, recovery: seal(k.vaultKey, r.code, "recovery") } satisfies KeyRecord };
}
export const openByPassword = (r: KeyRecord, wrapKey: Uint8Array) => unwrapVaultKey(wrapKey, r.byPassword);
export const openByRecovery = (r: KeyRecord, code: string) => unwrapVaultKey(recoveryKeyFrom(code), r.byRecovery);
export const rewrap = (r: KeyRecord, box: Uint8Array, wrapKey: Uint8Array): KeyRecord => ({ ...r, byPassword: seal(wrapKey, box, "vault-key") });
export const recoveryOf = (r: KeyRecord, box: Uint8Array) => openText(box, r.recovery, "recovery");
export const withPin = (r: KeyRecord, box: Uint8Array, pin: string): KeyRecord => ({ ...r, pin: seal(box, pin, "account-pin") });
export const pinOf = (r: KeyRecord, box: Uint8Array) => (r.pin ? openText(box, r.pin, "account-pin") : null);

// The PIN. Six digits are guessed in a second by whoever holds what they protect, so they are only half of the lock: the
// other half (`share`) is kept where wrong tries are counted (the phone's Keystore or Keychain, marobotic.dev for a
// browser) and is thrown away after ten. Each device has a lock of its own made this way; that they all take the same PIN is
// KeyRecord's `pin`, which only an open device can read.
export function pinParts(device: string, pin: string) {
  const k = deriveKeys(`vault-files-pin:${device}`, pin);   // Argon2id
  return { verifier: toBase64(k.authKey), half: k.wrapKey };
}
async function pinKey(half: Uint8Array, share: string) {
  const s = fromBase64(share), both = new Uint8Array(half.length + s.length);
  both.set(half); both.set(s, half.length);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", both));
}
export const newShare = () => toBase64(randomKey());
export const sealBox = async (half: Uint8Array, share: string, box: Uint8Array) => seal(await pinKey(half, share), box, "pin");
export const openBox = async (half: Uint8Array, share: string, sealed: string) => open(await pinKey(half, share), sealed, "pin");
