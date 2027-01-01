// files.marobotic.dev, as the app asks it.
import type { KeyRecord } from "./crypto.ts";

export type Remote = { id: string; size: number; done: boolean; meta: string; thumb: boolean; created: number; blob?: string; deleted?: undefined } | { id: string; deleted: true };
export class Offline extends Error { constructor() { super("Can't reach marobotic.dev"); } }
export class ApiError extends Error {
  status: number; body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) { super(String(body.error || "marobotic.dev is not answering")); this.status = status; this.body = body; }
}

/** AbortSignal.any, which Android's web view before 116 and iPhones before 17.4 don't have. */
function either(signal: AbortSignal, ms: number) {
  const c = new AbortController(), stop = () => c.abort();
  if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  setTimeout(() => { signal.removeEventListener("abort", stop); stop(); }, ms);
  return c.signal;
}

export function api(base: string, session: () => string, mobile = () => false) {
  async function call(method: string, path: string, body?: BodyInit | object, headers: Record<string, string> = {}, ms = 30_000, signal?: AbortSignal): Promise<Response> {
    const raw = body instanceof Uint8Array || body instanceof Blob;
    let r: Response;
    try {
      r = await fetch(`${base}/api${path}`, {
        method, headers: { authorization: `Bearer ${session()}`, ...(mobile() ? { "x-vf-net": "mobile" } : {}), ...(body && !raw ? { "content-type": "application/json" } : {}), ...headers },
        body: body ? (raw ? (body as BodyInit) : JSON.stringify(body)) : undefined,
        signal: ms && signal ? either(signal, ms) : ms ? AbortSignal.timeout(ms) : signal,
      });
    } catch { throw new Offline(); }
    if (r.status === 502 || r.status === 503 || r.status === 504) throw new Offline();
    if (!r.ok) throw new ApiError(r.status, (await r.json().catch(() => ({}))) as Record<string, unknown>);
    return r;
  }
  /** An answer cut off on its way is a dropped line too: tried again, not a failed upload. */
  const json = async <T>(p: Promise<Response>) => { const r = await p; try { return (await r.json()) as T; } catch { throw new Offline(); } };
  type Got = { got: number; done: boolean };
  return {
    key: async () => { try { return await json<{ rev: number; key: KeyRecord }>(call("GET", "/key")); } catch (e) { if (e instanceof ApiError && e.status === 404) return null; throw e; } },
    putKey: (base: number, key: KeyRecord) => json<{ rev: number }>(call("PUT", "/key", { base, key })),
    list: (since: number) => json<{ rev: number; files: Remote[]; used: number; limit: number | null }>(call("GET", `/files?since=${since}`)),
    begin: (id: string, size: number, meta: string) => json<Got>(call("POST", "/files", { id, size, meta })),
    // a slow line may need a while for a megabyte
    piece: (id: string, at: number, data: Blob) => json<Got>(call("PUT", `/files/${id}/data`, data, { "x-at": String(at) }, 120_000)),
    data: (id: string, from: number) => call("GET", `/files/${id}/data?from=${from}`, undefined, {}, 0),
    chunk: async (id: string, from: number, size: number, signal: AbortSignal) => {
      const r = await call("GET", `/files/${id}/data?from=${from}&length=${size}`, undefined, {}, 60_000, signal);
      if (Number(r.headers.get("content-length")) !== size) {
        // An older server understands from but sends the remainder. Read just this chunk.
        const reader = r.body!.getReader(), out = new Uint8Array(size);
        try {
          for (let at = 0; at < size;) {
            const { value, done } = await reader.read();
            if (done) throw new Offline();
            const piece = value.subarray(0, size - at);
            out.set(piece, at); at += piece.length;
          }
          return out;
        } finally { await reader.cancel().catch(() => {}); }
      }
      const out = new Uint8Array(await r.arrayBuffer());
      if (out.byteLength !== size) throw new Offline();
      return out;
    },
    meta: (id: string, meta: string) => call("PUT", `/files/${id}/meta`, { meta }),
    putThumb: (id: string, data: Uint8Array) => call("PUT", `/files/${id}/thumb`, data as Uint8Array<ArrayBuffer>),
    thumb: async (id: string) => new Uint8Array(await (await call("GET", `/files/${id}/thumb`)).arrayBuffer()),
    copy: (id: string, to: string, meta: string) => call("POST", `/files/${id}/copy`, { id: to, meta }),
    remove: (id: string) => call("DELETE", `/files/${id}`),
    pinSet: (device: string, verifier: string, share: string) => call("POST", "/pin", { device, verifier, share }),
    pinOpen: (device: string, verifier: string) => json<{ share: string }>(call("POST", "/pin/open", { device, verifier })),
    pinClear: (device: string) => call("DELETE", `/pin/${device}`),
    passkeys: () => json<{ id: string; name: string; made: number }[]>(call("GET", "/passkeys")),
    passkeyAdd: (p: { id: string; key: string; sealed: string; name: string }) => call("POST", "/passkeys", p),
    passkeyRemove: (id: string) => call("DELETE", `/passkeys/${id}`),
    passkeyBegin: () => json<{ challenge: string }>(call("POST", "/passkey/begin")),
    passkeyLogin: (a: { id: string; client: string; auth: string; sig: string }) => json<{ session: string; sealed: string }>(call("POST", "/passkey/login", a)),
  };
}
export type Api = ReturnType<typeof api>;
