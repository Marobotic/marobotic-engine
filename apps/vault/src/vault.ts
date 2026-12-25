// Vault's data: every item is sealed on its own with the vault key, so items sync one by one and
// the server (or a copied file) shows nothing but ids and times. Even an item's type is inside its box.
import {
  KDF_V1, deriveKeys, keyId, newRecoveryCode, newVaultKey, openText, randomKey, recoveryKeyFrom, seal, unwrapVaultKey,
  type KdfParams, type Sealed,
} from "@marobotic/crypto";
import type { OtpEntry } from "@marobotic/otp";

/** A 2FA code on its own. `inLogin` marks a login's own code shown as a code (never stored). */
export type TotpItem = { type: "totp"; otp: OtpEntry; label?: string; notes?: string; favorite?: boolean; inLogin?: boolean };
/** A login: email and/or username, password and its own one-time code. `totpId` is the older link to a separate code.
 *  `apps` are the Windows programs ("discord.exe") and Android apps ("com.discord") this one login fills too. */
export type LoginItem = { type: "login"; name: string; urls: string[]; apps?: string[]; username: string; email?: string; password: string; otp?: OtpEntry; totpId?: string; notes?: string; favorite?: boolean; autoSignIn?: boolean };
export type PasskeyItem = {
  type: "passkey"; rpId: string; credentialId: string; userHandle: string; username: string; privateKeyPkcs8: string; counter: number;
  displayName?: string; rpName?: string; created?: number; favorite?: boolean;
};
export type NoteItem = { type: "note"; title: string; body: string };
/** A payment card. `name` is what its owner calls it ("Work Visa"); `cvc` only when they chose to keep it. */
export type CardItem = { type: "card"; name: string; holder: string; number: string; month?: number; year?: number; cvc?: string; notes?: string; favorite?: boolean };
/** A person at an address, for delivery and billing forms. `country` is the two-letter code. */
export type AddressItem = {
  type: "address"; name: string; first: string; last: string; company?: string; line1: string; line2?: string; city: string; state?: string; zip?: string; country: string;
  phone?: string; email?: string; notes?: string; favorite?: boolean;
};
/** How often each login was picked on one device (src/usage.ts). Hidden: never listed. */
export type UsageItem = { type: "usage"; counts: Record<string, number> };
export type ItemData = TotpItem | LoginItem | PasskeyItem | NoteItem | UsageItem | CardItem | AddressItem;
export type Item = { id: string; updated: number; data: ItemData };

/** What leaves the device for each item. */
export type SealedItem = { id: string; updated: number; deleted?: boolean; box?: Sealed };

export type VaultFile = {
  format: "marobotic-vault";
  v: 1;
  email: string;
  kdf: KdfParams;
  /** Set when the vault opens with a master password of its own, which never leaves the device: that password's
   *  random salt. Without it the account password opens the vault. */
  master?: string;
  kid?: string;         // which vault key sealed this (keyId), since a master password makes a new one
  byPassword: Sealed;   // the vault key, sealed with the key from the account password (or the master password)
  byRecovery: Sealed;   // the vault key, sealed with the printed recovery kit
  items: SealedItem[];
};

const newId = () => crypto.randomUUID();
/** The "email" of a vault that belongs to no account: it stays on its device and is never sent. */
export const LOCAL = "local";
/** Another device gave the vault a new key (a master password was set there): this one has to be opened again. */
export class OtherKey extends Error {}
const wrapKeyOf = (f: Pick<VaultFile, "email" | "master" | "kdf">, password: string) => deriveKeys(f.master ? `master:${f.master}` : f.email, password, f.kdf).wrapKey;
const newSalt = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

export class Vault {
  private items = new Map<string, Item>();
  private gone = new Map<string, number>(); // deleted ids -> when, so a deletion syncs too
  // Each item's sealed box, kept until the item changes: saving then seals only what changed
  // (sealing every item on every save made big vaults slow).
  private boxes = new Map<string, Sealed>();
  private olds: Uint8Array[] = [];   // keys this vault had before (this session): items still sealed with one can be read
  private headChanged = false;       // the password or recovery kit changed here and the server doesn't have it yet

