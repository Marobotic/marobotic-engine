// The upload speed limit. A browser can't slow a request down once it is sent, and one big request takes the whole line
// for as long as it lasts, whatever the average says. So with a limit set, an upload goes out in small pieces, a quarter
// of a second's worth each, evenly spaced, and unused time is never saved up for a burst later.
export const MIN_PIECE = 8 * 1024, MAX_PIECE = 1024 * 1024;
const OVERHEAD = 300;   // headers and framing of a piece, roughly: they are on the line too

/** `rate`: bytes a second, 0 for no limit; asked anew each time, so a change counts from the next piece. */
export class Pace {
  private next = 0;
  private rate: () => number;
  private now: () => number;
  private sleep: (ms: number) => Promise<unknown>;
  constructor(rate: () => number, now = () => performance.now(), sleep = (ms: number): Promise<unknown> => new Promise((r) => setTimeout(r, ms))) {
    this.rate = rate; this.now = now; this.sleep = sleep;
  }
  piece() { const r = this.rate(); return r ? Math.round(Math.min(MAX_PIECE, Math.max(MIN_PIECE, r / 4))) : MAX_PIECE; }
  /** Resolves when `bytes` may leave. */
  async turn(bytes: number) {
    const r = this.rate();
    if (!r) { this.next = 0; return; }
    const at = Math.max(this.now(), this.next);
    this.next = at + ((bytes + OVERHEAD) / r) * 1000;
    if (at > this.now()) await this.sleep(at - this.now());
  }
}
