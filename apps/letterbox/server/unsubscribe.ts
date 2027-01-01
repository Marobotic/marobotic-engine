// Subscription discovery and safe unsubscribing across all mail providers:
//   1. RFC 2369 / RFC 8058 List-Unsubscribe + List-Unsubscribe-Post header parsing
//   2. HTML body unsubscribe link fallback for newsletters without headers
//   3. SSRF-safe HTTPS validator and RFC 8058 one-click POST executor
//   4. Per-account service grouping and batch unsubscribe runner
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Folder, Mailbox, Summary, UnsubscribeInfo } from "./mail.ts";
import { looksPromotional } from "./categories.ts";
import type { UnsubscribedRecord } from "./user-state.ts";

export type SubscriptionService = {
  account: string;
  accountEmail: string;
  sender: string;
  name: string;
  domain: string;
  count: number;
  latestTime: number;
  latestSubject: string;
  sampleId: string;
  sampleFolderId: string;
  messageIds: { id: string; folderId: string }[];
  method: "one-click" | "mailto" | "url";
  oneClick: boolean;
  url?: string;
  mailto?: string;
  source: "header" | "body";
  unsubscribedAt?: number;
  unsubscribedMethod?: "one-click" | "mailto" | "url";
  stillEmailing?: boolean;
};

const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'" };
const decodeEntities = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|#x27);/gi, (m) => ENTITIES[m.toLowerCase()] ?? m);

/** Unfolds RFC 5322 raw headers into a lowercase-keyed map of values. */
export function parseRawHeaders(raw: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!name || !val) continue;
    (out[name] ??= []).push(val);
  }
  return out;
}

/** Normalizes raw headers, a key-value map (Zoho/Proton), or Graph's {name, value}[] array. */
export function normalizeHeaders(
  input: string | Record<string, string | string[] | undefined> | { name?: string; value?: string }[] | null | undefined,
): Record<string, string[]> {
  if (!input) return {};
  if (typeof input === "string") return parseRawHeaders(input);
  const out: Record<string, string[]> = {};
  if (Array.isArray(input)) {
    for (const h of input) {
      const name = String(h?.name ?? "").trim().toLowerCase();
      const value = String(h?.value ?? "").trim();
      if (name && value) (out[name] ??= []).push(value);
    }
    return out;
  }
  for (const [k, v] of Object.entries(input)) {
    const name = k.trim().toLowerCase();
    const vals = Array.isArray(v) ? v : v != null ? [v] : [];
    for (const item of vals) {
      const s = String(item ?? "").trim();
      if (name && s) (out[name] ??= []).push(s);
    }
  }
  return out;
}

