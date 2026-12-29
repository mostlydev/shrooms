import type { AwakeTime } from "./worker-attention.js";

export interface AsleepSpan { from: number; to: number }

/** How often the server marks that it is running. */
export const AWAKE_HEARTBEAT_MS = 5_000;
/** A longer gap than this between marks means the computer slept, or the server could not run. */
export const ASLEEP_GAP_MS = 30_000;
export const ASLEEP_KEEP_MS = 7 * 24 * 60 * 60_000;
/** After such a gap, workers get this long to reconnect and carry on before silence counts against them. */
export const WAKE_SETTLE_MS = 2 * 60_000;

/**
 * Knows which stretches of wall time nothing could make progress in. Timers cannot
 * tell: Node's monotonic clock keeps counting through sleep on macOS and stops on
 * Linux. So the server marks the time every few seconds and treats a long gap as
 * sleep. A server that was itself stuck looks the same, which can only delay a
 * notice, never cause one.
 */
export class AwakeClock implements AwakeTime {
  private last: number | null = null;

  constructor(private readonly spans: AsleepSpan[] = [], private readonly save?: (spans: readonly AsleepSpan[], slept: AsleepSpan | null) => void) {}

  /** Marks the server as running at `now`. Returns the span it slept through, if any. */
  observe(now: number): AsleepSpan | null {
    const last = this.last;
    this.last = now;
    const corrected = this.forgetAfter(now);
    if (last === null || now - last <= ASLEEP_GAP_MS) {
      if (corrected) this.save?.(this.spans, null);
      return null;
    }
    const span = { from: last, to: now };
    while (this.spans.length && this.spans[0]!.to < now - ASLEEP_KEEP_MS) this.spans.shift();
    this.spans.push(span);
    this.save?.(this.spans, span);
    return span;
  }

  /** When the clock is set back, the time after `now` has yet to happen: sleep recorded there must not hide it. */
  private forgetAfter(now: number): boolean {
    if (!this.spans.some(span => span.to > now)) return false;
    this.spans.splice(0, this.spans.length, ...this.spans.filter(span => span.from < now)
      .map(span => span.to > now ? { from: span.from, to: now } : span));
    return true;
  }

  asleepBetween(from: number, to: number): number {
    return this.spans.reduce((total, span) => total + Math.max(0, Math.min(to, span.to) - Math.max(from, span.from)), 0);
  }

  settling(now: number): boolean {
    return this.spans.some(span => now >= span.to && now - span.to < WAKE_SETTLE_MS);
  }
}
