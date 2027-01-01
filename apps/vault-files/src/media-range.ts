/** Inclusive byte range. A missing Range means the whole resource. */
export function mediaRange(header: string | null, size: number): [number, number] | null {
  if (!header) return size ? [0, size - 1] : null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  return Number.isSafeInteger(start) && start <= end ? [start, end] : null;
}
