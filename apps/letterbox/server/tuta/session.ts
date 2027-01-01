// One signed-in Tuta session: HTTP to Tuta's REST API, the user, and every group key and key pair it unlocks.
// All mailboxes opened from one secret share one TutaSession (a module-level Map keyed by user id), so the user is
// loaded and its keys unlocked once, and a reload after a key rotation happens once however many mailboxes ask.
import { decode, encode, peek, restPath, versionOf, type DecryptKeys, type Instance, type EncryptKeys } from "./codec.ts";
import { type Bytes, b64, unb64, b64url, unb64url, fromB64Ext, toB64Ext, sha256, utf8, decryptKey, aesDecrypt, aesEncrypt, rsaDecrypt, pqDecapsulate, kyberPrivateKeyFromTuta, kyberPublicKeyFromTuta, type PqKeyPair } from "./crypto.ts";

export const API = "https://app.tuta.com";
/** The web client's version (package.json of tutao/tutanota) and platform (ClientPlatform.WEB = 7). */
export const CLIENT_VERSION = "373.261126.0";
export const CLIENT_PLATFORM = "7";
export const GENERATED_MIN_ID = "------------";
export const CUSTOM_MAX_ID = "_".repeat(340);
const RANGE_LIMIT = 1000, MULTIPLE_LIMIT = 100;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
let fetchImpl: Fetch = (url, init) => fetch(url, init);
/** Tests drive everything through a fake fetch. */
export function setFetchForTests(f: Fetch | null) { pausedUntil = failedAt = 0; pause = PAUSE; fetchImpl = f ?? ((url, init) => fetch(url, init)); }

/** A Tuta error: `status` is what Letterbox answers with, `tuta` is Tuta's own code (rest-client/error.ts). */
export function tutaError(code: number, what: string): Error & { status: number; tuta: number } {
  const why: Record<number, [number, string]> = {
    0: [502, "Tuta could not be reached"],
    // 502, not 401: Letterbox's UI takes a 401 as its own session ending (as zoho.ts does)
    401: [502, "Tuta signed this account out. Remove it and add it again."],
    440: [502, "Tuta signed this account out. Remove it and add it again."],
    403: [403, "Tuta refused access"],
    404: [404, "Tuta has no such item"],
    423: [503, "Tuta is busy with this item; try again"],
    429: [429, "Tuta is rate-limiting this account; wait a moment"],
    472: [429, "Tuta blocked this sign-in for a while after too many attempts"],
    470: [403, "This Tuta account is deactivated"],
    474: [502, "Tuta rejected Letterbox's client version. Update CLIENT_VERSION in server/tuta/session.ts"],
  };
  const [status, msg] = why[code] ?? [502, `Tuta said ${code}`];
  return Object.assign(new Error(`${msg} (${what})`), { status, tuta: code });
}

