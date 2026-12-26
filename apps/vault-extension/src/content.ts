/// <reference types="chrome" />
// Vault on a web page: finds the sign-in, new-password and 2FA fields, offers the matching logins,
// a strong new password or the current 2FA code under the field, fills what you pick, and offers to
// save a login after you sign in with one Vault doesn't know yet. Everything is drawn in a closed
// shadow root, so the page can neither style nor read it.
import { generatePassword } from "../../vault/src/passwords.ts";
import { ago } from "../../vault/src/mailcodes.ts";
import { addressValue, cardValue, digits, fieldKey, formKind, isCardKey, pickOption, readExpiry, validCard, type FormKey } from "../../vault/src/forms.ts";
import type { AddressItem, CardItem } from "../../vault/src/vault.ts";
import { send, type CodeHit, type FormHit, type FrameList, type Row, type LoginHit, type MailHit, type Matches, type Offer, type PasskeyHit, type PkCreate, type PkGet, type Settings } from "./messages.ts";

type Kind = "username" | "password" | "newPassword" | "otp";

const OTP_RE = /one.?time|\botp\b|totp|2fa|mfa|two.?factor|two.?step|verification.?code|verify|security.?code|auth\w*.?code|passcode|\bcode\b|\btoken\b|\bpin\b/i;
// Unmistakably a 2FA code, enough to beat type=password ("One-Time Password", Square Enix's otppw).
const OTP_STRONG_RE = /one.?time|\botp|otp\b|totp|2fa|mfa|two.?factor|two.?step|authenticat\w*.?code|verification.?code|security.?code/i;
const NOT_OTP_RE = /zip|postal|promo|coupon|discount|country|area.?code|captcha|gift|referral|invite|voucher|search/i;
const USER_RE = /user|e-?mail|login|account|identifier|\bident|member|\bid\b|phone|mobile/i;
const SIGNUP_RE = /sign.?up|register|registration|create.?account|join|new.?pass|confirm|change.?pass|reset|repeat|retype|again/i;
const SUBMIT_RE = /log.?in|sign.?in|next|continue|submit|verify|save|register|sign.?up|create|update|change|weiter|anmelden|connexion/i;

const PAY_RE = /\bpay|order|check.?out|purchase|buy|donate|ادفع|اطلب|bezahlen|payer|pagar/i;

const visible = (el: HTMLElement) => {
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return false;
  const s = getComputedStyle(el);
  return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
};
const labelOf = (el: HTMLInputElement) => [...(el.labels ?? [])].map((l) => l.textContent ?? "").join(" ");
/** Text printed next to a field with no <label> ("One-Time Password" in a cell before it). */
function nearText(el: HTMLInputElement): string {
  const root = el.getRootNode();
  const by = el.getAttribute("aria-labelledby")?.split(/\s+/).map((id) =>
    (root instanceof Document || root instanceof ShadowRoot ? root.getElementById(id) : document.getElementById(id))?.textContent ?? ""
  ).join(" ") ?? "";
  if (by.trim() || el.labels?.length) return by;
  const t = `${el.previousElementSibling?.textContent ?? ""} ${el.parentElement?.previousElementSibling?.textContent ?? ""}`.trim();
  return t.length <= 60 ? t : "";
}

function hostAttrsOf(el: HTMLInputElement): string {
  const root = el.getRootNode();
  if (root instanceof ShadowRoot && root.host) {
    const h = root.host;
    return [
      h.getAttribute("name"),
      h.id,
      h.getAttribute("label"),
      h.getAttribute("placeholder"),
      h.getAttribute("aria-label"),
      h.getAttribute("autocomplete"),
      h.getAttribute("data-testid"),
    ].filter(Boolean).join(" ");
  }
  return "";
}

const attrs = (el: HTMLInputElement) => [
  el.name,
  el.id,
  el.placeholder,
  el.getAttribute("aria-label"),
  el.getAttribute("autocomplete"),
  el.getAttribute("data-testid"),
  labelOf(el),
  hostAttrsOf(el),
].join(" ");

/** Deeply searches for visible inputs across light DOM and open shadow roots in document order. */
function inputs(scope: ParentNode): HTMLInputElement[] {
  const list: HTMLInputElement[] = [];
  const seen = new Set<HTMLInputElement>();

  function walk(node: Node) {
    if (node instanceof HTMLInputElement) {
      if (node.type !== "hidden" && !node.disabled && visible(node) && !seen.has(node)) {
        seen.add(node);
        list.push(node);
      }
    }
    if (node instanceof Element && node.shadowRoot) {
      for (let c = node.shadowRoot.firstChild; c; c = c.nextSibling) {
        walk(c);
      }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) {
      walk(c);
    }
  }

  if (scope instanceof Document) {
    walk(scope.documentElement ?? scope);
  } else {
    walk(scope);
  }
  return list;
}

/** Climbs up ancestors, piercing shadow boundaries, to find an enclosing form. */
function scopeOf(el: Element): ParentNode {
  if ((el as HTMLInputElement).form) return (el as HTMLInputElement).form!;
  let curr: Element | null = el;
  while (curr) {
    const form = curr.closest("form");
    if (form) return form;
    const root = curr.getRootNode();
    if (root instanceof ShadowRoot) {
      curr = root.host;
    } else {
      break;
    }
  }
  return document;
}

/** Pierces activeElement across shadow roots to find the deeply focused element. */
function getActiveElement(doc: Document = document): Element | null {
  let el = doc.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) {
    el = el.shadowRoot.activeElement;
  }
  return el;
}

const targetOf = (e: Event): EventTarget | null => (e.composedPath && e.composedPath()[0]) || e.target;

/** The password boxes of a scope. Many shops make a card's security code type=password too: that is none, and neither is
 *  one that only says "Security code" beside a card number (fieldsIn knows). */
function passwordsIn(scope: ParentNode, all = inputs(scope)): HTMLInputElement[] {
  const pws = all.filter((i) => i.type === "password");
  if (!pws.length) return pws;
  const card = all.some((i) => controlKey(i) === "ccNumber") ? new Set<Element>(fieldsIn(scope).filter((f) => f.key === "ccCvc").map((f) => f.el)) : null;
  return pws.filter((i) => !card?.has(i) && !isCardKey(controlKey(i) ?? "name"));
}
/** "Card number" beside a password and nothing else of a card is how a bank or a library names its sign-in. */
function signInNumber(el: Control): boolean {
  const scope = scopeOf(el as HTMLInputElement), all = inputs(scope);
  return passwordsIn(scope, all).length > 0 && !fieldsIn(scope).some((f) => f.key === "ccExp" || f.key === "ccMonth" || f.key === "ccCvc");
}
/** Part of a card, so no sign-in or 2FA field. */
function cardField(el: Control): boolean {
  const key = controlKey(el);
  return !!key && isCardKey(key) && !(key === "ccNumber" && !/\bcc-/.test(el.getAttribute("autocomplete") ?? "") && signInNumber(el));
}

function isSignup(el: HTMLInputElement): boolean {
  const pws = passwordsIn(scopeOf(el));
  if (pws.length >= 2) return true;
  const form = el.form;
  return SIGNUP_RE.test(attrs(el)) || SIGNUP_RE.test(form?.getAttribute("action") ?? "") || /sign.?up|register|join|create/i.test(location.pathname);
}

/** Single-digit boxes of a 2FA code ("_ _ _ _ _ _"), or [] when the field is a whole code. */
function digitBoxes(el: HTMLInputElement): HTMLInputElement[] {
  if (el.maxLength !== 1) return [];
  for (let p: HTMLElement | null = el.parentElement, depth = 0; p && depth < 4; p = p.parentElement, depth++) {
    const boxes = inputs(p).filter((i) => i.maxLength === 1 && i.type !== "password" && i.type !== "hidden");
    if (boxes.length >= 4 && boxes.length <= 8) return boxes;
  }
  return [];
}

