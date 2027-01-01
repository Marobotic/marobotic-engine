// Category tabs for Letterbox: routes mail out of Primary into dedicated tabs (April, GitHub, Promotions,
// and any custom tabs the user adds). Pure TypeScript with no Node imports so both server/server.ts and
// ui/main.ts run the exact same classifier.
import type { Summary } from "./mail.ts";

export type CategoryTab = {
  id: string;
  name: string;
  /** Exact emails ("a@b.com"), domains ("github.com" / "@github.com"), or sender name terms ("april"). */
  senders: string[];
  /** Case-insensitive substrings matched against the message subject. */
  subjects: string[];
  /** Built-in promotional / newsletter detector (on by default for the Promotions tab). */
  promo?: boolean;
};

export type UserCategories = {
  tabs: CategoryTab[];
  /** Exact addresses or domains forced to stay in Primary, overriding tab rules. */
  primarySenders: string[];
};

export const PRIMARY_TAB = "primary";
export const ALL_TAB = "all";

export const MAX_TABS = 12;
const MAX_TERMS = 80;
const MAX_TERM_LEN = 160;
const TAB_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** The out-of-the-box tabs: April notifications, GitHub runs/alerts, and Promotions. */
export function defaultCategories(): UserCategories {
  return {
    tabs: [
      {
        id: "april",
        name: "April",
        senders: ["april", "fuzznook.com", "petjetpals.com", "perthshirekilts.com", "perthshirekilts.co.uk"],
        subjects: ["fuzznook", "petjetpals", "perthshire kilts"],
      },
      {
        id: "github",
        name: "GitHub",
        senders: ["github.com"],
        subjects: ["run failed:", "workflow run", "all jobs have failed", "some jobs were not successful", "github actions"],
      },
      {
        id: "promotions",
        name: "Promotions",
        senders: [],
        subjects: [],
        promo: true,
      },
    ],
    primarySenders: [],
  };
}

const cleanList = (items: unknown): string[] => {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const s = String(raw ?? "").trim().toLowerCase().slice(0, MAX_TERM_LEN);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
};

export function slugifyTabId(name: string, used: Set<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "tab";
  let id = base === PRIMARY_TAB || base === ALL_TAB ? `${base}-1` : base;
  for (let n = 2; used.has(id); n++) id = `${base.slice(0, 28)}-${n}`;
  return id;
}

/** Validates and normalizes a user's category configuration from disk or the API. */
export function cleanCategories(input: unknown): UserCategories {
  const o = (input && typeof input === "object" ? input : {}) as Partial<UserCategories>;
  const used = new Set<string>([PRIMARY_TAB, ALL_TAB]);
  const tabs: CategoryTab[] = [];
  for (const raw of Array.isArray(o.tabs) ? o.tabs : []) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Partial<CategoryTab>;
    const name = String(t.name ?? "").trim().slice(0, 32);
    if (!name) continue;
    const rawId = String(t.id ?? "").trim().toLowerCase();
    const id = TAB_ID.test(rawId) && !used.has(rawId) ? rawId : slugifyTabId(name, used);
    used.add(id);
    tabs.push({
      id,
      name,
      senders: cleanList(t.senders),
      subjects: cleanList(t.subjects),
      ...(t.promo ? { promo: true } : {}),
    });
    if (tabs.length >= MAX_TABS) break;
  }
  return { tabs, primarySenders: cleanList(o.primarySenders) };
}

/** Exact email ("a@b.com") vs domain ("github.com", "@github.com") vs name/address term ("april"). */
function ruleKind(rule: string): "exact" | "domain" | "term" {
  if (rule.startsWith("@")) return "domain";
  if (rule.includes("@") && !/\s/.test(rule)) return "exact";
  if (rule.includes(".") && !/\s/.test(rule)) return "domain";
  return "term";
}

function hostOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(at + 1).toLowerCase() : "";
}