export type Call = {
  method: string; path: string; query?: Record<string, string>; body?: string | null; token?: string | null; v?: string;
  base?: string; binary?: boolean; timeout?: number; noCors?: boolean; extraHeaders?: Record<string, string>;
  /** A binary body (blob uploads). */
  rawBody?: Uint8Array;
};
// When Tuta can't be connected to (down, or its firewall is turning this server away) every call would try and wait for
// nothing, and the lists of the other mailboxes with it. So after one such failure the calls fail at once for a while,
// then a single one tries again. Each failure in a row doubles the wait, so a block isn't kept going by our own knocking.
const PAUSE = 20_000, LONGEST_PAUSE = 10 * 60_000;
let pause = PAUSE;
const NO_CONNECTION = new Set(["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"]);
let pausedUntil = 0, failedAt = 0;
// Tuta stopped taking connections from this server on 2027-01-01, after a burst of them: a few at once, the rest wait.
const AT_ONCE = 3;
let running = 0;
const waiting: (() => void)[] = [];
/** One REST call, shaped like Tuta's RestClient: `v`, `cv`, `cp` headers; a GET's body goes in `_body`. */
export async function call(c: Call): Promise<string | Uint8Array | null> {
  const url = new URL((c.base ?? API) + c.path);
  const query = { ...c.query };
  if (c.method === "GET" && c.body != null) query._body = c.body;
  const headers: Record<string, string> = { accept: c.binary ? "application/octet-stream" : "application/json", ...c.extraHeaders };
  if (c.noCors) query.cv = CLIENT_VERSION; // blob servers: everything in the query, no custom headers
  else {
    headers.cv = CLIENT_VERSION;
    headers.cp = CLIENT_PLATFORM;
    if (c.v) headers.v = c.v;
    if (c.token) headers.accessToken = c.token;
    if (c.body != null && c.method !== "GET") headers["content-type"] = "application/json";
  }
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else running++;
  try { return await callNow(c, url, headers); }
  finally { const next = waiting.shift(); if (next) next(); else running--; }
}
async function callNow(c: Call, url: URL, headers: Record<string, string>): Promise<string | Uint8Array | null> {
  const started = Date.now();
  if (pausedUntil) {
    if (started < pausedUntil) throw tutaError(0, `${c.method} ${c.path}`);
    pausedUntil = started + pause;
  }
  let r: Response;
  try {
    const body = c.method === "GET" ? undefined : c.rawBody ? new Uint8Array(c.rawBody) : c.body ?? undefined;
    r = await fetchImpl(url.toString(), { method: c.method, headers, body, signal: AbortSignal.timeout(c.timeout ?? 30000) });
    pausedUntil = 0;
    pause = PAUSE;
  } catch (e) {
    if (NO_CONNECTION.has((e as { cause?: { code?: string } }).cause?.code ?? "") && started > failedAt) {   // those that failed side by side count once
      failedAt = Date.now();
      pausedUntil = Date.now() + pause;
      pause = Math.min(pause * 2, LONGEST_PAUSE);
    }
    throw tutaError(0, `${c.method} ${c.path}`); // never the URL: blob calls carry the access token in it
  }
  if (r.status !== 200 && r.status !== 201) {
    await r.arrayBuffer().catch(() => {});
    throw tutaError(r.status, `${c.method} ${c.path}`);
  }
  if (c.binary) return new Uint8Array(await r.arrayBuffer());
  const text = await r.text();
  return text === "" ? null : text;
}
const json = (s: string | Uint8Array | null): any => (typeof s === "string" ? JSON.parse(s) : null);

/** A service call (`/rest/app/name`) with an entity body, decoded into the return type. */
export async function service(app: string, name: string, method: string, input: { type: string; value: Record<string, any>; keys?: EncryptKeys | null } | null,
  output: { app?: string; type: string; keys?: DecryptKeys | null } | null, opts: { token?: string | null; query?: Record<string, string>; base?: string } = {}): Promise<Instance | null> {
  const body = input ? JSON.stringify(encode(app, input.type, input.value, input.keys ?? null)) : null;
  const text = await call({ method, path: `/rest/${app}/${name.toLowerCase()}`, body, token: opts.token, v: versionOf(output?.app ?? app), query: opts.query, base: opts.base });
  if (!output) return null;
  const j = json(text);
  if (!j) throw tutaError(502, `${name}: empty reply`);
  return decode(output.app ?? app, output.type, j, output.keys ?? null);
}

// ---- ids ----
/** [listId, elementId] <-> "listId:elementId" for Letterbox's opaque ids. Both halves are base64ext/base64url. */
export const joinId = (id: string[]) => `${id[0]}:${id[1]}`;
const ID_PART = /^[A-Za-z0-9_-]{1,400}$/;
export function splitId(s: string): [string, string] {
  const i = s.indexOf(":");
  const a = s.slice(0, i), b = s.slice(i + 1);
  if (i < 1 || !ID_PART.test(a) || !ID_PART.test(b)) throw Object.assign(new Error("bad Tuta id"), { status: 400 });
  return [a, b];
}
/** A key version as Tuta's custom id (GroupKey ids). */
export const versionId = (v: number) => b64url(utf8(String(v)));
/** The Session entity an access token belongs to: [first 9 bytes as base64ext, base64url(sha256(the rest))]. */
export function sessionIdOf(accessToken: string): [string, string] {
  const bytes = unb64url(accessToken);
  return [toB64Ext(bytes.subarray(0, 9)), b64url(sha256(bytes.subarray(9)))];
}

// ---- the secret ----
/** What the server seals. The passphrase key is stored encrypted with the session's accessKey, which only Tuta holds
 *  (on the Session entity, readable with the access token). That is how Tuta's own clients keep a persistent login:
 *  ending the session in Tuta's settings leaves this secret useless, and a leaked copy never gives the passphrase key. */
