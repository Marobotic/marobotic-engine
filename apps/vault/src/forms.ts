// Cards and addresses: what they are, which form field wants which part of them, and how that part is written there.
// Used by the browser extension (which field is this, what goes in) and by the app's editor.
import type { AddressItem, CardItem } from "./vault.ts";

export type CardKey = "ccNumber" | "ccName" | "ccFirst" | "ccLast" | "ccExp" | "ccMonth" | "ccYear" | "ccCvc";
export type AddressKey = "name" | "first" | "last" | "company" | "line1" | "line2" | "city" | "state" | "zip" | "country" | "phone" | "email";
export type FormKey = CardKey | AddressKey;
export const isCardKey = (k: FormKey): k is CardKey => k.startsWith("cc");

// ------------------------------------------------------------------ cards
export const digits = (s: string) => s.replace(/\D/g, "");
/** The check digit every card number ends with. */
export function validCard(number: string): boolean {
  const d = digits(number);
  if (d.length < 12 || d.length > 19 || /^0+$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) { let n = Number(d[d.length - 1 - i]); if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
  return sum % 10 === 0;
}
export function brandOf(number: string): string {
  const d = digits(number);
  if (/^4/.test(d)) return "Visa";
  if (/^(5[1-5]|2(22[1-9]|2[3-9]|[3-6]|7[01]|720))/.test(d)) return "Mastercard";
  if (/^3[47]/.test(d)) return "Amex";
  if (/^(6011|65|64[4-9])/.test(d)) return "Discover";
  if (/^35/.test(d)) return "JCB";
  if (/^3(0[0-5]|[689])/.test(d)) return "Diners";
  if (/^62/.test(d)) return "UnionPay";
  if (/^(5078|9)/.test(d)) return "Meeza";
  return "Card";
}
const two = (n: number) => String(n).padStart(2, "0");
/** "Visa •••• 4242", all a page or a list ever shows. */
export const maskCard = (c: Pick<CardItem, "number">) => `${brandOf(c.number)} •••• ${digits(c.number).slice(-4)}`;
export const expiryOf = (c: Pick<CardItem, "month" | "year">) => (c.month && c.year ? `${two(c.month)}/${two(c.year % 100)}` : "");
export const cardExpired = (c: Pick<CardItem, "month" | "year">, now = new Date()) => !!c.month && !!c.year && (c.year < now.getFullYear() || (c.year === now.getFullYear() && c.month < now.getMonth() + 1));
/** "08/28", "8 / 2028" or "0828" -> month and year. */
export function readExpiry(text: string): { month: number; year: number } | null {
  const m = /^\s*(\d{1,2})\s*[/\-. ]?\s*(\d{4}|\d{2})\s*$/.exec(text);
  if (!m) return null;
  const month = Number(m[1]), y = Number(m[2]);
  return month >= 1 && month <= 12 ? { month, year: y < 100 ? 2000 + y : y } : null;
}
export const groupCard = (number: string) => { const d = digits(number); return brandOf(d) === "Amex" ? d.replace(/^(.{4})(.{0,6})(.*)$/, "$1 $2 $3").trim() : d.replace(/(.{4})(?=.)/g, "$1 "); };

// ------------------------------------------------------------------ addresses
export const fullName = (a: Pick<AddressItem, "first" | "last">) => `${a.first} ${a.last}`.trim();
export const addressLine = (a: AddressItem) => [a.line1, a.line2, a.city, a.state, a.zip].filter(Boolean).join(", ");
export function countryName(code: string, lang = "en"): string {
  try { return new Intl.DisplayNames([lang], { type: "region" }).of(code.toUpperCase()) ?? code; } catch { return code; }
}

const plain = (s = "") => s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
/** The same place, however it is written: the street, and the city or the postal code. */
export const sameAddress = (a: AddressItem, b: AddressItem) => plain(a.line1) === plain(b.line1) && (plain(a.city) === plain(b.city) || (!!plain(a.zip) && plain(a.zip) === plain(b.zip)));

/** Every country, by name, for a picker: [code, name]. */
export function countries(lang = "en"): [string, string][] {
  const names = new Intl.DisplayNames([lang], { type: "region", fallback: "none" }), out: [string, string][] = [];
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b), name = names.of(code);
    // no groups or test regions, and only the current code of a country that changed it
    if (name && !/^(EU|EZ|UN|QO|ZZ|X[A-JL-Z]|AC|CP|CQ|DG|EA|IC|TA)$/.test(code) && Intl.getCanonicalLocales(`und-${code}`)[0] === `und-${code}`) out.push([code, name]);
  }
  return out.sort((x, y) => x[1].localeCompare(y[1], lang));
}

