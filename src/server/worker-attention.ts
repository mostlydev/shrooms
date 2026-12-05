export const DEFAULT_TOOL_NOTICE_MS = 30 * 60_000;
export const DEFAULT_QUEUE_NOTICE_MS = 15 * 60_000;

export interface WorkerAttentionNotice {
  worker_id: string;
  generation: number;
  cwd: string;
  harness: import("./adapter.js").Harness;
  session_id: string | null;
  pid: number;
  process_started_at: string;
  key: string;
  kind: "long_tool" | "queued_input";
  started_at: string;
  age_ms: number;
  count?: number;
  /** Optional harness title, restricted to the designated keeper's delivery. */
  title?: string;
}

export function noticeThreshold(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Worker notice thresholds must be positive milliseconds.");
  }
  return value;
}

export function ageMs(at: string | null | undefined, now: number): number {
  return at ? Math.max(0, now - Date.parse(at)) : 0;
}

export function durationLabel(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  return minutes ? `${minutes}m` : `${Math.floor(ms / 1000)}s`;
}

export function waitingLabel(count: number, oldest: string | null | undefined, now?: Date): string {
  if (!count) return "";
  return `${count} waiting${oldest && now ? ` · oldest ${durationLabel(ageMs(oldest, now.getTime()))}` : ""}`;
}