export type Secret = { v: 1; userId: string; accessToken: string; encPassphraseKey: string; login: string };
export function parseSecret(s: string): Secret {
  let j: Secret;
  try { j = JSON.parse(s) as Secret; } catch { throw Object.assign(new Error("bad Tuta secret"), { status: 400 }); }
  if (j?.v !== 1 || !j.userId || !j.accessToken || !j.encPassphraseKey) throw Object.assign(new Error("bad Tuta secret"), { status: 400 });
  return j;
}

type Versioned = { version: number; key: Bytes };
type BlobToken = { token: string; servers: string[]; expires: number };

export class TutaSession {
  readonly userId: string;
  readonly token: string;
  readonly secret: Secret;
  readonly saves = new Set<(secret: string) => void>();
  user: Instance | null = null;
  private passphraseKey: Bytes | null = null;
  private loading: Promise<void> | null = null;
  private userKey: Versioned | null = null;
  private groupKeys = new Map<string, Bytes>(); // "groupId/version" -> key
  private keyPairs = new Map<string, Promise<KeyPair>>();
  private sessionKeys = new Map<string, Bytes>(); // "listId/elementId" -> session key from a bucket key
  private blobTokens = new Map<string, BlobToken>();
  private memos = new Map<string, { until: number; value: Promise<unknown> }>();
  /** Attachments uploaded for a mail not sent yet: their session key stays here, not in the browser. */
  readonly uploads = new Map<string, { name: string; mime: string; sessionKey: Bytes; tokens: string[]; until: number }>();
  /** How many times the user was (re)loaded; tests check the dedupe. */
  userLoads = 0;

  /** A short-lived shared result (folder lists, folder entries), so every mailbox and request reuses one load. */
  memo<T>(key: string, ttlMs: number, f: () => Promise<T>): Promise<T> {
    const hit = this.memos.get(key);
    if (hit && hit.until > Date.now()) return hit.value as Promise<T>;
    const value = f();
    this.memos.set(key, { until: Date.now() + ttlMs, value });
    value.catch(() => this.memos.delete(key));
    return value;
  }
  forget(prefix: string) { for (const k of this.memos.keys()) if (k.startsWith(prefix)) this.memos.delete(k); }

  constructor(secret: Secret, passphraseKey: Bytes | null = null) {
    this.secret = secret;
    this.userId = secret.userId;
    this.token = secret.accessToken;
    this.passphraseKey = passphraseKey;
  }

  // ---- REST on behalf of this session ----
  get(app: string, name: string, listId: string | null, elementId: string, opts: Partial<Call> = {}) {
    return call({ method: "GET", path: `${restPath(app, name)}${listId ? "/" + listId : ""}/${elementId}`, token: this.token, v: versionOf(app), ...opts }).then(json);
  }
  async range(app: string, name: string, listId: string, start: string, count: number, reverse: boolean): Promise<any[]> {
    const q = { start, count: String(Math.min(count, RANGE_LIMIT)), reverse: String(reverse) };
    return json(await call({ method: "GET", path: `${restPath(app, name)}/${listId}`, query: q, token: this.token, v: versionOf(app) })) ?? [];
  }
  async multiple(app: string, name: string, listId: string, ids: string[]): Promise<any[]> {
    const out: any[] = [];
    for (let i = 0; i < ids.length; i += MULTIPLE_LIMIT) {
      const q = { ids: ids.slice(i, i + MULTIPLE_LIMIT).join(",") };
      out.push(...(json(await call({ method: "GET", path: `${restPath(app, name)}/${listId}`, query: q, token: this.token, v: versionOf(app) })) ?? []));
    }
    return out;
  }
  service(app: string, name: string, method: string, input: Parameters<typeof service>[3], output: Parameters<typeof service>[4], query?: Record<string, string>) {
    return service(app, name, method, input, output, { token: this.token, query });
  }

