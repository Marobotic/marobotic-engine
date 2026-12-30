// The engine's worker: { id, name, args } in, { id, ok | error } out, and { state } whenever something changed.
import { ApiError, Offline } from "./api.ts";
import { engine, type Engine } from "./engine.ts";

const post = (m: unknown) => (self as unknown as { postMessage(m: unknown): void }).postMessage(m);
const e = engine((state) => post({ state })) as unknown as Record<string, (...a: unknown[]) => unknown>;
addEventListener("message", async (ev: MessageEvent<{ id: number; name: keyof Engine; args: unknown[] }>) => {
  const { id, name, args } = ev.data;
  try { post({ id, ok: await e[name]!(...args) }); }
  catch (x) { post({ id, error: (x as Error).message || String(x), offline: x instanceof Offline, status: x instanceof ApiError ? x.status : 0 }); }
});
addEventListener("online", () => { void e.refresh!(); });
