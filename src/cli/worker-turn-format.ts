import type { WorkerTurnStatus } from "../server/snapshot.js";
import { ageMs, durationLabel } from "../server/worker-attention.js";
import { formatDuration } from "./chat-format.js";

export function formatWorkerTurn(now: Date, turn: WorkerTurnStatus): string {
  const phase = turn.phase === "tool" && turn.tool_started_at
    ? `tool ${durationLabel(ageMs(turn.tool_started_at, now.getTime()))}` : turn.phase;
  return `${phase} · turn ${formatDuration(now, turn.started_at)} · last event ${formatDuration(now, turn.last_event_at)} ago`;
}
