// A typed sign-in that Vault may save: kept per tab until Save, Never, or until it is too old.
// Not now hides it but remembers the dismissed credentials for the remaining TTL,
// however many pages the sign-in redirects through. Pure logic over a small storage interface, so it runs
// the same in the worker (chrome.storage.session: memory only, never on disk) and in the tests.
import { siteKey } from "../../vault/src/domains.ts";

export const PENDING_TTL = 5 * 60_000;

export type PendingSave = {
  id: string; tabId: number; url: string; origin: string; username: string; password: string;
  state: "new" | "changed"; name?: string; loginId?: string; at: number; dismissed?: boolean;
};

export type Store = {
  get<T>(key: string): Promise<T | undefined>;
  set(o: Record<string, unknown>): Promise<void>;
  del(key: string | string[]): Promise<void>;
};

type LoginRow = { id: string; data: { name: string; username: string; email?: string; password: string } };

/** Same site = same registrable domain (or sign-in group), so login.example.com -> www.example.com -> example.com. */
export const sameSiteUrls = (a: string, b: string) => { const x = siteKey(a), y = siteKey(b); return !!x && x === y; };
const identity = (s: string | undefined) => (s ?? "").trim().toLowerCase();

/** What a typed sign-in means for the logins already saved on the site: nothing to do, a new login, or a changed password. */
export function classify(site: LoginRow[], username: string, password: string): { state: "new" | "changed"; login?: LoginRow } | null {
  const who = identity(username);
  const matches = who
    ? site.filter((l) => identity(l.data.username) === who || identity(l.data.email ?? "") === who)
    : site;
  // Password-only steps often follow a username page, and a site may have several saved accounts.
  // Check every candidate before choosing an update target, including old duplicate rows.
  if (matches.some((l) => l.data.password === password)) return null;
  if (!who && matches.length > 1) return null; // no identity: never invent a blank login or update an arbitrary account
  const same = matches[0];
  return same ? { state: "changed", login: same } : { state: "new" };
}

const key = (tabId: number) => `pending:${tabId}`;

export function pendingStore(store: Store, now: () => number = Date.now) {
  const fresh = (p: PendingSave | undefined): p is PendingSave => !!p && now() - p.at <= PENDING_TTL;
  return {
    async put(p: PendingSave): Promise<PendingSave> {
      const old = await store.get<PendingSave>(key(p.tabId));
      // Repeated click/submit/pagehide captures must not reset the id, expiry or dismissal.
      if (fresh(old) && sameSiteUrls(old.url, p.url) && identity(old.username) === identity(p.username) && old.password === p.password) return old;
      await store.set({ [key(p.tabId)]: p });
      return p;
    },
    /** The pending sign-in of a tab if it belongs to the site of `url` and hasn't expired. Never consumes it. */
    async peek(tabId: number, url: string): Promise<PendingSave | undefined> {
      const p = await store.get<PendingSave>(key(tabId));
      if (!p) return undefined;
      if (!fresh(p)) { await store.del(key(tabId)); return undefined; }
      return !p.dismissed && sameSiteUrls(p.url, url) ? p : undefined;
    },
    /** By the id the prompt carries, so an answer for an older prompt never touches a newer one. */
    async byId(tabId: number, id: string): Promise<PendingSave | undefined> {
      const p = await store.get<PendingSave>(key(tabId));
      return fresh(p) && !p.dismissed && p.id === id ? p : undefined;
    },
    async dismiss(tabId: number, id: string) {
      const p = await store.get<PendingSave>(key(tabId));
      if (fresh(p) && p.id === id) await store.set({ [key(tabId)]: { ...p, dismissed: true } });
    },
    clear: (tabId: number) => store.del(key(tabId)),
  };
}