  // ---- unlocking ----
  /** Loads the user and unlocks its group key; concurrent callers share one load. `force` reloads (key rotation). */
  async ready(force = false): Promise<void> {
    if (this.user && !force) return;
    this.loading ??= this.load().finally(() => { this.loading = null; });
    return this.loading;
  }
  private async load(): Promise<void> {
    if (!this.passphraseKey) {
      // Session.accessKey (unencrypted bytes) opens the stored passphrase key, as LoginFacade.resumeSession does.
      const [listId, elementId] = sessionIdOf(this.token);
      const raw = await this.get("sys", "Session", listId, elementId);
      const session = await decode("sys", "Session", raw, null);
      if (!session.accessKey) throw Object.assign(new Error("This Tuta session has no access key. Remove the account and add it again."), { status: 502 });
      this.passphraseKey = decryptKey(session.accessKey, unb64(this.secret.encPassphraseKey));
    }
    const user = await decode("sys", "User", await this.get("sys", "User", null, this.userId), null);
    this.userLoads++;
    const userGroup = user.userGroup;
    let key: Bytes;
    try { key = decryptKey(this.passphraseKey, userGroup.symEncGKey); } catch {
      throw Object.assign(new Error("Tuta's password changed since this account was added. Remove it and add it again."), { status: 502 });
    }
    this.user = user;
    this.userKey = { version: Number(userGroup.groupKeyVersion), key };
    this.groupKeys.set(`${userGroup.group}/${this.userKey.version}`, key);
  }

  private membership(groupId: string): Instance {
    const m = this.user!.memberships.find((x: Instance) => x.group === groupId);
    if (!m) throw Object.assign(new Error(`not a member of Tuta group ${groupId}`), { status: 403 });
    return m;
  }
  mailGroups(): Instance[] { return this.user!.memberships.filter((m: Instance) => m.groupType === "5"); }

  /** The current version of a group's key. */
  async currentGroupKey(groupId: string): Promise<Versioned> {
    await this.ready();
    if (groupId === this.user!.userGroup.group) return this.userKey!;
    const m = this.membership(groupId);
    const version = Number(m.groupKeyVersion);
    return { version, key: await this.groupKey(groupId, version) };
  }

  /** Any version of a group's key (KeyLoaderFacade.loadSymGroupKey): newer than known reloads the user once,
   *  older walks the group's former keys back from the current one. */
  async groupKey(groupId: string, version: number): Promise<Bytes> {
    await this.ready();
    const cached = this.groupKeys.get(`${groupId}/${version}`);
    if (cached) return cached;
    const isUser = groupId === this.user!.userGroup.group;
    const currentVersion = () => (isUser ? this.userKey!.version : Number(this.membership(groupId).groupKeyVersion));
    if (version > currentVersion()) {
      await this.ready(true);
      if (version > currentVersion()) throw Object.assign(new Error(`Tuta key version ${version} of group ${groupId} is not available`), { status: 502 });
    }
    let current: Versioned;
    if (isUser) current = this.userKey!;
    else {
      const m = this.membership(groupId);
      const userKey = await this.groupKey(this.user!.userGroup.group, Number(m.symKeyVersion));
      current = { version: Number(m.groupKeyVersion), key: decryptKey(userKey, m.symEncGKey) };
      this.groupKeys.set(`${groupId}/${current.version}`, current.key);
    }
    if (version === current.version) return current.key;
    const group = await decode("sys", "Group", await this.get("sys", "Group", null, groupId), null);
    let last = current;
    for (let v = current.version - 1; v >= version; v--) {
      const known = this.groupKeys.get(`${groupId}/${v}`);
      if (known) { last = { version: v, key: known }; continue; }
      const former = await decode("sys", "GroupKey", await this.get("sys", "GroupKey", group.formerGroupKeys.list, versionId(v)), null);
      last = { version: v, key: decryptKey(last.key, former.ownerEncGKey) };
      this.groupKeys.set(`${groupId}/${v}`, last.key);
    }
    return last.key;
  }

  /** A group's key pair at a version (KeyLoaderFacade.loadKeypair), decrypted. */
  keyPair(groupId: string, version: number): Promise<KeyPair> {
    const k = `${groupId}/${version}`;
    let p = this.keyPairs.get(k);
    if (!p) {
      p = (async () => {
        const group = await decode("sys", "Group", await this.get("sys", "Group", null, groupId), null);
        const pair = Number(group.groupKeyVersion) === version
          ? group.currentKeys
          : (await decode("sys", "GroupKey", await this.get("sys", "GroupKey", group.formerGroupKeys.list, versionId(version)), null)).keyPair;
        if (!pair) throw Object.assign(new Error(`no key pair on Tuta group ${groupId}`), { status: 502 });
        return decryptKeyPair(pair, await this.groupKey(groupId, version));
      })();
      p.catch(() => this.keyPairs.delete(k));
      this.keyPairs.set(k, p);
    }
    return p;
  }

