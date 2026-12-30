// What stays on this device, all of it sealed: the list of files and the upload queue (IndexedDB), and the files
// themselves (the browser's own file system, which only this app's pages can reach). Used from the worker only.
const DB = "vault-files", STORES = ["files", "queue", "thumbs", "kv"] as const;
type Store = (typeof STORES)[number];

let db: Promise<IDBDatabase> | null = null;
const opened = () => (db ??= new Promise((ok, no) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => { for (const s of STORES) r.result.createObjectStore(s); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => { db = null; no(r.error); };
}));
async function run<T>(store: Store, mode: IDBTransactionMode, job: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const t = (await opened()).transaction(store, mode), r = job(t.objectStore(store));
  return new Promise((ok, no) => { t.oncomplete = () => ok(r.result); t.onerror = t.onabort = () => no(t.error); });
}
export const get = <T>(s: Store, k: string) => run<T | undefined>(s, "readonly", (o) => o.get(k));
export const all = <T>(s: Store) => run<T[]>(s, "readonly", (o) => o.getAll());
export const put = (s: Store, k: string, v: unknown) => run(s, "readwrite", (o) => o.put(v, k));
export const del = (s: Store, k: string) => run(s, "readwrite", (o) => o.delete(k));
export const clear = (s: Store) => run(s, "readwrite", (o) => o.clear());

type Handle = { read(b: BufferSource, o?: { at: number }): number; write(b: BufferSource, o?: { at: number }): number; truncate(n: number): void; getSize(): number; flush(): void; close(): void };
type Dir = FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };
/** "sealed": files as they are on the server. "open/<tab>": one being looked at that is too big for memory. */
export async function dir(path: string, create = true): Promise<Dir> {
  let d = await navigator.storage.getDirectory();
  for (const p of path.split("/")) d = await d.getDirectoryHandle(p, { create });
  return d as Dir;
}
export async function sizeOf(path: string, name: string): Promise<number> {
  try { return (await (await (await dir(path)).getFileHandle(name)).getFile()).size; } catch { return -1; }
}
export async function read(path: string, name: string): Promise<File> { return (await (await dir(path)).getFileHandle(name)).getFile(); }
/** Opens a file for writing; the only one at it until closed. */
export async function writer(path: string, name: string): Promise<Handle> {
  const f = await (await dir(path)).getFileHandle(name, { create: true });
  return (f as unknown as { createSyncAccessHandle(): Promise<Handle> }).createSyncAccessHandle();
}
export async function wipe(path: string, name: string): Promise<void> {
  try { await (await dir(path)).removeEntry(name, { recursive: true }); } catch { /* not there */ }
}
export async function names(path: string): Promise<string[]> {
  const out: string[] = [];
  for await (const n of (await dir(path)).keys()) out.push(n);
  return out;
}
export const fullDisk = (e: unknown) => (e instanceof DOMException && e.name === "QuotaExceededError");