  private constructor(private file: Omit<VaultFile, "items">, private key: Uint8Array, private clock: () => number) {}

  /** A brand-new vault. Show `recoveryCode` once and ask the user to print or write it down. */
  static create(email: string, password: string, opts: { kdf?: KdfParams; clock?: () => number; master?: boolean } = {}) {
    const head = { email: email.trim().toLowerCase(), kdf: opts.kdf ?? KDF_V1, ...(opts.master ? { master: newSalt() } : {}) };
    const recovery = newRecoveryCode();
    const k = newVaultKey(wrapKeyOf(head, password), recovery.key);
    const vault = new Vault({ format: "marobotic-vault", v: 1, ...head, kid: keyId(k.vaultKey), byPassword: k.byPassword, byRecovery: k.byRecovery }, k.vaultKey, opts.clock ?? Date.now);
    return { vault, recoveryCode: recovery.code };
  }

  static unlock(file: VaultFile, password: string, clock: () => number = Date.now): Vault {
    let key: Uint8Array;
    try { key = unwrapVaultKey(wrapKeyOf(file, password), file.byPassword); } catch { throw new Error("wrong password"); }
    return Vault.load(file, key, clock);
  }

  /** After a password reset: the recovery kit opens the vault, then setPassword() seals it for the new one. */
  static unlockWithRecovery(file: VaultFile, recoveryCode: string, clock: () => number = Date.now): Vault {
    let key: Uint8Array;
    try { key = unwrapVaultKey(recoveryKeyFrom(recoveryCode), file.byRecovery); } catch { throw new Error("that recovery code does not open this vault"); }
    return Vault.load(file, key, clock);
  }

  /** Opened again with the vault key itself (the browser extension keeps it in memory-only session
   *  storage between restarts of its background worker). */
  static withKey(file: VaultFile, key: Uint8Array, clock: () => number = Date.now): Vault {
    try { return Vault.load(file, key, clock); } catch { throw new Error("wrong key"); }
  }
  /** The vault key, for withKey(). Never written anywhere that outlives the browser session. */
  keyBytes(): Uint8Array { return this.key; }
  get email(): string { return this.file.email; }

  private static load(file: VaultFile, key: Uint8Array, clock: () => number): Vault {
    const { items, ...head } = file;
    const v = new Vault(head, key, clock);
    for (const s of items) v.take(s);
    return v;
  }

  private take(s: SealedItem) {
    if (s.deleted || !s.box) { this.items.delete(s.id); this.boxes.delete(s.id); this.gone.set(s.id, s.updated); return; }
    let text: string | null = null, mine = true;
    for (const key of [this.key, ...this.olds]) {
      try { text = openText(key, s.box, `item:${s.id}`); mine = key === this.key; break; } catch { /* the next key */ }
    }
    if (text === null) throw new Error("wrong key, or the data was changed");
    this.items.set(s.id, { id: s.id, updated: s.updated, data: JSON.parse(text) as ItemData });
    if (mine) this.boxes.set(s.id, s.box); else this.boxes.delete(s.id);   // sealed again with today's key
    this.gone.delete(s.id);
  }

  list(type?: ItemData["type"]): Item[] {
    return [...this.items.values()].filter((i) => !type || i.data.type === type);
  }
  get(id: string): Item | undefined { return this.items.get(id); }

  add(data: ItemData): Item {
    const item = { id: newId(), updated: this.clock(), data };
    this.items.set(item.id, item);
    return item;
  }
  update(id: string, data: ItemData): Item {
    if (!this.items.has(id)) throw new Error("no such item");
    const item = { id, updated: this.clock(), data };
    this.items.set(id, item);
    this.boxes.delete(id);
    return item;
  }
  remove(id: string) {
    this.boxes.delete(id);
    if (this.items.delete(id)) this.gone.set(id, this.clock());
  }