function matchesDomain(host: string, rule: string): boolean {
  const d = rule.replace(/^@/, "");
  return Boolean(host) && (host === d || host.endsWith(`.${d}`));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function matchesSenderTerm(fromName: string, fromAddr: string, term: string): boolean {
  if (!term) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(term)}(?:$|[^a-z0-9])`, "i");
  return re.test(fromName) || re.test(fromAddr);
}

// Promotional / newsletter heuristics. Transactional and security mail is kept out of auto-promotions
// unless the user explicitly added that sender to the Promotions tab.
const TRANSACTIONAL_RE = /\b(verification code|verify your|confirm your email|one[- ]time|otp\b|2fa|two[- ]factor|password reset|reset your password|sign[- ]in alert|login alert|security alert|suspicious|receipt for|your receipt|invoice\b|order confirm|order\s*#|has shipped|out for delivery|tracking number|delivery update|payment received|billing statement|tax document|boarding pass|flight confirm|appointment confirm|support ticket)\b/i;

const PROMO_LOCAL_RE = /^(promo|promotions|marketing|newsletter|newsletters|deals|offers|specials|campaigns|digest|advertising|promo-.*|marketing-.*|deals-.*|offers-.*)$/i;
const PROMO_SUBDOMAIN_RE = /^(e|em|email|mail|m|mk|mkt|mktg|promo|news|newsletter|offers|deals|campaign|campaigns|comms|enews|send|bounce|list|lists)\./i;
const PROMO_ESP_RE = /(mailchimp|sendgrid|klaviyo|hubspotemail|constantcontact|cmail\d+|brevosend|sibmail|substack|beehiiv|convertkit|sailthru|braze|iterable|marketo|exacttarget|salesforce|list-manage)\./i;

const PROMO_TEXT_RE = /\b(\d{1,2}%\s*off|save\s+(?:up\s+to\s+)?(?:\$|€|£|\d+%)|flash\s+sale|black\s+friday|cyber\s+monday|limited[- ]time\s+(?:offer|deal|sale)|special\s+offer|exclusive\s+(?:offer|deal|access)|free\s+shipping|promo\s*code|coupon\s*code|use\s+code\b|discount\s+code|clearance\s+sale|shop\s+now|new\s+arrivals|weekly\s+digest|daily\s+digest|monthly\s+newsletter|unsubscribe|view\s+in\s+(?:your\s+)?browser|opt[- ]out|manage\s+(?:your\s+)?(?:email\s+)?preferences|you(?:'re|\s+are)\s+receiving\s+this|don't\s+miss\s+out|last\s+chance\s+to|ends\s+(?:tonight|soon|today)|deal\s+of\s+the\s+day|on\s+sale\s+now|wishlist\s+item.*on\s+sale)\b/i;

export type ClassifiableMail = Pick<Summary, "from" | "fromAddress" | "subject" | "summary"> & { listUnsubscribe?: boolean };

/** True when a message looks like a marketing / newsletter / promotional email and not a receipt or security code. */
export function looksPromotional(m: ClassifiableMail): boolean {
  const subject = m.subject || "";
  const summary = m.summary || "";
  if (TRANSACTIONAL_RE.test(subject)) return false;

  const addr = (m.fromAddress || "").trim().toLowerCase();
  const at = addr.lastIndexOf("@");
  const local = at >= 0 ? addr.slice(0, at) : "";
  const host = at >= 0 ? addr.slice(at + 1) : "";

  if (PROMO_LOCAL_RE.test(local)) return true;
  if (PROMO_ESP_RE.test(host)) return true;
  if (PROMO_TEXT_RE.test(subject) || PROMO_TEXT_RE.test(summary)) return true;
  if (m.listUnsubscribe) return true;
  if (PROMO_SUBDOMAIN_RE.test(host) && /\b(sale|offer|deal|promo|save|new|off|free|newsletter|weekly|update|discover|shop|store|bonus|reward|exclusive|invite)\b/i.test(`${subject} ${summary}`)) {
    return true;
  }
  return false;
}

/** Returns the category tab id for a message, or `"primary"` when none match. */
export function classifyMail(m: ClassifiableMail, config: UserCategories): string {
  const addr = (m.fromAddress || "").trim().toLowerCase();
  const host = hostOf(addr);
  const from = m.from || "";
  const subject = (m.subject || "").toLowerCase();

  // 1. Explicit exact-address override to Primary.
  if (addr && config.primarySenders.some((r) => ruleKind(r) === "exact" && r === addr)) return PRIMARY_TAB;

  // 2. Explicit exact-address match in any tab (beats generic domain/promo/primary-domain rules).
  if (addr) {
    for (const tab of config.tabs) {
      if (tab.senders.some((r) => ruleKind(r) === "exact" && r === addr)) return tab.id;
    }
  }

  // 3. Domain or sender-term override to Primary.
  if (config.primarySenders.some((r) => {
    const k = ruleKind(r);
    return k === "domain" ? matchesDomain(host, r) : k === "term" && matchesSenderTerm(from, addr, r);
  })) {
    return PRIMARY_TAB;
  }

  // 4. Tab rules in display order.
  for (const tab of config.tabs) {
    for (const r of tab.senders) {
      const k = ruleKind(r);
      if (k === "domain" && matchesDomain(host, r)) return tab.id;
      if (k === "term" && matchesSenderTerm(from, addr, r)) return tab.id;
    }
    for (const s of tab.subjects) {
      if (s && subject.includes(s)) return tab.id;
    }
    if (tab.promo && looksPromotional(m)) return tab.id;
  }

  return PRIMARY_TAB;
}

/** Assigns an exact sender address to a category tab (or `"primary"`), removing conflicting exact entries. */
export function moveSenderToCategory(config: UserCategories, senderAddress: string, targetTabId: string): UserCategories {
  const addr = senderAddress.trim().toLowerCase();
  if (!addr || !addr.includes("@")) return config;
  const tabs = config.tabs.map((t) => ({
    ...t,
    senders: t.senders.filter((s) => s !== addr),
    subjects: [...t.subjects],
  }));
  let primarySenders = config.primarySenders.filter((s) => s !== addr);
  if (targetTabId === PRIMARY_TAB) {
    primarySenders = [...primarySenders, addr];
  } else {
    const target = tabs.find((t) => t.id === targetTabId);
    if (target) target.senders.push(addr);
  }
  return cleanCategories({ tabs, primarySenders });
}
