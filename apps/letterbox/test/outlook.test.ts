// The Outlook provider against a stand-in for Microsoft's token endpoint and Graph (global fetch replaced).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Outlook, exchange } from "../server/outlook.ts";

const app = { client_id: "cid", client_secret: "sec", redirect_uri: "https://x/oauth/microsoft" };
type Call = { method: string; url: string; body: any; headers: Record<string, string> };
let calls: Call[] = [];
let route: (c: Call) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | undefined;
let refreshes = 0;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  refreshes = 0;
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const raw = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const c: Call = { method: init.method ?? "GET", url, body: raw, headers: (init.headers ?? {}) as Record<string, string> };
    calls.push(c);
    if (url.endsWith("/oauth2/v2.0/token")) {
      refreshes++;
      if (raw.refresh_token === "dead") return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: `at-${refreshes}`, refresh_token: `rt-${refreshes}`, expires_in: 3600 });
    }
    const r = route(c) ?? { status: 404, json: { error: { code: "NotFound", message: `no route ${c.method} ${url}` } } };
    if (r.text !== undefined) return new Response(r.text, { status: r.status ?? 200, headers: r.headers });
    return new Response(r.status === 204 ? null : JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json", ...r.headers } });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });
const G = "https://graph.microsoft.com/v1.0";
const WELL = { inbox: "IN", drafts: "DR", sentitems: "SE", junkemail: "JU", deleteditems: "TR", archive: "AR", outbox: "OU" } as Record<string, string>;
const graph = (c: Call) => {
  const u = new URL(c.url);
  const p = u.pathname.replace("/v1.0", "");
  const known = /^\/me\/mailFolders\/([a-z]+)$/.exec(p);
  if (known && WELL[known[1]!]) return { json: { id: WELL[known[1]!] } };
  if (p === "/me") return { json: { id: "u1", displayName: "Me", mail: "Me@Outlook.com" } };
  return undefined;
};

test("the code becomes a refresh token; a refresh rotates it and saves the new one, once for calls at the same time", async () => {
  route = graph;
  assert.equal(await exchange(app, "code", "verifier"), "rt-1");
  assert.equal(calls.at(-1)!.body.code_verifier, "verifier");
  assert.equal(calls.at(-1)!.body.client_secret, "sec");
  const saved: string[] = [];
  const o = new Outlook(app, "rt-0", (s) => saved.push(s));
  await Promise.all([o.accountInfo(), o.api("GET", "/me"), o.api("GET", "/me")]);
  assert.equal(refreshes, 2, "one refresh for all three calls (plus the exchange)");
  assert.deepEqual(saved, ["rt-2"]);
  const sent = calls.find((c) => c.url.startsWith(G))!;
  assert.equal(sent.headers.authorization, "Bearer at-2");
  assert.match(sent.headers.prefer!, /IdType="ImmutableId"/);
  assert.deepEqual(await o.accountInfo(), { id: "u1", email: "me@outlook.com", name: "Me" });
  await assert.rejects(new Outlook(app, "dead").accountInfo(), /Microsoft signed this account out/);
});

test("folders: system ones get Letterbox's names and paths wherever they are, the rest keep theirs under their parent", async () => {
  route = (c) => graph(c) ?? (c.url.includes("/me/mailFolders?") && !c.url.endsWith("page=2") ? { json: { value: [
    { id: "IN", displayName: "Boîte de réception", childFolderCount: 1 },
    { id: "JU", displayName: "Junk Email", childFolderCount: 0 },
    { id: "C1", displayName: "Receipts", childFolderCount: 0 },
  ], "@odata.nextLink": `${G}/me/mailFolders?page=2` } }
    : c.url.endsWith("page=2") ? { json: { value: [{ id: "TR", displayName: "Deleted Items", childFolderCount: 0 }] } }
    : c.url.includes("/mailFolders/IN/childFolders") ? { json: { value: [{ id: "C2", displayName: "Bills/2026", childFolderCount: 0 }] } }
    : undefined);
  const f = await new Outlook(app, "rt").folders();
  assert.deepEqual(f.map((x) => [x.id, x.name, x.type, x.path]), [
    ["IN", "Inbox", "Inbox", "/Inbox"], ["C2", "Bills/2026", "Custom", "/Inbox/Bills-2026"],
    ["JU", "Spam", "Spam", "/Spam"], ["C1", "Receipts", "Custom", "/Receipts"], ["TR", "Trash", "Trash", "/Trash"],
  ]);
});

const mail = (id: string, folder: string, extra: object = {}) => ({
  id, conversationId: "cv", parentFolderId: folder, from: { emailAddress: { name: "Bee", address: "b@y.org" } },
  toRecipients: [{ emailAddress: { name: "Me", address: "me@outlook.com" } }], subject: `s${id}`, bodyPreview: "  hello\n there ",
  receivedDateTime: "2026-11-28T10:00:00Z", isRead: false, hasAttachments: true, flag: { flagStatus: "flagged" }, ...extra,
});

test("lists: a folder pages with $skip; unread over all folders drops Spam and Trash; the filter starts with receivedDateTime", async () => {
  route = (c) => graph(c) ?? (c.url.includes("/mailFolders/IN/messages") ? { json: { value: [mail("m1", "IN")] } }
    : c.url.includes("/me/messages?") ? { json: { value: [mail("m2", "IN"), mail("m3", "JU"), mail("m4", "TR"), mail("m5", "C1")] } } : undefined);
  const o = new Outlook(app, "rt");
  const [m] = await o.messages({ folderId: "IN", start: 51, limit: 50 });
  assert.deepEqual(m, {
    id: "m1", threadId: "cv", threadCount: 0, folderId: "IN", from: "Bee", fromAddress: "b@y.org", to: "Me <me@outlook.com>",
    subject: "sm1", summary: "hello there", time: Date.parse("2026-11-28T10:00:00Z"), unread: true, attachment: true, flagged: true,
  });
  const q = new URL(calls.find((c) => c.url.includes("/mailFolders/IN/messages"))!.url).searchParams;
  assert.equal(q.get("$skip"), "50");
  assert.equal(q.get("$top"), "50");
  assert.equal(q.get("$orderby"), "receivedDateTime desc");
  const unread = await o.messages({ unread: true });
  assert.deepEqual(unread.map((x) => x.id), ["m2", "m5"]);
  const uq = new URL([...calls].reverse().find((c) => c.url.includes("/me/messages?"))!.url).searchParams;
  assert.equal(uq.get("$filter"), "receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false");
  await o.messages({ flagged: true });
  assert.match(new URL(calls.at(-1)!.url).searchParams.get("$filter")!, /^receivedDateTime ge .* and flag\/flagStatus eq 'flagged'$/);
  await assert.rejects(o.messages({ folderId: "bad id" }), /bad id/);
});

test("search walks nextLink and slices; quotes in the query can't break out", async () => {
  route = (c) => graph(c) ?? (c.url.includes("%24search") ? { json: { value: [mail("a", "IN"), mail("b", "IN")], "@odata.nextLink": `${G}/me/messages?next=1` } }
    : c.url.includes("next=1") ? { json: { value: [mail("c", "IN")] } } : undefined);
  const r = await new Outlook(app, "rt").search('say "hi"', 2, 2);
  assert.deepEqual(r.map((m) => m.id), ["b", "c"]);
  assert.equal(new URL(calls.find((c) => c.url.includes("%24search"))!.url).searchParams.get("$search"), '"say  hi "');
});

test("a message: the html body, inline pictures as data: URLs, files listed without the inline ones", async () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
  route = (c) => graph(c) ?? (c.url.includes("/attachments/att2") ? { json: { contentId: "<pic1>", contentType: "image/png", contentBytes: png } }
    : c.url.includes("/attachments?") ? { json: { value: [{ id: "att1", name: "a.pdf", size: 10, isInline: false }, { id: "att2", name: "p.png", size: 8, isInline: true }] } }
    : c.url.includes("/me/messages/m1?") ? { json: { ...mail("m1", "IN"), ccRecipients: [], body: { contentType: "html", content: '<img src="cid:pic1">' } } } : undefined);
  const m = await new Outlook(app, "rt").message("IN", "m1");
  assert.equal(m.html, `<img src="data:image/png;base64,${png}">`);
  assert.deepEqual(m.attachments, [{ id: "att1", name: "a.pdf", size: 10 }]);
  assert.equal(m.to, "Me <me@outlook.com>");
});

