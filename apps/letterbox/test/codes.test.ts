import { test } from "node:test";
import assert from "node:assert/strict";
import { domainOf, findCode, findLink, FRESH_MS, htmlToText, readMail, RecentCodes } from "../server/codes.ts";
import type { Mailbox, Message, Summary } from "../server/mail.ts";

const mail = (body: string) => `<html><head><style>.x{color:#123456}</style></head><body>${body}</body></html>`;

test("codes in the mails sites really send", () => {
  const cases: [string, string, string | undefined][] = [
    ["Your Instagram code", mail(`<p>Hi maro,</p><p>Someone tried to log in to your account. If this was you, please use the following code to confirm your identity:</p><p style="font-size:32px"><b>482913</b></p><p>If this wasn't you, reset your password.</p>`), "482913"],
    ["482913 is your Facebook confirmation code", mail(`<p>Thanks for starting the sign up.</p>`), "482913"],
    ["Verify your email", mail(`<table><tr><td>Your verification code is:</td></tr><tr><td>731 552</td></tr></table>`), "731552"],
    ["Sign in to Example", mail(`<div>Enter this code to sign in: <strong>K7Q2RX</strong>. It expires in 10 minutes.</div>`), "K7Q2RX"],
    ["Your Steam account: Access from new device", mail(`<p>Here is the Steam Guard code you need to login to account maro:</p><p>F4J9P</p>`), "F4J9P"],
    ["Código de verificación", mail(`<p>Tu código es 5830 y vence en 5 minutos.</p>`), "5830"],
    ["Your one-time passcode", mail(`<p>Order #889912 shipped.</p><p>Your one-time passcode: 204871</p><p>© 2026 Shop Inc, 123 Main St.</p>`), "204871"],
    ["Your confirmation code", mail(`<p>To verify your account is safe, please use the following code to enable your new device — it will expire in 30 minutes:</p><p>a93c07</p><p>That wasn't me!</p><p>If the above sign-in attempt wasn't you, please <a href="https://mailtrack.ex.com/ls/click?upn=1">reset your password</a>.</p>`), "a93c07"],
    ["Out for delivery: \"Headphones\"", mail(`<p>Your package is out for delivery!</p><p>Your one-time password is 905172</p>`), undefined],
    ["Your secure link to Claude is here", mail(`<p>Click the button below to finish signing in.</p><a href="https://claude.ai/magic-link#abc">Sign in</a><p>Anthropic, PBC</p><p>548 Market St, PMB 90375, San Francisco, CA 94104</p>`), undefined],
    ["Security incident affecting your data", mail(`<p>We detected unauthorized access to a login database.</p><p>Example SAS, 12 rue X, 75002 Paris, France</p>`), undefined],
  ];
  for (const [subject, html, want] of cases) assert.equal(readMail(subject, html).code, want, subject);
});

test("no code where there's only a number that is something else", () => {
  assert.equal(findCode("Your order is confirmed", htmlToText(mail(`<p>Order number: 4471829</p><p>Total $1234.00</p><p>Call us at 555 123 4567</p>`))), undefined);
  assert.equal(findCode("Security alert", htmlToText(mail(`<p>We noticed a new sign-in on Dec 18, 2026.</p><p>© 2026 Example</p>`))), undefined);
  assert.equal(findCode("Login link", "Use the button to log in.\nAccount ID: 99123881"), undefined);
  // a newsletter: no verification words, nothing read at all
  assert.deepEqual(readMail("Our December deals", mail(`<p>Save 2000 points with code SAVE20</p><a href="https://shop.example.com/deals">Shop now</a>`)), {});
});

test("the verification button is the link, not unsubscribe or the logo", () => {
  const html = mail(`
    <a href="https://example.com"><img src="logo.png" alt="Example"></a>
    <p>Confirm your email address to finish signing up.</p>
    <a href="https://click.mailer.example.com/ls/click?upn=abc&amp;x=1" style="background:#00f">Confirm email</a>
    <p>Or paste this link: <a href="https://example.com/verify?token=abc123">https://example.com/verify?token=abc123</a></p>
    <a href="https://example.com/unsubscribe?u=1">Unsubscribe</a> <a href="https://example.com/privacy">Privacy</a>`);
  assert.deepEqual(findLink(html), { link: "https://click.mailer.example.com/ls/click?upn=abc&x=1", linkText: "Confirm email" });
  assert.equal(readMail("Confirm your email", html).link, "https://click.mailer.example.com/ls/click?upn=abc&x=1");
});

