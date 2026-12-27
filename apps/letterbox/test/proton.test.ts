import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as openpgp from "openpgp";
import { bcryptHash, dotSlash, keyPassword, srpProofs, verifyModulus, hashPassword, expandHash, toInt, fromInt, modPow, multiplier } from "../server/proton/srp.ts";
import { unlockUserKeys, unlockAddressKeys, decryptArmored, decryptAttachment, encryptAttachment, sessionKeyOf, type ApiKey } from "../server/proton/crypto.ts";
import { parseMime, mimeBody, leaves } from "../server/proton/mime.ts";
import { proton, normaliseFolders, pageSpan, sessions, parseSecret, batchOk, APP_VERSION } from "../server/proton.ts";
import type { LoginStep, SignedIn } from "../server/mail.ts";

// go-srp's test data (srp_test.go, hash_test.go): a real modulus signed by Proton's modulus key.
const MODULUS = "W2z5HBi8RvsfYzZTS7qBaUxxPhsfHJFZpu3Kd6s1JafNrCCH9rfvPLrfuqocxWPgWDH2R8neK7PkNvjxto9TStuY5z7jAzWRvFWN9cQhAKkdWgy0JY6ywVn22+HFpF4cYesHrqFIKUPDMSSIlWjBVmEJZ/MusD44ZT29xcPrOqeZvwtCffKtGAIjLYPZIEbZKnDM1Dm3q2K/xS5h+xdhjnndhsrkwm9U9oyA2wxzSXFL+pdfj2fOdRwuR5nW0J2NFrq3kJjkRmpO/Genq1UW+TEknIWAb6VzJJJA244K/H8cnSx2+nSNZO3bbo6Ys228ruV9A8m6DhxmS+bihN3ttQ==";
const SIGNED_MODULUS = `-----BEGIN PGP SIGNED MESSAGE-----
Hash: SHA256

${MODULUS}
-----BEGIN PGP SIGNATURE-----
Version: ProtonMail
Comment: https://protonmail.com

wl4EARYIABAFAlwB1j0JEDUFhcTpUY8mAAD8CgEAnsFnF4cF0uSHKkXa1GIa
GO86yMV4zDZEZcDSJo0fgr8A/AlupGN9EdHlsrZLmTA1vhIx+rOgxdEff28N
kvNM7qIK
=q6vu
-----END PGP SIGNATURE-----`;

test("bcrypt matches go-srp's vectors, $2y$ and all", () => {
  const vectors: [string, string][] = [
    ["PTTsDBs/mlLnSk6VmtFghe", "$2y$10$PTTsDBs/mlLnSk6VmtFgheNSiK/lSwtJsrBLLDK3kZYI7193nInqy"],
    ["4DZHd6WZX4fEaWKtCfYdde", "$2y$10$4DZHd6WZX4fEaWKtCfYddeZfcryISo9eEMgbA90O.Wnnz1s1VKmKC"],
    ["RpyeXO7K2eD3r/ZZ/B63V.", "$2y$10$RpyeXO7K2eD3r/ZZ/B63V.Tya53OExbyO8LR7TB93KYP4PvC.EPMW"],
    ["xVEeHQI8CyNkblUJDhyx3u", "$2y$10$xVEeHQI8CyNkblUJDhyx3uZjo8GDXoNNVoRpLwLvssO1GvV3eYFJS"],
    ["d4Q1rrFYjGq2jyVUi7YwTu", "$2y$10$d4Q1rrFYjGq2jyVUi7YwTuikgSeAgJfaAYJSJZIbIOvW1GBFwx2J6"],
    ["/.3KXCwRnsrxURMGxN7.R.", "$2y$10$/.3KXCwRnsrxURMGxN7.R.GLpVq0zyBbI9wgS0wB2U/g2btx1RYoy"],
    ["tuE3bNGezetI9Ra2aGePqu", "$2y$10$tuE3bNGezetI9Ra2aGePqutWPxG2r36BOzMGoXYzM0p2vmGT9fK1i"],
    ["GFfbuV2J/9BsY0Mb8sJOCe", "$2y$10$GFfbuV2J/9BsY0Mb8sJOCejr2HSgVY2R93m7qQYqSID5ONeYg7ngG"],
    ["FYvnvw/ghdYJbOADddZ3Ae", "$2y$10$FYvnvw/ghdYJbOADddZ3Ae.XoxSKZqOf5t0S/epYUaNn7YmdxmxD6"],
    ["jjMNLFvjPepiyCfuKxYUcO", "$2y$10$jjMNLFvjPepiyCfuKxYUcOykUITQRwkNY1oY5ZgxCDIgj6lXypXx2"],
  ];
  for (const [salt, want] of vectors) assert.equal(bcryptHash("test!!!", salt), want);
});

