// The engine's worker: { id, name, args } in, { id, ok | error } out, and { state } whenever something changed.
import { ApiError, Offline } from "./api.ts";
import { engine, type Engine } from "./engine.ts";
import type { NativeUpload } from "../ui/native-upload.ts";

const post = (m: unknown, give: Transferable[] = []) => (self as unknown as { postMessage(m: unknown, give: Transferable[]): void }).postMessage(m, give);
const pending = new Map<number, [(v: unknown) => void, (e: Error) => void]>();
let serial = 0;
const native = ((op, ...args) => new Promise((ok, no) => {
  const call = ++serial; pending.set(call, [ok as (v: unknown) => void, no]); post({ native: { call, op, args } });
})) as NativeUpload;
const e = engine((state) => post({ state }), () => post({ background: true }), native) as unknown as Record<string, (...a: unknown[]) => unknown>;
const CHANGES = new Set(["add", "folder", "move", "copy", "rename", "remove", "drop", "dropAll", "download", "unlock"]);
addEventListener("message", async (ev: MessageEvent<{ id: number; name: keyof Engine; args: unknown[]; native?: { call: number; value?: unknown; error?: string } }>) => {
  if (ev.data.native) {
    const { call, value, error } = ev.data.native, pair = pending.get(call);
    pending.delete(call);
    if (error) pair?.[1](new Error(error)); else pair?.[0](value);
    return;
  }
  const { id, name, args } = ev.data;
  try { const ok = await e[name]!(...args); if (CHANGES.has(name)) e.flush!(); post({ id, ok }, ok instanceof ImageBitmap ? [ok] : []); }
  catch (x) { post({ id, error: (x as Error).message || String(x), offline: x instanceof Offline, status: x instanceof ApiError ? x.status : 0 }); }
});
addEventListener("online", () => { void e.refresh!(); });