/** Extracts List-Unsubscribe (https/http URL, mailto URI, RFC 8058 One-Click) from message headers. */
export function parseUnsubscribeHeaders(
  input: string | Record<string, string | string[] | undefined> | { name?: string; value?: string }[] | null | undefined,
): UnsubscribeInfo | null {
  const map = normalizeHeaders(input);
  const rawList = (map["list-unsubscribe"] ?? []).join(", ");
  if (!rawList) return null;

  const entries: string[] = [];
  for (const m of rawList.matchAll(/<([^>]+)>/g)) {
    const v = m[1]?.trim();
    if (v) entries.push(v);
  }
  // Some senders omit angle brackets and send a bare URL or mailto.
  if (!entries.length) {
    for (const part of rawList.split(",")) {
      const v = part.trim();
      if (v) entries.push(v);
    }
  }

  let httpsUrl: string | undefined;
  let httpUrl: string | undefined;
  let mailto: string | undefined;
  for (const entry of entries) {
    if (/^https:\/\//i.test(entry) && !httpsUrl) httpsUrl = entry;
    else if (/^http:\/\//i.test(entry) && !httpUrl) httpUrl = entry;
    else if (/^mailto:/i.test(entry) && !mailto && parseMailto(entry)) mailto = entry;
  }

  const url = httpsUrl ?? httpUrl;
  if (!url && !mailto) return null;

  const postVal = (map["list-unsubscribe-post"] ?? []).join(" ");
  const oneClick = Boolean(httpsUrl && /list-unsubscribe\s*=\s*one-click/i.test(postVal));
  const listId = (map["list-id"] ?? [])[0]?.trim();
  return {
    ...(url ? { url } : {}),
    ...(mailto ? { mailto } : {}),
    ...(oneClick ? { oneClick: true } : {}),
    ...(listId ? { listId } : {}),
    source: "header",
  };
}

const UNSUB_TEXT_STRONG = /\b(unsubscribe|opt[\s-]?out|stop\s+receiving|remove\s+(?:me|yourself))\b/i;
const UNSUB_TEXT_WEAK = /\b(email\s+preferences|manage\s+(?:your\s+)?(?:email\s+|subscription\s+)?preferences|notification\s+settings|subscription\s+settings)\b/i;
const UNSUB_URL_RE = /(?:unsubscribe|opt[-_]?out|email[-_]?preferences|manage[-_]?subscriptions|remove[-_]?me)/i;

/** Fallback for newsletters that omit List-Unsubscribe: finds the best unsubscribe link in an HTML body. */
export function extractUnsubscribeFromHtml(html: string): UnsubscribeInfo | null {
  if (!html) return null;
  let bestUrl: string | null = null;
  let bestScore = 0;
  const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html))) {
    const rawHref = decodeEntities((m[1] ?? m[2] ?? m[3] ?? "").trim());
    if (!/^https?:\/\//i.test(rawHref)) continue;
    const text = decodeEntities((m[4] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    let score = 0;
    if (UNSUB_TEXT_STRONG.test(text)) score = 3;
    else if (UNSUB_URL_RE.test(rawHref) && (!text || text.length < 80)) score = 2;
    else if (UNSUB_TEXT_WEAK.test(text)) score = 1;
    // Prefer the last matching link at the same score (unsubscribe links usually live in the footer).
    if (score > 0 && score >= bestScore) {
      bestScore = score;
      bestUrl = rawHref;
    }
  }
  return bestUrl ? { url: bestUrl, source: "body" } : null;
}

/** Parses a `mailto:` unsubscribe URI into validated { to, subject, body }. */
export function parseMailto(uri: string): { to: string; subject: string; body: string } | null {
  if (!/^mailto:/i.test(uri)) return null;
  const rest = uri.slice(7);
  const qIdx = rest.indexOf("?");
  let toRaw = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  try { toRaw = decodeURIComponent(toRaw); } catch { /* use raw */ }
  const to = toRaw.split(",")[0]?.trim() ?? "";
  if (!to || /[\r\n]/.test(to) || !EMAIL_RE.test(to)) return null;
  const params = new URLSearchParams(qIdx >= 0 ? rest.slice(qIdx + 1) : "");
  const subject = (params.get("subject") || "Unsubscribe").replace(/[\r\n]+/g, " ").slice(0, 200);
  const body = (params.get("body") || "Unsubscribe").slice(0, 2000);
  return { to, subject, body };
}

/** True for loopback, private, link-local, multicast, CGNAT, or reserved IPv4/IPv6 addresses. */
export function isPrivateIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const kind = isIP(clean);
  if (kind === 4) {
    const p = clean.split(".").map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = p as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;           // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true;                     // link-local
    if (a === 172 && b >= 16 && b <= 31) return true;            // RFC 1918
    if (a === 192 && b === 168) return true;                     // RFC 1918
    if (a === 192 && b === 0 && (p[2] === 0 || p[2] === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;        // benchmark
    if (a >= 224) return true;                                   // multicast / reserved
    return false;
  }
  if (kind === 6) {
    if (clean === "::" || clean === "::1") return true;
    // IPv4-mapped IPv6 (::ffff:127.0.0.1 or ::ffff:7f00:1)
    const mapped4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(clean);
    if (mapped4) return isPrivateIp(mapped4[1]!);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16), lo = parseInt(mappedHex[2]!, 16);
      return isPrivateIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    const first = parseInt(clean.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true;                // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true;                // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true;                // ff00::/8 multicast
    return false;
  }
  return true;
}

export type LookupFn = (hostname: string) => Promise<{ address: string }[]>;
const defaultLookup: LookupFn = (hostname) => lookup(hostname, { all: true });

/** Ensures an unsubscribe target is a public HTTPS URL (blocks SSRF to localhost/LAN/metadata IPs). */
export async function assertPublicHttpsUrl(rawUrl: string, lookupFn: LookupFn = defaultLookup): Promise<URL> {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw new Error("Invalid unsubscribe URL"); }
  if (u.protocol !== "https:") throw new Error("One-click unsubscribe requires an HTTPS URL");
  if (u.username || u.password) throw new Error("Unsubscribe URL must not include credentials");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Blocked non-public unsubscribe host");
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Blocked private IP in unsubscribe URL");
    return u;
  }
  const addrs = await lookupFn(host).catch(() => [] as { address: string }[]);
  if (!addrs.length) throw new Error(`Couldn't resolve ${host}`);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error("Blocked private network target in unsubscribe URL");
  }
  return u;
}

