export const DEFAULT_VISIBLE_READ_DWELL_MS = 1_500;
export const DEFAULT_PRESENCE_TIMEOUT_MS = 60_000;

export interface ChatReadTrackerOptions {
  /** Minimum time a message must stay visible while the operator is present before counting as read. */
  dwellMs?: number;
  /** How long keyboard or mouse input keeps the operator considered present without further input. */
  presenceTimeoutMs?: number;
  now?: () => number;
}

/**
 * Tracks when unread human-directed messages have been visible in the live
 * chat viewport while the console is focused and the operator is active.
 *
 * Focus starts optimistic (`true`) so terminals without CSI ?1004h focus
 * reporting rely on input activity alone. Presence starts inactive (`null`) so
 * an idle or background console never auto-acknowledges messages.
 */
export class ChatReadTracker {
  private readonly dwellMs: number;
  private readonly presenceTimeoutMs: number;
  private readonly now: () => number;
  private focused = true;
  private lastActivityAt: number | null = null;
  private currentlyVisible = new Set<number>();
  private visibleSince = new Map<number, number>();

  constructor(options: ChatReadTrackerOptions = {}) {
    this.dwellMs = Math.max(0, options.dwellMs ?? DEFAULT_VISIBLE_READ_DWELL_MS);
    this.presenceTimeoutMs = Math.max(0, options.presenceTimeoutMs ?? DEFAULT_PRESENCE_TIMEOUT_MS);
    this.now = options.now ?? (() => Date.now());
  }

  get isFocused(): boolean {
    return this.focused;
  }

  isPresent(at = this.now()): boolean {
    return this.focused &&
      this.lastActivityAt !== null &&
      at - this.lastActivityAt <= this.presenceTimeoutMs;
  }

  /** Record operator keyboard or mouse activity and return any newly ready messages. */
  recordActivity(at = this.now()): number[] {
    const ready = this.collectReady(at);
    this.lastActivityAt = at;
    if (this.focused) {
      for (const seq of this.currentlyVisible) {
        if (!this.visibleSince.has(seq)) this.visibleSince.set(seq, at);
      }
      ready.push(...this.collectReady(at));
    }
    return unique(ready);
  }

  /** Update terminal focus state (from CSI ?1004h reports) and return any ready messages. */
  setFocused(focused: boolean, at = this.now()): number[] {
    if (focused === this.focused) return this.collectReady(at);
    const ready = this.collectReady(at);
    this.focused = focused;
    if (!focused) {
      this.visibleSince.clear();
      return ready;
    }
    if (this.isPresent(at)) {
      for (const seq of this.currentlyVisible) {
        if (!this.visibleSince.has(seq)) this.visibleSince.set(seq, at);
      }
      ready.push(...this.collectReady(at));
    }
    return unique(ready);
  }

  /**
   * Synchronize the set of human-directed messages currently drawn in the live
   * transcript viewport. Pass an empty list while reviewing unread messages,
   * covered by a modal, scrolled away natively, or suspended.
   */
  syncVisible(visibleSeqs: Iterable<number>, at = this.now()): number[] {
    const next = new Set(visibleSeqs);
    const ready = this.collectReady(at);
    for (const seq of [...this.visibleSince.keys()]) {
      if (!next.has(seq)) this.visibleSince.delete(seq);
    }
    this.currentlyVisible = next;
    if (this.isPresent(at)) {
      for (const seq of next) {
        if (!this.visibleSince.has(seq)) this.visibleSince.set(seq, at);
      }
      ready.push(...this.collectReady(at));
    } else {
      this.visibleSince.clear();
    }
    return unique(ready);
  }

  /** Return messages that have completed the dwell window while the operator was present. */
  collectReady(at = this.now()): number[] {
    if (!this.focused || this.lastActivityAt === null) {
      this.visibleSince.clear();
      return [];
    }
    const effectiveEnd = Math.min(at, this.lastActivityAt + this.presenceTimeoutMs);
    const ready: number[] = [];
    for (const [seq, since] of [...this.visibleSince.entries()]) {
      if (effectiveEnd - since >= this.dwellMs) {
        ready.push(seq);
        this.visibleSince.delete(seq);
      } else if (at > this.lastActivityAt + this.presenceTimeoutMs) {
        // Presence expired before this message finished its dwell window.
        this.visibleSince.delete(seq);
      }
    }
    return ready;
  }

  /** Clear tracked visibility without acknowledging (e.g. on /clear or review start). */
  resetVisible(): void {
    this.currentlyVisible.clear();
    this.visibleSince.clear();
  }
}

function unique(seqs: number[]): number[] {
  return [...new Set(seqs)];
}
