import type { SqliteDatabase } from "../sqlite.js";

/** One exact process the server started for a worker, with the session it ran. */
export interface WorkerRun {
  worker_id: string;
  generation: number;
  session_id: string;
  pid: number;
  process_started_at: string;
}

export interface WorkerHistory {
  runs: readonly WorkerRun[];
  /** When a worker of this name was last removed on request. */
  removed_at: ReadonlyMap<string, string>;
}

/** A member that is lost, or a later one that may have taken its place. */
export interface Seat {
  agent_id: string;
  harness: string | null;
  host_id: string | null;
  session_id: string | null;
  pid: number | null;
  process_started_at: string | null;
  /** The server worker whose wake address it registered. */
  worker_id: string | null;
  /** When it joined; for one kept only as lost, when it was lost. */
  since: string;
}

export interface SeatRetirement {
  reason: "replaced" | "rejoined" | "stopped" | "removed";
  /** The member that took its place, when there is one. */
  by?: string;
}

/** Carried beside a ServerSnapshot, not in it, so no command prints it. */
const historyBySnapshot = new WeakMap<object, WorkerHistory>();

export function attachWorkerHistory<T extends object>(snapshot: T, history: WorkerHistory | null): T {
  if (history) historyBySnapshot.set(snapshot, history);
  return snapshot;
}

export function getWorkerHistory(snapshot: object): WorkerHistory | null {
  return historyBySnapshot.get(snapshot) ?? null;
}

export function readWorkerHistory(db: SqliteDatabase): WorkerHistory {
  const runs = db.prepare<[], WorkerRun>(`SELECT worker_id, generation, session_id, pid, trim(process_started_at) AS process_started_at
    FROM generations WHERE session_id IS NOT NULL AND pid IS NOT NULL AND process_started_at IS NOT NULL`).all();
  // Removing a worker deletes its runs, and leaves this record of who removed it.
  const removed = db.prepare<[], { worker_id: string | null; at: string }>(`SELECT json_extract(detail, '$.worker_id') AS worker_id, MAX(at) AS at
    FROM audit WHERE action = 'remove' AND worker_id IS NULL GROUP BY 1`).all();
  return { runs, removed_at: new Map(removed.flatMap(row => row.worker_id ? [[row.worker_id, row.at] as const] : [])) };
}

const processKey = (run: { session_id: string | null; pid: number | null; process_started_at: string | null }) =>
  JSON.stringify([run.session_id, run.pid, run.process_started_at?.trim()]);

/**
 * Which lost members are known to be finished with, so nobody needs to be told they are lost.
 * Each answer rests on a record of the exact process or session. A shared name or harness, the time
 * that has passed, or a process that is merely gone is never enough: those members stay lost.
 * A member that took over still counts once it is lost itself, so the earlier notice does not come back.
 */
export function retiredSeats(input: {
  lost: readonly Seat[];
  /** Everyone in the room, lost or not. */
  seats: readonly Seat[];
  history: WorkerHistory;
}): Map<string, SeatRetirement> {
  const runs = new Map(input.history.runs.map(run => [processKey({ ...run, session_id: `harness:${run.session_id}` }), run]));
  const retired = new Map<string, SeatRetirement>();
  for (const seat of input.lost) {
    if (!seat.session_id) continue;
    const rejoined = input.seats.find(other => other.agent_id !== seat.agent_id && other.since > seat.since &&
      other.session_id === seat.session_id && other.host_id === seat.host_id && other.harness === seat.harness);
    if (rejoined) {
      retired.set(seat.agent_id, { reason: "rejoined", by: rejoined.agent_id });
      continue;
    }
    const run = runs.get(processKey(seat));
    if (run) {
      const later = input.seats.flatMap(other => {
        const next = other.agent_id === seat.agent_id ? undefined : runs.get(processKey(other));
        return next && next.worker_id === run.worker_id && next.generation > run.generation
          ? [{ agent_id: other.agent_id, generation: next.generation }] : [];
      }).sort((left, right) => right.generation - left.generation)[0];
      if (later) retired.set(seat.agent_id, { reason: "replaced", by: later.agent_id });
      continue;
    }
    const removedAt = seat.worker_id ? input.history.removed_at.get(seat.worker_id) : undefined;
    // Only a removal after it joined was of its own worker. The name can since have been given to another one.
    if (removedAt && removedAt >= seat.since) retired.set(seat.agent_id, { reason: "removed" });
  }
  return retired;
}
