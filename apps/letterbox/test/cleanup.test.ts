// Tests for sidebar cleanup / All Mail, category tabs & lossless filtered paging, and per-email Unsubscribe.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { classifyMail, cleanCategories, defaultCategories, moveSenderToCategory, PRIMARY_TAB } from "../server/categories.ts";
import { UserStateStore } from "../server/user-state.ts";
import {
  assertPublicHttpsUrl, executeOneClickPost, extractUnsubscribeFromHtml, isPrivateIp,
  parseMailto, parseUnsubscribeHeaders,
} from "../server/unsubscribe.ts";
import { createLetterboxServer, mergedFiltered, RecentMail, unreadNotes, type ZohoApi } from "../server/server.ts";
import { AccountStore } from "../server/accounts.ts";
import type { Mailbox, Outgoing, Summary, UnsubscribeInfo } from "../server/mail.ts";
import { Outlook } from "../server/outlook.ts";
import { Zoho } from "../server/zoho.ts";

// ---------- Category classification ----------

test("default categories route GitHub runs, April notifications, and promotions without false positives", () => {
  const cfg = defaultCategories();
  const mail = (o: Partial<Summary>): Summary => ({
    id: "1", threadId: null, threadCount: 0, folderId: "10",
    from: "Person", fromAddress: "person@example.com", to: "me@example.com",
    subject: "Hello", summary: "", time: 1000, unread: true, attachment: false, flagged: false, ...o,
  });

  // GitHub failed workflow runs & notifications
  assert.equal(classifyMail(mail({
    from: "Marobotic", fromAddress: "notifications@github.com",
    subject: "[Marobotic/marobotic-engine] Run failed: CI - main (ab12cd3)",
  }), cfg), "github");
  assert.equal(classifyMail(mail({
    from: "CI Forwarder", fromAddress: "ci@relay.example.org",
    subject: "Workflow run failed on build-windows",
  }), cfg), "github");

  // April notifications (sender name or her businesses)
  assert.equal(classifyMail(mail({
    from: "April", fromAddress: "april.biz@gmail.com", subject: "Quick question about the homepage",
  }), cfg), "april");
  assert.equal(classifyMail(mail({
    from: "FuzzNook Orders", fromAddress: "noreply@fuzznook.com", subject: "New order #401",
  }), cfg), "april");
  assert.equal(classifyMail(mail({
    from: "Stripe", fromAddress: "receipts@stripe.com", subject: "Payout sent for PetJetPals",
  }), cfg), "april");

  // The month "April" in a subject must NOT falsely match the April tab
  assert.equal(classifyMail(mail({
    from: "Chase Bank", fromAddress: "alerts@chase.com", subject: "Your April 2026 statement is ready",
  }), cfg), PRIMARY_TAB);

  // Promotional emails
  assert.equal(classifyMail(mail({
    from: "MegaStore", fromAddress: "deals@megastore.com", subject: "Spring collection",
  }), cfg), "promotions");
  assert.equal(classifyMail(mail({
    from: "Steam", fromAddress: "noreply@steampowered.com",
    subject: "An item from your wishlist is on sale now!",
  }), cfg), "promotions");
  assert.equal(classifyMail(mail({
    from: "Brand", fromAddress: "hello@em.brand.com",
    subject: "Weekend deals inside", summary: "View in browser · Unsubscribe",
  }), cfg), "promotions");

  // Transactional / security mail stays in Primary even from automated senders
  assert.equal(classifyMail(mail({
    from: "Google", fromAddress: "no-reply@accounts.google.com",
    subject: "Your verification code is 482910", summary: "Do not share this code",
  }), cfg), PRIMARY_TAB);
  assert.equal(classifyMail(mail({
    from: "PayPal", fromAddress: "service@paypal.com",
    subject: "Receipt for your payment to Acme", summary: "Thank you for your payment",
  }), cfg), PRIMARY_TAB);
  assert.equal(classifyMail(mail({
    from: "Alex", fromAddress: "alex@friend.org", subject: "Dinner tonight?",
  }), cfg), PRIMARY_TAB);
});

