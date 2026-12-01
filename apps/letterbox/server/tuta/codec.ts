// Tuta's entity JSON, read and written as its instance pipeline does (TypeMapper.ts, CryptoMapper.ts,
// EncryptionContextPath.ts, CanonicalId.ts in tutao/tutanota).
//   - Keys are attribute ids ("105"), or "105:subject" when a client asks for network debugging. Names never go out.
//   - Every value is a string or null: numbers and dates (ms) as decimal strings, booleans "0"/"1", bytes base64.
//   - Associations are always arrays: [] or [id], list element ids as [listId, elementId], aggregates as objects.
//   - Encrypted values are base64 ciphertext. Version 1 (and unversioned) is AES-CBC under the instance's session key;
//     version 3 is AEAD under keys derived from that session key; version 2 is AEAD under keys derived from the owner
//     group key and the instance's `_kdfNonce`. AEAD binds each value to "app/typeId" and its attribute path.
import { MODELS, MODEL_VERSIONS, type TypeModel } from "./models.ts";
import {
  type Bytes, type AeadKeys, b64, unb64, b64url, utf8, unutf8, random, aesDecrypt, aesEncrypt, aeadDecrypt, aeadEncrypt,
  aeadKeysFromGroupKey, aeadKeysFromSessionKey, cipherVersion, valueAd, lz4Compress, lz4Uncompress, decryptKey,
} from "./crypto.ts";

export type Ref = { app: string; name: string };
export const model = (app: string, name: string): { key: string; m: TypeModel } => {
  for (const [key, m] of Object.entries(MODELS)) if (m.name === name && key.startsWith(app + "/")) return { key, m };
  throw new Error(`Tuta model ${app}/${name} missing from tuta/models.ts`);
};
const byKey = (key: string) => {
  const m = MODELS[key];
  if (!m) throw new Error(`Tuta model ${key} missing from tuta/models.ts`);
  return m;
};
export const versionOf = (app: string) => String(MODEL_VERSIONS[app]);
/** REST path of an entity type: /rest/app/name. */
export const restPath = (app: string, name: string) => `/rest/${app}/${name.toLowerCase()}`;