test("actions go in one $batch: read, star, spam, out of spam", async () => {
  route = (c) => graph(c) ?? (c.url.endsWith("/$batch") ? { json: { responses: c.body.requests.map((r: any) => ({ id: r.id, status: 200 })) } } : undefined);
  const o = new Outlook(app, "rt");
  await o.update("read", ["m1", "m2"]);
  await o.update("important", ["m1"]);
  await o.update("spam", ["m1"]);
  await o.update("notspam", ["m1"]);
  const reqs = calls.filter((c) => c.url.endsWith("/$batch")).map((c) => c.body.requests.map((r: any) => [r.method, r.url, r.body]));
  assert.deepEqual(reqs, [
    [["PATCH", "/me/messages/m1", { isRead: true }], ["PATCH", "/me/messages/m2", { isRead: true }]],
    [["PATCH", "/me/messages/m1", { flag: { flagStatus: "flagged" } }]],
    [["POST", "/me/messages/m1/move", { destinationId: "junkemail" }]],
    [["POST", "/me/messages/m1/move", { destinationId: "inbox" }]],
  ]);
});

test("delete moves to Deleted Items; forever uses permanentDelete", async () => {
  route = (c) => graph(c) ?? (c.url.endsWith("/move") || c.url.endsWith("/permanentDelete") ? { status: 201, json: {} } : undefined);
  const o = new Outlook(app, "rt");
  await o.remove("IN", "m1", false);
  await o.remove("TR", "m1", true);
  const [move, perm] = calls.filter((c) => c.url.startsWith(G) && c.method === "POST");
  assert.deepEqual([move!.url, move!.body], [`${G}/me/messages/m1/move`, { destinationId: "deleteditems" }]);
  assert.equal(perm!.url, `${G}/me/messages/m1/permanentDelete`);
});