test("SRP proofs match go-srp's TestSRPauth", async () => {
  // go-srp's test seeds Go's math/rand with 42 and draws the client secret through crypto/rand.Int; this is the
  // number that draw gives (Go's rngSource and crypto/rand.Int replayed once, from Go's source, to get it).
  const secret = BigInt("0x538c7f96b164bf1b97bb9f4bb472e89f5b1484f25209c9d9343e92ba09dd9d52dfd79b4d76429b617a0c9f9f0d3ba55b0cc0d6144c888535841acbe0709b0758083f61d375bc02b41df4f91929e18fda9e6f82e54e748e81e79e4bbd6fe34cdcba843ee8d63e8c4ffe1cebea546d8fac13dd1aac04ce2ea2877c5579cfa2c78e1b0bafae881b82a751108a42ed3c903caa43465a78620616978aed0ce3c6c4f3ae7bc3e0495b5712fefdbe0c102887e100dacd2d885f692cb607da00a11c1c7071e796a2dc2dc25a5b74b2e129705e273f05c92326828e2b056e3817658e1061498947fdf344410ed4c116023fa8e3576b6fed27ff8974bac0cafd9ad05692b1");
  const p = await srpProofs({
    Version: 4, Modulus: SIGNED_MODULUS, Salt: "yKlc5/CvObfoiw==",
    ServerEphemeral: "l13IQSVFBEV0ZZREuRQ4ZgP6OpGiIfIjbSDYQG3Yp39FkT2B/k3n1ZhwqrAdy+qvPPFq/le0b7UDtayoX4aOTJihoRvifas8Hr3icd9nAHqd0TUBbkZkT6Iy6UpzmirCXQtEhvGQIdOLuwvy+vZWh24G2ahBM75dAqwkP961EJMh67/I5PA5hJdQZjdPT5luCyVa7BS1d9ZdmuR0/VCjUOdJbYjgtIH7BQoZs+KacjhUN8gybu+fsycvTK3eC+9mCN2Y6GdsuCMuR3pFB0RF9eKae7cA6RbJfF1bjm0nNfWLXzgKguKBOeF3GEAsnCgK68q82/pq9etiUDizUlUBcA==",
  }, "abc123", secret);
  assert.equal(p.clientProof, "Qb+1+jEqHRqpJ3nEJX2FEj0kXgCIWHngO0eT4R2Idkwke/ceCIUmQa0RfTYU53ybO1AVergtb7N0W/3bathdHT9FAHhy0vDGQDg/yPnuUneqV76NuU+pQHnO83gcjmZjDq/zvRRSD7dtIORRK97xhdR9W9bG5XRGr2c9Zev40YVcXgUiNUG/0zHSKQfEhUpMKxdauKtGC+dZnZzU6xaU0qvulYEsraawurRf0b1VXwohM6KE52Fj5xlS2FWZ3Mg0WIOC5KW5ziI6QirEUDK2pH/Rxvu4HcW9aMuppUmHk9Bm6kdg99o3vl0G7OgmEI7y6iyEYmXqH44XGORJ2sDMxQ==");
  assert.equal(p.expectedServerProof, "SLCSIClioSAtozauZZzcJuVPyY+MjnxfJSgEe9y6RafgjlPqnhQTZclRKPGsEhxVyWan7PIzhL+frPyZNaE1QaV5zbqz1yf9RXpGyTjZwU3FuVCJpkhp6iiCK3Wd2SemxawFXC06dgAdJ7I3HKvfkXeMANOUUh5ofjnJtXg42OGp4x1lKoFcH+IbB/CvRNQCmRTyhOiBJmZyUFwxHXLT/h+PlD0XSehcyybIIBIsscQ7ZPVPxQw4BqlqoYzTjjXPJxLxeQUQm2g9bPzT+izuR0VOPDtjt+dXrWny90k2nzS0Bs2YvNIqbJn1aQwFZr42p/O1I9n5S3mYtMgGk/7b1g==");
});

