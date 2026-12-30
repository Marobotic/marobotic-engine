// PDFs: no phone's web view shows them by itself. Loaded only when one is opened.
import * as pdf from "pdfjs-dist/legacy/build/pdf.mjs";
pdf.GlobalWorkerOptions.workerSrc = "pdf.worker.js";

/** Draws the pages into `where` as they come into view. Returns what ends it. */
export async function show(blob: Blob, where: HTMLElement): Promise<() => void> {
  const doc = await pdf.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  const first = await doc.getPage(1), shape = first.getViewport({ scale: 1 });
  const seen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { seen.unobserve(e.target); void draw(e.target as HTMLCanvasElement); } }, { root: where, rootMargin: "600px" });
  async function draw(c: HTMLCanvasElement) {
    const page = await doc.getPage(Number(c.dataset.page)), wide = c.clientWidth * Math.min(2, devicePixelRatio || 1);
    const v = page.getViewport({ scale: wide / page.getViewport({ scale: 1 }).width });
    c.width = v.width; c.height = v.height; c.style.aspectRatio = `${v.width} / ${v.height}`;
    await page.render({ canvas: c, viewport: v }).promise;
  }
  for (let i = 1; i <= doc.numPages; i++) {
    const c = document.createElement("canvas");
    c.dataset.page = String(i); c.style.aspectRatio = `${shape.width} / ${shape.height}`;
    where.append(c); seen.observe(c);
  }
  return () => { seen.disconnect(); void doc.loadingTask.destroy(); };
}
