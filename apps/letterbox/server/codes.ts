// Sign-in codes and verification links in new mail, for Vault to suggest on the site that sent them.
// Nothing is per site: a mail counts when its subject or text reads like a verification mail, the code is
// the 4-8 character token nearest a word like "code", and the link is the button that says verify/confirm/
// sign in. Vault matches the sender's domain to the page (vault/src/domains.ts siteKey), so the server only
// reads and hands over: recent Inbox mail (FRESH_MS), each mail read once and kept in memory, never on disk.
import type { Mailbox, Summary } from "./mail.ts";

export const FRESH_MS = 15 * 60_000;   // mail older than this is never offered
const PER_BOX = 10;                    // newest Inbox mails looked at in each mailbox

export type MailCode = {
  key: string;            // "<mailbox id>:<mail id>"
  account: string; from: string; fromAddress: string;
  domain: string;         // the sender's host, lower case ("accounts.example.com")
  subject: string; time: number;
  code?: string;          // as printed, without spaces or dashes ("482913", "K7Q2RX")
  link?: string; linkText?: string;
};
export type Found = { code?: string; link?: string; linkText?: string };

// ------------------------------------------------------------------ html to text
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", zwnj: "", zwj: "", shy: "", ndash: "-", mdash: "-", copy: "©", reg: "®" };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

/** The words a person sees, one line per block, with invisible preheader padding dropped. */
export function htmlToText(html: string): string {
  return decodeEntities(html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(div|span|td|p)\b[^>]*display\s*:\s*none[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|tr|table|tbody|h[1-6]|li|ul|ol|blockquote|center|section|header|footer)\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, " \n")
    .replace(/<[^>]+>/g, ""))
    .replace(/[​-‏⁠﻿͏­]/g, "")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

// ------------------------------------------------------------------ is it a verification mail at all
const VERIFY_MAIL = /verif|confirm|\b(your|the|this|security|sign[- ]?in|log[- ]?in|login|access|one[- ]?time|auth\w*|2fa|otp|guard)\s+codes?\b|\bcodes?\s*(is|:)|one[- ]?time|\botp\b|pass ?code|\bpin\b|sign[- ]?in|log[- ]?in|login|activat|magic link|security|authenticat|2fa|two[- ](factor|step)|reset (your )?password|new device|access|código|codigo|bestätig|anmeld|connexion|se connecter|einloggen|iniciar sesi|inicio de sesi|acceder|vérif|kod|код|コード|验证|인증|رمز|تحقق/i;
export const isVerificationMail = (subject: string, text: string) => VERIFY_MAIL.test(subject) || VERIFY_MAIL.test(text.slice(0, 3000));