  /** The session key of an instance (CryptoFacade.resolveSessionKey): owner-encrypted, or through the mail's bucket key. */
  async sessionKey(app: string, type: string, raw: Record<string, unknown>, instance?: Instance): Promise<Bytes | null> {
    const p = peek(app, type, raw);
    const id = p.id as string[] | string | null;
    const cacheKey = Array.isArray(id) ? `${id[0]}/${id[1]}` : null;
    if (p.ownerEncSessionKey && p.ownerGroup) {
      return decryptKey(await this.groupKey(p.ownerGroup, Number(p.ownerKeyVersion ?? 0)), unb64(p.ownerEncSessionKey));
    }
    if (cacheKey && this.sessionKeys.has(cacheKey)) return this.sessionKeys.get(cacheKey)!;
    const bucketKey = instance?.bucketKey;
    if (!bucketKey) return null;
    const bucket = await this.openBucketKey(bucketKey, p.ownerGroup);
    let mine: Bytes | null = null;
    for (const isk of bucketKey.bucketEncSessionKeys as Instance[]) {
      const sk = decryptKey(bucket, isk.symEncSessionKey);
      this.rememberSessionKey(`${isk.instanceList}/${isk.instanceId}`, sk);
      if (Array.isArray(id) && isk.instanceId === id[1]) mine = sk;
    }
    if (!mine) throw Object.assign(new Error("no session key for this mail in its bucket key"), { status: 502 });
    return mine;
  }
  /** Opens a mail's bucket key and remembers every session key in it (its files'), even when the mail itself
   *  already has an owner-encrypted key. */
  async learnBucketKey(mail: Instance): Promise<void> {
    const bk = mail.bucketKey;
    if (!bk) return;
    const bucket = await this.openBucketKey(bk, mail._ownerGroup ?? null);
    for (const isk of bk.bucketEncSessionKeys as Instance[]) this.rememberSessionKey(`${isk.instanceList}/${isk.instanceId}`, decryptKey(bucket, isk.symEncSessionKey));
  }
  /** A session key found through another instance's bucket key (attachments of a mail). */
  knownSessionKey(listId: string, elementId: string) { return this.sessionKeys.get(`${listId}/${elementId}`) ?? null; }
  private rememberSessionKey(k: string, sk: Bytes) {
    if (this.sessionKeys.size > 5000) this.sessionKeys.delete(this.sessionKeys.keys().next().value!);
    this.sessionKeys.set(k, sk);
  }
  private async openBucketKey(bk: Instance, ownerGroup: string | null): Promise<Bytes> {
    const version = Number(bk.recipientKeyVersion ?? 0);
    if (bk.keyGroup && bk.pubEncBucketKey) {
      const pair = await this.keyPair(bk.keyGroup, version);
      if (bk.protocolVersion === "0") {
        if (!pair.rsaPrivate) throw Object.assign(new Error("expected an RSA key pair"), { status: 502 });
        return rsaDecrypt(pair.rsaPrivate, bk.pubEncBucketKey);
      }
      if (bk.protocolVersion === "2") {
        if (!pair.pq) throw Object.assign(new Error("expected a TutaCrypt key pair"), { status: 502 });
        // Sender authentication (CryptoFacade.authenticateMainInstance) only sets a badge in Tuta's UI; skipped here.
        return pqDecapsulate(bk.pubEncBucketKey, pair.pq).key;
      }
      throw Object.assign(new Error(`unknown Tuta crypto protocol ${bk.protocolVersion}`), { status: 502 });
    }
    if (bk.groupEncBucketKey) {
      // Secure external mail and replies from it: encrypted with a group key we hold.
      const group = bk.keyGroup ?? ownerGroup;
      if (!group) throw Object.assign(new Error("bucket key without a key group"), { status: 502 });
      return decryptKey(await this.groupKey(group, version), bk.groupEncBucketKey);
    }
    throw Object.assign(new Error("encrypted bucket key not set"), { status: 502 });
  }

