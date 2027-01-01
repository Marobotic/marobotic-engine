// Everything that isn't the screen: sealing, the upload queue, the list, downloads and opening. It runs in a worker: the
// screen stays quick, and the browser doesn't slow its timers when the tab is in the background, so uploads keep their pace.
//
// Locked, it goes on uploading: what waits in the queue is sealed already, and only the session is needed for that.
import { init } from "@marobotic/crypto";
import { api, ApiError, Offline, type Api, type Remote } from "./api.ts";
import * as c from "./crypto.ts";
import { Pace } from "./pace.ts";
import * as store from "./store.ts";
import { Stopped, transfer, UPLOAD_LOCK } from "./upload.ts";
import type { NativeUpload } from "../ui/native-upload.ts";

/** A file as the screen shows it. `here`: a copy is on this device. */
export type Item = c.Meta & { id: string; blob: string; here: boolean; thumb: boolean; up?: Up; down?: number; part?: number };   // part: a download that was paused, how far it is
/** Its upload, while it isn't on marobotic.dev yet. */
export type Up = { state: "waiting" | "sending" | "paused" | "failed"; got: number; size: number; error?: string };
export type State = {
  halves: number; items: Item[]; paused: boolean; offline: boolean; signedOut: boolean; mobile: boolean; speed: number; left: number;
  used: number; limit: number | null; onDevice: number;
};
export type Settings = { rate: number; keep: boolean; paused: boolean };   // rate: kilobits a second, 0 = no limit; on mobile data there is none
export type Job = { id: string; size: number; meta: string; thumb: Uint8Array | null; state: "sealing" | "cut" | "waiting" | "small" | "failed"; got: number; added: number; error?: string; replaces?: string; native?: boolean; moved?: boolean; hold?: boolean };   // hold: paused by hand
export type Background = { base: string; session: string; settings: Settings };
type Known = Exclude<Remote, { deleted: true }>;

const SMALL = 64 * 1024;              // a folder, a note: goes at once, not behind the film that is uploading
const IN_MEMORY = 48 * 1024 * 1024;   // bigger files are opened through the disk
export const DEFAULTS: Settings = { rate: 1000, keep: true, paused: false };