/** Sends an RFC 8058 one-click unsubscribe POST, validating every redirect hop against SSRF. */
export async function executeOneClickPost(
  rawUrl: string,
  opts: { fetchFn?: typeof fetch; lookupFn?: LookupFn } = {},
): Promise<void> {
  const fetchFn = opts.fetchFn ?? fetch;
  const lookupFn = opts.lookupFn ?? defaultLookup;
  let current = await assertPublicHttpsUrl(rawUrl, lookupFn);
  for (let hop = 0; hop < 4; hop++) {
    const r = await fetchFn(current.toString(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "Letterbox/1.0" },
      body: "List-Unsubscribe=One-Click",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status >= 200 && r.status < 300) {
      await r.body?.cancel().catch(() => {});
      return;
    }
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      await r.body?.cancel().catch(() => {});
      if (!loc) throw new Error(`Unsubscribe redirect had no target (${r.status})`);
      current = await assertPublicHttpsUrl(new URL(loc, current).toString(), lookupFn);
      continue;
    }
    await r.body?.cancel().catch(() => {});
    throw new Error(`Service answered HTTP ${r.status}`);
  }
  throw new Error("Too many redirects while unsubscribing");
}

/** Picks the cleanest method label for a discovered UnsubscribeInfo. */
export function methodOf(info: UnsubscribeInfo): "one-click" | "mailto" | "url" {
  if (info.oneClick && info.url) return "one-click";
  if (info.mailto) return "mailto";
  return "url";
}

function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

