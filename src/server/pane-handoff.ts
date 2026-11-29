import type { SqliteDatabase } from "../sqlite.js";
import type { ServerStore } from "./state.js";

// `rooms up --panes` moves a headless worker's conversation into a pane. Its
// progress is appended to the server's audit log, one `pane_handoff` row per
// step, so the latest row for a worker is the handoff's durable state. A stop
// it requests is an ordinary operator stop ("stop", reason pane_handoff), never
// a `membership_stop`, so restoring the worker resumes the same conversation.

export const PANE_HANDOFF_ACTION = "pane_handoff";
export const PANE_HANDOFF_STOP_REASON = "pane_handoff";

export type PaneHandoffState =
  /** Proof captured; no stop requested yet. */
  | "recorded"
  /** The worker was set to stopped; its process may still be exiting. */
  | "stop_requested"
  /** The recorded process is gone. No pane has been opened. */
  | "exited"
  /** A pane launch is about to run or ran without a recorded outcome. */
  | "pane_opening"
  /** A pane owns the session, or may: never restore headless from here. */
  | "pane_opened"
  /** The pane agent proved its join. The room's member now holds the seat. */
  | "joined"
  /** The pane could not be opened, and the same worker runs headless again. */
  | "restored"
  /** The pane closed before its agent joined; the worker stays stopped. */
  | "pane_closed"
  /** The worker changed under the handoff (another generation, an operator resume). */
  | "superseded";

/** States in which the handoff, not the worker, holds the harness seat. */
const SEAT_STATES: ReadonlySet<PaneHandoffState> = new Set(["recorded", "stop_requested", "exited", "pane_opening", "pane_opened"]);

export interface PaneHandoffRecord {
  handoff_id: string;
  state: PaneHandoffState;
  room_id: string;
  room_path: string;
  harness: string;
  generation: number | null;
  pid: number | null;
  process_started_at: string | null;
  session_id: string | null;
  /** "resume" reopens session_id; "fresh" starts a new conversation for fresh_reason. */
  mode: "resume" | "fresh";
  /** When the pane_opening step was written; a launch record entry at or after it belongs to this handoff. */
  opening_at?: string;
  /** Whether the launch proved the agent ran in its pane. False for an unconfirmed start. */
  pane_ran?: boolean;
  fresh_reason?: string;
  /** The worker's desired_version once the handoff stopped it; a restore checks it. */
  desired_version?: number;
  pane_id?: string | null;
  member_id?: string;
  detail?: string;
  at: string;
}

export function holdsSeat(record: PaneHandoffRecord | null | undefined): boolean {
  return Boolean(record && SEAT_STATES.has(record.state));
}

/** SQL for the latest handoff row of worker `w`, as JSON text. */
export const LATEST_PANE_HANDOFF_SQL = `(SELECT a.detail FROM audit a
  WHERE a.worker_id = w.worker_id AND a.action = '${PANE_HANDOFF_ACTION}' ORDER BY a.id DESC LIMIT 1)`;

export function parsePaneHandoff(detail: string | null | undefined): PaneHandoffRecord | null {
  if (!detail) return null;
  try {
    const record = JSON.parse(detail) as PaneHandoffRecord;
    return record && typeof record.state === "string" && typeof record.handoff_id === "string" ? record : null;
  } catch {
    return null;
  }
}

export function latestPaneHandoff(db: SqliteDatabase, workerId: string): PaneHandoffRecord | null {
  const row = db.prepare<[string, string], { detail: string | null }>(`SELECT detail FROM audit
    WHERE worker_id = ? AND action = ? ORDER BY id DESC LIMIT 1`).get(workerId, PANE_HANDOFF_ACTION);
  return parsePaneHandoff(row?.detail);
}

export function appendPaneHandoff(store: ServerStore, workerId: string, record: PaneHandoffRecord, actor: string): PaneHandoffRecord {
  store.audit(record.at, actor, PANE_HANDOFF_ACTION, workerId, record);
  return record;
}

/**
 * Stops the worker for the handoff only while the recorded generation, process
 * and session are still its latest and nobody changed its desired state. The
 * stop and the `stop_requested` step commit together.
 */
export function requestPaneHandoffStop(store: ServerStore, workerId: string, record: PaneHandoffRecord,
  expectedVersion: number, actor: string, at: string): PaneHandoffRecord | null {
  return store.transaction(() => {
    const worker = store.worker(workerId);
    const latest = store.latestGeneration(workerId);
    if (!worker || worker.desired !== "running" || worker.desired_version !== expectedVersion || worker.restart_next) return null;
    if ((latest?.generation ?? null) !== record.generation || (latest?.session_id ?? null) !== record.session_id ||
        (latest?.pid ?? null) !== record.pid ||
        (latest?.process_started_at?.trim() ?? null) !== (record.process_started_at?.trim() ?? null)) return null;
    store.db.prepare(`UPDATE workers SET desired = 'stopped', desired_version = desired_version + 1, next_start_at = NULL
      WHERE worker_id = ?`).run(workerId);
    store.audit(at, actor, "stop", workerId, { reason: PANE_HANDOFF_STOP_REASON, generation: record.generation, handoff_id: record.handoff_id });
    return appendPaneHandoff(store, workerId, { ...record, state: "stop_requested", desired_version: worker.desired_version + 1, at }, actor);
  });
}

/**
 * Puts the same worker back to running after a pane that definitely never
 * opened. Refused when anyone changed the worker since the handoff stopped it.
 */
export function restorePaneHandoff(store: ServerStore, workerId: string, record: PaneHandoffRecord, actor: string, at: string,
  detail: string): PaneHandoffRecord | null {
  return store.transaction(() => {
    const worker = store.worker(workerId);
    if (!worker || worker.desired !== "stopped" || worker.desired_version !== record.desired_version) return null;
    store.setDesired(workerId, "running", actor, at);
    return appendPaneHandoff(store, workerId, { ...record, state: "restored", detail, at }, actor);
  });
}
