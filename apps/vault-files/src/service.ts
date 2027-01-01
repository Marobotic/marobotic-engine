// The web version's helper behind the page: uploads go on for a while after the page is closed (the browser decides how long),
// and a video plays from pieces, each opened by the page that has the key.
import { api, ApiError } from "./api.ts";
import type { Background, Job } from "./engine.ts";
import { mediaRange } from "./media-range.ts";
import { Pace } from "./pace.ts";
import * as store from "./store.ts";
import { Stopped, transfer, UPLOAD_LOCK } from "./upload.ts";

// Only what is used here: the real "webworker" types would replace the page's own for the whole repo.
type Later = Event & { waitUntil(p: Promise<unknown>): void };
type Client = { id: string; postMessage(m: unknown, ports?: Transferable[]): void };
type Scope = {
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void>; get(id: string): Promise<Client | undefined>; matchAll(o: { type: "window"; includeUncontrolled: boolean }): Promise<Client[]> };
  addEventListener(type: "install" | "activate", fn: (ev: Later) => void): void;
  addEventListener(type: "sync", fn: (ev: Later & { tag: string }) => void): void;
  addEventListener(type: "message", fn: (ev: Later & { source: Client | null; data: any; ports: MessagePort[] }) => void): void;
  addEventListener(type: "fetch", fn: (ev: Later & { request: Request; respondWith(r: Promise<Response>): void }) => void): void;
};
const sw = self as unknown as Scope;
const SYNC = "vault-files-uploads", CHUNK = 1024 * 1024;
const readSettings = () => store.get<Background>("kv", "background");
let running: Promise<void> | undefined;

/** An open page uploads by itself, and shows how far it is. */
const pageOpen = async () => (await sw.clients.matchAll({ type: "window", includeUncontrolled: true })).length > 0;

function send() {
  return running ??= navigator.locks.request(UPLOAD_LOCK, async () => {
    for (let i = 0; await pageOpen(); i++) {   // the one that is closing takes a moment to go
      if (i === 20) throw new Error("the page is open");
      await new Promise((r) => setTimeout(r, 250));
    }
    const first = await readSettings();
    if (!first?.session || first.settings.paused || first.base !== location.origin) return;
    const net = api(first.base, () => first.session), pace = new Pace(() => ((navigator as { connection?: { type?: string } }).connection?.type === "cellular" ? 0 : first.settings.rate * 125));
    const jobs = await store.all<Job>("queue");
    for (const job of jobs.sort((a, b) => a.added - b.added)) {
      if (job.hold || (job.state !== "waiting" && job.state !== "small")) continue;
      const active = async () => {
        const now = await readSettings();
        if (await pageOpen()) throw new Error("the page is open");
        if (!now || now.session !== first.session || now.settings.paused) return false;
        first.settings = now.settings;
        const kept = await store.get<Job>("queue", job.id);
        return kept?.meta === job.meta && !kept.hold;
      };
      try {
        await transfer(net, job, pace, active, () => {});
        // Foreground reconciles the server result and finalizes replacements. Keep the encrypted copy until then.
      } catch (error) {
        if (error instanceof Stopped) continue;
        if (error instanceof ApiError && error.status === 401) break;
        if (error instanceof ApiError && (error.status === 413 || error.status === 404 || error.status === 410)) continue;
        throw error; // A rejected sync event can be retried by the browser.
      }
    }
  }).then(() => {}).finally(() => { running = undefined; });
}

type Preview = { client: string; size: number; type: string };
const media = new Map<string, Preview>();
sw.addEventListener("install", (ev) => ev.waitUntil(sw.skipWaiting()));
sw.addEventListener("activate", (ev) => ev.waitUntil(sw.clients.claim()));
sw.addEventListener("sync", (ev) => {
  if (ev.tag === SYNC) ev.waitUntil(send());
});
sw.addEventListener("message", (ev) => {
  const source = ev.source;
  if (!source) return;
  if (ev.data?.kind === "send") ev.waitUntil(send().catch(() => {}));
  if (ev.data?.kind === "close-media" && media.get(ev.data.token)?.client === source.id) media.delete(ev.data.token);
  if (ev.data?.kind !== "open-media" || !ev.ports[0]) return;
  const { token, size, type } = ev.data;
  if (!/^[a-f0-9]{32}$/.test(token) || !Number.isSafeInteger(size) || size <= 0 || !/^(video|audio)\/[\w.+-]+$/.test(type)) return;
  media.set(token, { client: source.id, size, type });
  ev.ports[0].postMessage(true);
});

async function readChunk(client: Client, token: string, i: number): Promise<Uint8Array<ArrayBuffer>> {
  const channel = new MessageChannel();
  try {
    return await new Promise((ok, no) => {
      const wait = setTimeout(() => no(new Error("Preview timed out")), 65_000);
      channel.port1.onmessage = ({ data }) => { clearTimeout(wait); if (data.chunk) ok(data.chunk); else no(new Error("Preview closed")); };
      client.postMessage({ kind: "media-chunk", token, i }, [channel.port2]);
    });
  } finally { channel.port1.close(); }
}
async function show(req: Request, token: string) {
  const m = media.get(token), client = m && await sw.clients.get(m.client);
  if (!m || !client) { media.delete(token); return new Response(null, { status: 404 }); }
  const header = req.headers.get("range"), range = mediaRange(header, m.size);
  if (!range) return new Response(null, { status: 416, headers: { "content-range": `bytes */${m.size}` } });
  let [at, end] = range;
  const headers = {
    "accept-ranges": "bytes", "content-type": m.type, "content-length": String(end - at + 1), "cache-control": "no-store",
    ...(header ? { "content-range": `bytes ${at}-${end}/${m.size}` } : {}),
  };
  const stream = new ReadableStream({
    async pull(out) {
      if (!media.has(token)) throw new Error("Preview closed");
      const chunk = await readChunk(client, token, Math.floor(at / CHUNK)), offset = at % CHUNK;
      const part = chunk.subarray(offset, offset + end - at + 1);
      at += part.length; out.enqueue(part);
      if (at > end) out.close();
    },
  }, { highWaterMark: 0 });
  return new Response(req.method === "HEAD" ? null : stream, { status: header ? 206 : 200, headers });
}
sw.addEventListener("fetch", (ev) => {
  const url = new URL(ev.request.url), match = /^\/media\/([a-f0-9]{32})$/.exec(url.pathname);
  if (url.origin === location.origin && match) ev.respondWith(show(ev.request, match[1]!));
});