// ------------------------------------------------------------------ which field is this
/** The page's own word for it (the autocomplete attribute) is trusted first. */
const AUTOCOMPLETE: Record<string, FormKey> = {
  "cc-number": "ccNumber", "cc-name": "ccName", "cc-given-name": "ccFirst", "cc-family-name": "ccLast", "cc-exp": "ccExp", "cc-exp-month": "ccMonth", "cc-exp-year": "ccYear", "cc-csc": "ccCvc",
  name: "name", "given-name": "first", "family-name": "last", organization: "company", "street-address": "line1", "address-line1": "line1", "address-line2": "line2",
  "address-level2": "city", "address-level1": "state", "postal-code": "zip", country: "country", "country-name": "country", tel: "phone", "tel-national": "phone", email: "email",
};
const NEVER = /search|coupon|promo|voucher|gift|loyalty|reward|discount|captcha|quantity|\bqty\b|user ?name|password|\b(ip|mac|wallet|bitcoin|btc|eth|crypto|server) address\b|\b(id|identity|insurance|sim|member|membership|library|student|health|medicare) card\b|web ?site|\burl\b|subject|message|comment|referr/;
const EXPIRY = /\bexp|expir|valid (thru|until|to)|gueltig|gultig|caduc|venc|scaden|validade|انتهاء/;
const RULES: [FormKey, RegExp][] = [
  ["ccCvc", /\b(cvc|cvv|cvn|csc)\d?\b|card (verification|security|code)|verification value|رمز (الامان|الأمان)/],
  ["ccMonth", /\b(cc|card|exp|expir\w*) ?(exp\w* )?(month|mm|mois|monat|mes)\b/],
  ["ccYear", /\b(cc|card|exp|expir\w*) ?(exp\w* )?(year|yy|yyyy|annee|jahr|ano)\b/],
  ["ccExp", /\b(cc|card) ?exp|expir(y|ation|es)|\bexp ?date\b|\bmm ?\/ ?(yy|yyyy|aa|jj)\b|valid (thru|until)|انتهاء/],
  ["ccName", /name on (the |your )?card|card ?holder|holder ?name|\bcc ?name\b|\bcard ?name\b|titulaire|karteninhaber|titular|حامل البطاقة/],
  ["ccNumber", /\b(card|cc|credit ?card|debit ?card) ?(number|num|no|nr)\b|\bcard ?number|cardnumber|kartennummer|numero de (la )?(carte|tarjeta)|numero (do )?cartao|رقم البطاقة/],
  ["email", /\be ?mail\b|البريد/],
  ["zip", /\bzip|postal|post ?code|postcode|\bplz\b|\bpin ?code\b|\bcep\b|codigo postal|الرمز البريدي/],
  ["phone", /\bphone|\bmobile|\btel\b|telephone|\bcell\b|telefon|telefono|الهاتف|الموبايل|رقم الجوال/],
  ["line2", /\baddr(ess)? ?(line)? ?(2|two)\b|\bapt\b|apartment|\bsuite\b|\bunit\b|\bfloor\b|building|الشقة|الدور/],
  ["line1", /\baddr(ess)? ?(line)? ?(1|one)\b|\bstreet\b|\bstrasse\b|\brue\b|\baddress\b|\badresse\b|\bdireccion\b|\bendereco\b|العنوان|الشارع/],
  ["country", /\bcountry\b|\bnation\b|\bpays\b|\bpais\b|الدولة|البلد/],
  ["state", /\bstate\b|\bprovince\b|\bregion\b|\bgovernorate\b|\bcounty\b|bundesland|\bprovincia\b|المحافظة|المنطقة/],
  ["city", /\bcity\b|\btown\b|\blocality\b|\bsuburb\b|\bville\b|\bort\b|\bstadt\b|\bciudad\b|\bcidade\b|المدينة/],
  ["company", /\bcompany\b|organi[sz]ation|business ?name|\bfirma\b|\bempresa\b|الشركة/],
  ["first", /\bfirst ?name\b|\bgiven ?name\b|\bfname\b|\bforename\b|\bvorname\b|\bprenom\b|\bnombre\b|الاسم الاول|الاسم الأول/],
  ["last", /\blast ?name\b|\bfamily ?name\b|\bsurname\b|\blname\b|\bnachname\b|\bapellidos?\b|اسم العائلة/],
  ["name", /\bfull ?name\b|\byour name\b|\brecipient\b|\b(ship|bill|delivery|contact)\w* (to )?name\b|^name\b|\bname$|الاسم/],
];
/** "billingAddress_line1" -> "billing address line1", without accents. */
const words = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").normalize("NFD").replace(/[\u0300-\u036f\u0653-\u0655]/g, "").toLowerCase().replace(/[_\-.[\]:*#]+/g, " ").replace(/\s+/g, " ").trim();

