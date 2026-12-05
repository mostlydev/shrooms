import type { WorkerTurnStatus } from "../server/snapshot.js";
import { formatDuration } from "./chat-format.js";

export function formatWorkerTurn(now: Date, turn: WorkerTurnStatus): string {
  return `${turn.phase} · turn ${formatDuration(now, turn.started_at)} · last event ${formatDuration(now, turn.last_event_at)} ago`;
}
