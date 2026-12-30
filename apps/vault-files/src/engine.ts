// Everything that isn't the screen: sealing, the upload queue, the list, downloads and opening. It runs in a worker: the
// screen stays quick, and the browser doesn't slow its timers when the tab is in the background, so uploads keep their pace.
//
// Locked, it goes on uploading: what waits in the queue is sealed already, and only the session is needed for that.
import { init } from "@marobotic/crypto";
import { api, ApiError, Offline, type Api, type Remote } from "./api.ts";
import * as c from "./crypto.ts";
import { Pace } from "./pace.ts";
import * as store from "./store.ts";

/** A file as the screen shows it. `here`: a copy is on this device. */
export type Item = c.Meta & { id: string; here: boolean; thumb: boolean; up?: Up; down?: number };
/** Its upload, while it isn't on marobotic.dev yet. */
export type Up = { state: "sealing" | "waiting" | "sending" | "failed"; got: number; size: number; error?: string };
export type State = {
  items: Item[]; paused: boolean; offline: boolean; signedOut: boolean; speed: number; left: number;
  used: number; limit: number | null; onDevice: number;
};
export type Settings = { rate: number; keep: boolean; paused: boolean };   // rate: kilobits a second, 0 = no limit
type Job = { id: string; size: number; meta: string; thumb: Uint8Array | null; state: "sealing" | "waiting" | "failed"; got: number; added: number; error?: string; replaces?: string };
type Known = Exclude<Remote, { deleted: true }>;

const IN_FLIGHT = 4;
const IN_MEMORY = 48 * 1024 * 1024;   // bigger files are opened through the disk
export const DEFAULTS: Settings = { rate: 1000, keep: true, paused: false };

