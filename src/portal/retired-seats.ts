import type { SqliteDatabase } from "../sqlite.js";

/** One exact process the server started for a worker, with the session it ran. */
export interface WorkerRun {
  worker_id: string;
  harness: string;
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
  /** When it joined, or null if that is not known. */
  since: string | null;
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
  const runs = db.prepare<[], WorkerRun>(`SELECT g.worker_id, lower(trim(json_extract(w.spec_json, '$.harness'))) AS harness, g.generation, g.session_id, g.pid,
      trim(g.process_started_at) AS process_started_at
    FROM generations g JOIN workers w ON w.worker_id = g.worker_id WHERE session_id IS NOT NULL AND pid IS NOT NULL AND process_started_at IS NOT NULL`).all();
  // Removing a worker deletes its runs, and leaves this record of who removed it.
  const removed = db.prepare<[], { worker_id: string | null; at: string }>(`SELECT json_extract(detail, '$.worker_id') AS worker_id, MAX(at) AS at
    FROM audit WHERE action = 'remove' AND worker_id IS NULL GROUP BY 1`).all();
  return { runs, removed_at: new Map(removed.flatMap(row => row.worker_id ? [[row.worker_id, row.at] as const] : [])) };
}

type Process = Pick<Seat, "harness" | "host_id" | "session_id" | "pid" | "process_started_at">;
const processKey = (process: Process) => JSON.stringify([process.host_id, process.harness, process.session_id, process.pid,
  process.process_started_at?.trim()]);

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
  /** The host the server runs its workers on. */
  host_id: string;
}): Map<string, SeatRetirement> {
  const runs = new Map(input.history.runs.map(run => [processKey({ ...run, host_id: input.host_id, session_id: `harness:${run.session_id}` }), run]));
  const runOf = (seat: Seat) => runs.get(processKey(seat));
  const retired = new Map<string, SeatRetirement>();
  for (const seat of input.lost) {
    if (!seat.session_id) continue;
    const run = runOf(seat);
    const others = input.seats.filter(other => other.agent_id !== seat.agent_id);
    // The server numbers a worker's runs, so their order does not depend on a clock.
    const replacement = run && others.flatMap(other => {
      const next = runOf(other);
      return next?.worker_id === run.worker_id && next.generation > run.generation ? [{ by: other.agent_id, generation: next.generation }] : [];
    }).sort((left, right) => right.generation - left.generation)[0];
    if (replacement) {
      retired.set(seat.agent_id, { reason: "replaced", by: replacement.by });
      continue;
    }
    const rejoined = others.find(other => seat.since && other.since && other.since > seat.since &&
      other.session_id === seat.session_id && other.host_id === seat.host_id && other.harness === seat.harness &&
      !(run && runOf(other)?.worker_id === run.worker_id));
    if (rejoined) {
      retired.set(seat.agent_id, { reason: "rejoined", by: rejoined.agent_id });
      continue;
    }
    const removedAt = !run && seat.worker_id && seat.host_id === input.host_id ? input.history.removed_at.get(seat.worker_id) : undefined;
    // Only a removal after it joined was of its own worker. The name can since have been given to another one.
    if (removedAt && seat.since && removedAt >= seat.since) retired.set(seat.agent_id, { reason: "removed" });
  }
  // Run order and join times can disagree when the clock moves back. Members that would retire each other in a
  // circle prove nothing, so the ones that rest on join times stay lost.
  for (const [id, retirement] of [...retired]) {
    if (retirement.reason !== "rejoined") continue;
    const seen = new Set<string>();
    let next = retirement.by;
    while (next && next !== id && !seen.has(next)) { seen.add(next); next = retired.get(next)?.by; }
    if (next === id) retired.delete(id);
  }
  return retired;
}
