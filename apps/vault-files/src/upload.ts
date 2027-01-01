import type { Api } from "./api.ts";
import type { Job } from "./engine.ts";
import type { Pace } from "./pace.ts";
import * as store from "./store.ts";

export const UPLOAD_LOCK = "vault-files-upload";
export class Stopped extends Error {}

export async function transfer(net: Api, job: Job, pace: Pace, active: () => boolean | Promise<boolean>, progress: (got: number, bytes: number) => void) {
  if (!await active()) throw new Stopped();
  const start = await net.begin(job.id, job.size, job.meta);
  progress(start.got, 0);
  if (!start.done) {
    const src = await store.read("sealed", job.id).catch(() => null);
    if (src?.size !== job.size) throw new Error("The local encrypted copy is incomplete. Add the original again if you still have it.");
    let at = start.got, failed: unknown;
    const flying = new Set<Promise<void>>();
    while (at < job.size && !failed) {
      const n = Math.min(pace.piece(), job.size - at), from = at;
      await pace.turn(n);
      while (flying.size >= 4) await Promise.race(flying);
      if (failed) break;
      if (!await active()) { failed = new Stopped(); break; }
      const p = net.piece(job.id, from, src.slice(from, from + n))
        .then((r) => progress(r.got, n), (e) => { failed ??= e; }).finally(() => flying.delete(p));
      flying.add(p); at += n;
    }
    await Promise.all(flying);
    if (failed) throw failed;
  }
  if (!await active()) throw new Stopped();
  if (job.thumb) await net.putThumb(job.id, job.thumb);
}