test("the modulus must carry Proton's signature and nothing after it", async () => {
  assert.equal((await verifyModulus(SIGNED_MODULUS)).toString("base64"), MODULUS);
  const at = SIGNED_MODULUS.length - 100;   // go-srp's tamper: one character of the signature swapped
  await assert.rejects(verifyModulus(SIGNED_MODULUS.slice(0, at) + (SIGNED_MODULUS[at] === "c" ? "d" : "c") + SIGNED_MODULUS.slice(at + 1)), /isn't signed/);
  await assert.rejects(verifyModulus(SIGNED_MODULUS + "data after modulus"), /extra data/);
  await assert.rejects(verifyModulus(SIGNED_MODULUS.replace("W2z5", "W2z6")), /isn't signed/);
});

// ---------------------------------------------------------------------------------------------------------------
// Keys

const gen = async (email: string, passphrase: string) => (await openpgp.generateKey({ userIDs: [{ email }], passphrase, format: "armored" })).privateKey;

/** An address key the newer way: locked with a random token encrypted to, and signed by, the user key. */
async function tokenKey(email: string, userKey: openpgp.PrivateKey, signer = userKey) {
  const token = randomBytes(32).toString("hex");
  const Token = String(await openpgp.encrypt({ message: await openpgp.createMessage({ text: token }), encryptionKeys: userKey.toPublic() }));
  const Signature = String(await openpgp.sign({ message: await openpgp.createMessage({ text: token }), signingKeys: signer, detached: true }));
  return { PrivateKey: await gen(email, token), Token, Signature };
}

test("key password opens the user key, whose token opens the address key; a forged token is refused", async () => {
  const salt = randomBytes(16).toString("base64");
  const keyPass = keyPassword("hunter2", salt);
  assert.equal(keyPass.length, 31);
  assert.equal(keyPass, bcryptHash("hunter2", dotSlash(Buffer.from(salt, "base64"))).slice(-31));
  const userArmored = await gen("u@proton.me", keyPass);
  const [user] = await unlockUserKeys([{ ID: "u1", PrivateKey: userArmored, Primary: 1, Active: 1 }], keyPass);
  await assert.rejects(unlockUserKeys([{ ID: "u1", PrivateKey: userArmored }], keyPassword("wrong", salt)), /didn't unlock/);

  const modern = await tokenKey("a@proton.me", user!);
  const legacy = { PrivateKey: await gen("a@proton.me", keyPass) };   // locked with the key password itself
  const other = await openpgp.decryptKey({ privateKey: await openpgp.readPrivateKey({ armoredKey: await gen("x@example.com", "p") }), passphrase: "p" });
  const forged = await tokenKey("a@proton.me", user!, other);
  const keys: ApiKey[] = [{ ID: "k1", ...modern, Primary: 1, Active: 1 }, { ID: "k2", ...legacy, Active: 1 }, { ID: "k3", ...forged, Active: 1 }];
  const unlocked = await unlockAddressKeys(keys, keyPass, [user!]);
  assert.equal(unlocked.length, 2);   // the forged one stays locked
  assert.ok(unlocked.every((k) => k.isDecrypted()));
});

test("bodies and split attachments decrypt round trip", async () => {
  const key = await openpgp.decryptKey({ privateKey: await openpgp.readPrivateKey({ armoredKey: await gen("a@proton.me", "p") }), passphrase: "p" });
  const armored = String(await openpgp.encrypt({ message: await openpgp.createMessage({ text: "<p>héllo</p>" }), encryptionKeys: key.toPublic() }));
  assert.equal((await decryptArmored(armored, [key])).toString("utf8"), "<p>héllo</p>");
  const file = randomBytes(5000);
  const enc = await encryptAttachment(file, "f.bin", key);
  assert.deepEqual(await decryptAttachment(enc.keyPackets, enc.data, [key]), file);
  const sk = await sessionKeyOf(enc.keyPackets, [key]);
  assert.equal(sk.algorithm, "aes256");
  const viaSk = await openpgp.decrypt({ message: await openpgp.readMessage({ binaryMessage: enc.data }), sessionKeys: sk, format: "binary" });
  assert.deepEqual(Buffer.from(viaSk.data as Uint8Array), file);
  const sig = await openpgp.verify({ message: await openpgp.createMessage({ binary: new Uint8Array(file) }), signature: await openpgp.readSignature({ binarySignature: enc.signature }), verificationKeys: key.toPublic(), expectSigned: true });
  assert.ok(sig.data);
});

const PGP_MIME = [
  "Content-Type: multipart/mixed; boundary=\"outer\"", "", "--outer",
  "Content-Type: multipart/related; boundary=\"rel\"", "", "--rel",
  "Content-Type: multipart/alternative; boundary=\"alt\"", "", "--alt",
  "Content-Type: text/plain; charset=utf-8", "", "plain version", "--alt",
  "Content-Type: text/html; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "",
  "<p>caf=E9 <img src=3D\"cid:pic@x\"></p>", "--alt--", "--rel",
  "Content-Type: image/png", "Content-ID: <pic@x>", "Content-Transfer-Encoding: base64", "", Buffer.from("\x89PNGfake", "latin1").toString("base64"), "--rel--", "--outer",
  "Content-Type: application/pdf", "Content-Disposition: attachment; filename*=utf-8''r%C3%A9sum%C3%A9.pdf", "Content-Transfer-Encoding: base64", "",
  Buffer.from("%PDF-1.4 hi").toString("base64"), "--outer--", "",
].join("\r\n");

test("PGP/MIME bodies: html picked, charset and QP decoded, parts found", () => {
  const root = parseMime(Buffer.from(PGP_MIME, "latin1"));
  const { html } = mimeBody(root);
  assert.equal(html, '<p>café <img src="cid:pic@x"></p>');
  const ls = leaves(root);
  assert.deepEqual(ls.map((p) => p.type), ["text/plain", "text/html", "image/png", "application/pdf"]);
  assert.equal(ls[2]!.cid, "pic@x");
  assert.equal(ls[3]!.filename, "résumé.pdf");
  assert.equal(ls[3]!.body.toString(), "%PDF-1.4 hi");
  assert.equal(mimeBody(parseMime(Buffer.from("Content-Type: text/plain\r\n\r\na <b>\r\n"))).html, '<div style="white-space:pre-wrap">a &lt;b&gt;\r\n</div>');
});

test("folders normalise to Letterbox types and paths", () => {
  const f = normaliseFolders([
    { ID: "p", Name: "Work", ParentID: null },
    { ID: "c", Name: "Clients", ParentID: "p" },
    { ID: "g", Name: "Deep", ParentID: "c" },
  ]);
  assert.deepEqual(f.slice(0, 6).map((x) => [x.id, x.type, x.path]), [
    ["0", "Inbox", "/Inbox"], ["8", "Drafts", "/Drafts"], ["7", "Sent", "/Sent"], ["4", "Spam", "/Spam"], ["3", "Trash", "/Trash"], ["6", "Archive", "/Archive"],
  ]);
  assert.deepEqual(f.slice(6).map((x) => [x.id, x.name, x.type, x.path]), [
    ["p", "Work", "Custom", "/Work"], ["c", "Clients", "Custom", "/Work/Clients"], ["g", "Deep", "Custom", "/Work/Clients/Deep"],
  ]);
});

test("1-based start and limit become 0-based pages", () => {
  assert.deepEqual(pageSpan(1, 50), { size: 50, pages: [0], offset: 0 });
  assert.deepEqual(pageSpan(51, 50), { size: 50, pages: [1], offset: 0 });
  assert.deepEqual(pageSpan(26, 50), { size: 50, pages: [0, 1], offset: 25 });   // straddles: two pages, sliced
  assert.deepEqual(pageSpan(201, 200), { size: 150, pages: [1, 2], offset: 50 });  // capped at 150 a page
  assert.deepEqual(pageSpan(0, 0), { size: 1, pages: [0], offset: 0 });
});

// ---------------------------------------------------------------------------------------------------------------
// A fake Proton: real SRP (go-srp's server.go) and real keys, behind a fake fetch.

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; sessions.clear(); });
const reply = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { "content-type": "application/json" } });