test("moveSenderToCategory overrides domain and promo rules cleanly", () => {
  let cfg = defaultCategories();
  const ghSpecial = {
    from: "GitHub Billing", fromAddress: "billing@github.com",
    subject: "Your invoice is ready", summary: "",
  };
  const ghNoise = {
    from: "GitHub", fromAddress: "notifications@github.com",
    subject: "Run failed: CI", summary: "",
  };
  assert.equal(classifyMail(ghSpecial, cfg), "github");
  // Pin billing@github.com to Primary while keeping other github.com mail in GitHub
  cfg = moveSenderToCategory(cfg, "billing@github.com", PRIMARY_TAB);
  assert.equal(classifyMail(ghSpecial, cfg), PRIMARY_TAB);
  assert.equal(classifyMail(ghNoise, cfg), "github");

  // Move a friend's address to April explicitly
  cfg = moveSenderToCategory(cfg, "personal@private.net", "april");
  assert.equal(classifyMail({ from: "Someone", fromAddress: "personal@private.net", subject: "Hi", summary: "" }, cfg), "april");

  // cleanCategories normalizes duplicates and enforces valid ids
  const cleaned = cleanCategories({
    tabs: [
      { id: "Primary", name: "Primary", senders: ["A@B.COM", "a@b.com"], subjects: ["Test"] },
      { id: "custom!", name: "My Tab", senders: ["x.org"], subjects: [] },
    ],
    primarySenders: [" Keep@Me.com "],
  });
  assert.equal(cleaned.tabs[0]!.id, "primary-1");
  assert.deepEqual(cleaned.tabs[0]!.senders, ["a@b.com"]);
  assert.equal(cleaned.tabs[1]!.id, "my-tab");
  assert.deepEqual(cleaned.primarySenders, ["keep@me.com"]);
});

// ---------- Lossless filtered pagination ----------

test("mergedFiltered returns every matching message across accounts with zero skips or duplicates", async () => {
  // Account A: 12 items (indices 0, 4, 9 match -> times 120, 80, 30)
  // Account B: 10 items (indices 2, 5, 8 match -> times 95, 65, 35)
  const make = (id: string, time: number, hit: boolean): Summary => ({
    id, threadId: null, threadCount: 0, folderId: "10",
    from: hit ? "April" : "GitHub", fromAddress: hit ? "april@fuzznook.com" : "notifications@github.com",
    to: "", subject: id, summary: "", time, unread: true, attachment: false, flagged: false,
  });
  const aAll = Array.from({ length: 12 }, (_, i) => make(`a${i}`, 120 - i * 10, [0, 4, 9].includes(i)));
  const bAll = Array.from({ length: 10 }, (_, i) => make(`b${i}`, 115 - i * 10, [2, 5, 8].includes(i)));
  const data: Record<string, Summary[]> = { A: aAll, B: bAll };
  const cfg = defaultCategories();

  const seen: string[] = [];
  let cursor = {};
  for (let guard = 0; guard < 10; guard++) {
    const p = await mergedFiltered(
      ["A", "B"], cursor, 2,
      (m) => classifyMail(m, cfg) === "april",
      async (acct, start, batch) => data[acct]!.slice(start - 1, start - 1 + batch),
      { batchSize: 3, maxScan: 6 },
    );
    seen.push(...p.messages.map((m) => m.id));
    if (!p.next) break;
    cursor = JSON.parse(Buffer.from(p.next, "base64url").toString("utf8"));
  }
  assert.deepEqual(seen, ["a0", "b2", "a4", "b5", "b8", "a9"]);
});

test("a sparse category tab takes two rounds, not five, and still scans 300 mails", async () => {
  const mail = (i: number): Summary => ({ id: `m${i}`, threadId: null, threadCount: 0, folderId: "10", from: "x", fromAddress: "x@y.z", to: "", subject: "", summary: "", time: 1000 - i, unread: false, attachment: false, flagged: false });
  const all = Array.from({ length: 400 }, (_, i) => mail(i));
  for (const [batchSize, calls] of [[100, ["1+100", "101+200"]], [200, ["1+200", "201+100"]]] as const) {
    const asked: string[] = [];
    const p = await mergedFiltered(["A"], {}, 50, (m) => m.id === "m299" || m.id === "m300", async (_a, start, n) => { asked.push(`${start}+${n}`); return all.slice(start - 1, start - 1 + n); }, { batchSize });
    assert.deepEqual(asked, calls);
    assert.deepEqual(p.messages.map((m) => m.id), ["m299"]);
    assert.deepEqual(JSON.parse(Buffer.from(p.next!, "base64url").toString("utf8")), { A: 301 });
  }
});