export function engine(tell: (s: State) => void) {
  let net: Api, session = "", box: Uint8Array | null = null, settings = DEFAULTS;
  const files = new Map<string, Known>(), jobs = new Map<string, Job>(), metas = new Map<string, c.Meta>();
  const here = new Map<string, number>(), downs = new Map<string, { got: number; stop: AbortController; done: Promise<void> }>();
  const gone = new Set<string>();     // deleted here, the server doesn't know yet
  let rev = 0, used = 0, limit: number | null = null, offline = false, signedOut = false, sending = "", speed = 0;
  const tab = c.newId();
  const pace = new Pace(() => (settings.rate * 1000) / 8);

  // ------------------------------------------------------------------ the list
  function metaOf(id: string, sealed: string): c.Meta | null {
    const k = id + sealed.slice(-24);
    let m = metas.get(k);
    if (!m && box) try { metas.set(k, (m = c.openMeta(box, id, sealed))); } catch { return null; }   // sealed by a key this account no longer has
    return m ?? null;
  }
  function state(): State {
    const items: Item[] = [];
    if (box) {
      const replaced = new Set([...jobs.values()].map((j) => j.replaces));
      for (const j of jobs.values()) {
        const m = metaOf(j.id, j.meta);
        if (m) items.push({ ...m, id: j.id, here: here.get(j.id) === c.sealedSize(m.size), thumb: !!j.thumb, up: { state: sending === j.id ? "sending" : j.state, got: j.got, size: j.size, error: j.error } });
      }
      for (const f of files.values()) {
        if (jobs.has(f.id) || !f.done || gone.has(f.id) || replaced.has(f.id)) continue;
        const m = metaOf(f.id, f.meta);
        if (m) items.push({ ...m, id: f.id, here: here.get(f.id) === f.size, thumb: f.thumb, down: downs.get(f.id)?.got });
      }
      items.sort((a, b) => b.added - a.added || (a.id < b.id ? -1 : 1));
    }
    let left = 0;
    for (const j of jobs.values()) if (j.state !== "failed") left += j.size - j.got;
    return { items, paused: settings.paused, offline, signedOut, speed, left, used, limit, onDevice: [...here.values()].reduce((a, n) => a + n, 0) };
  }
  let telling = 0;
  /** At most ten times a second, however busy the queue is. */
  const say = () => { telling ||= setTimeout(() => { telling = 0; tell(state()); }, 100) as unknown as number; };

  /** Remembers how the last request went; true when it was only the connection. */
  function noted(e: unknown): boolean {
    if (e instanceof ApiError && e.status === 401) { signedOut = true; say(); return true; }
    if (e instanceof Offline) { offline = true; say(); return true; }
    return false;
  }
  const fine = () => { if (offline) { offline = false; wake?.(); say(); } };

  let listing: Promise<void> | null = null;
  const refresh = () => (listing ??= (async () => {
    if (!session || signedOut) return;
    for (const id of gone) try { await net.remove(id); await settledDelete(id); } catch (e) { if (e instanceof ApiError && e.status === 404) await settledDelete(id); else throw e; }
    const r = await net.list(rev);
    fine();
    used = r.used; limit = r.limit;
    for (const f of r.files) {
      if (f.deleted) {
        files.delete(f.id); await store.del("files", f.id); await store.del("thumbs", f.id);
        if (!jobs.has(f.id)) { here.delete(f.id); await store.wipe("sealed", f.id); }
      } else { files.set(f.id, f); await store.put("files", f.id, f); }
    }
    if (r.rev !== rev) { rev = r.rev; await store.put("kv", "rev", rev); }
    say();
  })().catch((e) => { if (!noted(e)) console.error(e); }).finally(() => { listing = null; }));
  async function settledDelete(id: string) { gone.delete(id); await store.put("kv", "gone", [...gone]); }

  // ------------------------------------------------------------------ adding: sealed on this device first
  let sealing: Promise<unknown> = Promise.resolve();
  function add(file: Blob, info: { name: string; type: string; w?: number; h?: number; secs?: number }, thumb: Uint8Array | null, replaces?: string): Promise<string> {
    const p = sealing.catch(() => {}).then(async () => {
      if (!box) throw new Error("Unlock Vault-Files first.");
      const id = c.newId(), meta: c.Meta = { ...info, size: file.size, added: Date.now(), key: c.newFileKey() };
      const key = await c.fileKey(meta), size = c.sealedSize(file.size);
      const job: Job = { id, size, meta: c.sealMeta(box, id, meta), thumb: thumb && await c.sealThumb(key, id, thumb as Uint8Array<ArrayBuffer>), state: "sealing", got: 0, added: meta.added, replaces };
      jobs.set(id, job); await store.put("queue", id, job); say();
      try {
        const out = await store.writer("sealed", id);
        try {
          const n = c.chunksOf(file.size);
          for (let i = 0; i < n; i++) {
            const plain = await file.slice(i * c.CHUNK, (i + 1) * c.CHUNK).arrayBuffer();
            if (plain.byteLength !== Math.min(c.CHUNK, file.size - i * c.CHUNK)) throw new Error("The file changed while it was being added. Add it again.");
            out.write(await c.sealChunk(key, id, i, i === n - 1, plain), { at: i * (c.CHUNK + c.TAG) });
          }
          out.flush();
        } finally { out.close(); }
      } catch (e) {
        await forget(id);
        throw store.fullDisk(e) ? new Error(`There is no room on this device for ${info.name}.`) : e instanceof DOMException ? new Error(e.name === "NotSupportedError" ? "This browser can't keep files. Use an up-to-date Chrome, Edge, Firefox or Safari." : `${info.name} couldn't be read.`) : e;
      }
      here.set(id, size);
      job.state = "waiting"; await store.put("queue", id, job); say();
      void send();
      return id;
    });
    sealing = p;
    return p;
  }
  async function forget(id: string) { jobs.delete(id); here.delete(id); await store.del("queue", id); await store.wipe("sealed", id); say(); }

  // ------------------------------------------------------------------ sending: one file at a time, one tab at a time
  let running: Promise<void> | null = null, wake: (() => void) | null = null, again = false;
  function send(): Promise<void> {
    wake?.(); again = true;
    return (running ??= (navigator.locks.request("vault-files-upload", async () => {
      let wait = 2000;
      while (again || nextJob()) {
        again = false;
        const j = nextJob();
        if (!j) break;
        try { await upload(j); wait = 2000; }
        catch (e) {
          sending = ""; speed = 0;
          if (e instanceof Stopped) continue;
          if (e instanceof ApiError && (e.status === 404 || e.status === 410)) { await forget(j.id); continue; }   // deleted on another device
          if (e instanceof ApiError && e.status === 409) continue;                                                 // carries on from the server's place
          if (noted(e) || (e instanceof ApiError && e.status >= 500 && e.status !== 507)) {
            await new Promise<void>((r) => { wake = r; setTimeout(r, wait); }); wake = null;
            wait = Math.min(wait * 2, 60_000);
            continue;
          }
          j.state = "failed"; j.error = (e as Error).message; await store.put("queue", j.id, j); say();
        }
      }
    }) as Promise<unknown> as Promise<void>).finally(() => { running = null; sending = ""; speed = 0; say(); if (again && nextJob()) void send(); }));
  }
  const nextJob = () => (settings.paused || signedOut || !session ? undefined : [...jobs.values()].filter((j) => j.state === "waiting").sort((a, b) => a.added - b.added)[0]);
  class Stopped extends Error {}

  async function upload(j: Job) {
    const start = await net.begin(j.id, j.size, j.meta);
    fine();
    j.got = start.got; sending = j.id; say();
    if (!start.done) {
      const src = await store.read("sealed", j.id).catch(() => null);
      if (src?.size !== j.size) { await net.remove(j.id).catch(() => {}); await forget(j.id); throw new Stopped(); }
      let at = start.got, failed: unknown = null;
      const flying = new Set<Promise<void>>(), log: [number, number][] = [];
      while (at < j.size && !failed) {
        const n = Math.min(pace.piece(), j.size - at), from = at;
        await pace.turn(n);
        while (flying.size >= IN_FLIGHT) await Promise.race(flying);
        if (failed) break;
        if (settings.paused || !jobs.has(j.id)) { failed = new Stopped(); break; }
        const p: Promise<void> = net.piece(j.id, from, src.slice(from, from + n)).then((r) => {
          j.got = Math.max(j.got, r.got);
          const now = performance.now();
          log.push([now, n]); while (log.length > 2 && log[0]![0] < now - 5000) log.shift();
          speed = log.length > 1 ? log.slice(1).reduce((a, [, b]) => a + b, 0) / Math.max(0.25, (now - log[0]![0]) / 1000) : 0;
          say();
        }, (e) => { failed ??= e; }).finally(() => flying.delete(p));
        flying.add(p);
        at += n;
      }
      await Promise.all(flying);
      if (failed) throw failed;
    }
    if (j.thumb) await net.putThumb(j.id, j.thumb);
    // On the server now, whole. Only here does the old version of an edited text go.
    const f: Known = { id: j.id, size: j.size, done: true, meta: j.meta, thumb: !!j.thumb, created: Date.now() };
    files.set(f.id, f); await store.put("files", f.id, f);
    if (j.thumb) await store.put("thumbs", j.id, j.thumb);
    jobs.delete(j.id); await store.del("queue", j.id);
    if (j.replaces) await remove(j.replaces);
    if (!settings.keep) { await store.wipe("sealed", j.id); here.delete(j.id); }
    sending = ""; say();
    void refresh();
  }

  // ------------------------------------------------------------------ copies on this device
  function download(id: string): Promise<void> {
    const busy = downs.get(id);
    if (busy) return busy.done;
    const f = files.get(id), stop = new AbortController();
    if (!f) return Promise.reject(new Error("That file is gone."));
    const d = { got: Math.max(0, here.get(id) ?? 0), stop, done: Promise.resolve() };
    d.done = (async () => {
      const out = await store.writer("sealed", id);
      try {
        for (let tries = 0; d.got < f.size;) {
          const from = d.got;
          try {
            const reader = (await net.data(id, d.got)).body!.getReader();
            stop.signal.addEventListener("abort", () => void reader.cancel(), { once: true });
            for (;;) {
              const { done, value } = await reader.read();
              if (stop.signal.aborted) throw new Error("stopped");
              if (done) break;
              out.write(value, { at: d.got }); d.got += value.length; say();
            }
            if (d.got === from) throw new Offline();
            fine(); tries = 0;
          } catch (e) {
            if (stop.signal.aborted) throw e;
            if (d.got > from) { tries = 0; continue; }                          // the line dropped: on from here
            if (e instanceof ApiError || store.fullDisk(e) || ++tries >= 4) throw e;
            await new Promise((r) => setTimeout(r, 1000 * tries));
          }
        }
        out.truncate(f.size); out.flush();
      } finally { out.close(); here.set(id, d.got); }
    })().catch((e) => { noted(e); throw store.fullDisk(e) ? new Error("There is no room on this device for this file.") : e; })
      .finally(async () => { downs.delete(id); if (!files.has(id)) { here.delete(id); await store.wipe("sealed", id); } say(); });
    downs.set(id, d); say();
    return d.done;
  }
  async function drop(id: string) {
    downs.get(id)?.stop.abort();
    await downs.get(id)?.done.catch(() => {});
    if (jobs.has(id)) return;             // the only copy there is
    here.delete(id); await store.wipe("sealed", id); say();
  }
  /** The file, readable: in memory, or for a big one through the disk until `close`. */
  async function view(id: string): Promise<Blob> {
    const j = jobs.get(id), f = files.get(id), meta = metaOf(id, (j ?? f)?.meta ?? "");
    if (!meta) throw new Error("That file is gone.");
    const size = c.sealedSize(meta.size);
    if (here.get(id) !== size) await download(id);
    const src = await store.read("sealed", id), key = await c.fileKey(meta), n = c.chunksOf(meta.size), step = c.CHUNK + c.TAG;
    const chunk = async (i: number) => c.openChunk(key, id, i, i === n - 1, await src.slice(i * step, (i + 1) * step).arrayBuffer());
    if (meta.size <= IN_MEMORY) {
      const parts: Uint8Array<ArrayBuffer>[] = [];
      for (let i = 0; i < n; i++) parts.push(await chunk(i));
      return new Blob(parts, { type: meta.type });
    }
    const out = await store.writer(`open/${tab}`, id);
    try { for (let i = 0; i < n; i++) { if (!box) throw new Error("locked"); out.write(await chunk(i), { at: i * c.CHUNK }); } out.truncate(meta.size); out.flush(); }
    catch (e) { out.close(); await close(id); throw store.fullDisk(e) ? new Error("There is no room on this device to open this file.") : e; }
    out.close();
    const whole = await store.read(`open/${tab}`, id);
    return whole.slice(0, whole.size, meta.type);
  }
  const close = (id: string) => store.wipe(`open/${tab}`, id);
  async function thumb(id: string): Promise<Blob | null> {
    const j = jobs.get(id), f = files.get(id), meta = metaOf(id, (j ?? f)?.meta ?? "");
    if (!meta) return null;
    let s = j?.thumb ?? await store.get<Uint8Array>("thumbs", id);
    if (!s) { s = await net.thumb(id); await store.put("thumbs", id, s); }
    return new Blob([await c.openThumb(await c.fileKey(meta), id, s as Uint8Array<ArrayBuffer>)], { type: "image/jpeg" });
  }

  async function remove(id: string) {
    if (jobs.has(id)) { const begun = jobs.get(id)!.got > 0 || sending === id; await forget(id); if (!begun) return; }
    downs.get(id)?.stop.abort();
    gone.add(id); await store.put("kv", "gone", [...gone]);
    here.delete(id); await store.wipe("sealed", id); say();
    void refresh();
  }
  async function rename(id: string, name: string) {
    const j = jobs.get(id), f = files.get(id), old = metaOf(id, (j ?? f)?.meta ?? "");
    if (!box || !old) throw new Error("That file is gone.");
    const meta = c.sealMeta(box, id, { ...old, name });
    if (f) { await net.meta(id, meta); f.meta = meta; await store.put("files", id, f); }
    if (j) { if (j.got || sending === id) await net.meta(id, meta); j.meta = meta; await store.put("queue", id, j); }
    say();
  }

  return {
    async start(o: { base: string; session: string; settings: Settings }) {
      await init();
      session = o.session; settings = o.settings; signedOut = false;
      net = api(o.base, () => session);
      // Files left open by a tab that is gone (each tab holds a lock for as long as it lives).
      await new Promise<void>((held) => { void navigator.locks.request(`vault-files-tab-${tab}`, () => { held(); return new Promise<never>(() => {}); }); });
      const alive = new Set(((await navigator.locks.query()).held ?? []).map((l) => l.name));
      for (const t of await store.names("open")) if (!alive.has(`vault-files-tab-${t}`)) await store.wipe("open", t);
      for (const f of await store.all<Known>("files")) files.set(f.id, f);
      rev = (await store.get<number>("kv", "rev")) ?? 0;
      for (const id of (await store.get<string[]>("kv", "gone")) ?? []) gone.add(id);
      const cut: string[] = [];
      const sealingElsewhere = alive.size > 1 && [...alive].some((n) => n?.startsWith("vault-files-tab-") && n !== `vault-files-tab-${tab}`);
      for (const j of await store.all<Job>("queue")) {
        if (j.state === "sealing") { if (!sealingElsewhere) { cut.push(j.id); await forget(j.id); } continue; }   // the app was closed before it was whole
        jobs.set(j.id, j);
      }
      for (const n of await store.names("sealed")) {
        if (files.has(n) || jobs.has(n)) here.set(n, await store.sizeOf("sealed", n));
        else if (!sealingElsewhere) await store.wipe("sealed", n);
      }
      void navigator.storage.persist?.().catch(() => {});
      say(); void refresh(); void send();
      return { cut: cut.length };
    },
    async unlock(key: Uint8Array) { box = key; say(); void refresh(); },
    async lock() { box = null; metas.clear(); await store.wipe("open", tab); say(); },
    session(s: string) { session = s; signedOut = false; void refresh(); void send(); },
    set(s: Settings) { settings = s; say(); void send(); },
    refresh, add, view, close, thumb, remove, rename,
    download: (id: string) => download(id),
    drop,
    async dropAll() { for (const id of [...here.keys()]) await drop(id); },
    async retry(id: string) { const j = jobs.get(id); if (j?.state === "failed") { j.state = "waiting"; delete j.error; await store.put("queue", id, j); say(); void send(); } },
    // sign-in and PIN work is slow on purpose (Argon2): done here, the screen doesn't stop
    async wrapKey(email: string, password: string) { await init(); return c.wrapKeyOf(email, password); },
    async pinParts(device: string, pin: string) { await init(); return c.pinParts(device, pin); },
    async forgetAll() {
      session = ""; box = null; jobs.clear(); files.clear(); metas.clear(); here.clear(); gone.clear(); rev = 0;
      for (const d of downs.values()) d.stop.abort();
      for (const s of ["files", "queue", "thumbs", "kv"] as const) await store.clear(s);
      for (const n of await store.names("sealed")) await store.wipe("sealed", n);
      await store.wipe("open", tab); say();
    },
  };
}
export type Engine = ReturnType<typeof engine>;