type Call = { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body: any };

async function fakeProton(o: { password: string; captcha?: boolean; captchaUnsolved?: number; limited?: boolean; totp?: string; twoPass?: string }) {
  const salt = randomBytes(10);
  const keySalt = randomBytes(16).toString("base64");
  const keyPass = keyPassword(o.twoPass ?? o.password, keySalt);
  const modulus = Buffer.from(MODULUS, "base64");
  const N = toInt(modulus);
  const v = modPow(2n, toInt(hashPassword(4, o.password, salt, modulus)), N);
  const userArmored = await gen("me@proton.me", keyPass);
  const user = await openpgp.decryptKey({ privateKey: await openpgp.readPrivateKey({ armoredKey: userArmored }), passphrase: keyPass });
  const addrs = [
    { ID: "addr1", Email: "Me@proton.me", DisplayName: "Me", Status: 1, Keys: [{ ID: "ak1", Primary: 1, Active: 1, ...(await tokenKey("me@proton.me", user)) }] },
    { ID: "addr2", Email: "me@pm.me", DisplayName: "Me", Status: 1, Keys: [{ ID: "ak2", Primary: 1, Active: 1, ...(await tokenKey("me@pm.me", user)) }] },
  ];
  const addrKey = await openpgp.decryptKey({ privateKey: await openpgp.readPrivateKey({ armoredKey: addrs[0]!.Keys[0]!.PrivateKey }), passphrase: String((await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: addrs[0]!.Keys[0]!.Token }), decryptionKeys: user })).data) });
  const friend = await openpgp.decryptKey({ privateKey: await openpgp.readPrivateKey({ armoredKey: await gen("friend@proton.me", "f") }), passphrase: "f" });

  const st = {
    calls: [] as Call[], b: 0n, B: Buffer.alloc(0) as Buffer, hvToken: "hv-token-123",
    uid: "", access: "", refresh: "", refreshes: 0, spent: new Set<string>(), drafts: new Map<string, any>(), attachments: new Map<string, { data: Buffer; kp: string; draft: string; name: string }>(),
    sent: [] as { id: string; body: any }[], deleted: [] as string[], messages: new Map<string, any>(), n: 0,
  };
  const newTokens = () => { st.access = `acc-${++st.n}`; st.refresh = `ref-${st.n}`; };
  const authed = (h: Record<string, string>) => h["x-pm-uid"] === st.uid && h.authorization === `Bearer ${st.access}`;

  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname.slice(0, 4), "https://mail.proton.me/api");
    const path = url.pathname.slice("/api/".length), method = init.method ?? "GET";
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, val]) => [k.toLowerCase(), val]));
    assert.equal(headers["x-pm-appversion"], APP_VERSION);
    const body = init.body instanceof FormData ? init.body : init.body ? JSON.parse(String(init.body)) : undefined;
    st.calls.push({ method, path, query: url.searchParams, headers, body });
    const route = `${method} ${path}`;

    if (route === "POST auth/v4/sessions") { assert.equal(headers["x-enforce-unauthsession"], "true"); return reply({ Code: 1000, UID: "unauth-1", AccessToken: "unauth-acc", RefreshToken: "unauth-ref" }); }
    if (route === "POST core/v4/auth/info") {
      assert.equal(headers["x-pm-human-verification-token"], undefined, "the CAPTCHA's proof goes only to the request that asked");
      assert.equal(headers["x-pm-uid"], "unauth-1");
      st.b = toInt(randomBytes(256)) % (N - 1n);
      st.B = fromInt((multiplier(N) * v + modPow(2n, st.b, N)) % N);
      return reply({ Code: 1000, Version: 4, Modulus: SIGNED_MODULUS, ServerEphemeral: st.B.toString("base64"), Salt: salt.toString("base64"), SRPSession: "srp-1" });
    }
    if (route === "POST core/v4/auth") {
      if (o.captcha && !(headers["x-pm-human-verification-token"] === st.hvToken && headers["x-pm-human-verification-token-type"] === "captcha")) {
        return reply({ Code: 9001, Error: "Human verification required", Details: { HumanVerificationToken: st.hvToken, HumanVerificationMethods: ["captcha", "email"] } }, 422);
      }
      if (o.captchaUnsolved && o.captchaUnsolved-- > 0) return reply({ Code: 12087, Error: "CAPTCHA validation failed" }, 422);
      if (o.limited) return reply({ Code: 2028, Error: "Our systems detected unusual activity targeting your account. To protect you from potential compromise, we have temporarily limited access to it." }, 422);
      const A = Buffer.from(body.ClientEphemeral, "base64");
      const u = toInt(expandHash(Buffer.concat([A, st.B])));
      const S = fromInt(modPow((toInt(A) * modPow(v, u, N)) % N, st.b, N));
      const proof = expandHash(Buffer.concat([A, st.B, S]));
      if (proof.toString("base64") !== body.ClientProof) return reply({ Code: 8002, Error: "Incorrect login credentials" }, 422);
      st.uid = "uid-1";
      newTokens();
      return reply({ Code: 1000, UID: st.uid, AccessToken: st.access, RefreshToken: st.refresh, ServerProof: expandHash(Buffer.concat([A, proof, S])).toString("base64"), PasswordMode: o.twoPass ? 2 : 1, "2FA": { Enabled: o.totp ? 1 : 0 } });
    }
    if (route === "POST auth/v4/refresh") {
      st.refreshes++;
      if (body.UID !== st.uid || body.RefreshToken !== st.refresh || st.spent.has(body.RefreshToken)) return reply({ Code: 10013, Error: "Invalid refresh token" }, 422);
      assert.equal(body.GrantType, "refresh_token");
      st.spent.add(body.RefreshToken);
      newTokens();
      return reply({ Code: 1000, UID: st.uid, AccessToken: st.access, RefreshToken: st.refresh });
    }
    if (!authed(headers)) return reply({ Code: 401, Error: "Invalid access token" }, 401);
    if (route === "POST core/v4/auth/2fa") return body.TwoFactorCode === o.totp ? reply({ Code: 1000 }) : reply({ Code: 8002, Error: "Incorrect code" }, 422);
    if (route === "DELETE core/v4/auth") { st.uid = ""; return reply({ Code: 1000 }); }
    if (route === "GET core/v4/users") return reply({ Code: 1000, User: { ID: "u", Keys: [{ ID: "uk1", PrivateKey: userArmored, Primary: 1, Active: 1 }] } });
    if (route === "GET core/v4/keys/salts") return reply({ Code: 1000, KeySalts: [{ ID: "uk1", KeySalt: keySalt }] });
    if (route === "GET core/v4/addresses") return reply({ Code: 1000, Addresses: addrs });
    if (route === "GET core/v4/labels") return reply({ Code: 1000, Labels: [{ ID: "f1", Name: "Work", ParentID: null, Type: 3 }] });
    if (route === "GET mail/v4/messages") {
      const all = [...st.messages.values()].filter((m) => m.LabelIDs.includes(url.searchParams.get("LabelID")) && m.AddressID === url.searchParams.get("AddressID"));
      const page = Number(url.searchParams.get("Page")), size = Number(url.searchParams.get("PageSize"));
      return reply({ Code: 1000, Total: all.length, Messages: all.slice(page * size, page * size + size) });
    }
    if (method === "GET" && path.startsWith("mail/v4/messages/")) {
      const m = st.messages.get(path.split("/")[3]!);
      return m ? reply({ Code: 1000, Message: m }) : reply({ Code: 2501, Error: "Message does not exist" }, 422);
    }
    if (method === "GET" && path.startsWith("mail/v4/attachments/")) {
      const a = st.attachments.get(path.split("/")[3]!);
      return a ? new Response(new Uint8Array(a.data)) : reply({ Code: 2501 }, 422);
    }
    if (route === "POST mail/v4/messages") {
      const id = `draft-${++st.n}`;
      st.drafts.set(id, body);
      return reply({ Code: 1000, Message: { ID: id } });
    }
    if (route === "POST mail/v4/attachments") {
      const f = body as FormData;
      const id = `att-${++st.n}`;
      const blob = async (k: string) => Buffer.from(await (f.get(k) as Blob).arrayBuffer());
      const kp = (await blob("KeyPackets")).toString("base64");
      st.attachments.set(id, { data: await blob("DataPacket"), kp, draft: String(f.get("MessageID")), name: String(f.get("Filename")) });
      assert.ok((await blob("Signature")).length > 0);
      return reply({ Code: 1000, Attachment: { ID: id, KeyPackets: kp } });
    }
    if (route === "GET core/v4/keys/all") {
      const email = url.searchParams.get("Email");
      if (email === "nobody@proton.me") return reply({ Code: 33102, Error: "Address does not exist" }, 422);
      if (email === "friend@proton.me") return reply({ Code: 1000, Address: { Keys: [{ PublicKey: friend.toPublic().armor(), Flags: 3, Primary: 1, Source: 0 }] }, Unverified: null, ProtonMX: true });
      return reply({ Code: 33103, Error: "External domain" }, 422);
    }
    if (method === "POST" && path.startsWith("mail/v4/messages/")) { st.sent.push({ id: path.split("/")[3]!, body }); return reply({ Code: 1000, Sent: {} }); }
    if (route === "PUT mail/v4/messages/delete") { st.deleted.push(...body.IDs); return reply({ Code: 1001, Responses: [] }); }
    if (route === "PUT mail/v4/messages/read" || route === "PUT mail/v4/messages/label") {
      return reply({ Code: 1001, Responses: body.IDs.map((ID: string) => ({ ID, Response: ID === "bad" ? { Code: 2501, Error: "Message does not exist" } : { Code: 1000 } })) });
    }
    if (route === "DELETE mail/v4/messages/empty") return reply({ Code: 1000 });
    return reply({ Code: 2000, Error: `fake has no ${route}` }, 404);
  }) as typeof fetch;

  return { st, addrKey, friend, keyPass, expire: () => { st.access = `expired-${++st.n}`; } };
}

