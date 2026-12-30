// The small picture of a photo or a video, made here before anything is sent.
const SIDE = 400;
export type Look = { thumb: Uint8Array | null; w?: number; h?: number; secs?: number };

async function draw(src: CanvasImageSource, w: number, h: number): Promise<Uint8Array | null> {
  const k = Math.min(1, SIDE / Math.max(w, h)), c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  const x = c.getContext("2d")!;
  x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);   // behind a transparent picture
  x.drawImage(src, 0, 0, c.width, c.height);
  const b = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.8));
  return b && new Uint8Array(await b.arrayBuffer());
}
const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error("slow")), ms))]);

export async function look(file: File, type: string): Promise<Look> {
  const url = URL.createObjectURL(file);
  try {
    if (type.startsWith("image/")) {
      const i = new Image();
      i.src = url; await within(20_000, i.decode());
      return { thumb: await draw(i, i.naturalWidth || SIDE, i.naturalHeight || SIDE), w: i.naturalWidth, h: i.naturalHeight };
    }
    if (type.startsWith("video/")) {
      const v = document.createElement("video");
      v.muted = true; v.playsInline = true; v.preload = "auto";
      const on = (name: string) => new Promise<void>((ok, no) => { v.addEventListener(name, () => ok(), { once: true }); v.addEventListener("error", () => no(new Error("no picture")), { once: true }); });
      const ready = on("loadeddata");
      v.src = url; v.load(); await within(10_000, ready);
      const info = { w: v.videoWidth, h: v.videoHeight, secs: Number.isFinite(v.duration) ? v.duration : undefined };
      const there = on("seeked");
      v.currentTime = Math.min(1, (v.duration || 0) / 4); await within(5000, there).catch(() => {});
      const thumb = v.videoWidth ? await draw(v, v.videoWidth, v.videoHeight) : null;
      v.removeAttribute("src"); v.load();
      return { ...info, thumb };
    }
  } catch { /* a kind this device can't show: it is kept all the same */ }
  finally { URL.revokeObjectURL(url); }
  return { thumb: null };
}