export function engine(tell: (s: State) => void, schedule: () => void, nativeUpload: NativeUpload) {
  let net: Api, session = "", box: Uint8Array | null = null, settings = DEFAULTS;
  let base = "", useNative = false, generation = 0;
  const files = new Map<string, Known>(), jobs = new Map<string, Job>(), metas = new Map<string, c.Meta>();
  const here = new Map<string, number>(), downs = new Map<string, { got: number; stop: AbortController; done: Promise<void> }>();
  const halves = new Set<string>();   // cut off while they were being added; kept, not on the list
  const gone = new Set<string>();     // deleted here, the server doesn't know yet
  let rev = 0, used = 0, limit: number | null = null, offline = false, signedOut = false, mobile = false, sending = "", speed = 0;
  const tab = c.newId();
  const pace = new Pace(() => (mobile ? 0 : settings.rate * 125));

  // ------------------------------------------------------------------ the list
  /** The file whose sealed bytes these are: a copy shares them with what it was copied from. */
  const blobOf = (id: string) => files.get(id)?.blob ?? id;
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
        if (m && j.state !== "sealing" && j.state !== "cut") items.push({ ...m, id: j.id, blob: j.id, here: here.get(j.id) === c.sealedSize(m.size), thumb: !!j.thumb,
          up: { state: j.hold ? "paused" : sending === j.id || j.state === "small" || (j.native && j.got > 0 && !settings.paused) ? "sending" : j.state, got: j.got, size: j.size, error: j.error } });
      }
      for (const f of files.values()) {
        if (jobs.has(f.id) || !f.done || gone.has(f.id) || replaced.has(f.id)) continue;
        const m = metaOf(f.id, f.meta);
        if (m) items.push({ ...m, id: f.id, blob: f.blob ?? f.id, here: here.get(f.blob ?? f.id) === f.size, thumb: f.thumb, down: downs.get(f.blob ?? f.id)?.got, part: partOf(f.blob ?? f.id, f.size) });
      }
      // A folder that is gone, or that two devices moved into each other, must not take its files out of sight: they show at the top.
      const dirs = new Map(items.filter((i) => i.dir).map((i) => [i.id, i.in]));
      for (const i of items) {
        const seen = new Set([i.id]);
        for (let at = i.in; at; at = dirs.get(at)) { if (!dirs.has(at) || seen.has(at)) { delete i.in; break; } seen.add(at); }
      }
      items.sort((a, b) => b.added - a.added || (a.id < b.id ? -1 : 1));
    }
    let left = 0;
    for (const j of jobs.values()) if (j.state !== "failed" && !j.hold) left += j.size - j.got;
    return { items, halves: halves.size, paused: settings.paused, offline, signedOut, mobile, speed, left, used, limit, onDevice: [...here.values()].reduce((a, n) => a + n, 0) };
  }
  const partOf = (blob: string, size: number) => { const n = here.get(blob) ?? 0; return n > 0 && n < size && !downs.has(blob) && !jobs.has(blob) ? n : undefined; };
  let telling = 0;
  /** At most ten times a second, however busy the queue is. */
  const say = () => { telling ||= setTimeout(() => { telling = 0; tell(state()); }, 100) as unknown as number; };

  /** Now, if something is waiting to be told: a change that is done is on the screen before whoever asked for it hears so. */
  const flush = () => { if (telling) { clearTimeout(telling); telling = 0; tell(state()); } };

  /** Remembers how the last request went; true when it was only the connection. */
  function noted(e: unknown): boolean {
    if (e instanceof ApiError && e.status === 401) { signedOut = true; say(); return true; }
    if (e instanceof Offline) { offline = true; say(); return true; }
    return false;
  }
  const fine = () => { if (offline) { offline = false; wake?.(); say(); } };

  let listing: Promise<void> | null = null, looking: ReturnType<typeof setTimeout> | undefined;
  const withPhone = () => [...jobs.values()].filter((j) => j.native);   // the phone's system is uploading these
  const refresh = () => (listing ??= (async () => {
    await connection();
    if (!session || signedOut) return;
    if (useNative && withPhone().length) {
      const results = await nativeUpload("results").catch(() => null);
      if (results) for (const j of withPhone()) {
        if (results[j.id] === 0) continue;
        delete j.native;
        await store.put("queue", j.id, j);
        void nativeUpload("remove", j.id).catch(() => {});
        void send();
      }
    }
    for (const id of gone) try { await net.remove(id); await settledDelete(id); } catch (e) { if (e instanceof ApiError && e.status === 404) await settledDelete(id); else throw e; }
    const r = await net.list(rev);
    fine();
    used = r.used; limit = r.limit;
    for (const f of r.files) {
      if (f.deleted) {
        const blob = blobOf(f.id);
        files.delete(f.id); await store.del("files", f.id); await store.del("thumbs", f.id);
        await unused(blob);
      } else { files.set(f.id, f); await store.put("files", f.id, f); }
    }
    if (r.rev !== rev) { rev = r.rev; await store.put("kv", "rev", rev); }
    const going = withPhone().sort((a, b) => a.added - b.added).find((j) => files.get(j.id)?.done === false);
    if (going) going.got = Math.max(going.got, (await net.begin(going.id, going.size, going.meta)).got);
    say();
  })().catch((e) => { if (!noted(e)) console.error(e); }).finally(() => {
    listing = null; clearTimeout(looking);
    if (!settings.paused && !signedOut && withPhone().length) looking = setTimeout(() => void refresh(), 4000);
  }));
  /** On mobile data there is no upload limit. The server hears of it too: it is the one that slows an iPhone's own uploads down. */
  async function connection() {
    const now = useNative ? await nativeUpload("mobile").catch(() => false) : (navigator as { connection?: { type?: string } }).connection?.type === "cellular";
    if (now !== mobile) { mobile = now; say(); }
  }
  /** Takes the sealed copy off this device, unless another file here is made of the same bytes. */
  async function unused(blob: string) {
    if (jobs.has(blob) || [...files.values()].some((f) => !gone.has(f.id) && (f.blob ?? f.id) === blob)) return;
    here.delete(blob); await store.wipe("sealed", blob);
  }
  /** The server deleted it: gone from the list too, now, not only when the next list says so. */
  async function settledDelete(id: string) { files.delete(id); gone.delete(id); await store.del("files", id); await store.del("thumbs", id); await store.put("kv", "gone", [...gone]); }

  // ------------------------------------------------------------------ adding: sealed on this device first
  let sealing: Promise<unknown> = Promise.resolve(), begun: Promise<void> = Promise.resolve(), adding = 0;   // adding: asked for and not saved here yet; nothing is uploaded meanwhile
  function add(file: Blob, info: { name: string; type: string; in?: string; dir?: boolean; w?: number; h?: number; secs?: number }, thumb: Uint8Array | null, replaces?: string, preview?: MessagePort): Promise<string> {
    const own = box, account = generation;   // the key as it is now: what was asked for before the lock is still added after it
    const look = () => preview && new Promise<{ thumb: Uint8Array | null; w?: number; h?: number; secs?: number }>((resolve) => {
      const end = (result: { thumb: Uint8Array | null }) => { clearTimeout(timer); preview.close(); resolve(result); };
      const timer = setTimeout(() => end({ thumb: null }), 18_000);
      preview.onmessage = ({ data }) => end(data);
      preview.onmessageerror = () => end({ thumb: null });
    });
    adding++;
    const p = sealing.catch(() => {}).then(async () => {
      if (!own || account !== generation) throw new Error("Unlock Vault-Files first.");
      const id = c.newId(), meta: c.Meta = { ...info, size: file.size, added: Date.now(), key: c.newFileKey() };
      const key = await c.fileKey(meta), size = c.sealedSize(file.size);
      const job: Job = { id, size, meta: c.sealMeta(own, id, meta), thumb: thumb && await c.sealThumb(key, id, thumb as Uint8Array<ArrayBuffer>), state: "sealing", got: 0, added: meta.added, replaces };
      await store.put("queue", id, job);
      try {
        const out = await store.writer("sealed", id);
        try {
          const n = c.chunksOf(file.size);
          for (let i = 0; i < n; i++) {
            const plain = await file.slice(i * c.CHUNK, (i + 1) * c.CHUNK).arrayBuffer();
            if (plain.byteLength !== Math.min(c.CHUNK, file.size - i * c.CHUNK)) throw new Error("The file changed while it was being added. Add it again.");
            const sealed = await c.sealChunk(key, id, i, i === n - 1, plain);
            if (out.write(sealed, { at: i * (c.CHUNK + c.TAG) }) !== sealed.byteLength) throw new Error(`There is no room on this device for ${info.name}.`);
          }
          out.flush();
        } finally { out.close(); }
      } catch (e) {
        await forget(id);
        throw store.fullDisk(e) ? new Error(`There is no room on this device for ${info.name}.`) : e instanceof DOMException ? new Error(e.name === "NotSupportedError" ? "This browser can't keep files. Use an up-to-date Chrome, Edge, Firefox or Safari." : `${info.name} couldn't be read.`) : e;
      }
      const seen = await look();
      if (seen) {
        const { thumb: picture, ...dimensions } = seen;
        if (picture) job.thumb = await c.sealThumb(key, id, picture as Uint8Array<ArrayBuffer>);
        job.meta = c.sealMeta(own, id, { ...meta, ...dimensions });
      }
      if (account !== generation) return id;
      job.state = "waiting"; await store.put("queue", id, job);
      here.set(id, size); jobs.set(id, job); say();   // on the list only now: its own copy is whole
      return id;
    }).finally(() => { if (!--adding) begun = begin(); });
    sealing = p;
    return replaces ? p.then(async (id) => { await begun; return id; }) : p;   // an edit is saved when it is up: then it can be edited again
  }
  /** All that was added is safe here: now it is uploaded, the small ones at once. */
  async function begin() {
    if (!jobs.size) return;
    schedule();
    for (const job of [...jobs.values()]) {
      if (job.size > SMALL || job.state !== "waiting" || job.native || job.hold || adding || settings.paused || signedOut || !session) continue;
      job.state = "small"; say();
      try { await upload(job); } catch (e) { noted(e); if (jobs.get(job.id) === job) job.state = "waiting"; }   // the queue takes it from here
    }
    void stageAll().then(send);
  }
  /** Hands a sealed file to the phone's own uploader, which goes on without the app. */
  async function stage(job: Job) {
    if (!useNative || job.native || job.hold || jobs.get(job.id) !== job) return;
    try {
      await nativeUpload("stage", job, await store.read("sealed", job.id));
      if (jobs.get(job.id) !== job) {   // deleted meanwhile
        await nativeUpload("remove", job.id); await net.remove(job.id).catch(() => {});
        return;
      }
      job.native = true;
      if (job.hold) await nativeUpload("hold", job.id, true);   // paused while it was being handed over
      await store.put("queue", job.id, job);
    } catch (e) {
      await nativeUpload("remove", job.id).catch(() => {});
      console.warn("Vault-Files will upload from the app:", e);
    }
  }
  /** What isn't with the phone yet: added when that failed, before this version, or while signed out. */
  let staging: Promise<void> = Promise.resolve();
  const stageAll = () => (staging = staging.then(async () => { if (useNative) for (const j of [...jobs.values()]) { if (adding) break; if (j.state === "waiting" && !files.get(j.id)?.done) await stage(j); } }).catch(console.warn));
  async function forget(id: string) { jobs.delete(id); here.delete(id); await store.del("queue", id); await store.wipe("sealed", id); say(); }

  // ------------------------------------------------------------------ sending: one file at a time, one tab at a time
  let running: Promise<void> | null = null, wake: (() => void) | null = null, again = false;
  function send(): Promise<void> {
    wake?.(); again = true;
    return (running ??= (navigator.locks.request(UPLOAD_LOCK, async () => {
      let wait = 2000;
      while (again || nextJob()) {
        again = false;
        const j = nextJob();
        if (!j) break;
        if (useNative) { await stageAll(); if (j.native || jobs.get(j.id) !== j || j.state !== "waiting") continue; }   // the phone's uploader first: this one is for what it didn't take
        try { await upload(j); wait = 2000; }
        catch (e) {
          sending = ""; speed = 0;
          if (e instanceof Stopped) continue;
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
  const nextJob = () => (settings.paused || signedOut || !session || adding ? undefined : [...jobs.values()].filter((j) => j.state === "waiting" && !j.native && !j.hold).sort((a, b) => a.added - b.added)[0]);
  async function upload(j: Job) {
    if (j.state !== "small") sending = j.id;
    const own = session, log: [number, number][] = [];
    await transfer(net, j, pace, () => session === own && !settings.paused && jobs.get(j.id) === j && !j.native && !j.hold, (got, n) => {
      fine(); j.got = n ? Math.max(j.got, got) : got;
      const now = performance.now();
      log.push([now, n]); while (log.length > 2 && log[0]![0] < now - 5000) log.shift();
      speed = log.length > 1 ? log.slice(1).reduce((a, [, b]) => a + b, 0) / Math.max(0.25, (now - log[0]![0]) / 1000) : 0;
      say();
    });
    if (j.moved) {
      const sent = j.meta;
      await net.meta(j.id, sent);
      if (j.meta !== sent) { await net.meta(j.id, j.meta); }
    }
    if (session !== own || jobs.get(j.id) !== j) throw new Stopped();
    // On the server now, whole. Only here does the old version of an edited text go.
    const f: Known = { id: j.id, size: j.size, done: true, meta: j.meta, thumb: !!j.thumb, created: Date.now() };
    // in one go: the old version is never seen beside the new one
    files.set(f.id, f); jobs.delete(j.id); if (j.replaces) gone.add(j.replaces);
    await store.put("files", f.id, f);
    if (j.thumb) await store.put("thumbs", j.id, j.thumb);
    await store.del("queue", j.id);
    if (j.replaces) await remove(j.replaces);
    if (!settings.keep) { await store.wipe("sealed", j.id); here.delete(j.id); }
    if (sending === j.id) sending = ""; say();
    void refresh();
  }

  // ------------------------------------------------------------------ copies on this device
  function download(file: string): Promise<void> {
    const id = blobOf(file), busy = downs.get(id);
    if (busy) return busy.done;
    const f = files.get(file), stop = new AbortController();
    if (!f) return Promise.reject(new Error("That file is gone."));
    const d = { got: Math.max(0, here.get(id) ?? 0), stop, done: Promise.resolve() };
    d.done = (async () => {
      const out = await store.writer("sealed", id);
      try {
        for (let tries = 0; d.got < f.size;) {
          const from = d.got;
          try {
            const reader = (await net.data(file, d.got)).body!.getReader();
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
      .finally(async () => { downs.delete(id); await unused(id); say(); });
    downs.set(id, d); say();
    return d.done;
  }
  /** One upload or download, paused or going on. A paused download keeps what it has. */
  async function pause(id: string, hold: boolean) {
    const j = jobs.get(id);
    if (!j) { if (hold) downs.get(blobOf(id))?.stop.abort(); else void download(id).catch(() => {}); return; }
    if (hold) j.hold = true; else delete j.hold;
    await store.put("queue", id, j); say();
    if (j.native) await nativeUpload("hold", id, hold);
    else if (!hold) { await stage(j); void send(); }
  }
  async function drop(file: string) {
    const id = blobOf(file);
    downs.get(id)?.stop.abort();
    await downs.get(id)?.done.catch(() => {});
    if (jobs.has(id)) return;             // the only copy there is
    here.delete(id); await store.wipe("sealed", id); say();
  }
  /** The file, readable: in memory, or for a big one through the disk until `close`. */
  async function view(id: string): Promise<Blob> {
    const j = jobs.get(id), f = files.get(id), meta = metaOf(id, (j ?? f)?.meta ?? "");
    if (!meta) throw new Error("That file is gone.");
    const size = c.sealedSize(meta.size), blob = blobOf(id);
    if (here.get(blob) !== size) await download(id);
    const src = await store.read("sealed", blob), key = await c.fileKey(meta), n = c.chunksOf(meta.size), step = c.CHUNK + c.TAG;
    const chunk = async (i: number) => c.openChunk(key, blob, i, i === n - 1, await src.slice(i * step, (i + 1) * step).arrayBuffer());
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
  const media = new Map<string, {
    file: File | null; key: CryptoKey; id: string; blob: string; size: number; stop: AbortController;
    chunks: Map<number, Promise<Uint8Array<ArrayBuffer>>>;
  }>();
  async function openMedia(id: string) {
    const m = metaOf(id, (jobs.get(id) ?? files.get(id))?.meta ?? "");
    if (!box || !m?.size || !/^(audio|video)\/[\w.+-]+$/.test(m.type)) throw new Error("This file can't be played.");
    const unlocked = box, blob = blobOf(id);
    const file = here.get(blob) === c.sealedSize(m.size) ? await store.read("sealed", blob).catch(() => null) : null;
    const key = await c.fileKey(m);
    if (box !== unlocked) throw new Error("locked");
    const token = c.newId();
    media.set(token, { file, key, id, blob, size: m.size, stop: new AbortController(), chunks: new Map() });
    return { token, size: m.size, type: m.type };
  }
  function mediaChunk(token: string, i: number, ahead = true): Promise<Uint8Array<ArrayBuffer>> {
    const m = media.get(token);
    if (!m || !Number.isInteger(i) || i < 0 || i >= c.chunksOf(m.size)) throw new Error("This preview has closed.");
    const found = m.chunks.get(i);
    if (ahead && i + 1 < c.chunksOf(m.size)) queueMicrotask(() => { void mediaChunk(token, i + 1, false).catch(() => {}); });   // the next one is on its way while this one plays
    if (found) { m.chunks.delete(i); m.chunks.set(i, found); return found; }
    const at = i * (c.CHUNK + c.TAG), length = Math.min(c.CHUNK, m.size - i * c.CHUNK) + c.TAG;
    const opening = (async () => {
      const data = m.file
        ? await m.file.slice(at, at + length).arrayBuffer().catch(() => net.chunk(m.id, at, length, m.stop.signal))
        : await net.chunk(m.id, at, length, m.stop.signal);
      const decoded = await c.openChunk(m.key, m.blob, i, i === c.chunksOf(m.size) - 1, data);
      if (m.stop.signal.aborted) throw new Error("This preview has closed.");
      return decoded;
    })();
    m.chunks.set(i, opening);
    if (m.chunks.size > 8) m.chunks.delete(m.chunks.keys().next().value!);
    void opening.catch(() => { if (m.chunks.get(i) === opening) m.chunks.delete(i); });
    return opening;
  }
  function closeMedia(token: string) { media.get(token)?.stop.abort(); media.delete(token); }
  async function thumb(id: string): Promise<Blob | null> {
    const j = jobs.get(id), f = files.get(id), meta = metaOf(id, (j ?? f)?.meta ?? "");
    if (!meta) return null;
    let s = j?.thumb ?? await store.get<Uint8Array>("thumbs", id);
    if (!s) { s = await net.thumb(id); await store.put("thumbs", id, s); }
    return new Blob([await c.openThumb(await c.fileKey(meta), blobOf(id), s as Uint8Array<ArrayBuffer>)], { type: "image/jpeg" });
  }

  // ------------------------------------------------------------------ changes to files and folders
  const itemsNow = () => state().items;
  /** These and everything in the folders among them. */
  function withInside(ids: string[]): Item[] {
    const items = itemsNow(), out = new Map<string, Item>(), inside = new Map<string | undefined, Item[]>();
    for (const i of items) inside.set(i.in, [...(inside.get(i.in) ?? []), i]);
    const take = (i: Item) => { if (!out.has(i.id)) { out.set(i.id, i); if (i.dir) (inside.get(i.id) ?? []).forEach(take); } };
    items.filter((i) => ids.includes(i.id)).forEach(take);
    return [...out.values()];
  }
  /** "Notes (2).txt" when the folder has a "Notes.txt" already. */
  function freeName(name: string, folder: string | undefined, dir: boolean, taken: Set<string>) {
    const dot = dir ? -1 : name.lastIndexOf("."), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
    let out = name;
    for (let n = 2; taken.has(out.toLowerCase()); n++) out = `${stem} (${n})${ext}`;
    taken.add(out.toLowerCase());
    return out;
  }
  const namesIn = (folder: string | undefined, except: string[] = []) => new Set(itemsNow().filter((i) => i.in === folder && !except.includes(i.id)).map((i) => i.name.toLowerCase()));
  async function several<T>(list: T[], job: (x: T) => Promise<unknown>) {
    const left = [...list]; let bad: unknown;
    await Promise.all(Array.from({ length: 6 }, async () => { for (let x; !bad && (x = left.shift()) !== undefined;) try { await job(x); } catch (e) { bad = e; } }));
    if (bad) throw bad;
  }

  async function remove(id: string) {
    if (jobs.has(id)) {
      const j = jobs.get(id)!;
      const begun = j.native || j.got > 0 || sending === id || j.state === "small" || await store.get<Job>("queue", id);
      await forget(id);
      if (useNative) await nativeUpload("remove", id).catch(() => {});
      if (!begun) return;
    }
    const blob = blobOf(id);
    gone.add(id); await store.put("kv", "gone", [...gone]);
    if (!jobs.has(blob) && ![...files.values()].some((f) => !gone.has(f.id) && (f.blob ?? f.id) === blob)) downs.get(blob)?.stop.abort();
    await unused(blob); say();
  }
  async function change(id: string, p: Partial<Pick<c.Meta, "name" | "in">>) {
    const j = jobs.get(id), f = files.get(id), old = metaOf(id, (j ?? f)?.meta ?? "");
    if (!box || !old) throw new Error("That file is gone.");
    const m = { ...old, ...p }; if (!m.in) delete m.in;
    const meta = c.sealMeta(box, id, m);
    if (f) { await net.meta(id, meta); f.meta = meta; await store.put("files", id, f); }
    if (j) {
      j.meta = meta; j.moved = true; await store.put("queue", id, j);
      if (j.got || sending === id || j.state === "small") await net.meta(id, meta);
    }
    say();
  }
  async function move(ids: string[], folder?: string) {
    const items = itemsNow(), moved = items.filter((i) => ids.includes(i.id) && i.in !== folder);
    if (folder && withInside(ids).some((i) => i.id === folder)) throw new Error("A folder can't be moved into itself.");
    const taken = namesIn(folder);
    await several(moved.map((i) => ({ id: i.id, name: freeName(i.name, folder, !!i.dir, taken) })), (x) => change(x.id, { name: x.name, in: folder }));
  }
  /** Copies are made on marobotic.dev from the sealed bytes that are there: nothing is uploaded again. */
  async function copy(ids: string[], folder?: string) {
    const all = withInside(ids), busy = all.find((i) => i.up);
    if (!box) return;
    if (busy) throw new Error(`${busy.name} is still uploading. Copy it once that is done.`);
    const to = new Map(all.map((i) => [i.id, c.newId()])), taken = namesIn(folder), now = Date.now();
    const one = async (i: Item) => {
      const top = !i.in || !to.has(i.in) || ids.includes(i.id), { id, meta: sealed } = files.get(i.id)!, m = { ...metaOf(id, sealed)! };
      m.in = top ? folder : to.get(i.in!); if (!m.in) delete m.in;
      if (top) m.name = freeName(m.name, folder, !!m.dir, taken);
      m.added = now;
      await net.copy(id, to.get(id)!, c.sealMeta(box!, to.get(id)!, m));
    };
    // folders first, so no other device sees their files without them
    await several(all.filter((i) => i.dir), one); await several(all.filter((i) => !i.dir), one);
    await refresh();
  }

  return {
    async start(o: { base: string; session: string; settings: Settings; native?: boolean }) {
      await init();
      session = o.session; settings = o.settings; signedOut = false;
      base = o.base; net = api(base, () => session, () => mobile); useNative = !!o.native;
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
        if (j.state === "cut") { halves.add(j.id); continue; }
        if (j.state === "sealing") {
          if (sealingElsewhere) continue;
          const have = await store.sizeOf("sealed", j.id);
          if (have !== j.size) {   // the app was closed before it was whole. What there is stays: the original may be deleted by now, and each chunk opens on its own
            cut.push(j.id);
            if (have > 0) { j.state = "cut"; halves.add(j.id); await store.put("queue", j.id, j); } else await forget(j.id);
            continue;
          }
          j.state = "waiting"; await store.put("queue", j.id, j);
        }
        if (j.state === "small" || j.state === "failed") { j.state = "waiting"; delete j.error; }   // once more every time the app opens
        if (!useNative) delete j.native;
        jobs.set(j.id, j);
      }
      for (const n of await store.names("sealed")) {
        if (files.has(n) || jobs.has(n) || [...files.values()].some((f) => f.blob === n)) here.set(n, await store.sizeOf("sealed", n));
        else if (!sealingElsewhere && !halves.has(n)) await store.wipe("sealed", n);
      }
      void navigator.storage.persist?.().catch(() => {});
      await connection(); await background(); say(); void refresh().then(stageAll); void send();
      return { cut: cut.length, alone: !sealingElsewhere };
    },
    async unlock(key: Uint8Array) { box = key; say(); void refresh(); },
    async lock() { box = null; metas.clear(); for (const token of media.keys()) closeMedia(token); await store.wipe("open", tab); say(); },
    async session(s: string) { session = s; signedOut = false; await background(); void refresh().then(stageAll); void send(); },
    async set(s: Settings) { settings = s; if (base && session) await background(); say(); void send(); },
    flush, refresh, add, view, close, openMedia, mediaChunk, closeMedia, thumb, move, copy,
    rename: (id: string, name: string) => change(id, { name }),
    folder: (name: string, inside?: string) => add(new Blob([]), { name: freeName(name, inside, true, namesIn(inside)), type: "", dir: true, in: inside }, null),
    async remove(ids: string[]) { for (const i of withInside(ids)) await remove(i.id); void refresh(); },
    /** A photo no bigger than that, drawn here: a camera's takes long enough to hold up a finger on the screen. */
    async fit(photo: Blob, w: number, h: number): Promise<ImageBitmap> {
      const all = await createImageBitmap(photo), k = Math.min(1, w / all.width, h / all.height);
      if (k === 1) return all;
      try { return await createImageBitmap(all, { resizeWidth: Math.ceil(all.width * k), resizeHeight: Math.ceil(all.height * k), resizeQuality: "high" }); } finally { all.close(); }
    },
    download: (id: string) => download(id),
    drop, pause,
    async dropAll() { for (const id of [...here.keys()]) if (!jobs.has(id)) { downs.get(id)?.stop.abort(); await downs.get(id)?.done.catch(() => {}); here.delete(id); await store.wipe("sealed", id); } say(); },
    async retry(id: string) { const j = jobs.get(id); if (j?.state === "failed") { j.state = "waiting"; delete j.error; await store.put("queue", id, j); say(); schedule(); await stage(j); void send(); } },
    // sign-in and PIN work is slow on purpose (Argon2): done here, the screen doesn't stop
    async wrapKey(email: string, password: string) { await init(); return c.wrapKeyOf(email, password); },
    async pinParts(device: string, pin: string) { await init(); return c.pinParts(device, pin); },
    async forgetAll() {
      generation++;
      session = ""; box = null; jobs.clear(); files.clear(); metas.clear(); here.clear(); halves.clear(); gone.clear(); rev = 0;
      await sealing.catch(() => {}); await staging;
      if (useNative) await nativeUpload("clear");
      for (const d of downs.values()) d.stop.abort();
      for (const s of ["files", "queue", "thumbs", "kv"] as const) await store.clear(s);
      for (const n of await store.names("sealed")) await store.wipe("sealed", n);
      await store.wipe("open", tab); say();
    },
  };
  async function background() {
    const config: Background = { base, session, settings };
    await store.put("kv", "background", config);
    if (useNative) await nativeUpload("config", config).catch(console.warn);
    if (session && !settings.paused && jobs.size) schedule();
  }
}
export type Engine = ReturnType<typeof engine>;
