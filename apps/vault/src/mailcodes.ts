// Sign-in codes and verification links from the person's own mail (Letterbox's GET /api/codes), matched to
// the page or app being filled. Nothing is per site: a mail belongs to a page when its sender is the page's
// site (siteKey: the registrable domain, or a group of sites that share one sign-in), or when its link points
// at the page's own site. A code from any other sender can still be offered, marked as from another site;
// when one is used, that sender is remembered for that site (`pairs`), so next time it counts as a match.
// A link is only ever offered when it matches: opening a stranger's link on this page's say-so is phishing.
import { hostOf } from "./passwords.ts";
import { siteKey } from "./domains.ts";

export const LETTERBOX = "https://marobotic.dev/letterbox";

/** One mail as Letterbox reports it. */
export type MailCode = {
  key: string; from: string; fromAddress: string; domain: string; subject: string; time: number;
  code?: string; link?: string; linkText?: string;
};
/** What a page is offered: the code (if any), whether there's a link and its button text, never the link itself. */
export type MailHit = {
  key: string; from: string; domain: string; subject: string; time: number;
  code?: string; linkText?: string; hasLink: boolean;
  /** Where the link goes, when that isn't this page's own site (a mail tracker's redirect, say). */
  linkHost?: string;
  /** The sender (or the link) is this page's own site, or its codes were used here before. */
  matched: boolean;
};
/** Sender site -> the page sites its codes were used on. */
export type Pairs = Record<string, string[]>;

const linkSite = (link?: string) => { try { return link ? siteKey(new URL(link).hostname) : ""; } catch { return ""; } };

/** The sender or the link is the page's own site. Only this unlocks a link; a learned pair only marks codes. */
export function ownMail(pageUrl: string, m: MailCode): boolean {
  const page = siteKey(hostOf(pageUrl));
  return !!page && (siteKey(m.domain) === page || linkSite(m.link) === page);
}

export function matchedFor(pageUrl: string, m: MailCode, pairs: Pairs = {}): boolean {
  return ownMail(pageUrl, m) || !!pairs[siteKey(m.domain)]?.includes(siteKey(hostOf(pageUrl)));
}

/** The mail a page may be offered, newest first: matched ones (code and/or link), then other senders' codes. */
export function mailFor(pageUrl: string, list: MailCode[], pairs: Pairs = {}): MailHit[] {
  const out: MailHit[] = [];
  for (const m of [...list].sort((a, b) => b.time - a.time)) {
    const matched = matchedFor(pageUrl, m, pairs), own = ownMail(pageUrl, m);
    if (!matched && !m.code) continue;
    const link = own && m.link ? m.link : "";
    const host = link ? hostOf(link) : "";
    out.push({
      key: m.key, from: m.from, domain: m.domain, subject: m.subject, time: m.time, matched,
      ...(m.code ? { code: m.code } : {}),
      hasLink: !!link, ...(link ? { linkText: m.linkText || "Open link" } : {}),
      ...(link && siteKey(host) !== siteKey(hostOf(pageUrl)) ? { linkHost: host } : {}),
    });
  }
  return out.sort((a, b) => Number(b.matched) - Number(a.matched));
}

/** After a code from another sender was used on a page: that sender counts as this site's from now on. */
export function learn(pairs: Pairs, pageUrl: string, m: MailCode): Pairs {
  const page = siteKey(hostOf(pageUrl)), sender = siteKey(m.domain);
  if (!page || !sender || sender === page || pairs[sender]?.includes(page)) return pairs;
  return { ...pairs, [sender]: [...(pairs[sender] ?? []), page].slice(-20) };
}

/** Letterbox's list for a marobotic session; [] when there's no Letterbox, no mailboxes, or no network. */
export async function fetchMailCodes(session: string, fetcher: typeof fetch = fetch): Promise<MailCode[]> {
  try {
    const r = await fetcher(`${LETTERBOX}/api/codes`, { headers: { authorization: `Bearer ${session}` }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [];
    const j = await r.json() as { codes?: MailCode[] };
    return Array.isArray(j.codes) ? j.codes : [];
  } catch {
    return [];
  }
}

/** Tells Letterbox a code was filled or a link opened, so it isn't offered again. */
export async function markMailUsed(session: string, key: string, fetcher: typeof fetch = fetch): Promise<void> {
  try {
    await fetcher(`${LETTERBOX}/api/codes/used`, {
      method: "POST", body: JSON.stringify({ key }), signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${session}`, "content-type": "application/json", "x-letterbox": "1" },
    });
  } catch { /* offline: it ages out on its own */ }
}

/** "2 min ago" for the list. */
export function ago(time: number, now = Date.now()): string {
  const min = Math.max(0, Math.floor((now - time) / 60_000));
  return min < 1 ? "just now" : `${min} min ago`;
}
