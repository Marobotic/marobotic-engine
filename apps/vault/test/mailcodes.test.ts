import { test } from "node:test";
import assert from "node:assert/strict";
import { ago, fetchMailCodes, learn, mailFor, markMailUsed, type MailCode } from "../src/mailcodes.ts";

const T = 1_000_000;
const mail = (o: Partial<MailCode> & { key: string; domain: string }): MailCode =>
  ({ from: "X", fromAddress: `x@${o.domain}`, subject: "s", time: T, ...o });

test("a mail belongs to its sender's site, and to a site sharing its sign-in", () => {
  const list = [
    mail({ key: "a", domain: "accounts.namecheap.com", code: "a93c07" }),
    mail({ key: "b", domain: "mail.youtube.com", code: "111222", time: T - 1 }),
  ];
  assert.deepEqual(mailFor("https://www.namecheap.com/myaccount/login", list).map((h) => [h.key, h.matched]), [["a", true], ["b", false]]);
  assert.deepEqual(mailFor("https://accounts.google.com/signin", list).map((h) => [h.key, h.matched]), [["b", true], ["a", false]]);
});

test("a link is offered only on its own site: by sender, or by where it points; never its address", () => {
  const claude = mail({ key: "c", domain: "mail.anthropic.com", link: "https://claude.ai/magic-link#x", linkText: "Sign in" });
  const [hit] = mailFor("https://claude.ai/login", [claude]);
  assert.deepEqual(hit, { key: "c", from: "X", domain: "mail.anthropic.com", subject: "s", time: T, matched: true, hasLink: true, linkText: "Sign in" });
  assert.ok(!("link" in hit!));
  assert.deepEqual(mailFor("https://evil.example/login", [claude]), [], "no code, and a stranger's link is never offered");
  const phish = mail({ key: "p", domain: "paypal.com", link: "https://www.paypal.com/verify?t=1", code: "123456" });
  assert.deepEqual(mailFor("https://paypa1.com/", [phish]).map((h) => [h.matched, h.hasLink, h.code]), [[false, false, "123456"]],
    "a look-alike page gets the code marked as another site's, without the link");
});

test("a code used on another site is learned for that site", () => {
  const m = mail({ key: "s", domain: "sendgrid.net", code: "4455" });
  const pairs = learn({}, "https://shop.example.com/verify", m);
  assert.deepEqual(pairs, { "sendgrid.net": ["example.com"] });
  assert.equal(mailFor("https://example.com/", [m], pairs)[0]!.matched, true);
  assert.equal(mailFor("https://other.com/", [m], pairs)[0]!.matched, false);
  assert.equal(learn(pairs, "https://example.com/", m), pairs, "already known: unchanged");
  const withLink = { ...m, link: "https://u.sendgrid.net/ls/click?x=1", linkText: "Verify" };
  assert.deepEqual(mailFor("https://example.com/", [withLink], pairs).map((h) => [h.matched, h.hasLink]), [[true, false]],
    "a learned sender's codes count, its links never");
  const tracked = mail({ key: "t", domain: "example.com", link: "https://u.sendgrid.net/ls/click?x=1", linkText: "Verify" });
  assert.equal(mailFor("https://example.com/", [tracked])[0]!.linkHost, "u.sendgrid.net", "a link going elsewhere says where");
});

test("Letterbox is asked with the session; anything wrong is just no codes", async () => {
  const seen: string[] = [];
  const ok = (async (url: string, init: RequestInit) => {
    seen.push(`${init.method ?? "GET"} ${url} ${(init.headers as Record<string, string>).authorization} ${(init.headers as Record<string, string>)["x-letterbox"] ?? ""} ${init.body ?? ""}`);
    return new Response(JSON.stringify({ codes: [mail({ key: "a", domain: "x.com", code: "1234" })] }));
  }) as unknown as typeof fetch;
  assert.equal((await fetchMailCodes("s1", ok)).length, 1);
  await markMailUsed("s1", "acc:1", ok);
  assert.deepEqual(seen, [
    "GET https://marobotic.dev/letterbox/api/codes Bearer s1  ",
    `POST https://marobotic.dev/letterbox/api/codes/used Bearer s1 1 {"key":"acc:1"}`,
  ]);
  assert.deepEqual(await fetchMailCodes("s1", (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch), []);
  assert.deepEqual(await fetchMailCodes("s1", (async () => { throw new Error("offline"); }) as unknown as typeof fetch), []);
  assert.equal(ago(T - 30_000, T), "just now");
  assert.equal(ago(T - 3 * 60_000, T), "3 min ago");
});