test("Primary shows a shorter first page without a second round, and pages stay in date order across mailboxes", async () => {
  const mail = (id: string, time: number): Summary => ({ id, threadId: null, threadCount: 0, folderId: "10", from: "x", fromAddress: "x@y.z", to: "", subject: "", summary: "", time, unread: false, attachment: false, flagged: false });
  // A is busy (every third mail counts), B small and old: B's old mail must not come before A's newer, unseen mail.
  const data: Record<string, Summary[]> = { A: Array.from({ length: 250 }, (_, i) => mail(`a${i}`, 10_000 - i * 10)), B: Array.from({ length: 30 }, (_, i) => mail(`b${i}`, 9_995 - i * 300)) };
  const keep = (m: Summary) => m.id.startsWith("b") || Number(m.id.slice(1)) % 3 === 0;
  const want = [...data.A!, ...data.B!].filter(keep).sort((x, y) => y.time - x.time).map((m) => m.id);
  const seen: string[] = [], rounds: number[] = [];
  for (let cursor = {}, guard = 0; guard < 20; guard++) {
    let calls = 0;
    const p = await mergedFiltered(["A", "B"], cursor, 50, keep, async (a, start, n) => { if (a === "A") calls++; return data[a]!.slice(start - 1, start - 1 + n); }, { batchSize: 100, enough: 20 });
    seen.push(...p.messages.map((m) => m.id)); rounds.push(calls);
    if (!p.next) break;
    cursor = JSON.parse(Buffer.from(p.next, "base64url").toString("utf8"));
  }
  assert.deepEqual(seen, want);
  assert.equal(rounds[0], 1);
});

test("the tabs share one look through older mail; new mail, a change in Letterbox or an error drops it", async () => {
  let ids = Array.from({ length: 350 }, (_, i) => `m${i}`), asked: number[] = [], broken = 0;
  const fetch = async (start: number, n: number) => {
    asked.push(start);
    if (start === broken) throw new Error("down");
    return ids.slice(start - 1, start - 1 + n).map((id) => ({ id }) as Summary);
  };
  const recent = new RecentMail();
  const scan = async () => { asked = []; return (await recent.page("A", 1, 300, fetch)).map((m) => m.id); };
  assert.deepEqual(await scan(), ids.slice(0, 300));
  assert.deepEqual(asked, [1, 101, 201]);
  assert.deepEqual(await scan(), ids.slice(0, 300));
  assert.deepEqual(asked, [1]);                 // the next tab: only the newest
  ids = ["new", ...ids];
  assert.deepEqual(await scan(), ids.slice(0, 300));   // shifted by one: nothing twice, nothing missing
  assert.deepEqual(asked, [1, 101, 201]);
  recent.forget("A");
  await scan();
  assert.deepEqual(asked, [1, 101, 201]);
  recent.forget("A"); broken = 201;
  await assert.rejects(scan(), /down/);
  broken = 0;
  assert.deepEqual(await scan(), ids.slice(0, 300));
  assert.deepEqual(asked, [1, 201]);
  ids = ids.slice(0, 120);
  assert.deepEqual((await new RecentMail().page("B", 1, 300, fetch)).map((m) => m.id), ids);   // a small mailbox
  assert.deepEqual((await recent.page("A", 41, 300, fetch)).map((m) => m.id), ids.slice(40));   // a later page, by cursor
});

test("new-mail alerts go on for the other mailboxes while one can't be read", async () => {
  const two = [{ id: "a", email: "a@x.y" }, { id: "b", email: "b@x.y" }], last = new Map();
  let mail: Record<string, string[] | null> = { a: ["1"], b: ["2"] };
  const read = async (a: { id: string }) => { if (!mail[a.id]) throw new Error("down"); return mail[a.id]!.map((id) => ({ id }) as Summary); };
  const keys = async (first = false) => (await unreadNotes(two, read, last, first))?.map((n) => n.key) ?? null;
  assert.deepEqual(await keys(true), ["a:1", "b:2"]);
  mail = { a: ["1", "3"], b: null };
  assert.deepEqual(await keys(), ["a:1", "a:3", "b:2"]);   // a's new mail is there, b's isn't taken as read
  last.clear();
  assert.deepEqual(await keys(), ["a:1", "a:3"]);           // after a restart
  assert.equal(await keys(true), null);
});

// ---------- Unsubscribe parsing & SSRF protection ----------

