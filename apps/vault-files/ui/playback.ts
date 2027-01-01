import PhotoSwipe, { type Point } from "photoswipe";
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

/**
 * One picture in the stage, zoomed and moved by PhotoSwipe. Of its gallery nothing is used: the neighbours would have to be
 * downloaded and opened, and the stage also shows films. `image` is loaded: it gives the size. `tap`: one tap, or one
 * click, that turns out not to be the first of two. `drawn`: the picture is on the screen. `carry` moves it, before a pinch.
 */
export function zoomPhoto(stage: HTMLElement, image: HTMLImageElement, zoomIn: HTMLButtonElement, zoomOut: HTMLButtonElement, reset: HTMLButtonElement, tap: () => void, drawn: () => void) {
  let photo: PhotoSwipe | undefined, gone = false, one = 0, click = { at: 0, x: 0, y: 0 };
  const level = () => { const s = photo?.currSlide; return s ? s.currZoomLevel / s.zoomLevels.initial : 1; };
  const zoom = (to: number, at?: Point, ms: number | false = 250) => photo?.currSlide?.zoomTo(to * photo.currSlide.zoomLevels.initial, at, ms);
  const tools = () => {
    const now = level(), near = now > 1.001;
    stage.classList.toggle("near", near);
    zoomIn.disabled = now >= 7.999; zoomOut.disabled = reset.disabled = !near;
    reset.textContent = near ? `${Math.round(now * 100)}%` : "Fit";
  };
  zoomIn.onclick = () => zoom(level() * 1.5); zoomOut.onclick = () => zoom(level() / 1.5); reset.onclick = () => zoom(1);
  // a finger that lands on an arrow or a button over the picture counts too, or a pinch there would be a drag
  const over = (e: PointerEvent) => e.pointerType === "touch" && !photo?.element?.contains(e.target as Node);
  const down = (e: PointerEvent) => {
    if (over(e)) photo?.gestures.onPointerDown(e);
    // PhotoSwipe measures from the first movement after both are down, and loses that much: it is told of one right here
    if (e.pointerType === "touch") photo?.gestures.onPointerMove(e);
  }, cancel = (e: PointerEvent) => { if (over(e)) photo?.gestures.onPointerUp(e); };
  const resize = new ResizeObserver(() => photo?.updateSize());
  const start = () => {
    if (gone || photo) return;
    photo = new PhotoSwipe({
      dataSource: [{ src: image.src, alt: image.alt, width: image.naturalWidth || stage.clientWidth, height: image.naturalHeight || stage.clientHeight }],
      appendToEl: stage, getViewportSizeFn: () => ({ x: stage.clientWidth, y: stage.clientHeight }),
      showHideAnimationType: "none", bgOpacity: 1, loop: false, allowPanToNext: false, pinchToClose: false, closeOnVerticalDrag: false,
      trapFocus: false, returnFocus: false, escKey: false, arrowKeys: false, arrowPrev: false, arrowNext: false, zoom: false, close: false, counter: false,
      bgClickAction: tap, tapAction: tap, doubleTapAction: "zoom",
      imageClickAction: (at, e) => {   // the mouse: two clicks in the same place
        const twice = e.timeStamp - click.at < 350 && Math.hypot(at.x - click.x, at.y - click.y) < 30;
        click = { at: twice ? 0 : e.timeStamp, ...at }; clearTimeout(one);
        if (twice) photo?.currSlide?.toggleZoom(at); else one = window.setTimeout(tap, 350);
      },
    });
    // small pictures fill the stage as well; 2.5 times by two taps, 8 at most
    photo.on("zoomLevelsUpdate", ({ zoomLevels: z }) => {
      const room = z.panAreaSize!, size = z.elementSize!;
      z.fit = z.initial = z.min = Math.min(room.x / size.x, room.y / size.y); z.secondary = z.fit * 2.5; z.max = z.fit * 8;
    });
    // PhotoSwipe expects to fill the window: where the stage really is, or it zooms around a place above the fingers
    photo.on("updateScrollOffset", () => { const r = stage.getBoundingClientRect(); photo!.offset.x = r.left + scrollX; photo!.offset.y = r.top + scrollY; });
    photo.on("pointerDown", () => photo!.setScrollOffset(0, 0));
    photo.on("wheel", (ev) => {
      ev.preventDefault();
      const e = ev.originalEvent, r = stage.getBoundingClientRect(), by = e.deltaY * (e.ctrlKey ? 0.01 : e.deltaMode ? 0.08 : 0.002);
      zoom(level() * 2 ** -by, { x: e.clientX - r.left, y: e.clientY - r.top }, false);
    });
    photo.on("zoomPanUpdate", tools);
    // or iOS picks the picture up after a second of holding still, and it no longer follows the finger
    photo.on("contentAppend", ({ content }) => { if (content.element) content.element.draggable = false; });
    // One picture has nothing to swipe to. A finger that slides before the second is down would begin a swipe all the same, and
    // PhotoSwipe doesn't zoom during one.
    photo.mainScroll.moveTo = () => {};
    photo.init(); photo.element?.setAttribute("role", "group");
    const look = () => {   // PhotoSwipe puts an empty stand-in there first
      if (gone) return;
      const shown = photo?.element?.querySelector<HTMLImageElement>("img.pswp__img");
      if (!shown?.complete) return void requestAnimationFrame(look);
      void shown.decode().catch(() => {}).then(() => requestAnimationFrame(() => requestAnimationFrame(() => { if (!gone) drawn(); })));
    };
    look();
    resize.observe(stage); stage.addEventListener("pointerdown", down); stage.addEventListener("pointercancel", cancel);
  };
  tools(); start();
  const carry = (x: number) => { const s = photo?.currSlide; if (s) { s.pan.x += x; s.applyCurrentZoomPan(); } };
  const stop = () => { gone = true; clearTimeout(one); resize.disconnect(); stage.removeEventListener("pointerdown", down); stage.removeEventListener("pointercancel", cancel); photo?.destroy(); };
  return { stop, carry };
}
