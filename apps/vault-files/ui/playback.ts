import type { Engine } from "../src/engine.ts";
import { toBase64 } from "@marobotic/crypto";
import { inApp } from "../../vault/ui/platform.ts";
import { android } from "./native.ts";

const TAG = "vault-files-uploads";
type Registration = ServiceWorkerRegistration & { sync?: { register(tag: string): Promise<void> } };
let service: Promise<Registration | null> | undefined;
type Preview = Awaited<ReturnType<Engine["openMedia"]>>;
const tauri = (globalThis as typeof globalThis & { __TAURI__?: {
  core: { invoke<T>(cmd: string, args: object, options?: { headers: Record<string, string> }): Promise<T> };
  event: { listen<T>(event: string, fn: (ev: { payload: T }) => void): Promise<() => void> };
} }).__TAURI__;
let nativeListener: Promise<unknown> | undefined;

export function registerService(chunk: (token: string, index: number) => Promise<Uint8Array<ArrayBuffer>>) {
  if (inApp && tauri) {
    nativeListener = tauri.event.listen<[number, string, number]>("vf-media-piece", async ({ payload: [ticket, token, index] }) => {
      const bytes = await chunk(token, index).catch((e) => { console.warn("Vault-Files has no piece", index, e); return new Uint8Array(0); });
      // Android's web view passes text only: bytes would arrive as a list of a million numbers
      await tauri.core.invoke("media_piece", android ? { text: toBase64(bytes) } : bytes, { headers: { "x-vf-piece": String(ticket) } }).catch(() => {});
    });
    void nativeListener.catch(() => {});
    return;
  }
  if (!navigator.serviceWorker) return;
  navigator.serviceWorker.addEventListener("message", async ({ data, ports }) => {
    if (data?.kind !== "media-chunk" || !ports[0]) return;
    const port = ports[0];
    try { const bytes = await chunk(data.token, data.i); port.postMessage({ chunk: bytes }, [bytes.buffer]); }
    catch { port.postMessage({}); }
    finally { port.close(); }
  });
  service = navigator.serviceWorker.register("service.js").then(async (reg) => {
    if (reg.active) return reg;
    let timer = 0;
    try {
      return await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((r) => { timer = window.setTimeout(() => r(null), 4000); }),
      ]);
    } finally { clearTimeout(timer); }
  }).catch(() => null);
  addEventListener("pagehide", () => navigator.serviceWorker.controller?.postMessage({ kind: "send" }));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) scheduleBackground();   // asked again each time: the browser forgets it after a few tries
  });
}

export function scheduleBackground() { void service?.then((reg) => reg?.sync?.register(TAG)).catch(() => {}); }

export async function connectMedia(preview: Preview): Promise<{ url: string; close(): void } | null> {
  if (inApp && tauri) {
    const { token, size, type } = preview;
    await nativeListener;
    const url = await tauri.core.invoke<string>("media_open", { token, size, mime: type });
    return { url, close: () => { void tauri.core.invoke("media_close", { token }).catch(() => {}); } };
  }
  const reg = await service;
  const sw = navigator.serviceWorker?.controller ?? reg?.active;
  if (!sw) return null;
  const channel = new MessageChannel(), { token } = preview;
  const close = () => sw.postMessage({ kind: "close-media", token });
  let timer = 0;
  try {
    await new Promise<void>((ok, no) => {
      timer = window.setTimeout(no, 3000);
      channel.port1.onmessage = () => ok();
      sw.postMessage({ kind: "open-media", ...preview }, [channel.port2]);
    });
    return { url: new URL(`media/${token}`, reg?.scope ?? location.href).href, close };
  } catch { close(); return null; }
  finally { clearTimeout(timer); channel.port1.close(); }
}

export function zoomPhoto(stage: HTMLElement, image: HTMLImageElement, zoomIn: HTMLButtonElement, zoomOut: HTMLButtonElement, reset: HTMLButtonElement) {
  let scale = 1, x = 0, y = 0;
  const touches = new Map<number, PointerEvent>();
  const render = () => {
    const fit = Math.min(stage.clientWidth / (image.naturalWidth || 1), stage.clientHeight / (image.naturalHeight || 1));
    const limit = (total: number, visible: number) => Math.max(0, (total * fit * scale - visible) / 2);
    const clamp = (at: number, edge: number) => Math.max(-edge, Math.min(edge, at));
    x = clamp(x, limit(image.naturalWidth, stage.clientWidth));
    y = clamp(y, limit(image.naturalHeight, stage.clientHeight));
    image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    stage.classList.toggle("near", scale > 1);
    zoomIn.disabled = scale >= 8; zoomOut.disabled = reset.disabled = scale <= 1;
    reset.textContent = scale === 1 ? "Fit" : `${Math.round(scale * 100)}%`;
  };
  const zoom = (next: number, pageX?: number, pageY?: number) => {
    const r = stage.getBoundingClientRect(), px = (pageX ?? r.left + r.width / 2) - r.left - r.width / 2, py = (pageY ?? r.top + r.height / 2) - r.top - r.height / 2;
    next = Math.max(1, Math.min(8, next));
    x = px - (px - x) * next / scale; y = py - (py - y) * next / scale; scale = next;
    render();
  };
  zoomIn.onclick = () => zoom(scale * 1.5); zoomOut.onclick = () => zoom(scale / 1.5); reset.onclick = () => zoom(1);
  let tap = { at: 0, x: 0, y: 0 };
  image.onclick = (e) => {   // two in the same place, counted here: not every phone sends dblclick
    const twice = e.timeStamp - tap.at < 350 && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 30;
    tap = { at: twice ? 0 : e.timeStamp, x: e.clientX, y: e.clientY };
    if (twice) zoom(scale > 1 ? 1 : 2.5, e.clientX, e.clientY);
  };
  image.onwheel = (e) => { e.preventDefault(); zoom(scale * (e.deltaY > 0 ? 0.85 : 1.18), e.clientX, e.clientY); };
  image.onpointerdown = (e) => {
    if (e.button !== 0) return;
    touches.set(e.pointerId, e); image.setPointerCapture(e.pointerId);
  };
  image.onpointermove = (e) => {
    const was = touches.get(e.pointerId);
    if (!was) return;
    const other = [...touches.values()].find((p) => p.pointerId !== e.pointerId);
    touches.set(e.pointerId, e);
    if (other) {
      const dist = Math.hypot(was.clientX - other.clientX, was.clientY - other.clientY);
      if (dist > 0) zoom(scale * Math.hypot(e.clientX - other.clientX, e.clientY - other.clientY) / dist, (e.clientX + other.clientX) / 2, (e.clientY + other.clientY) / 2);
    } else if (scale > 1) { x += e.clientX - was.clientX; y += e.clientY - was.clientY; render(); }
  };
  image.onlostpointercapture = (e) => { touches.delete(e.pointerId); };
  const resize = new ResizeObserver(render);
  resize.observe(stage); image.addEventListener("load", render);
  render();
  return () => resize.disconnect();
}