test("parseUnsubscribeHeaders handles raw RFC 5322, Zoho map, and Graph header arrays", () => {
  const raw = [
    "From: News <news@example.com>",
    "List-Unsubscribe: <mailto:unsub@example.com?subject=bye>,",
    " <https://example.com/unsub?id=42>",
    "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
    "List-Id: Weekly News <weekly.example.com>",
  ].join("\r\n");
  const info = parseUnsubscribeHeaders(raw);
  assert.deepEqual(info, {
    url: "https://example.com/unsub?id=42",
    mailto: "mailto:unsub@example.com?subject=bye",
    oneClick: true,
    listId: "Weekly News <weekly.example.com>",
    source: "header",
  });

  // Zoho raw=false object format (without One-Click)
  const zohoInfo = parseUnsubscribeHeaders({
    "List-Unsubscribe": ["<https://shop.example.org/optout>"],
  });
  assert.deepEqual(zohoInfo, { url: "https://shop.example.org/optout", source: "header" });

  // Outlook Graph internetMessageHeaders array format
  const graphInfo = parseUnsubscribeHeaders([
    { name: "Subject", value: "Sale" },
    { name: "List-Unsubscribe", value: "<mailto:leave@lists.example.net>" },
  ]);
  assert.deepEqual(graphInfo, { mailto: "mailto:leave@lists.example.net", source: "header" });

  // HTTP URL cannot be marked oneClick even if header says One-Click
  const httpOnly = parseUnsubscribeHeaders({
    "List-Unsubscribe": "<http://insecure.example.com/unsub>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });
  assert.equal(httpOnly?.oneClick, undefined);
  assert.equal(httpOnly?.url, "http://insecure.example.com/unsub");
});

test("extractUnsubscribeFromHtml finds footer unsubscribe link and skips javascript URLs", () => {
  const html = `
    <a href="https://shop.example.com/home">Shop now</a>
    <a href="javascript:alert(1)">Unsubscribe</a>
    <a href="https://shop.example.com/prefs">Manage email preferences</a>
    <footer><a href="https://shop.example.com/unsub?u=1&amp;t=abc">Unsubscribe here</a></footer>
  `;
  assert.deepEqual(extractUnsubscribeFromHtml(html), {
    url: "https://shop.example.com/unsub?u=1&t=abc",
    source: "body",
  });
  assert.equal(extractUnsubscribeFromHtml("<p>Hello world</p>"), null);
});

test("parseMailto validates addresses and decodes subject/body", () => {
  assert.deepEqual(parseMailto("mailto:unsub@lists.example.com?subject=Leave%20list&body=Please%20remove"), {
    to: "unsub@lists.example.com",
    subject: "Leave list",
    body: "Please remove",
  });
  assert.deepEqual(parseMailto("mailto:optout@example.org"), {
    to: "optout@example.org",
    subject: "Unsubscribe",
    body: "Unsubscribe",
  });
  assert.equal(parseMailto("mailto:not-an-email"), null);
  assert.equal(parseMailto("mailto:a@b.com%0d%0aBcc:evil@x.com"), null);
});

test("SSRF guard blocks loopback, private, link-local, and non-HTTPS targets", async () => {
  for (const ip of ["127.0.0.1", "10.0.0.5", "172.16.4.1", "192.168.1.2", "169.254.169.254", "100.64.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPrivateIp(ip), true, `${ip} must be private`);
  }
  assert.equal(isPrivateIp("93.184.216.34"), false);
  assert.equal(isPrivateIp("2606:2800:220:1:248:1893:25c8:1946"), false);

  const pubLookup = async () => [{ address: "93.184.216.34" }];
  const privLookup = async () => [{ address: "127.0.0.1" }];

  await assert.rejects(assertPublicHttpsUrl("http://example.com/unsub", pubLookup), /HTTPS/);
  await assert.rejects(assertPublicHttpsUrl("https://localhost/unsub", pubLookup), /non-public/);
  await assert.rejects(assertPublicHttpsUrl("https://169.254.169.254/latest", pubLookup), /private IP/);
  await assert.rejects(assertPublicHttpsUrl("https://evil.example.com/unsub", privLookup), /private network/);
  await assert.rejects(assertPublicHttpsUrl("https://user:pass@example.com/unsub", pubLookup), /credentials/);
  const ok = await assertPublicHttpsUrl("https://lists.example.com/unsub", pubLookup);
  assert.equal(ok.hostname, "lists.example.com");

  // executeOneClickPost sends RFC 8058 POST and validates redirect hops
  const seen: { url: string; method: string; body: string }[] = [];
  const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, method: init?.method ?? "GET", body: String(init?.body ?? "") });
    if (url.endsWith("/hop")) return new Response(null, { status: 307, headers: { location: "https://lists.example.com/done" } });
    if (url.endsWith("/ssrf")) return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/admin" } });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  await executeOneClickPost("https://lists.example.com/hop", { fetchFn: fakeFetch, lookupFn: pubLookup });
  assert.deepEqual(seen, [
    { url: "https://lists.example.com/hop", method: "POST", body: "List-Unsubscribe=One-Click" },
    { url: "https://lists.example.com/done", method: "POST", body: "List-Unsubscribe=One-Click" },
  ]);
  await assert.rejects(executeOneClickPost("https://lists.example.com/ssrf", { fetchFn: fakeFetch, lookupFn: pubLookup }), /private IP/);
});

// ---------- Provider support (Outlook All Mail + batch headers, Zoho headers) ----------

test("Outlook All Mail skips Spam/Trash and unsubscribeHeaders batches Graph requests", async () => {
  const realFetch = globalThis.fetch;
  const WELL: Record<string, string> = { inbox: "IN", drafts: "DR", sentitems: "SE", junkemail: "JU", deleteditems: "TR", archive: "AR", outbox: "OU" };
  let batchReqs: any[] = [];
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/token")) return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
    const u = new URL(url);
    const p = u.pathname.replace("/v1.0", "");
    const known = /^\/me\/mailFolders\/([a-z]+)$/.exec(p);
    if (known && WELL[known[1]!]) return Response.json({ id: WELL[known[1]!] });
    if (p === "/me/messages") {
      return Response.json({
        value: [
          { id: "m1", parentFolderId: "IN", from: { emailAddress: { name: "A", address: "a@x.com" } }, subject: "ok", receivedDateTime: "2026-12-01T10:00:00Z", isRead: true },
          { id: "m2", parentFolderId: "JU", from: { emailAddress: { name: "S", address: "s@x.com" } }, subject: "spam", receivedDateTime: "2026-12-01T09:00:00Z", isRead: true },
          { id: "m3", parentFolderId: "TR", from: { emailAddress: { name: "T", address: "t@x.com" } }, subject: "trash", receivedDateTime: "2026-12-01T08:00:00Z", isRead: true },
        ],
      });
    }
    if (p === "/$batch") {
      const b = JSON.parse(String(init.body));
      batchReqs = b.requests;
      return Response.json({
        responses: [
          { id: "0", status: 200, body: { internetMessageHeaders: [{ name: "List-Unsubscribe", value: "<https://news.example.com/u>" }, { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" }] } },
          { id: "1", status: 200, body: { internetMessageHeaders: [] } },
        ],
      });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const o = new Outlook({ client_id: "c", redirect_uri: "https://localhost" }, "rt");
    const all = await o.messages({ start: 1, limit: 10 });
    assert.deepEqual(all.map((m) => m.id), ["m1"]);
    const hdrs = await o.unsubscribeHeaders([{ folderId: "IN", id: "m1" }, { folderId: "IN", id: "m9" }]);
    assert.equal(batchReqs.length, 2);
    assert.deepEqual(hdrs.get("m1"), { url: "https://news.example.com/u", oneClick: true, source: "header" });
    assert.equal(hdrs.get("m9"), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Zoho unsubscribeHeaders parses headerContent from /header?raw=false", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("/oauth/v2/token")) return Response.json({ access_token: "at", expires_in: 3600 });
    if (url.endsWith("/api/accounts")) return Response.json({ data: [{ accountId: "900", primaryEmailAddress: "me@zoho.com", displayName: "Me" }] });
    if (url.includes("/folders/10/messages/1001/header")) {
      return Response.json({ data: { headerContent: { "List-Unsubscribe": ["<mailto:leave@shop.com>"] } } });
    }
    return Response.json({ data: {} });
  }) as typeof fetch;
  try {
    const z = new Zoho({ client_id: "c", client_secret: "s", refresh_token: "r" });
    const hdrs = await z.unsubscribeHeaders([{ folderId: "10", id: "1001" }]);
    assert.deepEqual(hdrs.get("1001"), { mailto: "mailto:leave@shop.com", source: "header" });
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- End-to-end server API: All Mail, Categories, Subscriptions & Unsubscribe ----------

let accountSrv: Server, appSrv: Server, base = "", web = "", dataDir = "";
const sentMails: { box: string; m: Outgoing }[] = [];
const removedMails: string[] = [];
const oneClickPosts: string[] = [];
let acctA = "", acctB = "";

before(async () => {
  accountSrv = createServer((req, res) => {
    const s = (req.headers.authorization ?? "").replace("Bearer ", "");
    if (req.url === "/account" && s === "s-me") return res.writeHead(200).end(JSON.stringify({ account: { email: "maro@marobotic.dev" } }));
    if (req.url === "/account" && s === "s-other") return res.writeHead(200).end(JSON.stringify({ account: { email: "other@example.com" } }));
    res.writeHead(401).end("{}");
  });
  await new Promise<void>((ok) => accountSrv.listen(0, "127.0.0.1", ok));

  const aMessages: Summary[] = [
    { id: "101", threadId: null, threadCount: 0, folderId: "10", from: "GitHub", fromAddress: "notifications@github.com", to: "a@zoho.com", subject: "[Marobotic/app] Run failed: CI", summary: "", time: 9000, unread: true, attachment: false, flagged: false },
    { id: "102", threadId: null, threadCount: 0, folderId: "10", from: "April", fromAddress: "april@fuzznook.com", to: "a@zoho.com", subject: "FuzzNook store update", summary: "", time: 8000, unread: true, attachment: false, flagged: false },
    { id: "103", threadId: null, threadCount: 0, folderId: "10", from: "MegaDeals", fromAddress: "deals@megadeals.com", to: "a@zoho.com", subject: "50% off flash sale!", summary: "View in browser", time: 7000, unread: true, attachment: false, flagged: false },
    { id: "104", threadId: null, threadCount: 0, folderId: "10", from: "Alex", fromAddress: "alex@friend.org", to: "a@zoho.com", subject: "Coffee tomorrow?", summary: "", time: 6000, unread: false, attachment: false, flagged: false },
    { id: "105", threadId: null, threadCount: 0, folderId: "10", from: "GitHub", fromAddress: "notifications@github.com", to: "a@zoho.com", subject: "[Marobotic/app] Run failed: Lint", summary: "", time: 5000, unread: true, attachment: false, flagged: false },
  ];
  const bMessages: Summary[] = [
    { id: "201", threadId: null, threadCount: 0, folderId: "20", from: "Weekly Digest", fromAddress: "newsletter@digest.org", to: "b@zoho.eu", subject: "This week's digest", summary: "Unsubscribe anytime", time: 8500, unread: true, attachment: false, flagged: false },
    { id: "202", threadId: null, threadCount: 0, folderId: "20", from: "PromoShop", fromAddress: "promo@shop.net", to: "b@zoho.eu", subject: "20% off everything", summary: "", time: 6500, unread: true, attachment: false, flagged: false },
  ];

  const fakeBox = (which: "a" | "b"): Mailbox => {
    const msgs = which === "a" ? aMessages : bMessages;
    return {
      mailboxes: async () => [which === "a" ? { id: "900", email: "a@zoho.com", name: "A" } : { id: "901", email: "b@zoho.eu", name: "B" }],
      accountInfo: async () => (which === "a" ? { id: "900", email: "a@zoho.com", name: "A" } : { id: "901", email: "b@zoho.eu", name: "B" }),
      folders: async () => [
        { id: which === "a" ? "10" : "20", name: "Inbox", type: "Inbox", path: "/Inbox" },
        { id: which === "a" ? "11" : "21", name: "Sent", type: "Sent", path: "/Sent" },
        { id: which === "a" ? "12" : "22", name: "Trash", type: "Trash", path: "/Trash" },
      ],
      messages: async (q) => {
        const list = q.unread ? msgs.filter((m) => m.unread) : q.flagged ? msgs.filter((m) => m.flagged) : msgs;
        return list.slice((q.start ?? 1) - 1, (q.start ?? 1) - 1 + (q.limit ?? 50));
      },
      search: async () => [],
      message: async (folderId, id) => ({
        id, folderId, from: "PromoShop", fromAddress: "promo@shop.net", to: "b@zoho.eu", cc: "", subject: "20% off", time: 6500,
        html: id === "202" ? '<p>Sale!</p><a href="https://shop.net/unsubscribe?u=9">Unsubscribe</a>' : "<p>hi</p>",
        attachments: [],
      }),
      attachment: async () => new Response(""),
      update: async () => {},
      remove: async (folderId, id) => void removedMails.push(`${which}:${folderId}/${id}`),
      countFolder: async () => 0,
      folderAction: async () => ({ deleted: 0, more: false }),
      upload: async (name) => ({ name }),
      send: async (m) => void sentMails.push({ box: which, m }),
      unsubscribeHeaders: async (items) => {
        const out = new Map<string, UnsubscribeInfo | null>();
        for (const it of items) {
          if (it.id === "101") out.set(it.id, { url: "https://github.com/unsub/1", oneClick: true, source: "header" });
          else if (it.id === "103") out.set(it.id, { mailto: "mailto:unsub@megadeals.com?subject=Stop", source: "header" });
          else if (it.id === "201") out.set(it.id, { url: "https://digest.org/unsub", oneClick: true, source: "header" });
          else out.set(it.id, null);
        }
        return out;
      },
    };
  };

  const zohoApi: ZohoApi = {
    exchange: async (code) => (code === "ca" ? "rt-a" : "rt-b"),
    revoke: async () => {},
    open: (login) => fakeBox(login.refresh_token === "rt-b" ? "b" : "a"),
  };

  web = mkdtempSync(join(tmpdir(), "lb-clean-web-"));
  dataDir = mkdtempSync(join(tmpdir(), "lb-clean-data-"));
  writeFileSync(join(web, "index.html"), "<!doctype html>LB");
  appSrv = createLetterboxServer({
    store: new AccountStore(join(dataDir, "accounts.json"), join(dataDir, "key")),
    userState: new UserStateStore(join(dataDir, "user-state.json")),
    zoho: { client_id: "cid", client_secret: "sec", redirect_uri: "https://marobotic.dev/letterbox/oauth/zoho" },
    zohoApi,
    accountUrl: `http://127.0.0.1:${(accountSrv.address() as AddressInfo).port}`,
    webDir: web,
    secure: false,
    unsubscribeLookup: async () => [{ address: "93.184.216.34" }],
    unsubscribeFetch: (async (input: string | URL) => {
      oneClickPosts.push(String(input));
      return new Response("ok", { status: 200 });
    }) as typeof fetch,
  });
  await new Promise<void>((ok) => appSrv.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(appSrv.address() as AddressInfo).port}`;

  const W = { "x-letterbox": "1", "content-type": "application/json", cookie: "lb_session=s-me" };
  for (const code of ["ca", "cb"]) {
    const { url } = await (await fetch(base + "/api/accounts/connect", { method: "POST", headers: W, body: "{}" })).json();
    const state = new URL(url).searchParams.get("state")!;
    await fetch(`${base}/oauth/zoho?code=${code}&state=${state}`, { redirect: "manual" });
  }
  const meData = await (await fetch(base + "/api/me", { headers: { cookie: "lb_session=s-me" } })).json();
  [acctA, acctB] = meData.accounts.map((a: any) => a.id);
});

after(() => {
  appSrv.closeAllConnections(); accountSrv.closeAllConnections(); appSrv.close(); accountSrv.close();
  rmSync(web, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true });
});

const H = { cookie: "lb_session=s-me" };
const W = { "x-letterbox": "1", "content-type": "application/json", ...H };
const getJson = async (p: string, h = H) => (await fetch(base + p, { headers: h })).json();
const postJson = async (p: string, body: unknown, h = W) => fetch(base + p, { method: "POST", headers: h, body: JSON.stringify(body) });

test("All mail and category tab filtering work end-to-end via /api/messages", async () => {
  const all = await getJson("/api/messages?account=all&folder=all&category=all");
  assert.equal(all.messages.length, 7);

  const primary = await getJson("/api/messages?account=all&folder=all&category=primary");
  assert.deepEqual(primary.messages.map((m: Summary) => m.id), ["104"]);

  const github = await getJson("/api/messages?account=all&folder=all&category=github");
  assert.deepEqual(github.messages.map((m: Summary) => m.id), ["101", "105"]);

  const april = await getJson("/api/messages?account=all&folder=all&category=april");
  assert.deepEqual(april.messages.map((m: Summary) => m.id), ["102"]);

  const promo = await getJson("/api/messages?account=all&folder=all&category=promotions");
  assert.deepEqual(promo.messages.map((m: Summary) => m.id), ["201", "103", "202"]);

  // Move alex@friend.org to April and verify /api/categories persists + immediately affects classification
  const moved = await (await postJson("/api/categories", { action: "move", sender: "alex@friend.org", tab: "april" })).json();
  assert.ok(moved.tabs.find((t: any) => t.id === "april").senders.includes("alex@friend.org"));
  const aprilAfter = await getJson("/api/messages?account=all&folder=all&category=april");
  assert.deepEqual(aprilAfter.messages.map((m: Summary) => m.id), ["102", "104"]);

  // Persisted to disk on UserStateStore
  const reloaded = new UserStateStore(join(dataDir, "user-state.json"));
  assert.ok(reloaded.getCategories("maro@marobotic.dev").tabs.find((t) => t.id === "april")!.senders.includes("alex@friend.org"));

  // Reset restores defaults
  await postJson("/api/categories", { action: "reset" });
  const primaryAgain = await getJson("/api/messages?account=all&folder=all&category=primary");
  assert.deepEqual(primaryAgain.messages.map((m: Summary) => m.id), ["104"]);

  // /api/folder readall works on folder=all
  assert.equal((await postJson("/api/folder", { action: "readall", account: "all", folder: "all" })).status, 200);
});

test("Subscriptions scanner groups by email account and /api/unsubscribe executes one-click, mailto, web, and bulk+trash", async () => {
  const scan = await getJson("/api/subscriptions?account=all");
  assert.equal(scan.errors.length, 0);
  // Expect 4 subscribed services across the 2 accounts:
  // a@zoho.com: notifications@github.com (2 emails, one-click), deals@megadeals.com (1 email, mailto)
  // b@zoho.eu: newsletter@digest.org (1 email, one-click), promo@shop.net (1 email, HTML body url fallback)
  assert.equal(scan.services.length, 4);
  const byKey = new Map<string, any>(scan.services.map((s: any) => [`${s.accountEmail}:${s.sender}`, s]));
  assert.equal(byKey.get("a@zoho.com:notifications@github.com").count, 2);
  assert.equal(byKey.get("a@zoho.com:notifications@github.com").method, "one-click");
  assert.equal(byKey.get("a@zoho.com:deals@megadeals.com").method, "mailto");
  assert.equal(byKey.get("b@zoho.eu:newsletter@digest.org").method, "one-click");
  assert.equal(byKey.get("b@zoho.eu:promo@shop.net").method, "url");
  assert.equal(byKey.get("b@zoho.eu:promo@shop.net").source, "body");

  // Single-account query returns only that email's services
  const onlyB = await getJson(`/api/subscriptions?account=${acctB}`);
  assert.deepEqual(onlyB.services.map((s: any) => s.sender).sort(), ["newsletter@digest.org", "promo@shop.net"]);

  // Bulk unsubscribe across all 4 services with trashExisting=true
  sentMails.length = 0;
  removedMails.length = 0;
  oneClickPosts.length = 0;
  const r = await (await postJson("/api/unsubscribe", { items: scan.services, trashExisting: true })).json();
  const resBySender = new Map<string, any>(r.results.map((x: any) => [x.sender, x]));
  assert.equal(resBySender.get("notifications@github.com").status, "unsubscribed");
  assert.equal(resBySender.get("notifications@github.com").method, "one-click");
  assert.equal(resBySender.get("notifications@github.com").trashed, 2);
  assert.equal(resBySender.get("deals@megadeals.com").status, "unsubscribed");
  assert.equal(resBySender.get("deals@megadeals.com").method, "mailto");
  assert.equal(resBySender.get("newsletter@digest.org").status, "unsubscribed");
  assert.equal(resBySender.get("promo@shop.net").status, "open");
  assert.equal(resBySender.get("promo@shop.net").url, "https://shop.net/unsubscribe?u=9");

  // Verify real side effects: 2 RFC 8058 POSTs, 1 mailto email sent from account A, 4 emails moved to Trash
  assert.deepEqual(oneClickPosts.sort(), ["https://digest.org/unsub", "https://github.com/unsub/1"]);
  assert.equal(sentMails.length, 1);
  assert.equal(sentMails[0]!.box, "a");
  assert.equal(sentMails[0]!.m.to, "unsub@megadeals.com");
  assert.equal(sentMails[0]!.m.subject, "Stop");
  assert.equal(removedMails.length, 4);

  // Subsequent scan remembers unsubscribed status
  const afterScan = await getJson("/api/subscriptions?account=all");
  const ghAfter = afterScan.services.find((s: any) => s.sender === "notifications@github.com");
  assert.ok(ghAfter.unsubscribedAt > 0);
  assert.equal(ghAfter.stillEmailing, false);

  // Other user cannot inspect or unsubscribe Maro's accounts
  const otherW = { "x-letterbox": "1", "content-type": "application/json", cookie: "lb_session=s-other" };
  assert.equal((await fetch(`${base}/api/subscriptions?account=${acctA}`, { headers: { cookie: "lb_session=s-other" } })).status, 404);
  assert.equal((await postJson("/api/unsubscribe", { items: [{ account: acctA, sender: "deals@megadeals.com", mailto: "mailto:x@y.com" }] }, otherW)).status, 404);
});