// ------------------------------------------------------------------ the code
// Words that sit next to a code, in the languages mail comes in most.
const CODE_WORD = /\b(codes?|verification|verify|one[- ]?time|otp|pass ?code|pin|security|sign[- ]?in|log[- ]?in|login|confirm\w*|authenticat\w*|2fa|token)\b|código|codigo|bestätigungscode|\bcode de\b|\bkod\w*|код|コード|验证码|인증|رمز/gi;
// Numbers that are something else: order and account numbers, prices, phone lines, dates.
const NOT_CODE_BEFORE = /\b(order|invoice|receipt|ref|reference|ticket|case|tracking|serial|model|zip|postal|suite|apt|pmb|box|unit|floor|bldg|building|phone|tel|fax|account|acct|member|customer|copyright|version|id|no|nr|v)\.?\s*(number|no\.?|nr\.?|#|id)?\W{0,3}$|[#$€£¥©]\s*$|\d[\s)(.-]$/i;
const PROMO = /promo|coupon|discount|voucher|gift|referral|\bsave\b|\bsale\b|% off|\boff\b/i;
// A delivery's one-time password is for the driver, not a sign-in.
const DELIVERY = /out for delivery|deliver(y|ed)|shipped|courier|track (your )?package/i;
// "75002 Paris", "94104 San Francisco": a postcode before a town.
const TOWN_AFTER = /^,?\s+[A-Z][a-zà-ÿ]+(\s[A-Z][a-zà-ÿ]+)?\s*(,|$)/;
const MONTHS = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i;
const TOKEN = /(?<![\w$€£¥#@.,:/+\-])(\d{3}[ -]\d{3}|\d{4}[ -]\d{4}|\d{4,8}|[A-Z0-9]{3,4}-[A-Z0-9]{3,4}|(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{5,8})(?![\w%$€£¥/+\-]|[.,:]\w)/g;

/** The one-time code in a verification mail, or undefined when there isn't one plainly there. */
export function findCode(subject: string, text: string): string | undefined {
  if (DELIVERY.test(subject)) return undefined;
  type Hit = { code: string; score: number };
  const hits: Hit[] = [];
  const look = (s: string, inSubject: boolean) => {
    const words: number[] = [];
    for (const w of s.matchAll(CODE_WORD)) words.push(w.index!, w.index! + w[0].length);
    if (!words.length) return;
    for (const m of s.matchAll(TOKEN)) {
      const raw = m[0], at = m.index!, end = at + raw.length;
      const code = raw.replace(/[ -]/g, "");
      const digits = /^\d+$/.test(code);
      const lineAt = s.lastIndexOf("\n", at - 1) + 1;
      const before = s.slice(Math.max(lineAt, at - 30), at);
      if (PROMO.test(s.slice(Math.max(0, at - 40), at)) || NOT_CODE_BEFORE.test(before) || /,\s*[A-Z]{2}\s*$/.test(before) || /^[ -]\d/.test(s.slice(end, end + 2))) continue;   // a label, or part of a longer number
      if (digits && code.length === 4 && /^(19|20)\d\d$/.test(code) && (MONTHS.test(s.slice(Math.max(0, at - 16), end + 16)) || /©|copyright/i.test(before))) continue;
      if (/^(\d)\1+$/.test(code) && code.length > 4) continue;   // 000000, a placeholder
      // nearest code word, before (preferred) or after
      let dist = Infinity;
      for (let i = 0; i < words.length; i += 2) {
        const ws = words[i]!, we = words[i + 1]!;
        if (we <= at) dist = Math.min(dist, at - we);
        else if (ws >= end) dist = Math.min(dist, (ws - end) * 2);
      }
      const lineEndAt = s.indexOf("\n", end);
      const line = s.slice(lineAt, lineEndAt < 0 ? s.length : lineEndAt).trim();
      const alone = line === raw || /^[^\w]*$/.test(line.replace(raw, ""));
      if (!digits && !alone && dist > 40) continue;   // letters-and-digits: only right by a code word, or on its own line
      if (!alone && (dist > 80 || TOWN_AFTER.test(s.slice(end, lineEndAt < 0 ? s.length : lineEndAt)))) continue;
      let score = 100 - Math.min(dist, 300) / 3;
      if (alone) score += 60;
      if (inSubject) score += 40;
      if (digits && code.length >= 6) score += 10;
      if (digits && /^(19|20)\d\d$/.test(code)) score -= 30;   // more likely a year
      if (!digits) score -= 10;
      hits.push({ code, score });
    }
  };
  look(subject, true);
  look(text.slice(0, 6000), false);
  hits.sort((a, b) => b.score - a.score);
  return hits[0] && hits[0].score >= 40 ? hits[0].code : undefined;
}

// ------------------------------------------------------------------ the link
const LINK_YES = /verif|confirm|iniciar sesi[oó]n|acceder|se connecter|einloggen|accedi|activat|validat|sign me in|log me in|sign[- ]?in|log[- ]?in|login|magic|approve|yes,? (it was|this was) me|complete (your )?(sign[- ]?up|registration)|get started|reset (your |my )?password|(set|choose|create) (a |your )?(new )?password|accept (the )?invit|join now|continue|bestätig|anmeld|confirmer|vérifier|verificar|confirmar|подтверд/i;
const HREF_YES = /verif|confirm|activat|validat|magic|token=|[?&](code|key|t)=|auth|login|signin|sign-in|reset|invite|approve/i;
const LINK_NO = /unsubscribe|opt[- ]?out|preferences|privacy|terms|policy|help|support|contact|faq|feedback|view (it |this )?(email )?in (your |a )?browser|web ?version|webview|download|app ?store|google play|facebook|twitter|instagram|linkedin|youtube|tiktok|mailto:|tel:|report|not you|wasn.?t you|didn.?t (request|ask)|secure your account|cancel/i;

// The sentence just before a link that makes it the "that wasn't me" one.
const NOT_ME_BEFORE = /wasn.?t (you|me)|not you|didn.?t (request|ask|make|sign)|did not (request|ask|make)|unauthori[sz]ed|if this was not you|don.?t recogni[sz]e/i;

/** The verification/sign-in button of a mail: the best scored <a href> to a web address. */
export function findLink(html: string): { link: string; linkText: string } | undefined {
  let best: { link: string; linkText: string; score: number } | undefined;
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const attrs = m[1]!;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const url = decodeEntities((href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim());
    if (!/^https?:\/\//i.test(url) || url.length > 4000) continue;
    const alt = [...m[2]!.matchAll(/\b(?:alt|title)\s*=\s*"([^"]*)"/gi)].map((a) => a[1]).join(" ");
    const title = /\b(?:title|aria-label)\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? "";
    const text = htmlToText(m[2]!).replace(/\s+/g, " ").trim();
    const bare = /^https?:\/\//i.test(text);   // the address itself printed as the link
    const words = `${bare ? "" : text} ${alt} ${title}`.trim();
    if (LINK_NO.test(words) || LINK_NO.test(url.replace(/[?#].*$/, ""))) continue;
    if (NOT_ME_BEFORE.test(htmlToText(html.slice(Math.max(0, m.index! - 600), m.index!)).slice(-120))) continue;   // "if this wasn't you, reset your password"
    let score = 0;
    if (bare) score += HREF_YES.test(url) ? 8 : -10;   // pasteable: below a real button
    else {
      if (LINK_YES.test(words)) score += 10;
      if (/continue|get started|join now/i.test(words) && !HREF_YES.test(url)) score -= 4;   // too common on their own
      if (text && text.length <= 40) score += 1;   // a button, not a sentence
      if (HREF_YES.test(url)) score += 4;
    }
    if (score >= 6 && (!best || score > best.score)) best = { link: url, linkText: (text && !bare ? text : alt || "Open link").slice(0, 60), score };
  }
  return best ? { link: best.link, linkText: best.linkText } : undefined;
}

/** What a mail offers: its code, its link, both, or nothing when it isn't a verification mail. */
export function readMail(subject: string, html: string): Found {
  const text = htmlToText(html);
  if (!isVerificationMail(subject, text)) return {};
  const code = findCode(subject, text);
  const link = findLink(html);
  return { ...(code ? { code } : {}), ...(link ?? {}) };
}

export const domainOf = (address: string) => (address.split("@")[1] ?? "").trim().toLowerCase().replace(/[>\s].*$/, "");

// ------------------------------------------------------------------ the recent ones, per person
type Box = { id: string; mailbox: Mailbox; inbox: () => Promise<string | undefined> };

/**
 * Per person: the codes and links in their newest Inbox mail. Each mail is opened once (its result kept for
 * FRESH_MS), a person's mailboxes are listed at most once every `every` ms, and a used one (Vault filled the
 * code or opened the link) is not offered again.
 */
export class RecentCodes {
  private read = new Map<string, { found: Found; at: number }>();
  private last = new Map<string, { at: number; list: MailCode[] }>();
  private used = new Map<string, number>();
  private every: number;
  private now: () => number;
  constructor(every = 4000, now = () => Date.now()) { this.every = every; this.now = now; }

  markUsed(email: string, key: string) {
    this.used.set(`${email}\u0000${key}`, this.now());
    const hit = this.last.get(email);
    if (hit) hit.list = hit.list.filter((c) => c.key !== key);
  }

  async list(email: string, boxes: Box[]): Promise<MailCode[]> {
    const t = this.now();
    for (const [k, v] of this.read) if (t - v.at > FRESH_MS * 2) this.read.delete(k);
    for (const [k, v] of this.used) if (t - v > FRESH_MS * 2) this.used.delete(k);
    const hit = this.last.get(email);
    if (hit && t - hit.at < this.every) return hit.list;
    const out: MailCode[] = [];
    await Promise.all(boxes.map(async (b) => {
      let recent: Summary[];
      try {
        const folderId = await b.inbox();
        if (!folderId) return;
        recent = (await b.mailbox.messages({ folderId, start: 1, limit: PER_BOX })).filter((m) => t - m.time < FRESH_MS && m.time - t < 60_000);
      } catch { return; }
      for (const m of recent) {
        const key = `${b.id}:${m.id}`;
        if (this.used.has(`${email}\u0000${key}`)) continue;
        let r = this.read.get(key);
        if (!r) {
          try {
            const full = await b.mailbox.message(m.folderId, m.id);
            r = { found: readMail(full.subject || m.subject, full.html), at: t };
          } catch { continue; }
          this.read.set(key, r);
        }
        if (!r.found.code && !r.found.link) continue;
        out.push({ key, account: b.id, from: m.from, fromAddress: m.fromAddress, domain: domainOf(m.fromAddress), subject: m.subject, time: m.time, ...r.found });
      }
    }));
    out.sort((a, b) => b.time - a.time);
    this.last.set(email, { at: t, list: out });
    return out;
  }
}
