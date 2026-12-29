export const DEFAULT_TOOL_NOTICE_MS = 30 * 60_000;
export const DEFAULT_QUEUE_NOTICE_MS = 15 * 60_000;
export const DEFAULT_MODEL_SILENCE_NOTICE_MS = 5 * 60_000;

export interface WorkerAttentionNotice {
  worker_id: string;
  generation: number;
  cwd: string;
  harness: import("./adapter.js").Harness;
  session_id: string | null;
  pid: number;
  process_started_at: string;
  key: string;
  kind: "long_tool" | "queued_input" | "model_silence";
  started_at: string;
  age_ms: number;
  count?: number;
  /** Optional sanitized outcome when operator-opted auto-interrupt ran for model_silence. */
  auto_interrupt_outcome?: "interrupted" | "unconfirmed" | "unsupported";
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

/** Tells silence apart from time the computer slept, when nothing could have made progress. */
export interface AwakeTime {
  asleepBetween(from: number, to: number): number;
  /** True shortly after waking, while workers may still be reconnecting. */
  settling(now: number): boolean;
}

/** Time since `at`, leaving out any time spent asleep when `awake` is given. */
export function ageMs(at: string | null | undefined, now: number, awake?: Pick<AwakeTime, "asleepBetween"> | null): number {
  if (!at) return 0;
  const from = Date.parse(at);
  return Math.max(0, now - from - (awake?.asleepBetween(from, now) ?? 0));
}

/** A tool needs attention only when it has been open AND silent for the threshold. */
export function longToolOverdue(
  toolStartedAt: string | null | undefined,
  lastProgressAt: string | null | undefined,
  thresholdMs: number | null | undefined,
  now: number,
  awake?: AwakeTime | null
): boolean {
  if (!toolStartedAt || !lastProgressAt || thresholdMs === null || thresholdMs === undefined || awake?.settling(now)) return false;
  return ageMs(toolStartedAt, now, awake) >= thresholdMs && ageMs(lastProgressAt, now, awake) >= thresholdMs;
}

/** Queued input needs attention only when it has waited AND the busy worker has been silent for the threshold. */
export function queuedInputOverdue(
  oldestQueuedAt: string | null | undefined,
  lastProgressAt: string | null | undefined,
  thresholdMs: number | null | undefined,
  now: number,
  awake?: AwakeTime | null
): boolean {
  if (!oldestQueuedAt || !lastProgressAt || thresholdMs === null || thresholdMs === undefined || awake?.settling(now)) return false;
  return ageMs(oldestQueuedAt, now, awake) >= thresholdMs && ageMs(lastProgressAt, now, awake) >= thresholdMs;
}

/** A busy worker's model phase needs silence attention only when no tool or permission is active and genuine progress has been silent for the threshold. */
export function modelSilenceOverdue(
  turnStartedAt: string | null | undefined,
  lastProgressAt: string | null | undefined,
  phase: string | null | undefined,
  thresholdMs: number | null | undefined,
  now: number,
  awake?: AwakeTime | null
): boolean {
  if (phase !== "model" || !turnStartedAt || !lastProgressAt || thresholdMs === null || thresholdMs === undefined || awake?.settling(now)) return false;
  return ageMs(lastProgressAt, now, awake) >= thresholdMs;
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