test("send: plain mail in one call; with a file or as a reply, a draft that is cleaned up if sending fails", async () => {
  let failSend = false;
  route = (c) => graph(c) ?? (c.url.endsWith("/sendMail") ? { status: 202, json: {} }
    : c.url.endsWith("/createReply") ? { status: 201, json: { id: "d1" } }
    : c.url === `${G}/me/messages` && c.method === "POST" ? { status: 201, json: { id: "d2" } }
    : c.url.endsWith("/attachments") ? { status: 201, json: {} }
    : c.url.endsWith("/send") ? (failSend ? { status: 500, json: { error: { message: "boom" } } } : { status: 202, json: {} })
    : c.method === "PATCH" || c.method === "DELETE" ? { status: 200, json: {} } : undefined);
  const o = new Outlook(app, "rt");
  await o.send({ to: "b@y.org,c@z.net", cc: "d@w.org", subject: "Hi", html: "<p>x</p>" });
  const plain = calls.find((c) => c.url.endsWith("/sendMail"))!.body;
  assert.deepEqual(plain.message.toRecipients, [{ emailAddress: { address: "b@y.org" } }, { emailAddress: { address: "c@z.net" } }]);
  assert.deepEqual(plain.message.body, { contentType: "HTML", content: "<p>x</p>" });
  assert.equal(plain.saveToSentItems, true);

  const up = await o.upload("f.txt", Buffer.from("hello"));
  assert.equal(up.name, "f.txt");
  await o.send({ to: "b@y.org", subject: "Re: x", html: "<p>r</p>", replyTo: "m1", attachments: [up] });
  assert.ok(calls.some((c) => c.url === `${G}/me/messages/m1/createReply`));
  assert.equal(calls.find((c) => c.method === "PATCH" && c.url.endsWith("/d1"))!.body.subject, "Re: x");
  assert.equal(calls.find((c) => c.url.endsWith("/d1/attachments"))!.body.contentBytes, Buffer.from("hello").toString("base64"));
  assert.ok(calls.some((c) => c.url.endsWith("/d1/send")));
  await assert.rejects(o.send({ to: "b@y.org", subject: "x", html: "x", attachments: [up] }), /Attach it again/, "sent files are let go");

  failSend = true;
  const up2 = await o.upload("g.txt", Buffer.from("x"));
  await assert.rejects(o.send({ to: "b@y.org", subject: "x", html: "x", attachments: [up2] }), /boom/);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/d2")), "the draft is deleted");
  await assert.rejects(new Outlook(app, "rt").send({ to: "b@y.org", subject: "x", html: "x", attachments: [{ name: "h", ref: "nope" }] }), /Attach it again/);
});