// ---- encryption context (EncryptionContextPath.ts, CanonicalId.ts) ----
type Path = { path: string; cut: boolean };
const ROOT: Path = { path: "", cut: false };
const step = (parent: Path, id: number, transferred: number | undefined, suffix: string): Path => {
  const inTransfer = transferred != null;
  const base = inTransfer && !parent.cut ? "" : parent.path;
  return { path: `${base}${transferred ?? id}${suffix}`, cut: inTransfer };
};
const canonicalType = (app: string, id: number) => (app === "tutanota" && id === 1290 ? 1298 : id);
/** The key derivation context of a type: "app/typeId" (MailDetailsDraft counts as MailDetailsBlob). */
export const keyContext = (app: string, typeId: number) => `${app}/${canonicalType(app, typeId)}`;
const canonicalPath = (app: string, path: string) => (app === "tutanota" ? path.replace(/^1297\//, "1305/") : path);

/** What decrypting one instance needs. `ownerKey` loads any version of the owner group's key (for `_kdfNonce` values). */
export type DecryptKeys = { sessionKey: Bytes | null; ownerKey?: ((version: number) => Promise<Bytes>) | null };

type Decryptor = { context: string; sessionKey: Bytes | null; kdfNonce: Bytes | null; ownerKey: ((v: number) => Promise<Bytes>) | null; cache: Map<string, AeadKeys> };

async function decryptBytes(d: Decryptor, data: Bytes, app: string, path: string): Promise<Bytes> {
  const { version, groupKeyVersion } = cipherVersion(data);
  if (version === 0 || version === 1) {
    if (!d.sessionKey) throw new Error("missing session key");
    return aesDecrypt(d.sessionKey, data);
  }
  const cacheKey = `${version}/${groupKeyVersion ?? ""}/${d.context}`;
  let keys = d.cache.get(cacheKey);
  if (!keys) {
    if (version === 3) {
      if (!d.sessionKey) throw new Error("missing session key");
      keys = aeadKeysFromSessionKey(d.sessionKey, d.context);
    } else if (version === 2) {
      if (!d.kdfNonce || !d.ownerKey) throw new Error("no kdf nonce or owner key for an instance-key value");
      keys = aeadKeysFromGroupKey(await d.ownerKey(groupKeyVersion!), groupKeyVersion!, d.kdfNonce, d.context);
    } else throw new Error(`unsupported cipher version ${version}`);
    d.cache.set(cacheKey, keys);
  }
  return aeadDecrypt(keys, data, valueAd(keys.version as 2 | 3, canonicalPath(app, path)));
}

/** Default of a value whose decryption failed, as Tuta does (EntityUtils.valueToDefault). */
const defaultOf = (type: string): unknown =>
  type === "Number" ? "0" : type === "Date" ? 0 : type === "Boolean" ? false : type === "Bytes" ? new Uint8Array(0) : "";

function fromString(type: string, s: string): unknown {
  switch (type) {
    case "Date": return Number(s);
    case "Boolean": return s !== "0";
    case "Bytes": return unb64(s);
    default: return s;
  }
}
function fromBytes(type: string, b: Bytes): unknown {
  if (type === "Bytes") return b;
  if (type === "CompressedString") return b.length ? unutf8(lz4Uncompress(b)) : "";
  return fromString(type, unutf8(b));
}

/** Keys may come as "105" or "105:subject". */
function byId(json: Record<string, unknown>): Map<number, unknown> {
  const out = new Map<number, unknown>();
  for (const [k, v] of Object.entries(json)) {
    if (k === "__proto__") continue;
    const id = parseInt(k, 10);
    if (Number.isFinite(id)) out.set(id, v);
  }
  return out;
}

export type Instance = Record<string, any> & { _errors?: Record<string, string> };

async function decodeWith(app: string, m: TypeModel, json: Record<string, unknown>, d: Decryptor | null, path: Path): Promise<Instance> {
  const raw = byId(json);
  const out: Instance = {};
  if (d && m.target != null && !path.cut) d = { ...d, context: keyContext(app, m.target), cache: new Map() };
  for (const [name, [id, type, card, enc, transferred]] of Object.entries(m.values)) {
    const v = raw.get(id);
    if (v == null) { out[name] = null; continue; }
    if (name === "_id") { out[name] = v; continue; }
    const s = String(v);
    if (!enc) { out[name] = fromString(type, s); continue; }
    if (s === "") { out[name] = card === "?" ? null : defaultOf(type); continue; }
    try {
      if (!d) throw new Error("no keys");
      out[name] = fromBytes(type, await decryptBytes(d, unb64(s), app, step(path, id, transferred, "").path));
    } catch (e) {
      out[name] = defaultOf(type);
      (out._errors ??= {})[name] = (e as Error).message;
    }
  }
  for (const [name, [id, type, depApp, refId, card, transferred]] of Object.entries(m.assocs)) {
    const v = raw.get(id);
    const list = Array.isArray(v) ? v : [];
    if (type === "AGGREGATION") {
      const ref = byKey(`${depApp}/${refId}`);
      const assocPath = step(path, id, transferred, "/");
      const items: Instance[] = [];
      for (const item of list as Record<string, unknown>[]) {
        const aggId = String(byId(item).get(ref.values._id![0]) ?? "");
        const sub = await decodeWith(depApp, ref, item, d, { path: `${assocPath.path}${aggId}/`, cut: assocPath.cut });
        if (sub._errors) (out._errors ??= {})[name] = "aggregate decrypted with errors";
        items.push(sub);
      }
      out[name] = card === "*" ? items : (items[0] ?? null);
    } else {
      out[name] = card === "*" ? list : (list[0] ?? null);
    }
  }
  return out;
}

/** Parses one instance of `app/name` from the server's JSON, decrypting what the keys open. */
export async function decode(app: string, name: string, json: Record<string, unknown>, keys: DecryptKeys | null = null): Promise<Instance> {
  const { m, key } = model(app, name);
  const kdfNonceId = m.values._kdfNonce?.[0];
  const nonce = kdfNonceId != null ? byId(json).get(kdfNonceId) : null;
  const d: Decryptor | null = keys
    ? { context: keyContext(app, Number(key.split("/")[1])), sessionKey: keys.sessionKey, kdfNonce: nonce ? unb64(String(nonce)) : null, ownerKey: keys.ownerKey ?? null, cache: new Map() }
    : null;
  return decodeWith(app, m, json, d, ROOT);
}

/** Reads the unencrypted bookkeeping fields every encrypted instance has, before its session key is known. */
export function peek(app: string, name: string, json: Record<string, unknown>) {
  const { m } = model(app, name);
  const raw = byId(json);
  const get = (n: string) => { const def = m.values[n]; const v = def ? raw.get(def[0]) : undefined; return v == null ? null : String(v); };
  return { ownerGroup: get("_ownerGroup"), ownerEncSessionKey: get("_ownerEncSessionKey"), ownerKeyVersion: get("_ownerKeyVersion"), id: m.values._id ? raw.get(m.values._id[0]) : null };
}

// ---- outgoing ----
/** How outgoing encrypted values are sealed: AES-CBC with a session key (version 1), or AEAD (versions 2/3). */
export type EncryptKeys =
  | { kind: "cbc"; sessionKey: Bytes }
  | { kind: "aead-session"; sessionKey: Bytes }
  | { kind: "aead-instance"; groupKey: Bytes; groupKeyVersion: number; kdfNonce: Bytes }
  /** A service input whose encrypted values all sit in "transfer aggregates" (types with a target type): each one is
   *  sealed with its own session key (mode "session": its _ownerEncSessionKey, opened with the group key) or with the
   *  group key and its own _kdfNonce (mode "instance"), as InstancePipeline.mapAndEncryptForDataTransferType does. */
  | { kind: "transfer"; mode: "session" | "instance"; groupKey: Bytes; groupKeyVersion: number };

const outgoingDefault = (type: string): unknown =>
  type === "Number" ? "0" : type === "Boolean" ? false : type === "Date" ? Date.now() : type === "Bytes" ? new Uint8Array(0) : type === "String" || type === "CompressedString" ? "" : null;

function toWireString(type: string, v: unknown): string {
  if (type === "Boolean") return v ? "1" : "0";
  if (type === "Bytes") return b64(v as Bytes);
  if (type === "Date") return String(typeof v === "number" ? v : (v as Date).getTime());
  return String(v);
}

function encodeWith(app: string, m: TypeModel, obj: Record<string, any>, keys: EncryptKeys | null, context: string, path: Path, cache: Map<string, AeadKeys>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (keys && m.target != null && !path.cut) {
    context = keyContext(app, m.target);
    cache = new Map();
    if (keys.kind === "transfer") {
      if (keys.mode === "instance") {
        if (!obj._kdfNonce) throw new Error(`${m.name} needs a _kdfNonce`);
        keys = { kind: "aead-instance", groupKey: keys.groupKey, groupKeyVersion: keys.groupKeyVersion, kdfNonce: obj._kdfNonce };
      } else {
        if (!obj._ownerEncSessionKey) throw new Error(`${m.name} needs an _ownerEncSessionKey`);
        keys = { kind: "aead-session", sessionKey: decryptKey(keys.groupKey, obj._ownerEncSessionKey) };
      }
    }
  }
  for (const [name, [id, type, card, enc, transferred]] of Object.entries(m.values)) {
    let v = obj[name];
    if (name === "_id" && v == null && m.type === "AGGREGATED_TYPE") v = b64url(random(4)); // ModelMapper gives aggregates a random id
    // Missing values get the defaults of Tuta's create() (meta/EntityUtils.ts): "_format" "0", and for a value that
    // must be set, its type's default. An encrypted one only when there are keys to seal it with.
    if (v == null && name === "_format") v = "0";
    else if (v == null && card === "1" && !name.startsWith("_") && (!enc || keys)) v = outgoingDefault(type);
    if (v == null) { out[id] = null; continue; }
    if (name === "_id") { out[id] = v; continue; }
    if (!enc) { out[id] = toWireString(type, v); continue; }
    if (!keys || keys.kind === "transfer") throw new Error(`Encrypting ${name} requires keys!`);
    const bytes = type === "Bytes" ? (v as Bytes) : type === "CompressedString" ? lz4Compress(utf8(String(v))) : utf8(toWireString(type, v));
    if (keys.kind === "cbc") { out[id] = b64(aesEncrypt(keys.sessionKey, bytes)); continue; }
    let k = cache.get(context);
    if (!k) {
      k = keys.kind === "aead-session" ? aeadKeysFromSessionKey(keys.sessionKey, context) : aeadKeysFromGroupKey(keys.groupKey, keys.groupKeyVersion, keys.kdfNonce, context);
      cache.set(context, k);
    }
    out[id] = b64(aeadEncrypt(k, bytes, valueAd(k.version as 2 | 3, canonicalPath(app, step(path, id, transferred, "").path))));
  }
  for (const [name, [id, type, depApp, refId, , transferred]] of Object.entries(m.assocs)) {
    const v = obj[name];
    const list: any[] = v == null ? [] : Array.isArray(v) && (type === "AGGREGATION" || !isIdTuple(v)) ? v : [v];
    if (type !== "AGGREGATION") { out[id] = list; continue; }
    const ref = byKey(`${depApp}/${refId}`);
    const assocPath = step(path, id, transferred, "/");
    out[id] = list.map((item) => {
      const withId = item._id == null ? { ...item, _id: b64url(random(4)) } : item;
      return encodeWith(depApp, ref, withId, keys, context, { path: `${assocPath.path}${withId._id}/`, cut: assocPath.cut }, cache);
    });
  }
  return out;
}
const isIdTuple = (v: unknown) => Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "string");

/** Builds the JSON for an outgoing instance of `app/name`; every attribute of the model is present. */
export function encode(app: string, name: string, obj: Record<string, any>, keys: EncryptKeys | null = null): Record<string, unknown> {
  const { m, key } = model(app, name);
  return encodeWith(app, m, obj, keys, keyContext(app, Number(key.split("/")[1])), ROOT, new Map());
}