  /** Decodes and decrypts one instance. `sessionKey` overrides the lookup (a MailDetailsBlob uses its mail's key). */
  async open(app: string, type: string, raw: Record<string, unknown>, sessionKey?: Bytes | null): Promise<Instance> {
    const plain = await decode(app, type, raw, null); // unencrypted fields, for the bucket key
    const sk = sessionKey !== undefined ? sessionKey : await this.sessionKey(app, type, raw, plain);
    const owner = peek(app, type, raw).ownerGroup;
    return decode(app, type, raw, { sessionKey: sk, ownerKey: owner ? (v) => this.groupKey(owner, v) : null });
  }

  // ---- blobs (BlobAccessTokenFacade, BlobFacade) ----
  private async blobToken(cacheKey: string, read: Record<string, any>, archiveDataType: string | null): Promise<BlobToken> {
    const hit = this.blobTokens.get(cacheKey);
    if (hit && hit.expires > Date.now() + 5000) return hit;
    const out = await this.service("storage", "BlobAccessTokenService", "POST", { type: "BlobAccessTokenPostIn", value: { archiveDataType, read, write: null } }, { type: "BlobAccessTokenPostOut" });
    const info = out!.blobAccessInfo;
    const token = { token: info.blobAccessToken, servers: (info.servers as Instance[]).map((s) => s.url), expires: Number(info.expires) };
    if (this.blobTokens.size > 500) this.blobTokens.clear();
    this.blobTokens.set(cacheKey, token);
    return token;
  }
  private async onBlobServers<T>(t: BlobToken, f: (base: string) => Promise<T>): Promise<T> {
    let last: unknown = null;
    for (const base of t.servers) {
      try { return await f(base); } catch (e) {
        const code = (e as { tuta?: number }).tuta;
        if (code !== 0 && code !== 500 && code !== 404) throw e; // tryServers: only these move on to the next server
        last = e;
      }
    }
    throw last ?? tutaError(502, "no blob servers");
  }
  /** Blob element instances (MailDetailsBlob) from the storage servers, as EntityRestClient.loadMultipleBlobElements. */
  async blobElements(app: string, type: string, archiveId: string, ids: string[]): Promise<any[]> {
    const t = await this.blobToken(`archive/${archiveId}`, { archiveId, instanceListId: null, instanceIds: [] }, null);
    const query = { accessToken: this.token, v: versionOf(app), ids: ids.join(","), blobAccessToken: t.token };
    return this.onBlobServers(t, async (base) => json(await call({ method: "GET", base, path: `${restPath(app, type)}/${archiveId}`, query, noCors: true })) ?? []);
  }
  /** A File's data: its blobs from the storage servers, each AES-decrypted with the file's session key. */
  async fileData(file: Instance, sessionKey: Bytes): Promise<Uint8Array> {
    const blobs = file.blobs as Instance[];
    if (!blobs.length) return new Uint8Array(0);
    const archiveId = blobs[0]!.archiveId;
    const [listId, elementId] = file._id as string[];
    const t = await this.blobToken(`file/${elementId}`, { archiveId, instanceListId: listId, instanceIds: [{ instanceId: elementId }] }, "1");
    const parts = new Map<string, Uint8Array>();
    for (let i = 0; i < blobs.length; i += 100) {
      const body = JSON.stringify(encode("storage", "BlobGetIn", { archiveId, blobId: null, blobIds: blobs.slice(i, i + 100).map((b) => ({ blobId: b.blobId })) }));
      const query = { accessToken: this.token, v: versionOf("storage"), blobAccessToken: t.token };
      const data = await this.onBlobServers(t, async (base) => (await call({ method: "GET", base, path: "/rest/storage/blobservice", query, body, noCors: true, binary: true, timeout: 120000 })) as Uint8Array);
      for (const [id, bytes] of parseBlobs(data)) parts.set(id, bytes);
    }
    return Buffer.concat(blobs.map((b) => {
      const enc = parts.get(b.blobId);
      if (!enc) throw tutaError(502, "a part of the file is missing");
      return aesDecrypt(sessionKey, enc);
    }));
  }

