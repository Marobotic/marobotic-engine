// A typed sign-in that Vault may save: kept per tab until Save, Never or Not now, or until it is too old,
// however many pages the sign-in redirects through. Pure logic over a small storage interface, so it runs
// the same in the worker (chrome.storage.session: memory only, never on disk) and in the tests.
import { siteKey } from "../../vault/src/domains.ts";

export const PENDING_TTL = 5 * 60_000;

export type PendingSave = {
  id: string; tabId: number; url: string; origin: string; username: string; password: string;
  state: "new" | "changed"; name?: string; loginId?: string; at: number;
};

export type Store = {
  get<T>(key: string): Promise<T | undefined>;
  set(o: Record<string, unknown>): Promise<void>;
  del(key: string | string[]): Promise<void>;
};

type LoginRow = { id: string; data: { name: string; username: string; email?: string; password: string } };

/** Same site = same registrable domain (or sign-in group), so login.example.com -> www.example.com -> example.com. */
export const sameSiteUrls = (a: string, b: string) => { const x = siteKey(a), y = siteKey(b); return !!x && x === y; };

/** What a typed sign-in means for the logins already saved on the site: nothing to do, a new login, or a changed password. */
export function classify(site: LoginRow[], username: string, password: string): { state: "new" | "changed"; login?: LoginRow } | null {
  const who = username.toLowerCase();
  const same = username
    ? site.find((l) => l.data.username.toLowerCase() === who || (l.data.email ?? "").toLowerCase() === who)
    : site.length === 1 ? site[0] : undefined;
  if (same && same.data.password === password) return null;
  return same ? { state: "changed", login: same } : { state: "new" };
}

const key = (tabId: number) => `pending:${tabId}`;

export function pendingStore(store: Store, now: () => number = Date.now) {
  const fresh = (p: PendingSave | undefined): p is PendingSave => !!p && now() - p.at <= PENDING_TTL;
  return {
    put: (p: PendingSave) => store.set({ [key(p.tabId)]: p }),
    /** The pending sign-in of a tab if it belongs to the site of `url` and hasn't expired. Never consumes it. */
    async peek(tabId: number, url: string): Promise<PendingSave | undefined> {
      const p = await store.get<PendingSave>(key(tabId));
      if (!p) return undefined;
      if (!fresh(p)) { await store.del(key(tabId)); return undefined; }
      return sameSiteUrls(p.url, url) ? p : undefined;
    },
    /** By the id the prompt carries, so an answer for an older prompt never touches a newer one. */
    async byId(tabId: number, id: string): Promise<PendingSave | undefined> {
      const p = await store.get<PendingSave>(key(tabId));
      return fresh(p) && p.id === id ? p : undefined;
    },
    clear: (tabId: number) => store.del(key(tabId)),
  };
}
