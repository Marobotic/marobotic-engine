// Proton's SRP-6a sign-in, ported from go-srp (github.com/ProtonMail/go-srp: srp.go, hash.go). Numbers go over the
// wire little-endian, 2048 bits; every hash is go-srp's expandHash (four SHA-512s, 256 bytes).
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import * as openpgp from "openpgp";

const BITS = 2048;
const LEN = BITS / 8;

// Proton's key that signs every SRP modulus it hands out (go-srp's modulusPubkey).
export const MODULUS_KEY = "-----BEGIN PGP PUBLIC KEY BLOCK-----\r\n\r\nxjMEXAHLgxYJKwYBBAHaRw8BAQdAFurWXXwjTemqjD7CXjXVyKf0of7n9Ctm\r\nL8v9enkzggHNEnByb3RvbkBzcnAubW9kdWx1c8J3BBAWCgApBQJcAcuDBgsJ\r\nBwgDAgkQNQWFxOlRjyYEFQgKAgMWAgECGQECGwMCHgEAAPGRAP9sauJsW12U\r\nMnTQUZpsbJb53d0Wv55mZIIiJL2XulpWPQD/V6NglBd96lZKBmInSXX/kXat\r\nSv+y0io+LR8i2+jV+AbOOARcAcuDEgorBgEEAZdVAQUBAQdAeJHUz1c9+KfE\r\nkSIgcBRE3WuXC4oj5a2/U3oASExGDW4DAQgHwmEEGBYIABMFAlwBy4MJEDUF\r\nhcTpUY8mAhsMAAD/XQD8DxNI6E78meodQI+wLsrKLeHn32iLvUqJbVDhfWSU\r\nWO4BAMcm1u02t4VKw++ttECPt+HUgPUq5pqQWe5Q2cW4TMsE\r\n=Y4Mw\r\n-----END PGP PUBLIC KEY BLOCK-----";

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

/** go-srp's expandHash: SHA-512 of data||0, ||1, ||2, ||3, joined. */
export function expandHash(data: Uint8Array): Buffer {
  return Buffer.concat([0, 1, 2, 3].map((i) => createHash("sha512").update(data).update(Uint8Array.of(i)).digest()));
}

export const toInt = (le: Uint8Array): bigint => {
  const hex = Buffer.from(le).reverse().toString("hex");
  return hex ? BigInt("0x" + hex) : 0n;
};
export const fromInt = (n: bigint, len = LEN): Buffer => {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len && n > 0n; i++, n >>= 8n) out[i] = Number(n & 0xffn);
  return out;
};
export function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let r = 1n;
  base %= m;
  if (base < 0n) base += m;
  for (; exp > 0n; exp >>= 1n, base = (base * base) % m) if (exp & 1n) r = (r * base) % m;
  return r;
}
const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;

// bcrypt's own base64 alphabet, as go-srp's based64DotSlash (no padding).
const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DOT = "./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const dotSlash = (b: Uint8Array) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/[A-Za-z0-9+/]/g, (c) => DOT[STD.indexOf(c)]!);

/** bcrypt at cost 10 with a 22-character salt, spelled `$2y$` as Go's (the string itself is hashed next). */
export function bcryptHash(password: string, encodedSalt: string): string {
  return "$2y$" + bcrypt.hashSync(password, `$2a$10$${encodedSalt}`).slice(4);
}

/** Auth versions 3 and 4: bcrypt(password, salt||"proton"), then expandHash with the modulus. */
export function hashPassword(version: number, password: string, salt: Uint8Array, modulus: Uint8Array): Buffer {
  // 0-2 are pre-2018 schemes keyed on the username; Proton moves an account off them on its next password change.
  if (version !== 3 && version !== 4) throw fail(400, `This Proton account signs in with an old scheme (version ${version}) Letterbox can't do. Change its password once on proton.me.`);
  const crypted = bcryptHash(password, dotSlash(Buffer.concat([salt, Buffer.from("proton")])));
  return expandHash(Buffer.concat([Buffer.from(crypted), modulus]));
}

/** The key password the user and address keys are locked with: bcrypt(password, KeySalt), its last 31 characters
 *  (go-proton-api salt_types.go SaltForKey; web: computeKeyPassword). */
export function keyPassword(password: string, keySalt: string): string {
  return bcryptHash(password, dotSlash(Buffer.from(keySalt, "base64"))).slice(-31);
}