  /** Encrypts and uploads a file's data as attachment blobs (BlobFacade.encryptAndUpload): 10 MiB chunks, each AES
   *  encrypted with the file's session key and POSTed with its hash. Returns the blob reference tokens. */
  async uploadFile(ownerGroup: string, data: Uint8Array, sessionKey: Bytes): Promise<string[]> {
    const write = async () => {
      const out = await this.service("storage", "BlobAccessTokenService", "POST", { type: "BlobAccessTokenPostIn", value: { archiveDataType: "1", read: null, write: { archiveOwnerGroup: ownerGroup } } }, { type: "BlobAccessTokenPostOut" });
      const info = out!.blobAccessInfo;
      return { token: info.blobAccessToken as string, servers: (info.servers as Instance[]).map((s) => s.url as string), expires: Number(info.expires) };
    };
    const t = await write();
    const tokens: string[] = [];
    const CHUNK = 1024 * 1024 * 10;
    for (let i = 0; i === 0 || i < data.length; i += CHUNK) {
      const enc = aesEncrypt(sessionKey, data.subarray(i, i + CHUNK));
      const query = { blobHash: b64(sha256(enc).subarray(0, 6)), blobAccessToken: t.token, v: versionOf("storage"), accessToken: this.token };
      const reply = await this.onBlobServers(t, (base) => call({ method: "POST", base, path: "/rest/storage/blobservice", query, body: null, rawBody: enc, noCors: true, timeout: 300000 }));
      const postOut = await decode("storage", "BlobPostOut", json(reply), null);
      if (!postOut.blobReferenceToken) throw tutaError(502, "the blob server returned no reference token");
      tokens.push(postOut.blobReferenceToken);
    }
    return tokens;
  }

  /** Ends the session on Tuta's side (LoginFacade.deleteSession). */
  async close(): Promise<void> {
    const [listId, elementId] = sessionIdOf(this.token);
    await call({ method: "DELETE", path: `/rest/sys/session/${listId}/${elementId}`, token: this.token, v: versionOf("sys"), timeout: 10000 });
  }
}

/** [count:int32] then per blob [id:9][hash:6][size:int32][bytes] (BlobFacade.parseMultipleBlobsResponse). */
export function parseBlobs(data: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Map<string, Uint8Array>();
  const count = view.getInt32(0);
  for (let off = 4; off < data.length;) {
    const id = toB64Ext(data.subarray(off, off + 9));
    const size = view.getInt32(off + 15);
    const start = off + 19;
    if (size < 0 || start + size > data.length) throw tutaError(502, "bad blob size");
    out.set(id, data.slice(start, start + size));
    off = start + size;
  }
  if (out.size !== count) throw tutaError(502, "wrong number of blobs");
  return out;
}

export type KeyPair = { rsaPrivate: Bytes | null; pq: PqKeyPair | null; x25519: { private: Bytes; public: Bytes } | null };
function decryptKeyPair(p: Instance, groupKey: Bytes): KeyPair {
  const eccPriv = p.symEncPrivEccKey ? aesDecrypt(groupKey, p.symEncPrivEccKey) : null;
  const x25519 = eccPriv && p.pubEccKey ? { private: eccPriv, public: p.pubEccKey as Bytes } : null;
  if (p.pubKyberKey && p.symEncPrivKyberKey && x25519) {
    return { rsaPrivate: null, x25519, pq: { x25519Private: x25519.private, x25519Public: x25519.public, kyberPrivateRaw: kyberPrivateKeyFromTuta(aesDecrypt(groupKey, p.symEncPrivKyberKey)), kyberPublicRaw: kyberPublicKeyFromTuta(p.pubKyberKey) } };
  }
  if (p.symEncPrivRsaKey) return { rsaPrivate: aesDecrypt(groupKey, p.symEncPrivRsaKey), pq: null, x25519 };
  throw Object.assign(new Error("Invalid Tuta key pair"), { status: 502 });
}

// ---- the shared sessions ----
const sessions = new Map<string, TutaSession>();
/** The one session behind a secret; `save` joins the callbacks told about a changed secret. */
export function sessionFor(secret: Secret, save?: (s: string) => void, passphraseKey?: Bytes): TutaSession {
  let s = sessions.get(secret.userId);
  if (!s || s.token !== secret.accessToken) {
    s = new TutaSession(secret, passphraseKey ?? null);
    sessions.set(secret.userId, s);
  }
  if (save) s.saves.add(save);
  return s;
}
/** Forgets the shared session of a user; with `token`, only if it is that session (a re-added account keeps its new one). */
export function dropSession(userId: string, token?: string) {
  if (!token || sessions.get(userId)?.token === token) sessions.delete(userId);
}
export function resetSessionsForTests() { sessions.clear(); }
export { b64, fromB64Ext };