function kindOf(el: EventTarget | null): Kind | null {
  if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly) return null;
  if (cardField(el)) return null;   // a card's security code is no 2FA code
  const type = el.type.toLowerCase();
  const ac = (el.getAttribute("autocomplete") ?? "").toLowerCase();
  if (type === "password" && (ac.includes("one-time-code") || OTP_STRONG_RE.test(`${attrs(el)} ${nearText(el)}`))) return "otp";
  if (type === "password") return ac.includes("current-password") ? "password" : ac.includes("new-password") || isSignup(el) ? "newPassword" : "password";
  if (!["text", "email", "tel", "number", ""].includes(type)) return null;
  const a = attrs(el);
  if (ac.includes("one-time-code") || digitBoxes(el).length) return "otp";
  if ((OTP_RE.test(a) || OTP_STRONG_RE.test(nearText(el))) && !NOT_OTP_RE.test(a) && !/e-?mail|user/i.test(a)) return "otp";
  if (ac.includes("username") || ac.startsWith("email") || type === "email" || USER_RE.test(a)) return "username";
  // A plain text box right before a password box is the name for it.
  const all = inputs(scopeOf(el));
  const next = all[all.indexOf(el) + 1];
  return next?.type === "password" ? "username" : null;
}

// ------------------------------------------------------------------ payment and address forms
type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const isControl = (n: unknown): n is Control => n instanceof HTMLInputElement || n instanceof HTMLSelectElement || n instanceof HTMLTextAreaElement;
/** Every field somebody can see and use, in page order. What is hidden is never filled: a page can't collect what its
 *  visitor doesn't see it asking for. */
