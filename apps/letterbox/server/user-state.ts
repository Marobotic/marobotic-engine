// Per-user Letterbox state on the server: category tabs/rules and remembered unsubscribed senders,
// stored atomically in LETTERBOX_DATA/user-state.json so every device stays in sync.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cleanCategories, defaultCategories, moveSenderToCategory, type UserCategories } from "./categories.ts";

export type UnsubscribedRecord = {
  account: string;
  sender: string;
  name: string;
  at: number;
  method: "one-click" | "mailto" | "url";
};

type OwnerState = {
  categories?: UserCategories;
  unsubscribed?: Record<string, UnsubscribedRecord>;
};

export class UserStateStore {
  private readonly file: string | null;
  private data: Record<string, OwnerState> = {};

  constructor(file?: string) {
    this.file = file ?? null;
    if (this.file && existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, "utf8"));
        if (parsed && typeof parsed === "object") this.data = parsed;
      } catch {
        this.data = {};
      }
    }
  }

  private save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify(this.data, null, 1), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }

  private bucket(owner: string): OwnerState {
    const key = owner.trim().toLowerCase();
    return (this.data[key] ??= {});
  }

  getCategories(owner: string): UserCategories {
    const saved = this.data[owner.trim().toLowerCase()]?.categories;
    return saved ? cleanCategories(saved) : defaultCategories();
  }

  setCategories(owner: string, next: unknown): UserCategories {
    const cleaned = cleanCategories(next);
    this.bucket(owner).categories = cleaned;
    this.save();
    return cleaned;
  }

  resetCategories(owner: string): UserCategories {
    const fresh = defaultCategories();
    this.bucket(owner).categories = fresh;
    this.save();
    return fresh;
  }

  moveSender(owner: string, sender: string, targetTabId: string): UserCategories {
    const current = this.getCategories(owner);
    const updated = moveSenderToCategory(current, sender, targetTabId);
    this.bucket(owner).categories = updated;
    this.save();
    return updated;
  }

  private unsubKey(account: string, sender: string): string {
    return `${account}:${sender.trim().toLowerCase()}`;
  }

  getUnsubscribed(owner: string): Map<string, UnsubscribedRecord> {
    const raw = this.data[owner.trim().toLowerCase()]?.unsubscribed ?? {};
    const out = new Map<string, UnsubscribedRecord>();
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === "object" && typeof v.account === "string" && typeof v.sender === "string") {
        out.set(k, v);
      }
    }
    return out;
  }

  markUnsubscribed(owner: string, rec: UnsubscribedRecord): void {
    const b = this.bucket(owner);
    b.unsubscribed ??= {};
    const sender = rec.sender.trim().toLowerCase();
    b.unsubscribed[this.unsubKey(rec.account, sender)] = { ...rec, sender };
    this.save();
  }

  forgetAccount(owner: string, accountId: string): void {
    const b = this.data[owner.trim().toLowerCase()];
    if (!b?.unsubscribed) return;
    let changed = false;
    for (const k of Object.keys(b.unsubscribed)) {
      if (k.startsWith(`${accountId}:`)) { delete b.unsubscribed[k]; changed = true; }
    }
    if (changed) this.save();
  }
}