test("a magic sign-in link with a bare address works too; 'wasn't you' links never", () => {
  const html = mail(`<p>Click below to sign in to Slack.</p>
    <a href="https://example.slack.com/z-app-123?t=xyz">Sign in to Slack</a>
    <a href="https://slack.com/account/secure">Wasn't you? Secure your account</a>`);
  assert.deepEqual(findLink(html), { link: "https://example.slack.com/z-app-123?t=xyz", linkText: "Sign in to Slack" });
  assert.equal(findLink(mail(`<a href="https://ex.com/wasnt-me">Not you? Let us know</a>`)), undefined);
  assert.equal(findLink(mail(`<p>If this wasn't you, please <a href="https://ex.com/reset?token=1">reset your password</a></p>`)), undefined);
  assert.equal(findLink(mail(`<p>Haz clic en el botón.</p><a href="https://claude.ai/magic-link#x">Iniciar sesión</a>`))?.link, "https://claude.ai/magic-link#x");
  assert.equal(findLink(mail(`<a href="https://ex.com/blog">Read our blog</a>`)), undefined);
});

test("hidden preheader text and entities", () => {
  assert.equal(htmlToText(`<div style="display:none">preview 999999</div><p>Code&nbsp;is&#58; 12&#x33;456</p>`), "Code is: 123456");
  assert.equal(domainOf("No-Reply@Accounts.Example.COM"), "accounts.example.com");
});

function fakeBox(mails: { id: string; from: string; subject: string; html: string; age: number }[], now: number) {
  const opened: string[] = [];
  let listed = 0;
  const box = {
    async messages(): Promise<Summary[]> {
      listed++;
      return mails.map((m) => ({ id: m.id, threadId: null, threadCount: 1, folderId: "in", from: "Ex", fromAddress: m.from, to: "me@x", subject: m.subject, summary: "", time: now - m.age, unread: true, attachment: false, flagged: false }));
    },
    async message(_f: string, id: string): Promise<Message> {
      opened.push(id);
      const m = mails.find((x) => x.id === id)!;
      return { id, folderId: "in", from: "Ex", fromAddress: m.from, to: "me@x", cc: "", subject: m.subject, time: now - m.age, html: m.html, attachments: [] };
    },
  } as unknown as Mailbox;
  return { box, opened, listed: () => listed };
}

test("recent codes: only fresh Inbox mail, each opened once, used ones gone, listed at most every few seconds", async () => {
  let now = 1_000_000_000;
  const f = fakeBox([
    { id: "a", from: "noreply@example.com", subject: "Your code", html: mail("<p>Your code is 111222</p>"), age: 60_000 },
    { id: "b", from: "news@shop.com", subject: "Deals", html: mail("<p>Hello</p>"), age: 60_000 },
    { id: "c", from: "noreply@old.com", subject: "Your code", html: mail("<p>Your code is 333444</p>"), age: FRESH_MS + 1 },
  ], now);
  const r = new RecentCodes(4000, () => now);
  const boxes = [{ id: "acc1", mailbox: f.box, inbox: async () => "in" }];
  const list = await r.list("me@x", boxes);
  assert.deepEqual(list.map((c) => [c.key, c.code, c.domain]), [["acc1:a", "111222", "example.com"]]);
  assert.deepEqual(f.opened.sort(), ["a", "b"]);
  await r.list("me@x", boxes);
  assert.equal(f.listed(), 1, "asked again within 4s: the same answer, no new listing");
  now += 5000;
  await r.list("me@x", boxes);
  assert.equal(f.listed(), 2);
  assert.deepEqual(f.opened.sort(), ["a", "b"], "a mail is opened only once");
  r.markUsed("me@x", "acc1:a");
  assert.deepEqual(await r.list("me@x", boxes), []);
  now += 5000;
  assert.deepEqual(await r.list("me@x", boxes), [], "a used code stays gone");
  assert.equal((await r.list("other@x", boxes)).length, 1, "used is per person");
});

test("a mailbox that fails is skipped, the rest still answer", async () => {
  const now = 1_000_000_000;
  const ok = fakeBox([{ id: "a", from: "x@ex.com", subject: "Verify", html: mail("<p>Your verification code: 9081</p>"), age: 1000 }], now);
  const bad = { messages: async () => { throw new Error("down"); } } as unknown as Mailbox;
  const r = new RecentCodes(4000, () => now);
  const list = await r.list("me@x", [{ id: "b1", mailbox: bad, inbox: async () => "in" }, { id: "b2", mailbox: ok.box, inbox: async () => "in" }]);
  assert.deepEqual(list.map((c) => c.code), ["9081"]);
});