/** Checks Proton's signature on the modulus and returns its bytes (go-srp readClearSignedMessage). */
export async function verifyModulus(signed: string): Promise<Buffer> {
  // go-srp refuses anything after the signature block; openpgp.js would quietly ignore it.
  if (!/-----END PGP SIGNATURE-----\s*$/.test(signed)) throw fail(502, "Proton's sign-in modulus has extra data after it");
  try {
    const message = await openpgp.readCleartextMessage({ cleartextMessage: signed });
    const verificationKeys = await openpgp.readKey({ armoredKey: MODULUS_KEY });
    const { data, signatures } = await openpgp.verify({ message, verificationKeys, expectSigned: true });
    await signatures[0]!.verified;
    return Buffer.from(String(data).trim(), "base64");
  } catch {
    throw fail(502, "Proton's sign-in modulus isn't signed by Proton");
  }
}

// Miller-Rabin with random bases; go-srp asks big.Int.ProbablyPrime(10) of N>>1.
function probablyPrime(n: bigint, rounds: number): boolean {
  if (n < 4n) return n === 2n || n === 3n;
  if (!(n & 1n)) return false;
  let d = n - 1n, r = 0;
  while (!(d & 1n)) { d >>= 1n; r++; }
  outer: for (let i = 0; i < rounds; i++) {
    const a = 2n + (toInt(randomBytes(LEN)) % (n - 3n));
    let x = modPow(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    for (let j = 1; j < r; j++) {
      x = (x * x) % n;
      if (x === n - 1n) continue outer;
    }
    return false;
  }
  return true;
}

/** go-srp checkParams: generator 2, a 2048-bit safe prime that is 3 mod 8, and a server ephemeral inside it. */
function checkParams(N: bigint, B: bigint) {
  if (N.toString(2).length !== BITS) throw fail(502, "Proton's SRP modulus has the wrong size");
  if ((N & 7n) !== 3n) throw fail(502, "Proton's SRP modulus is not 3 mod 8");
  if (B <= 1n || B >= N - 1n) throw fail(502, "Proton's SRP server ephemeral is out of bounds");
  if (!probablyPrime(N >> 1n, 10)) throw fail(502, "Proton's SRP modulus is not a safe prime");
  if (modPow(2n, N >> 1n, N) !== N - 1n) throw fail(502, "Proton's SRP modulus is not prime");
}

/** k = H(g || N) mod N, both padded to 256 bytes little-endian. */
export function multiplier(N: bigint): bigint {
  const k = toInt(expandHash(Buffer.concat([fromInt(2n), fromInt(N)]))) % N;
  if (k <= 1n || k >= N - 1n) throw fail(502, "Proton's SRP multiplier is out of bounds");
  return k;
}

export type Proofs = { clientEphemeral: string; clientProof: string; expectedServerProof: string };

/** The client half of SRP from /auth/info's answer. `secret` is only for tests (a fixed client secret). */
export async function srpProofs(info: { Version: number; Modulus: string; ServerEphemeral: string; Salt: string }, password: string, secret?: bigint): Promise<Proofs> {
  const modulus = await verifyModulus(info.Modulus);
  const x = toInt(hashPassword(info.Version, password, Buffer.from(info.Salt, "base64"), modulus));
  const serverEphemeral = Buffer.from(info.ServerEphemeral, "base64");
  const N = toInt(modulus), B = toInt(serverEphemeral);
  checkParams(N, B);
  const k = multiplier(N);
  let a = 0n, A: Buffer = Buffer.alloc(0), u = 0n;
  for (;;) {
    a = secret ?? toInt(randomBytes(LEN));
    if (a <= BigInt(BITS * 2) || a >= N - 1n) { if (secret !== undefined) throw new Error("bad test secret"); continue; }
    A = fromInt(modPow(2n, a, N));
    u = toInt(expandHash(Buffer.concat([A, serverEphemeral])));
    if (u !== 0n) break;
  }
  const base = mod(B - ((k * modPow(2n, x, N)) % N), N);
  const exponent = (u * x + a) % (N - 1n);
  const S = fromInt(modPow(base, exponent, N));
  const clientProof = expandHash(Buffer.concat([A, serverEphemeral, S]));
  const serverProof = expandHash(Buffer.concat([A, clientProof, S]));
  return { clientEphemeral: A.toString("base64"), clientProof: clientProof.toString("base64"), expectedServerProof: serverProof.toString("base64") };
}