function inSight(el: HTMLElement): boolean {
  if (!visible(el) || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const doc = document.documentElement, box = el.getBoundingClientRect();
  let { left, top, right, bottom } = box, solid = 1, at = "", fixed = false;   // at: how the box looked at last is positioned
  // cut down by every box around it that hides what sticks out; what can be scrolled to counts as seen
  for (let p: Element | null | undefined = el; p && p !== document.body && p !== doc; p = p.assignedSlot ?? p.parentElement ?? (p.getRootNode() as ShadowRoot).host) {
    const s = getComputedStyle(p);
    solid *= Number(s.opacity) * Number(/opacity\(([\d.]+)\)/.exec(s.filter)?.[1] ?? 1);
    if (solid < 0.1 || GONE.test(s.clipPath) || /^rect\((0px,? ?){4}\)$/.test(s.clip)) return false;
    if (p !== el && !/^(inline|contents)$/.test(s.display) && !(at === "absolute" && s.position === "static" && s.transform === "none")) {
      const b = p.getBoundingClientRect(), cut = (o: string) => s.clipPath !== "none" || /hidden|clip/.test(o), roll = (o: string) => /auto|scroll/.test(o);
      if (roll(s.overflowY) && bottom - b.top + p.scrollTop > 0) { const h = bottom - top; top = Math.min(Math.max(top, b.top), Math.max(b.top, b.bottom - h)); bottom = Math.min(top + h, b.bottom); }
      else if (cut(s.overflowY) || roll(s.overflowY)) { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
      if (roll(s.overflowX) && (s.direction === "rtl" || right - b.left + p.scrollLeft > 0)) { const w = right - left; left = Math.min(Math.max(left, b.left), Math.max(b.left, b.right - w)); right = Math.min(left + w, b.right); }
      else if (cut(s.overflowX) || roll(s.overflowX)) { left = Math.max(left, b.left); right = Math.min(right, b.right); }
    }
    if (p === el || !(at === "absolute" && s.position === "static")) at = s.position;
    if (s.position === "fixed") { fixed = true; break; }
  }
  if (right - left < 8 || bottom - top < 8) return false;
  if (fixed) return right > 0 && bottom > 0 && left < innerWidth && top < innerHeight;   // the page doesn't scroll to it
  const wide = Math.max(doc.scrollWidth, innerWidth), from = getComputedStyle(doc).direction === "rtl" ? innerWidth - wide : 0;
  return right + scrollX > from && left + scrollX < from + wide && bottom + scrollY > 0;
}
/** Clipped away to nothing (or nearly). */
const GONE = /inset\(([5-9]\d|100)(\.\d+)?%|(circle|ellipse)\(0|polygon\((0(px|%)? 0(px|%)?(, )?)+\)/;
function controls(scope: ParentNode): Control[] {
  const out: Control[] = [];
  (function walk(n: ParentNode) {
    for (const c of n.children) {
      if (isControl(c)) { if (!c.disabled && inSight(c) && !(c instanceof HTMLInputElement && (c.readOnly || /^(hidden|checkbox|radio|submit|button|file|image|reset|range|color)$/.test(c.type)))) out.push(c); }
      else { walk(c); if (c.shadowRoot) walk(c.shadowRoot); }
    }
  })(scope);
  return out;
}
function controlKey(el: Control): FormKey | null {
  const input = el as HTMLInputElement;
  if (input.type === "password" && !/\bcc-|cvc|cvv|csc|card/i.test(`${el.getAttribute("autocomplete")} ${el.name} ${el.id}`)) return null;
  const own = [el.name, el.id, input.placeholder ?? "", el.getAttribute("aria-label") ?? "", labelOf(input), hostAttrsOf(input)];
  return fieldKey(el.getAttribute("autocomplete") ?? "", own.some((t) => t.trim()) ? [...own, el.labels?.length ? "" : nearText(input)] : [nearText(input)]) ?? (input.type === "email" ? "email" : null);
}
type Field = { el: Control; key: FormKey };
const CODE_RE = /security.?code|verification/i;
const fieldsIn = (scope: ParentNode): Field[] => {
  const all = controls(scope).map((el) => ({ el, key: controlKey(el) }));
  // "Security code" says nothing alone; next to a card number it is the card's
  if (all.some((f) => f.key === "ccNumber") && !all.some((f) => f.key === "ccCvc")) {
    const f = all.find((x) => !x.key && CODE_RE.test(`${attrs(x.el as HTMLInputElement)} ${nearText(x.el as HTMLInputElement)}`));
    if (f) f.key = "ccCvc";
  }
  return all.filter((f): f is Field => !!f.key);
};
/** "billing", "shipping", "section-gift": which address the page itself says a field is for. */
const partOf = (el: Element) => (el.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/).filter((t) => /^(billing|shipping|section-.+)$/.test(t)).join(" ");
/** A page with a delivery and a billing address repeats every key: from the top, a new group starts where a key comes up
 *  again or the page names another part. The same key twice in a row is one question ("repeat your email", card boxes). */
function groupsOf(all: Field[]): Field[][] {
  const groups: Field[][] = [];
  let seen = new Set<FormKey>(), last: Field | undefined, part = "";
  for (const f of all) {
    const again = f.key === last?.key, own = partOf(f.el), samePart = !own || own === part;   // a field that names no part belongs to the one around it
    if (!last || !samePart || (seen.has(f.key) && !again)) { groups.push([f]); seen = new Set([f.key]); part = own; }
    else if (!again || f.key === "ccNumber" || f.key === "email" || f.key === "phone") { groups.at(-1)!.push(f); seen.add(f.key); }
    last = f;
  }
  return groups;
}
/** The card or address form a field belongs to, with only its own fields. */
function formOf(el: Element | null): { kind: "card" | "address"; fields: Field[] } | null {
  if (!isControl(el)) return null;
  const key = controlKey(el);
  if (!key && !CODE_RE.test(`${attrs(el as HTMLInputElement)} ${nearText(el as HTMLInputElement)}`)) return null;   // most fields: no look at the whole page
  if (key === "ccNumber" && !cardField(el)) return null;
  const every = fieldsIn(scopeOf(el as HTMLInputElement)), own = every.find((f) => f.el === el);
  if (!own) return null;
  const card = isCardKey(own.key), fields = groupsOf(every.filter((f) => isCardKey(f.key) === card)).find((g) => g.includes(own));
  if (!fields) return null;
  const kind = formKind(fields.map((f) => f.key));
  if (card) return kind.card || /\bcc-/.test(el.getAttribute("autocomplete") ?? "") ? { kind: "card", fields } : null;   // a frame may hold a single field of the card
  if (!kind.address || (own.key === "email" && passwordsIn(scopeOf(el as HTMLInputElement)).length)) return null;
  return { kind: "address", fields };
}
function setControl(el: Control, value: string) {
  if (el instanceof HTMLInputElement) return setValue(el, value);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  for (const t of ["input", "change"]) el.dispatchEvent(new Event(t, { bubbles: true, composed: true }));
}
function fillFields(fields: Field[], card: CardItem | null, address: AddressItem | null, focused: Element | null) {
  const boxes = fields.filter((f) => f.key === "ccNumber" && (f.el as HTMLInputElement).maxLength === 4);
  const split = fields.some((f) => f.key === "line2");
  for (const { el, key } of fields) {
    if (!el.isConnected || (isCardKey(key) ? !card : !address)) continue;
    if (el instanceof HTMLSelectElement) {
      const i = pickOption([...el.options].map((o) => ({ value: o.value, text: o.text })), key, card, address);
      if (i >= 0 && el.selectedIndex !== i) setControl(el, el.options[i]!.value);
      continue;
    }
    if (el.value.trim() && el !== focused && !(isCardKey(key) && boxes.length)) continue;   // what somebody typed stays
    const slot = { maxLength: el.maxLength, placeholder: el.placeholder, type: el.type, label: labelOf(el as HTMLInputElement) };
    let v = isCardKey(key) ? cardValue(card!, key, slot) : addressValue(address!, key, slot);
    if (key === "ccNumber" && boxes.length > 1) v = digits(v).slice(boxes.findIndex((b) => b.el === el) * 4).slice(0, 4);
    if (key === "line1" && !split && address?.line2) v = el instanceof HTMLTextAreaElement ? `${v}\n${address.line2}` : `${v}, ${address.line2}`;
    if (v) setControl(el, v);
  }
}
async function fillForm(d: { card?: CardItem; address?: AddressItem }, field?: Control) {
  const now = () => (field?.isConnected ? formOf(field)?.fields : undefined) ?? groupsOf(fieldsIn(document).filter((f) => isCardKey(f.key) === !!d.card))[0] ?? [];
  const card = d.card ?? null, address = d.address ?? null;
  // The country first: shops load that country's states and rename fields after it.
  const country = address && now().find((f) => f.key === "country");
  if (country) { fillFields([country], card, address, field ?? null); quiet(); await sleep(400); }
  fillFields(now().filter((f) => f !== country), card, address, field ?? null);
  quiet(400);   // short: the next thing somebody does is click the next empty box, maybe the card's
  const waiting = () => now().filter((f) => f.key === "state" && f.el instanceof HTMLSelectElement && !f.el.value);
  if (address?.state && waiting().length) { await sleep(700); fillFields(waiting(), card, address, null); }
}
/** True when the field is a card's or an address's: its list is shown, or there is nothing saved for it. */
async function offerForm(field: Control, why: "focus" | "click" | "input"): Promise<boolean> {
  const form = formOf(field);
  if (!form || !(await settings()).forms) return !!form && form.kind === "card";
  if (field.value.trim() && !(field instanceof HTMLSelectElement)) { closeBox(); return true; }
  const r = await send<{ hits: FormHit[]; locked?: boolean }>({ t: "forms", kind: form.kind }).catch(() => ({ hits: [], locked: false }));
  if (getActiveElement() !== field || Date.now() < quietUntil) return true;
  if (!r.hits.length && !(r.locked && why !== "input")) { closeBox(); return form.kind === "card" || !!field.value; }
  openBox(field, form.kind === "card" ? "pay with" : "address", (add) => {
    if (r.locked) return add({ k: "locked" }, unlock);
    for (const h of r.hits) add({ k: "form", h }, async () => {
      const d = await send<{ card?: CardItem; address?: AddressItem; error?: string }>({ t: "formPick", id: h.id });
      if (!d.error) await fillForm(d, field);
    });
  }, true);
  return true;
}
/** What was typed into a payment or address form, when it is sent: maybe worth keeping. */
let lastForm = "";
function capturedForm(scope: ParentNode) {
  const every = fieldsIn(scope), filled = (g: Field[]) => g.some((f) => f.el.value.trim()), first = (card: boolean) => groupsOf(every.filter((f) => isCardKey(f.key) === card)).find((g) => filled(g) && formKind(g.map((f) => f.key))[card ? "card" : "address"]) ?? [];
  const fields = [...first(true), ...first(false)], kind = formKind(fields.map((f) => f.key));
  if (!kind.card && !kind.address) return;
  const text = (key: FormKey) => { const f = fields.find((x) => x.key === key && x.el.value.trim()); return !f ? "" : f.el instanceof HTMLSelectElement ? f.el.selectedOptions[0]?.text.trim() ?? "" : f.el.value.trim(); };
  const raw = (key: FormKey) => fields.find((x) => x.key === key)?.el.value.trim() ?? "";
  const number = fields.filter((f) => f.key === "ccNumber").map((f) => digits(f.el.value)).join("");
  let card: CardItem | undefined, address: AddressItem | undefined;
  if (kind.card && validCard(number)) {
    const e = readExpiry(raw("ccExp")) ?? readExpiry(`${digits(raw("ccMonth")) || digits(text("ccMonth"))}/${digits(raw("ccYear")) || digits(text("ccYear"))}`);
    card = { type: "card", name: "", holder: text("ccName") || `${text("ccFirst")} ${text("ccLast")}`.trim(), number, ...(e ?? {}) };
  }
  if (kind.address && text("line1") && text("city")) {
    const [first = "", ...rest] = text("name").split(/\s+/), c = raw("country");
    address = { type: "address", name: "", first: text("first") || first, last: text("last") || rest.join(" "), line1: text("line1"), city: text("city"), country: /^[A-Za-z]{2}$/.test(c) ? c.toUpperCase() : countryCode(text("country")),
      ...Object.fromEntries((["company", "line2", "state", "zip", "phone", "email"] as const).map((k) => [k, text(k)]).filter(([, v]) => v)) } as AddressItem;
  }
  const key = JSON.stringify([card, address]);
  if ((!card && !address) || key === lastForm) return;
  lastForm = key;
  void send({ t: "formSent", ...(card ? { card } : {}), ...(address ? { address } : {}) });
}
/** "Egypt" -> "EG", from the browser's own list of countries. */
function countryCode(name: string): string {
  const want = name.trim().toLowerCase();
  if (!want) return "";
  for (const lang of ["en", document.documentElement.lang || "en"]) {
    let of: Intl.DisplayNames;
    try { of = new Intl.DisplayNames([lang], { type: "region", fallback: "none" }); } catch { continue; }
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) { const c = String.fromCharCode(a, b); if (of.of(c)?.toLowerCase() === want) return c; }
  }
  return "";
}

/** The name field that goes with a password field (or the one focused). */
function userFieldFor(scope: ParentNode, pw?: HTMLInputElement): HTMLInputElement | undefined {
  const all = inputs(scope);
  const before = pw ? all.slice(0, all.indexOf(pw)) : all;
  return [...before].reverse().find((i) => kindOf(i) === "username") ?? before.reverse().find((i) => ["text", "email", "tel"].includes(i.type) && kindOf(i) !== "otp" && !cardField(i));
}

/** Typed, the way a person would: frameworks (React, Vue, Angular) see the change. */
function setValue(el: HTMLInputElement, value: string) {
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
  el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
}

/** A sign-in name field that asks for an email ("Email or Phone Number", type=email). */
const wantsEmail = (el: HTMLInputElement) => el.type === "email" || /e-?mail/i.test(attrs(el));

function fillLogin(username: string, password: string, anchor?: HTMLInputElement, email = "") {
  const scope = anchor ? scopeOf(anchor) : document;
  let pw = passwordsIn(scope)[0];
  if (!pw && scope !== document) pw = passwordsIn(document)[0];
  let user = anchor && kindOf(anchor) === "username" ? anchor : userFieldFor(scope, pw);
  if (!user && scope !== document) user = userFieldFor(document, pw);
  const name = user && wantsEmail(user) ? email || username : username || email;
  if (user && name) setValue(user, name);
  if (pw && password) setValue(pw, password);
  (pw ?? user)?.focus();
  return pw;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const buttonsIn = (scope: ParentNode) => [...scope.querySelectorAll<HTMLElement>("button, input[type=submit], [role=button]")].filter((b) => visible(b) && !(b as HTMLButtonElement).disabled);

/** Presses Sign in for a filled sign-in form (never on a sign-up or change-password form). */
async function signIn(pw: HTMLInputElement) {
  if (isSignup(pw)) return;
  await sleep(150);   // frameworks enable the button after the input events
  const scope = scopeOf(pw);
  const form = pw.form;
  const btns = buttonsIn(scope);
  const go = btns.find((b) => (b as HTMLButtonElement).type === "submit") ?? btns.find((b) => SUBMIT_RE.test(`${b.textContent ?? ""} ${(b as HTMLInputElement).value ?? ""} ${b.getAttribute("aria-label") ?? ""}`));
  if (go) go.click();
  else if (form) form.requestSubmit();
  else pw.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, composed: true }));
}

function fillCode(code: string, anchor?: HTMLInputElement) {
  const field = anchor ?? inputs(document).find((i) => kindOf(i) === "otp");
  if (!field) return;
  const boxes = digitBoxes(field);
  if (boxes.length) boxes.forEach((b, i) => code[i] !== undefined && setValue(b, code[i]!));
  else setValue(field, code);
}

function fillNewPassword(pw: string, anchor: HTMLInputElement) {
  for (const i of passwordsIn(scopeOf(anchor))) if (kindOf(i) === "newPassword") setValue(i, pw);
  anchor.focus();
}

// ------------------------------------------------------------------ the dropdown under a field
const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.box, .bar { font: 13px/1.35 ui-monospace, "JetBrainsMono Nerd Font", "Cascadia Mono", Consolas, monospace; color: #f5f5f5; background: #1c1c1c;
  border: 1px solid #3a3a3a; box-shadow: 0 10px 28px rgba(0,0,0,.45); }
.box { position: fixed; min-width: 260px; max-width: 380px; max-height: 340px; overflow-y: auto; }
.head { display: flex; align-items: center; gap: 8px; padding: 7px 10px; color: #969696; font-size: 11px; letter-spacing: 1px; text-transform: uppercase; border-bottom: 1px solid #2d2d2d; }
.head b { color: #B14242; font-size: 13px; letter-spacing: 0; }
.it { display: flex; align-items: center; gap: 10px; padding: 8px 10px; cursor: pointer; border-left: 3px solid transparent; }
.it:hover, .it.sel { background: #252525; border-left-color: #B14242; }
.txt { min-width: 0; flex: 1; }
.txt b { display: block; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.txt span { display: block; color: #969696; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.code { font: 700 17px ui-monospace, Consolas, monospace; letter-spacing: 2px; }
.code.low { color: #e07a7a; }
.ring { width: 3px; align-self: stretch; background: #323232; position: relative; }
.ring i { position: absolute; left: 0; right: 0; bottom: 0; background: #4A8B8B; }
.pw { color: #F0BE66; font-size: 12px; }
.msg { padding: 10px; color: #969696; }
.bar { position: fixed; top: 14px; right: 14px; width: 340px; padding: 14px; display: grid; gap: 10px; border-left: 3px solid #B14242; }
.bar .t { font-weight: 700; font-size: 14px; }
.bar .s { color: #969696; font-size: 12px; overflow-wrap: anywhere; }
.row { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
button { font: inherit; font-size: 12px; height: 28px; padding: 0 12px; border: 1px solid #3a3a3a; background: transparent; color: #f5f5f5; cursor: pointer; }
button:hover { background: #2a2a2a; }
button.primary { background: #B14242; border-color: #B14242; color: #fff; font-weight: 700; }
button.primary:hover { background: #c05555; }
button.quiet { border: 0; color: #969696; }
.tag { font-size: 10px; letter-spacing: 1px; color: #F0BE66; border: 1px solid #5a4a2a; padding: 1px 5px; }
.bar.pk .list { display: grid; gap: 2px; max-height: 240px; overflow-y: auto; }
.bar.pk .list:empty { display: none; }
`;

let host: HTMLElement | null = null;
let root: ShadowRoot;
function shadow(): ShadowRoot {
  if (!host || !host.isConnected) {
    host = document.createElement("div");   // no element of the page's own making: one could read this shadow root (attachInternals)
    host.style.cssText = "all: initial; position: fixed; inset: 0 auto auto 0; width: 0; height: 0; z-index: 2147483647;";
    root = host.attachShadow({ mode: "closed" });
    const st = document.createElement("style");
    st.textContent = CSS;
    root.append(st);
  }
  // In front of a modal dialog only what is inside it can be seen and clicked.
  const dialog = getActiveElement()?.closest("dialog:modal") ?? document.documentElement;
  if (host.parentNode !== dialog) dialog.append(host);
  return root;
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

let box: HTMLElement | null = null;
let boxFor: HTMLElement | null = null;   // the field, or the frame it is in
/** Set in a frame too low for a list (Stripe's card box, Proton's username): the field whose list the page around shows, and
 *  what its rows do. The rows are picked there and run here, so a frame gets what it could ask for itself and the page nothing. */
let away: { field: HTMLElement; no: number; runs: (() => void)[]; guard: boolean } | null = null;
let listNo = 0, forced = 0;
const tooLow = () => window !== top && (innerHeight < 300 || innerWidth < 240);
/** Whether the list is really on the screen (nothing over it, not see-through, also not the frame it is in): the browser says. */
let seen = false, seenAt = 0;
const eye = new IntersectionObserver((es) => { const now = !!(es.at(-1) as IntersectionObserverEntry & { isVisible?: boolean })?.isVisible; if (now && !seen) seenAt = Date.now(); seen = now; }, { threshold: [0, 0.5, 1], trackVisibility: true, delay: 100 } as IntersectionObserverInit);
let items: { el: HTMLElement; run: () => void }[] = [];
let sel = -1;

function closeBox() {
  eye.disconnect(); seen = false;
  box?.remove(); box = null; boxFor = null; items = []; sel = -1;
  if (away) { away = null; void send({ t: "around", list: null }); }
}

function place() {
  if (!box || !boxFor) return;
  if (!boxFor.isConnected || !visible(boxFor)) return closeBox();
  const r = boxFor.getBoundingClientRect();
  const below = innerHeight - r.bottom > 220 || r.top < 220;
  box.style.left = `${Math.max(4, Math.min(r.left, innerWidth - box.offsetWidth - 4))}px`;
  box.style.top = below ? `${r.bottom + 4}px` : `${Math.max(4, r.top - box.offsetHeight - 4)}px`;
  box.style.width = `${Math.max(260, Math.min(380, r.width))}px`;
}
addEventListener("scroll", place, true);
addEventListener("resize", place);

const hidden = () => { if (!box || box.querySelector(".msg")) return; const m = document.createElement("div"); m.className = "msg"; m.textContent = "This page covers or fades this list, so nothing was filled. Copy it from Vault in the toolbar."; box.append(m); };
function openBox(field: HTMLElement, head: string, build: (add: (row: Row, run: () => void) => void) => void, guard = false) {
  if (tooLow()) {
    if (!document.hasFocus()) return;
    const rows: Row[] = [], runs: (() => void)[] = [];
    build((row, run) => { rows.push(row); runs.push(run); });
    away = { field, no: ++listNo, runs, guard }; sel = -1;
    return void send({ t: "around", list: { no: away.no, head, rows, ...(Date.now() - forced < 1000 ? { force: true } : {}) } });
  }
  closeBox();
  const r = shadow();
  box = document.createElement("div");
  box.className = "box";
  box.innerHTML = `<div class="head"><b>&#x1F512;&#xFE0E;</b> Vault · ${esc(head)}</div>`;
  box.addEventListener("mousedown", (e) => e.preventDefault());   // keep the page field focused
  build(
    (row, pick) => {
      // A card or an address goes only where its list can be seen, and not on a click meant for what was there a moment ago.
      const run = () => { if (!guard || (seen && Date.now() - seenAt > 200)) { quiet(); pick(); } else if (!seen) hidden(); };
      const el = document.createElement("div");
      el.className = "it";
      el.innerHTML = rowHtml(row);
      el.onclick = (e) => { if (e.isTrusted) run(); };   // only a real click: a page can't pick for itself
      box!.append(el);
      items.push({ el, run });
    },
  );
  r.append(box);
  boxFor = field;
  place();
  if (guard) eye.observe(box);
}
/** In the page: the list for the frame that has the focus. */
function offerFrame(m: { doc: string; site: string; list: FrameList | null; sel?: number }) {
  const at = getActiveElement();
  if (m.sel !== undefined) { if (boxFor instanceof HTMLIFrameElement) items.forEach((it, i) => it.el.classList.toggle("sel", i === m.sel)); return; }
  const list = m.list;
  if (!list) { if (boxFor instanceof HTMLIFrameElement) closeBox(); return; }
  if (list.force) dismissed = null;
  if (!(at instanceof HTMLIFrameElement) || !inSight(at) || dismissed === at) return;
  openBox(at, m.site ? `${list.head} · ${m.site}` : list.head, (add) => list.rows.forEach((row, i) => add(row, () => void send({ t: "listPick", doc: m.doc, no: list.no, i }))), true);
}

// ------------------------------------------------------------------ what to offer
let cache: { at: number; data: Matches } | null = null;
async function matches(fresh = false): Promise<Matches> {
  if (!fresh && cache && Date.now() - cache.at < 15_000) return cache.data;
  const data = await send<Matches>({ t: "match" }).catch(() => ({ error: "offline" }) as Matches);
  cache = { at: Date.now(), data };
  return data;
}
let prefs: Settings | null = null;
const settings = async () => (prefs ??= await send<Settings>({ t: "settings" }).catch(() => null)) ?? ({ suggest: true, suggestCodes: true, suggestPasswords: true, forms: true } as Settings);

const loginHtml = (l: LoginHit) => `<div class="txt"><b>${esc(l.email || l.username || l.name)}</b><span>${l.email && l.username ? `${esc(l.username)} · ` : ""}${esc(l.name)}${l.site ? ` · ${esc(l.site)}` : ""}</span></div>`;
const passkeyHtml = (p: PasskeyHit) => `<div class="txt"><b>${esc(p.username || p.displayName)}</b><span>Passkey · ${esc(p.rpId)}</span></div><div class="tag">PASSKEY</div>`;
const codeHtml = (c: CodeHit) => `<div class="txt"><b>${esc(c.account || c.issuer)}</b><span>${esc(c.issuer)}</span></div>
  <div class="code ${c.remaining <= 5 ? "low" : ""}">${esc(c.code.length === 6 ? `${c.code.slice(0, 3)} ${c.code.slice(3)}` : c.code)}</div>
  <div class="ring"><i style="height:${Math.round((c.remaining / c.period) * 100)}%"></i></div>`;
const spaced = (c: string) => (c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c);
const mailHtml = (h: MailHit) => `<div class="txt"><b>${esc(h.domain)}</b><span>${h.matched ? "From your email" : "Email for another site"} · ${ago(h.time)}</span></div>
  <div class="code">${esc(spaced(h.code ?? ""))}</div><div class="tag">EMAIL</div>`;
const formHtml = (h: FormHit) => `<div class="txt"><b>${esc(h.title)}</b><span>${esc(h.sub)}</span></div>${h.expired ? `<div class="tag">EXPIRED</div>` : ""}`;
/** A row as data, never as markup: it may come from a frame, and is drawn in the page around it. */
function rowHtml(r: Row): string {
  switch (r.k) {
    case "locked": return lockedHtml;
    case "form": return formHtml(r.h);
    case "login": return loginHtml(r.h);
    case "passkey": return passkeyHtml(r.h);
    case "code": return codeHtml(r.h);
    case "mail": return mailHtml(r.h);
    case "password": return `<div class="txt"><b>Use a strong password</b><span class="pw">${esc(r.pw)}</span></div>`;
  }
}
const lockedHtml = `<div class="txt"><b>Vault is locked</b><span>Click to unlock in the toolbar</span></div>`;
const unlock = () => void send({ t: "openPopup" });

/** Which saved logins fit a field right now. The list follows what is typed ("maro" -> maro@…); a
 *  password field whose username is already filled in offers that account's password only. Nothing
 *  fits, nothing shows. */
function fitting(field: HTMLInputElement, kind: Kind, logins: LoginHit[]): LoginHit[] {
  const typed = field.value.trim().toLowerCase();
  if (kind === "username") {
    if (!typed) return logins;
    return logins.filter((l) => { const u = `${l.email} ${l.username}`.toLowerCase(); return l.email.toLowerCase() !== typed && l.username.toLowerCase() !== typed && (u.includes(typed) || l.name.toLowerCase().startsWith(typed)); });
  }
  if (typed) return [];                                         // a password is already there
  const user = userFieldFor(scopeOf(field), field)?.value.trim().toLowerCase() ?? "";
  if (!user) return logins;
  const exact = logins.filter((l) => l.username.toLowerCase() === user || l.email.toLowerCase() === user);
  return exact.length ? exact : logins.filter((l) => l.username.toLowerCase().startsWith(user) || l.email.toLowerCase().startsWith(user));
}

/** Right after Vault fills a field, focus moving around doesn't reopen it. A field clicked away from
 *  stays dismissed: focusing, clicking or typing in it does nothing until a double-click on it. */
let quietUntil = 0;
let dismissed: HTMLElement | null = null;
const quiet = (ms = 1500) => { quietUntil = Date.now() + ms; closeBox(); };

async function offerFor(field: Control, why: "focus" | "click" | "input") {
  if (Date.now() < quietUntil || dismissed === field) return;
  if (await offerForm(field, why)) return;
  if (!(field instanceof HTMLInputElement)) return;
  const kind = kindOf(field);
  if (!kind) return;
  const s = await settings();
  const m = await matches(kind === "otp");
  if (getActiveElement() !== field || m.error || Date.now() < quietUntil) return;
  const logins = m.logins ?? [], codes = m.codes ?? [];

  if (kind === "otp") {
    if (!field.value.trim()) watchMail();
    const mail = s.mailCodes && !m.locked && !field.value.trim() ? (await mailCodes()).filter((h) => h.code) : [];
    if (getActiveElement() !== field || Date.now() < quietUntil) return;
    const totp = s.suggestCodes ? codes : [];
    if (field.value.trim() || (!totp.length && !mail.length && !(m.locked && s.suggestCodes))) return closeBox();
    return openBox(field, "2FA code", (add) => {
      for (const h of mail) if (h.matched) add({ k: "mail", h }, () => void useMailCode(h, field));
      if (m.locked) return add({ k: "locked" }, unlock);
      for (const c of totp) add({ k: "code", h: c }, async () => { const r = await send<{ code?: string }>({ t: "code", id: c.id }); quiet(); if (r.code) fillCode(r.code, field); });
      for (const h of mail) if (!h.matched) add({ k: "mail", h }, () => void useMailCode(h, field));   // after the site's own codes, below
    });
  }

  if (kind === "newPassword") {
    if (field.value || !s.suggestPasswords) return closeBox();
    const pw = generatePassword({ length: 20 });
    return openBox(field, "new password", (add) => {
      add({ k: "password", pw }, () => { quiet(); fillNewPassword(pw, field); });
    });
  }

  // username / password: a waiting passkey sign-in first, then the saved logins that fit
  const keys = conditional && kind === "username" && !field.value.trim() ? (m.passkeys ?? []) : [];
  const fit = s.suggest && !m.locked ? fitting(field, kind, logins) : [];
  const lockedHint = m.locked && (s.suggest || conditional) && !field.value && why !== "input";
  if (!fit.length && !keys.length && !lockedHint) return closeBox();
  openBox(field, "sign in", (add) => {
    if (m.locked) return add({ k: "locked" }, unlock);
    for (const p of keys) add({ k: "passkey", h: p }, () => { quiet(); void usePasskey(p.id); });
    for (const l of fit) add({ k: "login", h: l }, () => void fillFrom(l.id, field, false));
  });
}

/** Picking a login only fills the name and the password; signing in is only for the
 *  opt-in automatic sign-in, because a picked suggestion can come before a captcha has finished. */
async function fillFrom(id: string, field?: HTMLInputElement, submit = false) {
  quiet();
  const r = await send<{ username?: string; email?: string; password?: string; error?: string }>({ t: "fill", id });
  if (r.error) return;
  quiet();
  const pw = fillLogin(r.username ?? "", r.password ?? "", field, r.email ?? "");
  if (submit && pw && r.password) await signIn(pw);
}

/** A field Vault has something for: a sign-in or code field, or part of a card or address form. */
const offers = (t: EventTarget | null): t is Control => isControl(t) && !(t instanceof HTMLSelectElement) && (!!kindOf(t) || !!formOf(t));

document.addEventListener("focusin", (e) => {
  const t = targetOf(e);
  if (isControl(t) && !(t instanceof HTMLSelectElement) && t !== boxFor) {
    if (dismissed !== t) dismissed = null;
    void offerFor(t, "focus");
  }
}, true);
document.addEventListener("click", (e) => {
  const t = targetOf(e);
  if (offers(t) && !(box && t === boxFor)) void offerFor(t, "click");
}, true);
// A click anywhere else closes the list, and that field stays dismissed (a different field opens as usual).
document.addEventListener("pointerdown", (e) => {
  if (!box || !boxFor) return;
  const path = e.composedPath?.() ?? [];
  if (path.includes(boxFor) || (host && path.includes(host))) return;   // the field it belongs to, or the list
  dismissed = boxFor;
  closeBox();
}, true);
// Double-clicking a field shows the list again after it was dismissed.
document.addEventListener("dblclick", (e) => {
  const t = targetOf(e);
  if (offers(t)) { dismissed = null; quietUntil = 0; forced = Date.now(); void offerFor(t, "click"); }
}, true);
// Typing narrows the list, or closes it when nothing fits.
let typing = 0;
document.addEventListener("input", (e) => {
  const t = targetOf(e);
  if (!isControl(t) || t instanceof HTMLSelectElement || !e.isTrusted || getActiveElement() !== t) return;
  clearTimeout(typing);
  typing = window.setTimeout(() => void offerFor(t, "input"), 120);
}, true);
// SPAs often insert or finish configuring a login field after the page has loaded. Recheck the
// focused field when that happens so the user doesn't have to reload (or refocus) the page.
let domScan = 0;
new MutationObserver((records) => {
  const field = getActiveElement();
  if (!isControl(field) || field === boxFor || !visible(field)) return;
  const changed = records.some((record) => record.type === "attributes"
    ? record.target === field
    : [...record.addedNodes].some((node) => node === field || (node instanceof Element && node.contains(field))));
  if (!changed || !offers(field)) return;
  clearTimeout(domScan);
  domScan = window.setTimeout(() => void offerFor(field, "focus"), 100);
}).observe(document, {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: ["type", "name", "id", "placeholder", "aria-label", "aria-labelledby", "autocomplete", "disabled", "readonly"],
});
document.addEventListener("focusout", () => setTimeout(() => { if ((box && getActiveElement() !== boxFor) || (away && (getActiveElement() !== away.field || !document.hasFocus()))) closeBox(); }, 150), true);
document.addEventListener("keydown", (e) => {
  if (away && e.isTrusted && targetOf(e) === away.field) {
    if (e.key === "Escape") { dismissed = away.field; return closeBox(); }
    if (away.guard) return;   // a card is picked where its list can be seen
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + away.runs.length) % Math.max(1, away.runs.length);
      void send({ t: "around", list: null, sel });
    } else if (e.key === "Enter" && away.runs[sel]) {
      e.preventDefault(); e.stopImmediatePropagation();
      const run = away.runs[sel]!; quiet(); run();
    }
    return;
  }
  if (!box) return;
  const t = targetOf(e);
  if (t !== boxFor || !e.isTrusted) return;   // keys the page makes up never pick
  if (e.key === "Escape") { dismissed = boxFor; return closeBox(); }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + items.length) % Math.max(1, items.length);
    items.forEach((it, i) => it.el.classList.toggle("sel", i === sel));
  } else if (e.key === "Enter" && sel >= 0 && items[sel]) {
    e.preventDefault();
    e.stopImmediatePropagation();
    items[sel]!.run();
  }
}, true);

// ------------------------------------------------------------------ codes and links from new mail (Letterbox)
// Watched only while the page waits for one: it has a code field, or says "check your email". Letterbox finds
// them in any site's mail; the background offers a page only its own site's link, and codes marked by sender.
const CHECK_MAIL_RE = /check your (e-?mail|inbox)|we('ve| have)? (just )?(sent|e-?mailed) (you |a |an )|verify your e-?mail|confirm your e-?mail|sent (you )?(a |an )?(verification|confirmation|magic|sign[- ]?in|login|log[- ]?in) (link|e-?mail|code)|magic link|e-?mail (has been|was) sent|enter the code (we|that was) sent|revisa tu (correo|bandeja)|v[ée]rifiez votre (e-?mail|bo[iî]te)|pr[üu]fe dein(e|en)? (e-?mail|posteingang)/i;
const mailWanted = () => inputs(document).some((i) => kindOf(i) === "otp") || CHECK_MAIL_RE.test((document.body?.textContent ?? "").slice(0, 20000));
async function mailCodes(): Promise<MailHit[]> {
  const r = await send<{ codes?: MailHit[] }>({ t: "mailCodes" }).catch(() => ({ codes: [] }));
  return r.codes ?? [];
}
const mailDone = new Set<string>();   // filled, opened or dismissed on this page
let mailSeen = new Set<string>();
let mailTimer = 0, mailUntil = 0;
function watchMail(ms = 180_000) {
  mailUntil = Math.max(mailUntil, Date.now() + ms);
  if (!mailTimer) mailTimer = window.setTimeout(mailTick, 0);
}
async function mailTick() {
  mailTimer = 0;
  if (Date.now() > mailUntil) return;
  if (!document.hidden) {
    const list = (await mailCodes()).filter((h) => !mailDone.has(h.key));
    const fresh = list.filter((h) => !mailSeen.has(h.key));
    mailSeen = new Set(list.map((h) => h.key));
    if (fresh.length) {
      const f = getActiveElement();
      if (f instanceof HTMLInputElement && kindOf(f) === "otp" && !f.value.trim() && dismissed !== f && fresh.some((h) => h.code)) { quietUntil = 0; void offerFor(f, "click"); }
    }
    if (window === top) showMailBar(list);
  }
  mailTimer = window.setTimeout(mailTick, 4000);
}
async function useMailCode(h: MailHit, field?: HTMLInputElement) {
  mailDone.add(h.key);
  closeMailBar();
  const r = await send<{ code?: string }>({ t: "mailUse", key: h.key, what: "code" });
  quiet();
  if (r.code) fillCode(r.code, field);
}

let mailBar: HTMLElement | null = null;
const closeMailBar = () => { mailBar?.remove(); mailBar = null; };
/** The newest of this site's mails with a link (or a code with no code field focused to show it under): one bar, top right. */
function showMailBar(list: MailHit[]) {
  const f = getActiveElement();
  const underField = f instanceof HTMLInputElement && kindOf(f) === "otp" && !!box;
  const h = list.find((x) => x.matched && (x.hasLink || (x.code && !underField)));
  if (!h) return closeMailBar();
  if (mailBar?.isConnected && mailBar.dataset.key === h.key) return;
  closeMailBar();
  const r = shadow();
  mailBar = document.createElement("div");
  mailBar.className = "bar";
  mailBar.dataset.key = h.key;
  const field = inputs(document).find((i) => kindOf(i) === "otp" && !i.value.trim());
  mailBar.innerHTML = `<div class="t">${h.hasLink ? "Verification link from your email" : "Code from your email"}</div>
    <div class="s">${esc(h.domain)} · ${ago(h.time)}${h.subject ? ` · ${esc(h.subject)}` : ""}${h.linkHost ? `<br>Opens ${esc(h.linkHost)}` : ""}</div>
    ${h.code ? `<div class="code">${esc(spaced(h.code))}</div>` : ""}<div class="row"></div>`;
  const row = mailBar.querySelector<HTMLElement>(".row")!;
  row.append(button("Not now", "quiet", () => { mailDone.add(h.key); closeMailBar(); }));
  if (h.code && field) row.append(button("Fill code", h.hasLink ? "" : "primary", () => void useMailCode(h, field)));
  else if (h.code) row.append(button("Copy code", h.hasLink ? "" : "primary", async () => {
    const res = await send<{ code?: string }>({ t: "mailUse", key: h.key, what: "code" });
    if (res.code) await navigator.clipboard.writeText(res.code).catch(() => {});
    mailDone.add(h.key); closeMailBar();
  }));
  if (h.hasLink) row.append(button(h.linkText && h.linkText.length <= 24 ? h.linkText : "Open link", "primary", () => {
    mailDone.add(h.key); closeMailBar();
    void send({ t: "mailUse", key: h.key, what: "link" });
  }));
  if (barEl?.isConnected) mailBar.style.top = `${barEl.getBoundingClientRect().bottom + 10}px`;
  r.append(mailBar);
}
// A page that waits for mail starts the watch by itself; a single-page app can get there later, so look again now and then.
let mailLooks = 0;
function lookForMailWait() {
  if (mailWanted()) return watchMail();
  if (++mailLooks < 120) window.setTimeout(lookForMailWait, 5000);   // 10 minutes
}
window.setTimeout(lookForMailWait, 1200);

// ------------------------------------------------------------------ noticing a sign-in, to save it
let lastSent = { key: "", at: 0 };
function captured(scope: ParentNode) {
  capturedForm(scope);
  const pws = passwordsIn(scope).filter((i) => i.value && kindOf(i) !== "otp");
  if (!pws.length) {
    const user = inputs(scope).find((i) => kindOf(i) === "username" && i.value);
    if (user) void send({ t: "lastUser", username: user.value.trim() });
    return;
  }
  // A change-password form (current, new, confirm): the new one is the one typed twice.
  let pw = pws[0]!;
  for (let i = pws.length - 1; i > 0; i--) if (pws[i]!.value === pws[i - 1]!.value) { pw = pws[i]!; break; }
  const username = userFieldFor(scope, pws[0])?.value.trim() ?? "";
  const key = `${username}\u0000${pw.value}`;
  if (lastSent.key === key && Date.now() - lastSent.at < 4000) return;
  lastSent = { key, at: Date.now() };
  void send({ t: "submitted", username, password: pw.value });
}
document.addEventListener("submit", (e) => {
  const t = targetOf(e);
  if (t instanceof HTMLFormElement) captured(t);
  else if (e.target instanceof HTMLFormElement) captured(e.target);
}, true);
document.addEventListener("click", (e) => {
  const path = e.composedPath?.() ?? [e.target];
  let b: Element | null = null;
  for (const el of path) {
    if (el instanceof Element && el.closest) {
      b = el.closest("button, input[type=submit], input[type=button], [role=button], a");
      if (b) break;
    }
  }
  if (!b) return;
  const text = `${b.textContent ?? ""} ${(b as HTMLInputElement).value ?? ""} ${b.getAttribute("aria-label") ?? ""} ${b.id}`;
  if ((b as HTMLButtonElement).type === "submit" || SUBMIT_RE.test(text) || PAY_RE.test(text)) captured(scopeOf(b));
}, true);
document.addEventListener("keydown", (e) => {
  const t = targetOf(e);
  if (e.key === "Enter" && t instanceof HTMLInputElement) captured(scopeOf(t));   // a picked suggestion never gets here
}, true);
// A password typed and the page leaves without any of the above (script-driven sign-ins): keep it too.
addEventListener("pagehide", () => captured(document));

// ------------------------------------------------------------------ "Save this login?"
let barEl: HTMLElement | null = null;
let barTimer = 0;
/** The prompt stays on every page of the sign-in (the background asks again on each load) until Save, Never, Not now, or `until`. */
function offerSave(o: Offer) {
  if (barEl?.isConnected && barEl.dataset.id === o.id) return;
  barEl?.remove();
  clearTimeout(barTimer);
  const r = shadow();
  barEl = document.createElement("div");
  barEl.className = "bar";
  barEl.dataset.id = o.id;
  const update = o.state === "changed";
  const title = o.form === "card" ? (update ? "Update this card's date in Vault?" : "Save this card to Vault?") : o.form ? "Save this address to Vault?" : update ? "Update the password in Vault?" : "Save this login to Vault?";
  barEl.innerHTML = `<div class="t">${title}</div>
    <div class="s">${esc(o.username || "(no username)")} · ${esc(o.form ? o.sub ?? "" : o.name ?? o.site)}</div>
    <div class="row"><button class="quiet" data-x>Not now</button>${update ? "" : `<button data-never>Never here</button>`}<button class="primary" data-save>${update ? "Update" : "Save"}</button></div>`;
  const done = () => { clearTimeout(barTimer); barEl?.remove(); barEl = null; };
  barEl.querySelector<HTMLElement>("[data-x]")!.onclick = (e) => { if (!e.isTrusted) return; void send({ t: "save", id: o.id, decision: "dismiss" }); done(); };
  barEl.querySelector<HTMLElement>("[data-never]")?.addEventListener("click", (e) => { if (!e.isTrusted) return; void send({ t: "save", id: o.id, decision: "never" }); done(); });
  barEl.querySelector<HTMLElement>("[data-save]")!.onclick = async (e) => {
    if (!e.isTrusted) return;
    const res = await send<{ saved?: string; error?: string; locked?: boolean }>({ t: "save", id: o.id, decision: "save" });
    const s = barEl?.querySelector(".s");
    if (res.saved) { done(); cache = null; }
    else if (res.error === "expired") done();
    else if (s) s.textContent = res.locked ? "Vault is locked: unlock it in the toolbar, then press Save again." : `Couldn't save: ${res.error ?? "try again"}`;
  };
  r.append(barEl);
  barTimer = window.setTimeout(done, Math.max(1000, (o.until ?? Date.now() + 300_000) - Date.now()));
}

// ------------------------------------------------------------------ from the toolbar and the shortcut
chrome.runtime.onMessage.addListener((m: { t: string } & Record<string, string>, _sender, reply) => {
  if (m.t === "vaultPing") { reply({ ok: true }); return; }
  if (m.t === "offerSave" && window === top) offerSave(m as unknown as Offer);
  if (m.t === "listAt" && window === top) offerFrame(m as unknown as Parameters<typeof offerFrame>[0]);
  if (m.t === "listPicked" && away && away.no === Number(m.no) && document.hasFocus()) { const run = away.runs[Number(m.i)]; quiet(); run?.(); }
  if (m.t === "formFill") { const f = getActiveElement(); void fillForm(m as unknown as { card?: CardItem; address?: AddressItem }, isControl(f) && formOf(f) ? f : undefined); }   // a frame beside this one, of the same site
  if (m.t === "doFill") {
    quiet();
    const active = getActiveElement();
    const focused = active instanceof HTMLInputElement ? active : undefined;
    if (focused && kindOf(focused) === "otp" && m.code) fillCode(m.code, focused);
    else fillLogin(m.username ?? "", m.password ?? "", focused && kindOf(focused) ? focused : undefined, m.email ?? "");   // fill only: the person signs in (a captcha may still be running)
  }
  if (m.t === "fillBest") void fillBest();
  // Unlocked (or locked) in the toolbar: the list under the field changes at once, no reload.
  if (m.t === "unlocked" || m.t === "locked") {
    cache = null;
    quietUntil = 0;
    const active = getActiveElement();
    const f = boxFor ?? (isControl(active) ? active : null);
    if (f && offers(f)) void offerFor(f, "click");
  }
});

async function fillBest() {
  quiet();
    const active = getActiveElement();
    const focused = active instanceof HTMLInputElement ? active : undefined;
  const m = await matches(true);
  if (focused && kindOf(focused) === "otp") {
    const c = m.codes?.[0];
    if (c) { const r = await send<{ code?: string }>({ t: "code", id: c.id }); if (r.code) fillCode(r.code, focused); }
    return;
  }
  const l = m.logins?.[0];
  if (l) await fillFrom(l.id, focused && kindOf(focused) ? focused : undefined, false);
}

// Asked on every page load; asked again shortly after, because a fast redirect can load this page before the worker has stored the sign-in.
async function askPending() {
  for (const gap of [0, 1500, 2500]) {
    await sleep(gap);
    const o = await send<Offer | null>({ t: "pending" }).catch(() => null);
    if (o) return offerSave(o);
  }
}
if (window === top) void askPending();

// A login marked "Sign in automatically" signs in when its site's sign-in page loads: once per page load,
// and never right after a sign-in was tried on this site in this tab (a failed login page, a redirect loop).
let autoRan = false;
async function autoLogin() {
  if (autoRan || window !== top) return;
  autoRan = true;
  const r = await send<{ id: string | null }>({ t: "autoLogin" }).catch(() => ({ id: null }));
  if (!r.id) return;
  for (let i = 0; i < 20; i++) {   // up to 5 s for a script-built form
    const pw = passwordsIn(document).find((x) => kindOf(x) === "password" && !x.value);
    if (pw) { await fillFrom(r.id, pw, true); return; }
    await sleep(250);
  }
}
void autoLogin();

// ------------------------------------------------------------------ passkeys (from inject.ts in the page)
type PkReq = { __vault: "req"; id: number; kind: "create" | "get"; options: PkCreate | PkGet; conditional: boolean };
let conditional: { id: number; options: PkGet } | null = null;
let panel: HTMLElement | null = null;

const answer = (id: number, result: Record<string, unknown>) => window.postMessage({ __vault: "res", id, result }, location.origin);
const closePanel = () => { panel?.remove(); panel = null; };

/** Vault's own panel, out of the page's reach: only a real click on it counts. */
function showPanel(title: string, sub: string, build: (row: HTMLElement, done: () => void) => void, onCancel: () => void) {
  closePanel();
  const r = shadow();
  panel = document.createElement("div");
  panel.className = "bar pk";
  panel.innerHTML = `<div class="t">${esc(title)}</div><div class="s">${esc(sub)}</div><div class="list"></div><div class="row"></div>`;
  const row = panel.querySelector<HTMLElement>(".row")!;
  build(panel.querySelector<HTMLElement>(".list")!, closePanel);
  const other = document.createElement("button");
  other.className = "quiet";
  other.textContent = "Use another device or key";
  other.onclick = (e) => { if (!e.isTrusted) return; closePanel(); onCancel(); };
  row.prepend(other);
  r.append(panel);
}
const trusted = (fn: () => void) => (e: MouseEvent) => { if (e.isTrusted) fn(); };
function button(text: string, cls: string, fn: () => void) {
  const b = document.createElement("button");
  b.className = cls;
  b.textContent = text;
  b.onclick = trusted(fn);
  return b;
}

async function usePasskey(id: number | string) {
  if (!conditional) return;
  const c = conditional;
  conditional = null;
  answer(c.id, await send({ t: "pkGet", options: c.options, id: String(id) }) as Record<string, unknown>);
}

window.addEventListener("message", async (e) => {
  const d = e.data as PkReq | { __vault: "abort"; id: number };
  if (e.source !== window || !d || (d.__vault !== "req" && d.__vault !== "abort")) return;
  if (d.__vault === "abort") { if (conditional?.id === d.id) conditional = null; closePanel(); return; }
  type Check = { use: boolean; locked?: boolean; rpId?: string; username?: string; passkeys?: PasskeyHit[] };
  const check = await send<Check>({ t: "pkCheck", kind: d.kind, options: d.options }).catch((): Check => ({ use: false }));
  if (!check.use) return answer(d.id, { fallback: true });
  if (d.conditional) {
    if (check.locked || !check.passkeys?.length) return answer(d.id, { fallback: true });
    conditional = { id: d.id, options: d.options as PkGet };
    cache = null;
    return;
  }
  const retry = () => window.dispatchEvent(new MessageEvent("message", { data: d, source: window }));
  if (check.locked) {
    return showPanel("Vault is locked", "Unlock Vault in the toolbar to use your passkeys here.", (row, done) => {
      row.parentElement!.querySelector(".row")!.append(button("Unlock", "", unlock), button("Continue", "primary", () => { done(); retry(); }));
    }, () => answer(d.id, { fallback: true }));
  }
  if (d.kind === "create") {
    return showPanel("Save a passkey in Vault?", `${check.username ?? ""} · ${check.rpId ?? location.hostname}`, (row, done) => {
      row.parentElement!.querySelector(".row")!.append(button("Save passkey", "primary", async () => {
        done();
        answer(d.id, await send({ t: "pkCreate", options: d.options as PkCreate }) as Record<string, unknown>);
      }));
    }, () => answer(d.id, { fallback: true }));
  }
  const keys = check.passkeys ?? [];
  const site = check.rpId ?? location.hostname;
  showPanel(keys.length ? "Sign in with a passkey" : "No passkey in Vault for this site", keys.length ? site : `Vault has no passkey for ${site}. Sign in another way, then add one in your account settings there and Vault will save it.`, (list, done) => {
    list.parentElement!.querySelector(".row")!.append(button("Cancel", "", () => { done(); answer(d.id, { error: "Cancelled", name: "NotAllowedError" }); }));
    for (const p of keys) {
      const it = document.createElement("div");
      it.className = "it";
      it.innerHTML = passkeyHtml(p);
      it.onclick = trusted(async () => { done(); answer(d.id, await send({ t: "pkGet", options: d.options as PkGet, id: p.id }) as Record<string, unknown>); });
      list.append(it);
    }
  }, () => answer(d.id, { fallback: true }));
});