/** `own`: the field's name, id, placeholder and label, each on its own. */
export function fieldKey(autocomplete: string, own: string[]): FormKey | null {
  const tokens = autocomplete.toLowerCase().split(/\s+/).filter((t) => t && t !== "webauthn");
  const said = AUTOCOMPLETE[tokens[tokens.length - 1] ?? ""];
  if (said) return said;
  if (tokens.some((t) => ["one-time-code", "username", "current-password", "new-password"].includes(t))) return null;
  const texts = own.map(words).filter(Boolean);
  if (texts.some((t) => NEVER.test(t) || /\baddr(ess)? ?(line)? ?[3-9]\b/.test(t))) return null;   // a third address line stays empty: it is not the street again
  for (const [key, re] of RULES) if (texts.some((t) => re.test(t))) {
    if (key === "line1" && texts.some((t) => /\be ?mail\b/.test(t))) return "email";
    if (key === "country" && texts.some((t) => /country ?(calling )?code|dial/.test(t))) return null;   // the +20 in front of a phone number
    if (key === "state" && texts.some((t) => EXPIRY.test(t))) continue;
    return key;
  }
  return null;
}

/** What a whole form is for, from the keys of its fields. One "name" or "email" alone is no address form. */
export function formKind(keys: (FormKey | null)[]): { card: boolean; address: boolean } {
  const has = (k: FormKey) => keys.includes(k);
  const card = has("ccNumber") || (has("ccCvc") && (has("ccExp") || has("ccMonth")));
  const place = (["line1", "city", "zip", "state", "country"] as const).filter(has).length;
  return { card, address: place >= 2 || (has("line1") && (has("name") || has("first") || has("phone"))) };
}

// ------------------------------------------------------------------ what goes in
export type Slot = { maxLength?: number; placeholder?: string; type?: string; label?: string };
const cap = (s: Slot) => (s.maxLength && s.maxLength > 0 && s.maxLength < 1000 ? s.maxLength : 0);

export function cardValue(c: CardItem, key: CardKey, slot: Slot = {}): string {
  const [first = "", ...rest] = c.holder.trim().split(/\s+/), max = cap(slot), hint = `${slot.placeholder ?? ""} ${slot.label ?? ""}`.toLowerCase();
  switch (key) {
    case "ccNumber": return digits(c.number);
    case "ccName": return c.holder;
    case "ccFirst": return first;
    case "ccLast": return rest.join(" ");
    case "ccCvc": return c.cvc ?? "";
    case "ccMonth": return c.month ? two(c.month) : "";
    case "ccYear": return c.year ? (max === 2 || (/\byy\b/.test(hint) && !/yyyy/.test(hint)) ? two(c.year % 100) : String(c.year)) : "";
    case "ccExp": {
      if (!c.month || !c.year) return "";
      if (slot.type === "month") return `${c.year}-${two(c.month)}`;
      const long = /y{4}|a{4}|j{4}/.test(hint) && (!max || max >= 7), year = long ? String(c.year) : two(c.year % 100);
      if (max === 4) return two(c.month) + two(c.year % 100);
      const sep = /m\s*-\s*[yaj]/.test(hint) ? "-" : /m\s+\/\s+[yaj]/.test(hint) && (!max || max >= 7) ? " / " : "/";
      return `${two(c.month)}${sep}${year}`;
    }
  }
}
export function addressValue(a: AddressItem, key: AddressKey, slot: Slot = {}): string {
  switch (key) {
    case "name": return fullName(a);
    case "country": return a.country ? countryName(a.country) : "";
    case "phone": { const max = cap(slot); return max && a.phone && a.phone.length > max ? digits(a.phone).slice(-max) : a.phone ?? ""; }
    default: return a[key] ?? "";
  }
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
/** Which option of a dropdown means this: its index, or -1. */
export function pickOption(options: { value: string; text: string }[], key: FormKey, card: CardItem | null, address: AddressItem | null): number {
  const norm = (s: string) => words(s).replace(/^0+(?=\d)/, "");
  let want: string[] = [];
  if (key === "ccMonth" && card?.month) want = [String(card.month), MONTHS[card.month - 1]!, MONTHS[card.month - 1]!.slice(0, 3)];
  else if (key === "ccYear" && card?.year) want = [String(card.year), two(card.year % 100)];
  else if (key === "country" && address?.country) want = [address.country, countryName(address.country), countryName(address.country, "ar"), countryName(address.country, "de"), countryName(address.country, "fr"), countryName(address.country, "es")];
  else if (address && !isCardKey(key)) want = [addressValue(address, key)];
  want = want.map(norm).filter(Boolean);
  for (const w of want) { const i = options.findIndex((o) => norm(o.value) === w || norm(o.text) === w); if (i >= 0) return i; }
  // "08 - August", "Egypt (مصر)", "Alexandria Governorate"
  for (const w of want) if (w.length > 1) { const i = options.findIndex((o) => ` ${norm(o.text)} `.includes(` ${w} `) || norm(o.text).startsWith(`${w} `)); if (i >= 0) return i; }
  return -1;
}
