// What the pages, the popup and the background say to each other.
export type LoginHit = { id: string; name: string; username: string; email: string; site: string };
export type CodeHit = { id: string; issuer: string; account: string; code: string; remaining: number; period: number };
import type { AddressItem, CardItem } from "../../vault/src/vault.ts";
import type { MailHit } from "../../vault/src/mailcodes.ts";
export type { MailHit };
export type PasskeyHit = { id: string; rpId: string; username: string; displayName: string };
export type Matches = { logins?: LoginHit[]; codes?: CodeHit[]; passkeys?: PasskeyHit[]; locked?: boolean; error?: string; site?: string };
/** A saved card or address as a page may see it: a card is only ever "Visa •••• 4242" until it is picked. */
/** One row of the list under a field, as data. */
export type Row = { k: "locked" } | { k: "form"; h: FormHit } | { k: "login"; h: LoginHit } | { k: "passkey"; h: PasskeyHit } | { k: "code"; h: CodeHit } | { k: "mail"; h: MailHit } | { k: "password"; pw: string };
/** A list for a frame too low to hold it, shown by the page around the frame. */
export type FrameList = { no: number; head: string; rows: Row[]; force?: boolean };
export type FormHit = { id: string; title: string; sub: string; expired?: boolean };
export type FormData_ = { card?: CardItem; address?: AddressItem };
export type Offer = { form?: "card" | "address"; sub?: string } & { id: string; site: string; username: string; state: "new" | "changed"; name?: string; until?: number };

export type Settings = {
  suggest: boolean;        // logins under sign-in fields
  suggestCodes: boolean;   // 2FA codes under code fields
  mailCodes: boolean;      // codes and links from new mail (Letterbox)
  suggestPasswords: boolean; // a strong password under new-password fields
  forms: boolean;          // cards and addresses under payment and address fields
  offerSave: boolean;      // "Save this login?" after signing in, and a new card or address after a form is sent
  passkeys: boolean;       // make and use passkeys in Vault
  takeover: boolean;       // the browser's own password saving is off
  lockAfter: number;       // minutes without use; 0 = never by itself
  stayUnlocked: boolean;   // open again by itself after the browser restarts (no password)
};
export const DEFAULTS: Settings = { suggest: true, suggestCodes: true, mailCodes: true, suggestPasswords: true, forms: true, offerSave: true, passkeys: true, takeover: true, lockAfter: 0, stayUnlocked: true };

/** One entry in the popup's lists. */
export type Summary = {
  id: string; kind: "login" | "totp" | "passkey" | "card" | "address"; title: string; sub: string; site: string; favorite?: boolean;
  code?: string; remaining?: number; period?: number;
};
export type Detail =
  | { kind: "login"; id: string; name: string; username: string; email: string; password: string; urls: string[]; notes: string; site: string; code?: CodeHit; favorite?: boolean; autoSignIn?: boolean }
  | { kind: "totp"; id: string; issuer: string; account: string; site: string; code: CodeHit; favorite?: boolean;
      name: string; service: string; digits: number; period: number; algorithm: string; notes: string }
  | { kind: "card"; id: string; item: CardItem; favorite?: boolean }
  | { kind: "address"; id: string; item: AddressItem; favorite?: boolean }
  | { kind: "passkey"; id: string; rpId: string; rpName: string; username: string; displayName: string; created?: number; site: string };
/** An edited 2FA code (vault/src/codes.ts); an empty `secret` keeps the key. */
export type CodeInput = { id: string; name: string; issuer: string; account: string; secret: string; digits: number; period: number; algorithm: "SHA1" | "SHA256" | "SHA512"; notes: string };
export type LoginInput = { id?: string; name: string; username: string; email: string; password: string; urls: string[]; notes: string; otpKey?: string; removeOtp?: boolean; autoSignIn?: boolean };
/** `local`: a vault without an account, only in this browser. `master`: it opens with a password of its own. */
export type State = { state: "signedOut" | "locked" | "open"; email?: string; local?: boolean; master?: boolean; synced?: "synced" | "offline" | "signedOut"; settings: Settings; app?: { unlocked: boolean; email?: string } };

/** A WebAuthn call from a page, with every binary field as base64url. */
export type PkCreate = {
  rp: { id?: string; name?: string }; user: { id: string; name: string; displayName?: string }; challenge: string;
  pubKeyCredParams: { type: string; alg: number }[]; excludeCredentials?: { id: string }[]; prf?: Prf;
};
/** WebAuthn's PRF extension: the site's salts, for everyone or per credential. */
export type Prf = { eval?: PrfIn; evalByCredential?: Record<string, PrfIn> };
export type PrfIn = { first: string; second?: string };
export type PkGet = { rpId?: string; challenge: string; allowCredentials?: { id: string }[]; prf?: Prf };

export type Msg =
  // pages
  | { t: "match" } | { t: "fill"; id: string } | { t: "code"; id: string }
  | { t: "mailCodes" } | { t: "mailUse"; key: string; what: "code" | "link" }
  | { t: "submitted"; username: string; password: string } | { t: "lastUser"; username: string }
  | { t: "pending" } | { t: "save"; id: string; decision: "save" | "never" | "dismiss" } | { t: "autoLogin" } | { t: "openPopup" } | { t: "settings" }
  | { t: "forms"; kind: "card" | "address" } | { t: "formPick"; id: string } | { t: "around"; list: FrameList | null; sel?: number } | { t: "listPick"; doc: string; no: number; i: number } | { t: "formSent"; card?: CardItem; address?: AddressItem }
  | { t: "pkCheck"; kind: "create" | "get"; options: PkCreate | PkGet }
  | { t: "pkCreate"; options: PkCreate } | { t: "pkGet"; options: PkGet; id: string }
  // the popup
  | { t: "state" } | { t: "fromApp" } | { t: "signIn"; email: string; password: string; master?: string } | { t: "createLocal"; password: string } | { t: "unlockLocal"; password: string } | { t: "recoverLocal"; code: string; next: string }
  | { t: "setMaster"; current: string; next: string } | { t: "lock" } | { t: "signOut" } | { t: "sync" }
  | { t: "list"; q: string; site: boolean } | { t: "item"; id: string } | { t: "saveLogin"; login: LoginInput } | { t: "saveCode"; code: CodeInput } | { t: "saveForm"; id?: string; item: CardItem | AddressItem } | { t: "delete"; id: string }
  | { t: "pin"; id: string } | { t: "fillTab"; id: string } | { t: "setSettings"; settings: Partial<Settings> }
  | { t: "never" } | { t: "unnever"; site: string } | { t: "generate" };

export const send = <T = unknown>(m: Msg): Promise<T> => chrome.runtime.sendMessage(m) as Promise<T>;