function serviceName(displayName: string, sender: string): string {
  const cleaned = displayName.replace(/^["']+|["']+$/g, "").trim();
  if (cleaned && cleaned.toLowerCase() !== sender.toLowerCase() && !cleaned.includes("@")) return cleaned;
  const host = domainOf(sender);
  const parts = host.split(".").filter(Boolean);
  const core = parts.length >= 2 ? parts[parts.length - 2]! : host;
  return core ? core[0]!.toUpperCase() + core.slice(1) : sender;
}

const SKIP_FOLDER_TYPES = new Set(["Sent", "Drafts", "Spam", "Trash", "Outbox", "Templates"]);
const SCAN_LIMIT = 200;
const MAX_SENDERS = 80;
const MAX_BODY_FALLBACKS = 15;

/** Scans recent non-Spam/Trash mail in one mailbox and returns every subscribed service with its unsubscribe method. */
export async function scanMailboxSubscriptions(opts: {
  accountId: string;
  accountEmail: string;
  box: Mailbox;
  folders: Folder[];
  unsubscribed: Map<string, UnsubscribedRecord>;
}): Promise<SubscriptionService[]> {
  const { accountId, accountEmail, box, folders, unsubscribed } = opts;
  const skipFolderIds = new Set(folders.filter((f) => SKIP_FOLDER_TYPES.has(f.type)).map((f) => f.id));
  const ownEmail = accountEmail.trim().toLowerCase();

  // Pull up to SCAN_LIMIT recent messages across the mailbox (2 pages if a provider caps pages at 100/150).
  const collected: Summary[] = [];
  const seenIds = new Set<string>();
  for (let start = 1; collected.length < SCAN_LIMIT;) {
    const want = Math.min(100, SCAN_LIMIT - collected.length);
    const page = await box.messages({ start, limit: want });
    if (!page.length) break;
    for (const m of page) {
      if (seenIds.has(m.id)) continue;
      seenIds.add(m.id);
      collected.push(m);
    }
    if (page.length < want) break;
    start += page.length;
  }

  type Group = {
    sender: string;
    name: string;
    count: number;
    latest: Summary;
    messageIds: { id: string; folderId: string }[];
  };
  const groups = new Map<string, Group>();
  for (const m of collected) {
    if (skipFolderIds.has(m.folderId)) continue;
    const sender = (m.fromAddress || "").trim().toLowerCase();
    if (!sender || !EMAIL_RE.test(sender) || sender === ownEmail) continue;
    let g = groups.get(sender);
    if (!g) {
      g = { sender, name: m.from || "", count: 0, latest: m, messageIds: [] };
      groups.set(sender, g);
    }
    g.count++;
    g.messageIds.push({ id: m.id, folderId: m.folderId });
    if (m.time > g.latest.time) {
      g.latest = m;
      if (m.from) g.name = m.from;
    } else if (!g.name && m.from) {
      g.name = m.from;
    }
  }

  const ranked = [...groups.values()]
    .sort((a, b) => b.count - a.count || b.latest.time - a.latest.time)
    .slice(0, MAX_SENDERS);
  if (!ranked.length) return [];

  // 1. Batch-fetch List-Unsubscribe headers for the newest sample message of each unique sender.
  const headerResults = box.unsubscribeHeaders
    ? await box.unsubscribeHeaders(ranked.map((g) => ({ folderId: g.latest.folderId, id: g.latest.id }))).catch(() => new Map<string, UnsubscribeInfo | null>())
    : new Map<string, UnsubscribeInfo | null>();

  // 2. For likely promotional/newsletter senders lacking a List-Unsubscribe header, check the HTML footer.
  const bodyCandidates = ranked
    .filter((g) => !headerResults.get(g.latest.id) && looksPromotional(g.latest))
    .slice(0, MAX_BODY_FALLBACKS);
  const bodyResults = new Map<string, UnsubscribeInfo | null>();
  for (let i = 0; i < bodyCandidates.length; i += 4) {
    await Promise.all(bodyCandidates.slice(i, i + 4).map(async (g) => {
      try {
        const full = await box.message(g.latest.folderId, g.latest.id);
        bodyResults.set(g.latest.id, extractUnsubscribeFromHtml(full.html));
      } catch {
        bodyResults.set(g.latest.id, null);
      }
    }));
  }

  const services: SubscriptionService[] = [];
  for (const g of ranked) {
    const info = headerResults.get(g.latest.id) ?? bodyResults.get(g.latest.id);
    if (!info) continue;
    const prev = unsubscribed.get(`${accountId}:${g.sender}`);
    const stillEmailing = Boolean(prev && g.latest.time > prev.at + 60_000);
    services.push({
      account: accountId,
      accountEmail,
      sender: g.sender,
      name: serviceName(g.name, g.sender),
      domain: domainOf(g.sender),
      count: g.count,
      latestTime: g.latest.time,
      latestSubject: g.latest.subject || "(no subject)",
      sampleId: g.latest.id,
      sampleFolderId: g.latest.folderId,
      messageIds: g.messageIds,
      method: methodOf(info),
      oneClick: Boolean(info.oneClick),
      ...(info.url ? { url: info.url } : {}),
      ...(info.mailto ? { mailto: info.mailto } : {}),
      source: info.source,
      ...(prev ? { unsubscribedAt: prev.at, unsubscribedMethod: prev.method, stillEmailing } : {}),
    });
  }

  return services.sort((a, b) => {
    const aDone = a.unsubscribedAt && !a.stillEmailing ? 1 : 0;
    const bDone = b.unsubscribedAt && !b.stillEmailing ? 1 : 0;
    return aDone - bDone || b.count - a.count || b.latestTime - a.latestTime;
  });
}
