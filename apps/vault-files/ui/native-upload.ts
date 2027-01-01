import { toBase64 } from "@marobotic/crypto";
import { android, ios } from "./native.ts";
import type { Background, Job } from "../src/engine.ts";

type DroidUpload = {
  uploadWrite(id: string, offset: number, bytes: string): boolean;
  uploadFinish(id: string): boolean;
  uploadConfig(session: string, paused: boolean, rate: number): void;
  uploadRemove(id: string): void;
  uploadResults(): string;
  uploadHold(id: string, on: boolean): void;
  onMobile(): boolean;
};
const droid = (globalThis as { VaultFilesAndroid?: DroidUpload }).VaultFilesAndroid;
const invoke = (globalThis as { __TAURI__?: { core: {
  invoke<T>(cmd: string, args?: object, options?: { headers: Record<string, string> }): Promise<T>;
} } }).__TAURI__?.core.invoke;
export const nativeUploads = ios || (android && !!droid?.uploadWrite);

export type UploadCalls = {
  stage: [Job, File];
  config: [Background];
  results: [];
  remove: [string];
  hold: [string, boolean];
  mobile: [];
  clear: [];
};
export type UploadResults = { stage: void; config: void; results: Record<string, number>; remove: void; hold: void; mobile: boolean; clear: void };
export type NativeUpload = <K extends keyof UploadCalls>(op: K, ...args: UploadCalls[K]) => Promise<UploadResults[K]>;
export const upload: { [K in keyof UploadCalls]: (...args: UploadCalls[K]) => Promise<UploadResults[K]> } = {
  async stage(job, file) {
    if (file.size !== job.size) throw new Error("Incomplete encrypted copy.");
    if (!android) {
      for (let offset = 0; offset < file.size; offset += 1024 * 1024) {
        const bytes = new Uint8Array(await file.slice(offset, offset + 1024 * 1024).arrayBuffer());
        await invoke!("upload_write", bytes, { headers: { "x-vf-id": job.id, "x-vf-offset": String(offset) } });
      }
      return invoke!("upload_finish", { id: job.id, size: job.size, meta: job.meta });
    }
    const header = new TextEncoder().encode(JSON.stringify({ id: job.id, size: job.size, meta: job.meta, thumb: job.thumb && toBase64(job.thumb) }));
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, header.length);
    const body = new Blob([prefix, header, file]);
    for (let offset = 0; offset < body.size; offset += 1024 * 1024) {
      const bytes = new Uint8Array(await body.slice(offset, offset + 1024 * 1024).arrayBuffer());
      if (!droid!.uploadWrite(job.id, offset, toBase64(bytes))) throw new Error("Could not prepare the background upload.");
    }
    if (!droid!.uploadFinish(job.id)) throw new Error("Could not start the background upload.");
  },
  async config({ session, settings }) {
    const { paused, rate } = settings;
    if (android) droid!.uploadConfig(session, paused, rate);
    else await invoke!("upload_config", { session, paused, rate });
  },
  async results() { return android ? JSON.parse(droid!.uploadResults()) : invoke!("upload_results"); },
  async remove(id) { if (android) droid!.uploadRemove(id); else await invoke!("upload_remove", { id }); },
  async hold(id, on) { if (android) droid!.uploadHold(id, on); else await invoke!("upload_hold", { id, on }); },
  async mobile() { return android ? droid!.onMobile() : invoke!<boolean>("upload_mobile"); },
  async clear() { if (android) droid!.uploadConfig("", true, 0); else await invoke!("upload_config", { session: "", paused: true, rate: 0 }); },
};
