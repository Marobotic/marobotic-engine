// The OpenPGP side of Proton: unlocking keys, reading bodies and attachments, and sealing outgoing ones.
// Follows go-proton-api (keyring.go, unlock.go, message_send_types.go) and the web client's
// packages/shared/lib/keys/addressKeys.ts and mail-composer/src/helpers/send/sendEncrypt.ts.
import { randomBytes } from "node:crypto";
import * as openpgp from "openpgp";
import type { PrivateKey, PublicKey, SessionKey } from "openpgp";

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

/** A key as /core/v4/users and /core/v4/addresses list it. Token+Signature: a newer address key, locked with a
 *  random token that is encrypted to (and signed by) the user key. Without them it is locked with the key password. */
export type ApiKey = { ID: string; PrivateKey: string; Token?: string | null; Signature?: string | null; Primary?: number; Active?: number; Flags?: number };

const active = (k: ApiKey) => k.Active === undefined || k.Active === 1;
// The primary key first: it is the one to encrypt to and sign with.
const primaryFirst = (keys: ApiKey[]) => [...keys].sort((a, b) => (b.Primary ?? 0) - (a.Primary ?? 0));

/** Unlocks every active user key with the key password. Throws when none unlocks (a wrong mailbox password). */
export async function unlockUserKeys(keys: ApiKey[], keyPass: string): Promise<PrivateKey[]> {
  const out: PrivateKey[] = [];
  for (const k of primaryFirst(keys.filter(active))) {
    try { out.push(await openpgp.decryptKey({ privateKey: await openpgp.readPrivateKey({ armoredKey: k.PrivateKey }), passphrase: keyPass })); } catch { /* a key from an old password stays locked */ }
  }
  if (!out.length) throw fail(400, "That password didn't unlock this Proton account's keys");
  return out;
}

/** An address key's passphrase: the decrypted Token, signed by a user key, or else the key password itself. */
export async function addressKeyPassphrase(k: ApiKey, keyPass: string, userKeys: PrivateKey[]): Promise<string> {
  if (!k.Token || !k.Signature) return keyPass;
  const { data } = await openpgp.decrypt({
    message: await openpgp.readMessage({ armoredMessage: k.Token }),
    signature: await openpgp.readSignature({ armoredSignature: k.Signature }),
    decryptionKeys: userKeys,
    verificationKeys: userKeys.map((u) => u.toPublic()),
    expectSigned: true,   // throws unless the token's signature checks out, as the web client insists
  });
  return String(data);
}

export async function unlockAddressKeys(keys: ApiKey[], keyPass: string, userKeys: PrivateKey[]): Promise<PrivateKey[]> {
  const out: PrivateKey[] = [];
  for (const k of primaryFirst(keys.filter(active))) {
    try {
      const passphrase = await addressKeyPassphrase(k, keyPass, userKeys);
      out.push(await openpgp.decryptKey({ privateKey: await openpgp.readPrivateKey({ armoredKey: k.PrivateKey }), passphrase }));
    } catch { /* go-proton-api skips a key that won't unlock, too */ }
  }
  return out;
}

/** An armored message (a body) as bytes. */
export async function decryptArmored(armored: string, keys: PrivateKey[]): Promise<Buffer> {
  const { data } = await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: armored }), decryptionKeys: keys, format: "binary" });
  return Buffer.from(data as Uint8Array);
}

/** An attachment: its base64 key packets (from the message) in front of the data packet (the download). */
export async function decryptAttachment(keyPackets: string, data: Uint8Array, keys: PrivateKey[]): Promise<Buffer> {
  const binaryMessage = Buffer.concat([Buffer.from(keyPackets, "base64"), Buffer.from(data)]);
  const { data: out } = await openpgp.decrypt({ message: await openpgp.readMessage({ binaryMessage }), decryptionKeys: keys, format: "binary" });
  return Buffer.from(out as Uint8Array);
}

/** The session key inside base64 key packets. */
export async function sessionKeyOf(keyPackets: string, keys: PrivateKey[]): Promise<SessionKey> {
  const [sk] = await openpgp.decryptSessionKeys({ message: await openpgp.readMessage({ binaryMessage: Buffer.from(keyPackets, "base64") }), decryptionKeys: keys });
  if (!sk) throw fail(502, "Letterbox couldn't open an attachment's key");
  return { data: sk.data, algorithm: sk.algorithm as SessionKey["algorithm"] };
}

// A fresh AES-256 session key, made here so openpgp.js can't pick AEAD (Proton's clients use SEIPDv1 with these keys).
export const newSessionKey = (): SessionKey => ({ data: new Uint8Array(randomBytes(32)), algorithm: "aes256" });

/** The session key encrypted to one public key, as base64 key packets. */
export async function encryptSessionKey(sk: SessionKey, key: PublicKey): Promise<string> {
  const packets = await openpgp.encryptSessionKey({ data: sk.data, algorithm: sk.algorithm, encryptionKeys: key, format: "binary" });
  return Buffer.from(packets as Uint8Array).toString("base64");
}

/** Only the symmetrically encrypted data packet: encrypting with the session key alone leaves out key packets. */
export async function encryptData(sk: SessionKey, message: openpgp.Message<Uint8Array | string>, signingKey?: PrivateKey): Promise<Buffer> {
  const out = await openpgp.encrypt({ message, sessionKey: sk, format: "binary", ...(signingKey ? { signingKeys: signingKey } : {}) });
  return Buffer.from(out as Uint8Array);
}

/** An outgoing attachment, as /mail/v4/attachments takes it: key packets to the address key, the data packet, and a
 *  detached signature (go-proton-api UploadAttachment). */
export async function encryptAttachment(bytes: Buffer, name: string, key: PrivateKey) {
  const sk = newSessionKey();
  const binary = new Uint8Array(bytes);
  const [keyPackets, data, signature] = await Promise.all([
    encryptSessionKey(sk, key.toPublic()),
    encryptData(sk, await openpgp.createMessage({ binary, filename: name, format: "binary" })),
    openpgp.sign({ message: await openpgp.createMessage({ binary }), signingKeys: key, detached: true, format: "binary" }),
  ]);
  return { keyPackets, data, signature: Buffer.from(signature as Uint8Array) };
}

/** A draft's body: armored, to and signed by the address key. */
export async function encryptDraftBody(html: string, key: PrivateKey): Promise<string> {
  return String(await openpgp.encrypt({ message: await openpgp.createMessage({ text: html }), encryptionKeys: key.toPublic(), signingKeys: key }));
}

/** A send package's body: one data packet every recipient shares, signed, and the session key that opens it. */
export async function encryptPackageBody(html: string, key: PrivateKey): Promise<{ sk: SessionKey; data: Buffer }> {
  const sk = newSessionKey();
  return { sk, data: await encryptData(sk, await openpgp.createMessage({ text: html }), key) };
}

export const readPublicKey = (armoredKey: string) => openpgp.readKey({ armoredKey });