  /** Seal everything for saving or syncing. */
  toFile(): VaultFile {
    const items: SealedItem[] = [...this.items.values()].map((i) => {
      let box = this.boxes.get(i.id);
      if (!box) { box = seal(this.key, JSON.stringify(i.data), `item:${i.id}`); this.boxes.set(i.id, box); }
      return { id: i.id, updated: i.updated, box };
    });
    for (const [id, updated] of this.gone) items.push({ id, updated, deleted: true });
    return { ...this.file, items };
  }

  /** Another device's items: the newer edit of each item wins, deletions included. Returns how many changed here. */
  merge(remote: SealedItem[]): number {
    let changed = 0;
    for (const s of remote) {
      const mine = this.items.get(s.id)?.updated ?? this.gone.get(s.id) ?? -1;
      if (s.updated > mine) { this.take(s); changed++; }
    }
    return changed;
  }

  /** Everything from another open copy of this vault, even one sealed with another key (this device's copy from before
   *  a master password was set elsewhere). The newer edit of each item wins, as in merge(). */
  takeFrom(other: Vault): number {
    this.olds.push(other.key);
    return this.merge(other.toFile().items);
  }

  /** The server's newer vault, saved by another device: its items, and its password and recovery kit unless they
   *  were changed here since. (Taking only the items let the next save put an old kit back.) */
  absorb(remote: VaultFile): number {
    const id = remote.kid;
    const older = !!id && this.olds.some((k) => keyId(k) === id);
    if (id && !older && id !== keyId(this.key)) throw new OtherKey("Vault's lock was changed on another device. Sign in again.");
    const changed = this.merge(remote.items);
    if (older) this.headChanged = true;
    else if (!this.headChanged) { const { items: _items, ...head } = remote; this.file = head; }
    return changed;
  }
  /** The server has `sent`: later changes by other devices may be taken again. */
  sent(sent: VaultFile) {
    if (sent.byPassword === this.file.byPassword && sent.byRecovery === this.file.byRecovery) this.headChanged = false;
  }
  /** A changed password or recovery kit the server doesn't have yet. */
  get lockUnsent(): boolean { return this.headChanged; }
  get hasMaster(): boolean { return !!this.file.master; }
  get isLocal(): boolean { return this.file.email === LOCAL; }
  /** Whether `password` is the one that opens this vault now. */
  opensWith(password: string): boolean {
    try { unwrapVaultKey(wrapKeyOf(this.file, password), this.file.byPassword); return true; } catch { return false; }
  }
  /** A vault from this device alone joins an account; it keeps its master password. */
  joinAccount(email: string) { this.file = { ...this.file, email: email.trim().toLowerCase() }; this.headChanged = true; }

  /** The vault opens with a master password from now on. Copies saved earlier were sealed for the account password,
   *  so the vault gets a new key and every item is sealed again. Returns the new recovery code, to show once. */
  setMaster(password: string): string {
    this.olds.unshift(this.key);
    this.key = randomKey();
    this.boxes.clear();
    const r = newRecoveryCode();
    const head = { ...this.file, master: newSalt(), kid: keyId(this.key) };
    this.file = { ...head, byPassword: seal(wrapKeyOf(head, password), this.key, "vault-key"), byRecovery: seal(r.key, this.key, "vault-key") };
    this.headChanged = true;
    return r.code;
  }
  /** Another master password for the same vault: only the vault key is sealed again. */
  changeMaster(password: string) {
    const head = { ...this.file, master: newSalt() };
    this.file = { ...head, byPassword: seal(wrapKeyOf(head, password), this.key, "vault-key") };
    this.headChanged = true;
  }

  /** A fresh recovery kit: the vault key is sealed for a new code and the old code stops working.
   *  Returns the new code, to show once. */
  newRecoveryKit(): string {
    const r = newRecoveryCode();
    this.file = { ...this.file, byRecovery: seal(r.key, this.key, "vault-key") };
    this.headChanged = true;
    return r.code;
  }

  /** The account password opens the vault (a new one, also after a reset + recovery, or instead of a master password):
   *  only the vault key is sealed again. */
  setPassword(newPassword: string) {
    const { master: _master, ...head } = this.file;
    this.file = { ...head, byPassword: seal(wrapKeyOf(head, newPassword), this.key, "vault-key") };
    this.headChanged = true;
  }
}