async function signIn(step: LoginStep, answers: Partial<Record<"totp" | "mailbox-password" | "captcha", string[]>>): Promise<{ done: SignedIn; seen: LoginStep[] }> {
  const seen: LoginStep[] = [];
  while (!step.done) {
    seen.push(step);
    const a = answers[step.need]?.shift();
    assert.ok(a !== undefined, `no answer for ${step.need}`);
    step = await step.next(a);
  }
  return { done: step, seen };
}

test("sign-in: unauth session, CAPTCHA, a wrong then right TOTP; the secret keeps no password", async () => {
  const f = await fakeProton({ password: "correct horse", captcha: true, totp: "123456" });
  const { done, seen } = await signIn(await proton.login("me@proton.me", "correct horse"), { captcha: ["done"], totp: ["000000", "123 456"] });
  assert.deepEqual(seen.map((s) => !s.done && s.need), ["captcha", "totp", "totp"]);
  const cap = seen[0]!;
  assert.ok(!cap.done && cap.url === "https://verify.proton.me/?methods=captcha&token=hv-token-123");
  assert.ok(!seen[2]!.done && /didn't work/.test(seen[2]!.prompt ?? ""));
  assert.deepEqual(done.mailboxes, [{ id: "addr1", email: "me@proton.me", name: "Me" }, { id: "addr2", email: "me@pm.me", name: "Me" }]);
  assert.ok(!done.secret.includes("correct horse"));
  const s = parseSecret(done.secret);
  assert.deepEqual([s.uid, s.refresh, s.keyPass], ["uid-1", "ref-1", f.keyPass]);
  // The retry carried the CAPTCHA headers; the unauth session carried auth/info and auth.
  const authCalls = f.st.calls.filter((c) => c.path === "core/v4/auth" && c.method === "POST");
  assert.equal(authCalls.length, 2);
  assert.equal(authCalls[1]!.headers["x-pm-human-verification-token"], "hv-token-123");
  assert.equal(authCalls[1]!.headers.authorization, "Bearer unauth-acc");
});

test("sign-in: Continue before the CAPTCHA is solved shows the same check again; a limited account says what to do", async () => {
  const f = await fakeProton({ password: "pw", captcha: true, captchaUnsolved: 1 });
  const { done, seen } = await signIn(await proton.login("me@proton.me", "pw"), { captcha: ["done", "done"] });
  assert.deepEqual(seen.map((s) => !s.done && [s.need, s.url]), Array(2).fill(["captcha", "https://verify.proton.me/?methods=captcha&token=hv-token-123"]));
  assert.ok(!seen[1]!.done && /hasn't got your answer/.test(seen[1]!.prompt ?? ""));
  assert.equal(done.mailboxes.length, 2);
  assert.equal(f.st.calls.filter((c) => c.path === "auth/v4/sessions").length, 1);
  await fakeProton({ password: "pw", captcha: true, captchaUnsolved: 2 });
  await assert.rejects(signIn(await proton.login("me@proton.me", "pw"), { captcha: ["done", "done"] }), /CAPTCHA validation failed/);   // once more, not forever
  await fakeProton({ password: "pw", limited: true });
  await assert.rejects(proton.login("me@proton.me", "pw"), (e: any) => e.status === 400 && /refuses sign-ins from Letterbox/.test(e.message));
});

test("sign-in: wrong password, and the mailbox password asked for again until it unlocks", async () => {
  await fakeProton({ password: "pw", twoPass: "second" });
  await assert.rejects(proton.login("me@proton.me", "nope"), /don't match/);
  const { done, seen } = await signIn(await proton.login("me@proton.me", "pw"), { "mailbox-password": ["wrong", "second"] });
  assert.deepEqual(seen.map((s) => !s.done && s.need), ["mailbox-password", "mailbox-password"]);
  assert.ok(done.secret);
});

test("two mailboxes from one secret share one session: one refresh, both saved, both keep working", async () => {
  const f = await fakeProton({ password: "pw" });
  const { done } = await signIn(await proton.login("me@proton.me", "pw"), {});
  const saved: Record<string, string> = {};
  const a = proton.open(done.secret, "addr1", (s) => { saved.a = s; });
  const b = proton.open(done.secret, "addr2", (s) => { saved.b = s; });
  assert.equal(sessions.size, 1);
  f.expire();   // the access token dies; the refresh token is single-use
  const [fa, fb] = await Promise.all([a.folders(), b.mailboxes()]);
  assert.equal(f.st.refreshes, 1);
  assert.deepEqual(fa.map((x) => x.path).slice(-1), ["/Work"]);
  assert.equal(fb.length, 2);
  assert.ok(saved.a && saved.a === saved.b, "every save gets the same new secret");
  assert.equal(parseSecret(saved.a!).refresh, f.st.refresh);
  assert.deepEqual(await a.accountInfo(), { id: "addr1", email: "me@proton.me", name: "Me" });
  assert.deepEqual(await b.accountInfo(), { id: "addr2", email: "me@pm.me", name: "Me" });
  // Opened again from the old secret (as after a re-read), the live session still wins.
  const again = proton.open(done.secret, "addr1", (s) => { saved.a = s; });
  f.expire();
  await again.messages({ folderId: "0" });
  assert.equal(f.st.refreshes, 2);
  assert.equal(parseSecret(saved.b!).refresh, f.st.refresh);
  await proton.logout(saved.a!);
  assert.equal(sessions.size, 0);
  assert.ok(f.st.calls.some((c) => c.method === "DELETE" && c.path === "core/v4/auth"));
});

test("lists page by address; bodies, inline pictures and PGP/MIME parts decrypt", async () => {
  const f = await fakeProton({ password: "pw" });
  const { done } = await signIn(await proton.login("me@proton.me", "pw"), {});
  const box = proton.open(done.secret, "addr1", () => {});
  const enc = async (text: string) => String(await openpgp.encrypt({ message: await openpgp.createMessage({ text }), encryptionKeys: f.addrKey.toPublic() }));
  for (let i = 0; i < 60; i++) {
    f.st.messages.set(`m${i}`, { ID: `m${i}`, AddressID: "addr1", LabelIDs: i % 2 ? ["0", "5", "10"] : ["0", "5"], Subject: `s${i}`, Sender: { Name: "Ann", Address: "ann@x.com" }, ToList: [{ Name: "", Address: "me@proton.me" }], Time: 1000 + i, Unread: 1, NumAttachments: 0 });
  }
  const page = await box.messages({ folderId: "0", start: 26, limit: 50 });
  assert.deepEqual([page.length, page[0]!.id, page.at(-1)!.id], [35, "m25", "m59"]);
  assert.deepEqual(f.st.calls.filter((c) => c.path === "mail/v4/messages").map((c) => [c.query.get("Page"), c.query.get("PageSize"), c.query.get("AddressID")]), [["0", "50", "addr1"], ["1", "50", "addr1"]]);
  assert.equal(page[0]!.flagged, true);
  assert.equal(page[0]!.time, 1025000);
  const across = await box.messages({ unread: true, limit: 5 });   // LabelID 15 isn't on these fakes: nothing, no error
  assert.equal(across.length, 0);
  assert.equal(f.st.calls.at(-1)!.query.get("LabelID"), "15");

  const pic = Buffer.from("\x89PNG\r\n\x1a\nimg", "latin1");
  const pe = await encryptAttachment(pic, "p.png", f.addrKey);
  f.st.attachments.set("pic1", { data: pe.data, kp: pe.keyPackets, draft: "", name: "p.png" });
  f.st.messages.set("h1", { ID: "h1", AddressID: "addr1", LabelIDs: ["0"], Subject: "Hi", Sender: { Name: "", Address: "ann@x.com" }, ToList: [], CCList: [{ Name: "Bo", Address: "bo@x.com" }], Time: 5, MIMEType: "text/html",
    Body: await enc('<p>hi <img src="cid:pic1@x"></p>'), Attachments: [{ ID: "pic1", Name: "p.png", Size: pic.length, MIMEType: "image/png", KeyPackets: pe.keyPackets, Headers: { "content-id": "<pic1@x>" } }] });
  const m = await box.message("0", "h1");
  assert.match(m.html, /<img src="data:image\/png;base64,[^"]+">/);
  assert.deepEqual([m.from, m.cc, m.attachments.length], ["ann@x.com", "Bo <bo@x.com>", 0]);

  f.st.messages.set("t1", { ID: "t1", AddressID: "addr1", LabelIDs: ["0"], MIMEType: "text/plain", Body: await enc("a < b"), Attachments: [], Time: 1 });
  assert.equal((await box.message("0", "t1")).html, '<div style="white-space:pre-wrap">a &lt; b</div>');

  f.st.messages.set("mm", { ID: "mm", AddressID: "addr1", LabelIDs: ["0"], MIMEType: "multipart/mixed", Body: await enc(PGP_MIME), Attachments: [], Time: 1 });
  const mm = await box.message("0", "mm");
  assert.match(mm.html, /café <img src="data:image\/png;base64,/);
  assert.deepEqual(mm.attachments, [{ id: "mime.3", name: "résumé.pdf", size: 11 }]);
  const r = await box.attachment("0", "mm", "mime.3");
  assert.equal(Buffer.from(await r.arrayBuffer()).toString(), "%PDF-1.4 hi");
});

test("send: upload to a holding draft, copy to the real one, packages for Proton and outside recipients", async () => {
  const f = await fakeProton({ password: "pw" });
  const { done } = await signIn(await proton.login("me@proton.me", "pw"), {});
  const box = proton.open(done.secret, "addr1", () => {});
  const file = randomBytes(3000);
  const up = await box.upload("notes.pdf", file);
  assert.ok(Object.keys(up).every((k) => /^[A-Za-z_]{1,40}$/.test(k)) && Object.values(up).every((v) => typeof v === "string" && v.length <= 20000));
  assert.equal(up.mimeType, "application/pdf");
  await box.send({ to: "friend@proton.me", cc: "someone@gmail.com", subject: "Re: hi", html: "<p>yo</p>", attachments: [up], replyTo: "m1" });

  const [holding, real] = [...f.st.drafts.entries()];
  assert.equal(holding![0], up.draftId);
  assert.equal(real![1].ParentID, "m1");
  assert.equal(real![1].Action, 0);
  assert.deepEqual(real![1].Message.ToList, [{ Name: "", Address: "friend@proton.me" }]);
  assert.equal(real![1].Message.AddressID, "addr1");
  assert.equal(real![1].Message.Sender.Address, "me@proton.me");
  const copied = [...f.st.attachments.entries()].find(([, a]) => a.draft === real![0])!;
  assert.ok(copied);

  const { id, body } = f.st.sent[0]!;
  assert.equal(id, real![0]);
  const pkg = body.Packages[0];
  assert.equal(pkg.MIMEType, "text/html");
  assert.equal(pkg.Type, 5);
  const data = Buffer.from(pkg.Body, "base64");
  // The Proton recipient opens the body and the file with their own key.
  const inside = pkg.Addresses["friend@proton.me"];
  assert.deepEqual([inside.Type, inside.Signature], [1, 1]);
  const viaKey = await openpgp.decrypt({ message: await openpgp.readMessage({ binaryMessage: Buffer.concat([Buffer.from(inside.BodyKeyPacket, "base64"), data]) }), decryptionKeys: f.friend, verificationKeys: f.addrKey.toPublic(), expectSigned: true });
  assert.equal(viaKey.data, "<p>yo</p>");
  assert.deepEqual(await decryptAttachment(inside.AttachmentKeyPackets[copied[0]], copied[1].data, [f.friend]), file);
  // Outside: Proton gets the session keys in the clear and sends it unencrypted.
  assert.deepEqual(pkg.Addresses["someone@gmail.com"], { Type: 4, Signature: 0 });
  assert.equal(pkg.BodyKey.Algorithm, "aes256");
  const viaClear = await openpgp.decrypt({ message: await openpgp.readMessage({ binaryMessage: data }), sessionKeys: { data: Buffer.from(pkg.BodyKey.Key, "base64"), algorithm: "aes256" } });
  assert.equal(viaClear.data, "<p>yo</p>");
  const ak = pkg.AttachmentKeys[copied[0]];
  const file2 = await openpgp.decrypt({ message: await openpgp.readMessage({ binaryMessage: copied[1].data }), sessionKeys: { data: Buffer.from(ak.Key, "base64"), algorithm: ak.Algorithm }, format: "binary" });
  assert.deepEqual(Buffer.from(file2.data as Uint8Array), file);
  assert.deepEqual(f.st.deleted, [up.draftId]);   // the holding draft goes
});

test("after a restart the newer secret wins whichever mailbox opens first, and the stale record is healed", async () => {
  const f = await fakeProton({ password: "pw" });
  const { done } = await signIn(await proton.login("me@proton.me", "pw"), {});
  let fresh = "";
  const a = proton.open(done.secret, "addr1", (x) => { fresh = x; });
  f.expire();
  await a.folders();                       // rotates with only addr1 open: addr2's record still holds the spent token
  assert.equal(parseSecret(fresh).n, 1);
  sessions.clear();                        // the server restarts
  let healed = "";
  const b = proton.open(done.secret, "addr2", (x) => { healed = x; });   // the stale record opens first
  const a2 = proton.open(fresh, "addr1", () => {});
  await Promise.resolve();
  assert.equal(healed, fresh);
  await Promise.all([a2.folders(), b.mailboxes()]);
  assert.equal(f.st.refreshes, 1);         // no second refresh, and never with the spent token
  const stale = proton.open(done.secret, "addr2", (x) => { healed = x; });
  await Promise.resolve();
  assert.ok(stale && healed === fresh);
});

test("a batch that fails for some messages fails; folder actions respect the deadline", async () => {
  assert.throws(() => batchOk({ Code: 1001, Responses: [{ ID: "a", Response: { Code: 1000 } }, { ID: "b", Response: { Code: 2501, Error: "gone" } }] }), /1 message: gone/);
  batchOk({ Code: 1001, Responses: [{ ID: "a", Response: { Code: 1000 } }] });
  const f = await fakeProton({ password: "pw" });
  const { done } = await signIn(await proton.login("me@proton.me", "pw"), {});
  const box = proton.open(done.secret, "addr1", () => {});
  await box.update("read", ["ok1"]);
  await assert.rejects(box.update("read", ["ok1", "bad"]), /Message does not exist/);
  await assert.rejects(box.update("spam", ["bad"]), /didn't do that/);
  assert.deepEqual(await box.folderAction("empty", "3", Date.now() - 1), { deleted: 0, more: true });
  assert.ok(!f.st.calls.some((c) => c.path === "mail/v4/messages/empty"));
  f.st.messages.set("t", { ID: "t", AddressID: "addr1", LabelIDs: ["3"], Time: 1 });
  const gone: string[] = [];
  assert.deepEqual(await box.folderAction("empty", "3", undefined, (ids) => { gone.push(...ids); }), { deleted: 1, more: false });
  assert.deepEqual(gone, ["t"]);
  assert.equal(f.st.calls.at(-1)!.query.get("AddressID"), "addr1");
});

test("send to an address Proton doesn't know stops before any draft", async () => {
  const f = await fakeProton({ password: "pw" });
  const { done } = await signIn(await proton.login("me@proton.me", "pw"), {});
  const box = proton.open(done.secret, "addr1", () => {});
  await assert.rejects(box.send({ to: "nobody@proton.me", subject: "x", html: "x" }), /no address nobody@proton.me/);
  assert.equal(f.st.drafts.size, 0);
});
