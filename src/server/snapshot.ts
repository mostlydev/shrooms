import { batchReader, recentSettingsBatches, type SettingsBatchStatus } from "./settings-batch.js";
import { RoomDownStore } from "../room-down.js";
import { readHeldDeliveries, type HeldDelivery } from "../held-delivery.js";
import { completedBootstrapHoldAt, heldSinceRoomDown, isDownRoomRecovery } from "./down-room-recovery.js";
import fs from "node:fs";
import path from "node:path";
import { outstandingWork } from "../managed-work.js";
import { openSqlite, type SqliteDatabase } from "../sqlite.js";
import { resolveDatabasePath } from "../db.js";
import { currentHostBootId } from "../process-utils.js";
import { resolveContextPath, resolveGitRootsFromFilesystem, roomCandidatePaths } from "../path-resolution.js";
import { parseExitRpc, type TurnPhase, type WorkerPermissions, type WorkerSpec } from "./adapter.js";
import { readLiveServerCapabilities, readServerOwnerLock, type ProcessLivenessReader } from "./daemon.js";
import { executableFailure } from "./executable.js";
import { holdKind, holdRemedy, staleReason, type StaleReason } from "./hold-remedy.js";
import { holdsSeat, LATEST_PANE_HANDOFF_SQL, parsePaneHandoff } from "./pane-handoff.js";
import { workerRecoveries, type WorkerRecovery } from "./recovery.js";
import { inspectServerState } from "./root.js";
import { sessionsWithUnread, startRank } from "./start-order.js";
import { serverPaths, systemProcessLiveness } from "./run.js";
import { AwakeClock } from "./awake-clock.js";
import { readAsleepSpans } from "./state.js";
import { DEFAULT_MODEL_SILENCE_NOTICE_MS, longToolOverdue, modelSilenceOverdue, queuedInputOverdue } from "./worker-attention.js";
import {
  MEMBERSHIP_STOP_REASON_SQL, parseTurnErrorInfo, parseTurnOutcome, parseWorkerModelCatalog, parseWorkerModelChange,
  WAITING_INPUT_FILTER, WAITING_JOURNAL,
  type DesiredState, type GenerationState, type HoldReason, type SanitizedTurnError, type TurnOutcome
} from "./state.js";
import { buildWorkerModelSnapshot } from "./worker-model.js";
import { attachWorkerHistory, readWorkerHistory, type WorkerHistory } from "../portal/retired-seats.js";
import { attachForeignHostedWorkers, readForeignHostedWorkerRecordsFromDb, type ForeignHostedWorkerRecord } from "../portal/foreign-hosted.js";

interface WorkerStatusRow {
  worker_id: string;
  spec_json: string;
  created_at: string;
  desired: DesiredState;
  desired_version: number;
  hold_reason: HoldReason | null;
  restart_requested_at: string | null;
  generation_restart_requested_at: string | null;
  next_start_at: string | null;
  restart_next: number;
  fresh_next: number;
  host_boot_id: string | null;
  hold_boot_count: number;
  model_revision: number;
  model_change_json: string | null;
  model_catalog_json: string | null;
  stop_reason: string | null;
  pane_handoff_json: string | null;
  generation: number | null;
  generation_state: GenerationState | null;
  pid: number | null;
  process_started_at: string | null;
  session_id: string | null;
  started_at: string | null;
  ended_at: string | null;
  last_model_activity_at: string | null;
  last_progress_at: string | null;
  turn_started_at: string | null;
  turn_phase: TurnPhase | null;
  tool_started_at: string | null;
  tool_notice_ms: number | null;
  queue_notice_ms: number | null;
  thread_effort: string | null;
  thread_model: string | null;
  thread_model_source: "observed" | "configured" | "unknown" | null;
  last_turn_model: string | null;
  last_turn_model_source: "observed" | "rerouted" | null;
  last_turn_outcome: string | null;
  last_turn_error_json: string | null;
  oldest_queued_at: string | null;
  exit_json: string | null;
  waiting: string | null;
  delivery_token_hash: string | null;
  queued_inputs: number;
  waiting_steers: number;
  /** Written, but neither acknowledged nor seen to finish: the worker may not have it. */
  uncertain_inputs: number;
  /** Acknowledged, but the turn was cut short: the worker had it, and what came of it is unknown. */
  received_unfinished_inputs: number;
  denied_requests: number;
}

export function hasUnrestrictedPermissions(permissions?: WorkerPermissions): boolean {
  if (!permissions) return false;
  if (permissions.harness === "codex") {
    return permissions.sandbox === "danger-full-access" && permissions.approval === "never";
  }
  return permissions.mode === "bypassPermissions";
}

/** A worker's folder is gone, as the server decides when it holds one for it. */
export function folderMissing(cwd: string | undefined): boolean {
  return !cwd || !fs.existsSync(cwd);
}

export interface WorkerTurnStatus {
  phase: TurnPhase;
  started_at: string;
  last_event_at: string;
  tool_started_at?: string;
}

export function readServerWorkers(db: SqliteDatabase, now = Date.now(), roomDb?: SqliteDatabase) {
  const awake = new AwakeClock(readAsleepSpans(db));
  /** Sleep to leave out of an age shown since `at`. Unlike the age, it stays the same between reads. */
  const asleepSince = <K extends string>(key: K, at: string): { [P in K]?: number } => {
    const ms = awake.asleepBetween(Date.parse(at), now);
    return (ms ? { [key]: ms } : {}) as { [P in K]?: number };
  };
  // A reader can be newer than the server that last opened this database;
  // until that server migrates it, nobody has counted held startups.
  const workerColumns = new Set(db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('workers')").all().map((column) => column.name));
  const bootCount = workerColumns.has("hold_boot_count") ? "w.hold_boot_count" : "0";
  const workerModelColumns = workerColumns.has("model_revision") && workerColumns.has("model_change_json") && workerColumns.has("model_catalog_json")
    ? "w.model_revision, w.model_change_json, w.model_catalog_json"
    : "0 AS model_revision, NULL AS model_change_json, NULL AS model_catalog_json";
  // Read-only callers can still open a server database that has not been migrated.
  const columns = new Set(db.prepare<[], { name: string }>("PRAGMA table_info(generations)").all().map(row => row.name));
  const journal = columns.has("delivery_token_hash") && db.prepare("SELECT 1 FROM pragma_table_info('inputs') WHERE name='batch_token'").get()
    ? WAITING_JOURNAL : "NULL";
  const turnColumns = columns.has("turn_phase") && columns.has("turn_started_at")
    ? "g.turn_started_at, g.turn_phase" : "NULL AS turn_started_at, NULL AS turn_phase";
  const attentionColumns = columns.has("tool_started_at")
    ? `g.tool_started_at, g.tool_notice_ms, g.queue_notice_ms, ${columns.has("last_progress_at") ? "g.last_progress_at" : "g.last_model_activity_at AS last_progress_at"}`
    : "NULL AS tool_started_at, NULL AS tool_notice_ms, NULL AS queue_notice_ms, NULL AS last_progress_at";
  const genModelColumns = columns.has("thread_model") && columns.has("last_turn_model")
    ? "g.thread_model, g.thread_model_source, g.last_turn_model, g.last_turn_model_source"
    : "NULL AS thread_model, NULL AS thread_model_source, NULL AS last_turn_model, NULL AS last_turn_model_source";
  const genTurnErrorColumns = columns.has("last_turn_outcome") && columns.has("last_turn_error_json")
    ? "g.last_turn_outcome, g.last_turn_error_json"
    : "NULL AS last_turn_outcome, NULL AS last_turn_error_json";
  const steerCount = db.prepare<[], { name: string }>("PRAGMA table_info(control_requests)").all()
    .some(column => column.name === "steer_text")
    ? `(SELECT COUNT(*) FROM control_requests c WHERE c.worker_id = w.worker_id AND c.kind IN ('steer', 'ack_reminder')
         AND c.state IN ('pending', 'running') AND c.authorized_generation = g.generation
         AND c.authorized_desired_version = w.desired_version AND g.ended_at IS NULL AND w.desired = 'running'
         AND w.hold_reason IS NULL AND w.restart_next = 0)`
    : "0";
  // Only a later turn that succeeded makes a cut-short one history. The server's own
  // prompts (startup, acknowledgement reminder) do not count: they say nothing about the earlier work.
  const uncertainInputs = db.prepare("SELECT 1 FROM pragma_table_info('inputs') WHERE name='received_at'").get()
    ? `SELECT u.worker_id, COUNT(*) FILTER (WHERE u.received_at IS NULL) AS count,
         COUNT(*) FILTER (WHERE u.received_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inputs later
           WHERE later.worker_id = u.worker_id AND later.state = 'completed' AND later.turn_outcome = 'success'
             AND later.source NOT IN ('bootstrap', 'ack_reminder') AND later.created_at > u.updated_at)) AS received
       FROM inputs u WHERE u.state = 'uncertain' GROUP BY u.worker_id`
    : "SELECT worker_id, COUNT(*) AS count, 0 AS received FROM inputs WHERE state = 'uncertain' GROUP BY worker_id";
  // One statement keeps worker, generation and request counts from the same
  // committed view, even while the server is changing them.
  const rows = db.prepare<[], WorkerStatusRow>(`
    SELECT w.worker_id, w.spec_json, w.created_at, w.desired, w.desired_version, w.hold_reason, w.next_start_at, w.restart_next, w.fresh_next,
           ${columns.has("host_boot_id") ? "g.host_boot_id" : "NULL AS host_boot_id"},
           ${bootCount} AS hold_boot_count, ${workerModelColumns},
           g.generation, g.state AS generation_state, g.pid, g.process_started_at, g.session_id,
           g.started_at, g.ended_at, g.last_model_activity_at, ${turnColumns}, ${attentionColumns}, ${genModelColumns}, ${columns.has("thread_effort") ? "g.thread_effort" : "NULL AS thread_effort"}, ${genTurnErrorColumns},
           ${workerColumns.has("restart_requested_at") ? "w.restart_requested_at" : "NULL AS restart_requested_at"},
           ${columns.has("restart_requested_at") ? "g.restart_requested_at" : "NULL"} AS generation_restart_requested_at,
           g.exit_json, q.waiting, ${columns.has("delivery_token_hash") ? "g.delivery_token_hash" : "NULL"} AS delivery_token_hash,
           CASE WHEN w.desired != 'running' THEN ${MEMBERSHIP_STOP_REASON_SQL} END AS stop_reason,
           CASE WHEN w.desired != 'running' THEN ${LATEST_PANE_HANDOFF_SQL} END AS pane_handoff_json,
           COALESCE(q.count, 0) AS queued_inputs, q.oldest_at AS oldest_queued_at,
           ${steerCount} AS waiting_steers,
           COALESCE(i.count, 0) AS uncertain_inputs, COALESCE(i.received, 0) AS received_unfinished_inputs, COALESCE(a.count, 0) AS denied_requests
    FROM workers w
    LEFT JOIN generations g ON g.worker_id = w.worker_id AND g.generation = (
      SELECT MAX(latest.generation) FROM generations latest WHERE latest.worker_id = w.worker_id
    )
    LEFT JOIN (
      SELECT worker_id, generation, COUNT(*) AS count, MIN(created_at) AS oldest_at,
        ${journal} AS waiting
      FROM inputs
      WHERE ${WAITING_INPUT_FILTER}
      GROUP BY worker_id, generation
    ) q ON q.worker_id = g.worker_id AND q.generation = g.generation AND g.ended_at IS NULL
    LEFT JOIN (${uncertainInputs}) i
      ON i.worker_id = w.worker_id
    LEFT JOIN (SELECT worker_id, COUNT(*) AS count FROM approvals WHERE status = 'denied' GROUP BY worker_id) a
      ON a.worker_id = w.worker_id
    ORDER BY w.worker_id
  `).all();
  const latestAudit = db.prepare<[string, string], { at: string; detail: string | null }>(
    "SELECT at, detail FROM audit WHERE worker_id = ? AND action = ? ORDER BY id DESC LIMIT 1");
  const workers = rows.map((row) => {
    const spec = JSON.parse(row.spec_json) as WorkerSpec;
    const projection: Partial<ReturnType<typeof outstandingWork>> = row.queued_inputs ? outstandingWork(roomDb, row) : {};
    const oldest = projection.oldest_outstanding_at === undefined ? row.oldest_queued_at : projection.oldest_outstanding_at;
    const effectiveHold = row.stop_reason ? null : row.hold_reason;
    const executableEnv = effectiveHold === "start_failed" || effectiveHold === "crash_loop"
      ? executableFailure(spec.harness, row.exit_json, row.pid) : undefined;
    const executable = spec.harness === "antigravity" ? "agy" : spec.harness;
    const pinnedPath = executableEnv && spec.env?.some(ref =>
      ref.name === executableEnv || (ref.name === "PATH" && ref.from === "literal"));
    const exitRpc = parseExitRpc(row.exit_json);
    const rpcSummary = exitRpc
      ? [exitRpc.method, exitRpc.code !== undefined ? `code ${exitRpc.code}` : null].filter(Boolean).join(", ")
      : "";
    const lastTurnOutcome: TurnOutcome | null = parseTurnOutcome(row.last_turn_outcome);
    const lastTurnError: SanitizedTurnError | null = parseTurnErrorInfo(row.last_turn_error_json);
    const holdDetails: { start_error?: string; start_remedy?: string } = {};
    const pinUnavailable = effectiveHold === "protocol_error" && exitRpc?.pin_unavailable === true && Boolean(spec.model);
    if (effectiveHold === "provider_exhausted") {
      const codeSuffix = lastTurnError?.code !== null && lastTurnError?.code !== undefined ? ` (code ${lastTurnError.code})` : "";
      holdDetails.start_error = `Provider usage or quota exhausted during session/prompt${codeSuffix}.`;
      holdDetails.start_remedy = holdRemedy(row.worker_id, "provider_exhausted", spec.harness);
    } else if (spec.harness === "codex" && spec.keeper && (effectiveHold === "auth_required" || effectiveHold === "wrong_auth_mode")) {
      holdDetails.start_remedy = `Run rooms keeper sign-in ${spec.keeper.alias} in an operator terminal.`;
    } else if (spec.harness === "codex" && spec.keeper && effectiveHold === "resume_failed") {
      holdDetails.start_remedy = "Restore the original private profile and thread before resuming this keeper.";
    } else if (executableEnv) {
      holdDetails.start_error = `Cannot resolve the ${spec.harness} executable (${executableEnv}).`;
      holdDetails.start_remedy = pinnedPath
        ? `Run tt server stop ${row.worker_id}, then tt server remove ${row.worker_id}. Re-add it with --env ${executableEnv}=literal:/absolute/executable.`
        : `Run tt server install (macOS) or tt server run from a shell with ${executable} on PATH, then tt server resume ${row.worker_id}.`;
    } else if (effectiveHold === "executable_ready") {
      holdDetails.start_remedy = `Executable found at server startup. Run tt server resume ${row.worker_id}.`;
    } else if (effectiveHold === "auth_check_failed") {
      holdDetails.start_error = "Subscription auth check could not complete after retries.";
      holdDetails.start_remedy = `Run tt server resume ${row.worker_id} to retry with the same conversation.`;
    } else if (effectiveHold === "start_timeout") {
      holdDetails.start_error = `Startup handshake timed out after retries${exitRpc?.method ? ` (${exitRpc.method})` : ""}.`;
      holdDetails.start_remedy = `Run tt server resume ${row.worker_id} to retry with the same conversation.`;
    } else if (effectiveHold === "resume_failed" && rpcSummary) {
      holdDetails.start_error = `Resume rejected (${rpcSummary}).`;
      holdDetails.start_remedy = `Run tt server restart ${row.worker_id} --fresh (starts a new conversation and drops saved session context).`;
    } else if (pinUnavailable && spec.model) {
      const label = spec.harness === "antigravity" ? "Antigravity" : spec.harness === "grok" ? "Grok" : spec.harness;
      holdDetails.start_error = `Configured model "${spec.model}" is unavailable in ${label}'s live model list.`;
      holdDetails.start_remedy = `Restore "${spec.model}" and run tt server resume ${row.worker_id}; if permanently unavailable, leave ${row.worker_id} held to preserve records and start a separate worker.`;
    } else if (effectiveHold === "protocol_error" && rpcSummary) {
      holdDetails.start_error = `Startup protocol request rejected (${rpcSummary}).`;
      holdDetails.start_remedy = `Check tt server status and logs; saved conversation is preserved.`;
    }
    // A handoff in flight for this worker's latest generation holds its seat.
    const handoff = parsePaneHandoff(row.pane_handoff_json);
    const paneHandoff = holdsSeat(handoff) && handoff!.generation === row.generation ? handoff! : null;
    const missing = folderMissing(spec.cwd);
    // Without the room database, room_missing is left to withRoomStaleness.
    const stale = staleReason({ hold_reason: effectiveHold, folder_missing: missing, hold_boot_count: row.hold_boot_count });
    const turn: WorkerTurnStatus | null = row.desired === "running" && !effectiveHold && !row.restart_next &&
      row.ended_at === null && (row.generation_state === "busy" || row.generation_state === "awaiting_approval") &&
      row.turn_phase && row.turn_started_at && row.last_model_activity_at
      ? { phase: row.turn_phase, started_at: row.turn_started_at, last_event_at: row.last_model_activity_at,
        ...(row.tool_started_at ? { tool_started_at: row.tool_started_at } : {}) }
      : null;
    return {
      worker_id: row.worker_id,
      harness: spec.harness,
      ...(hasUnrestrictedPermissions(spec.permissions) ? { unrestricted: true as const } : {}),
      ...(spec.auto_interrupt_stalled === true ? { auto_interrupt_stalled: true as const } : {}),
      cwd: spec.cwd,
      ...(spec.keeper ? { keeper: spec.keeper.alias } : {}),
      /** When this record was added. A worker removed and added again under the same id is a different record. */
      created_at: row.created_at,
      desired: row.desired,
      desired_version: row.desired_version,
      hold_reason: effectiveHold,
      ...(effectiveHold ? { hold_kind: holdKind(effectiveHold) } : {}),
      ...(pinUnavailable ? { pin_unavailable: true as const } : {}),
      /** The folder is gone, whatever hold the worker had before; that hold is kept and shown too. */
      folder_missing: missing,
      /** Server startups it has stayed held across. */
      hold_boot_count: effectiveHold ? row.hold_boot_count : 0,
      stale: stale !== null,
      stale_reason: stale as StaleReason | null,
      ...(row.stop_reason ? { stop_reason: row.stop_reason } : {}),
      ...(paneHandoff ? { pane_handoff: { state: paneHandoff.state, room_id: paneHandoff.room_id,
        pane_id: paneHandoff.pane_id ?? null, at: paneHandoff.at } } : {}),
      next_start_at: row.hold_reason ? null : row.next_start_at,
      // An operator's restart the server has not finished: the old generation is
      // stopping or gone, and the next one has not started.
      ...(row.desired === "running" && row.restart_next ? { restart_pending: true as const,
        ...(row.restart_requested_at ? { restart_requested_at: row.restart_requested_at } : {}) } : {}),
      generation: row.generation === null ? null : {
        generation: row.generation,
        state: row.generation_state!,
        pid: row.pid,
        session_id: row.session_id,
        started_at: row.started_at!,
        ended_at: row.ended_at,
        last_model_activity_at: row.last_model_activity_at,
        ...(row.generation_restart_requested_at ? { restart_requested_at: row.generation_restart_requested_at } : {}),
        ...(turn ? { turn } : {})
      },
      ...(effectiveHold && exitRpc ? { start_rpc: exitRpc } : {}),
      ...holdDetails,
      ...(effectiveHold === "bootstrap_failed" ? (() => {
        try { return { bootstrap_hold_at: completedBootstrapHoldAt(db, row.worker_id, row.session_id) }; }
        catch { return {}; } // Older read-only server state may not have bootstrap_sessions.
      })() : {}),
      generation_process_started_at: row.process_started_at,
      ...projection,
      queued_inputs: row.queued_inputs,
      waiting_steers: row.waiting_steers,
      oldest_queued_at: row.oldest_queued_at,
      ...(turn && longToolOverdue(row.tool_started_at, row.last_progress_at ?? row.last_model_activity_at, row.tool_notice_ms, now, awake)
        ? { long_tool_at: row.tool_started_at!, ...asleepSince("long_tool_asleep_ms", row.tool_started_at!) } : {}),
      ...(turn && !spec.keeper && row.generation_state === "busy" &&
        modelSilenceOverdue(row.turn_started_at, row.last_progress_at ?? row.last_model_activity_at, row.turn_phase, DEFAULT_MODEL_SILENCE_NOTICE_MS, now, awake)
        ? { model_silence_at: (row.last_progress_at ?? row.last_model_activity_at)!,
            ...asleepSince("model_silence_asleep_ms", (row.last_progress_at ?? row.last_model_activity_at)!) } : {}),
      ...(turn && queuedInputOverdue(oldest, row.last_progress_at ?? row.last_model_activity_at, row.queue_notice_ms, now, awake)
        ? { overdue_queue_at: oldest!, ...asleepSince("overdue_queue_asleep_ms", oldest!) } : {}),
      uncertain_inputs: row.uncertain_inputs,
      received_unfinished_inputs: row.received_unfinished_inputs,
      denied_requests: row.denied_requests,
      ...(lastTurnOutcome ? { last_turn_outcome: lastTurnOutcome } : {}),
      ...(lastTurnError ? { last_turn_error: lastTurnError } : {}),
      model: buildWorkerModelSnapshot({
        worker_id: row.worker_id,
        harness: spec.harness,
        created_at: row.created_at,
        configured_model: spec.model ?? null,
        configured_effort: spec.effort ?? null,
        desired: row.desired,
        desired_version: row.desired_version,
        hold_reason: effectiveHold,
        restart_next: row.restart_next,
        model_revision: row.model_revision ?? 0,
        model_change: parseWorkerModelChange(row.model_change_json),
        model_catalog: parseWorkerModelCatalog(row.model_catalog_json),
        generation: row.generation === null ? null : {
          generation: row.generation,
          state: row.generation_state!,
          session_id: row.session_id,
          ended_at: row.ended_at,
          thread_model: row.thread_model,
          thread_effort: row.thread_effort,
          thread_model_source: row.thread_model_source,
          last_turn_model: row.last_turn_model,
          last_turn_model_source: row.last_turn_model_source
        }
      })
    };
  });
  const unread = sessionsWithUnread(roomDb);
  const recoveries = workerRecoveries(rows.map((row, index) => {
    const worker = workers[index]!;
    const spec = JSON.parse(row.spec_json) as WorkerSpec;
    const retrying = row.ended_at === null && row.generation_state === "retrying";
    return {
      worker_id: row.worker_id, desired: row.desired, hold_reason: worker.hold_reason, folder_missing: worker.folder_missing,
      next_start_at: row.next_start_at, fresh_next: row.fresh_next, configured_session: spec.resume_session_id ?? null,
      created_at: row.created_at,
      generation: row.generation === null ? null : { state: row.generation_state!, session_id: row.session_id,
        started_at: row.started_at!, ended_at: row.ended_at, host_boot_id: row.host_boot_id, exit_reason: jsonText(row.exit_json, "reason") },
      rank: startRank({ keeper: Boolean(spec.keeper), session_id: row.fresh_next ? null : row.session_id }, unread),
      held_at: worker.hold_reason ? latestAudit.get(row.worker_id, "hold")?.at ?? null : null,
      retry_cause: retrying ? jsonText(latestAudit.get(row.worker_id, "start_retry")?.detail, "kind") : null,
      remedy: worker.start_remedy ?? (worker.hold_reason ? holdRemedy(row.worker_id, worker.hold_reason, spec.harness)
        : worker.folder_missing ? holdRemedy(row.worker_id, "folder_missing", spec.harness) : null)
    };
  }), currentHostBootId(), now);
  return workers.map((worker): typeof worker & { recovery: WorkerRecovery | null } =>
    ({ ...worker, recovery: recoveries.get(worker.worker_id) ?? null }));
}

/** One text field of a recorded JSON object, or null when it is absent or unreadable. */
function jsonText(json: string | null | undefined, key: string): string | null {
  try {
    const value = (JSON.parse(json ?? "null") as Record<string, unknown> | null)?.[key];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

export type ServerWorkerStatus = Omit<ReturnType<typeof readServerWorkers>[number], "model" | "recovery"> & {
  /** Null once a live conversation is up, and for a worker that should not run. */
  recovery?: WorkerRecovery | null;
  model?: ReturnType<typeof buildWorkerModelSnapshot>;
  down_room_id?: string; can_bring_room_up?: true;
  /** An idle worker's delivery that it never acknowledged, with unread work held behind it. */
  held_delivery?: { token: string; since: string | null; unread: number; room_id: string; agent_id: string };
};

/** Marks each idle live generation whose last delivery is unacknowledged while newer work waits. */
export function withHeldDeliveries<T extends Pick<ServerWorkerStatus, "worker_id" | "desired" | "hold_reason" | "generation" | "queued_inputs">>(
  workers: readonly T[], held: readonly HeldDelivery[]
): Array<T & Pick<ServerWorkerStatus, "held_delivery">> {
  return workers.map(worker => {
    const generation = worker.generation;
    // A busy worker may still be reading that delivery; only an idle one has passed it by.
    if (worker.desired !== "running" || worker.hold_reason || !generation || generation.state !== "idle" ||
        generation.turn || worker.queued_inputs) return worker;
    const match = held.find(entry => entry.worker_id === worker.worker_id && entry.generation === generation.generation);
    return match ? { ...worker, held_delivery: { token: match.token, since: match.since, unread: match.unread,
      room_id: match.room_id, agent_id: match.agent_id } } : worker;
  });
}

export function withDownRoomRecovery(workers: readonly ServerWorkerStatus[], downRoom: (cwd: string) => { id: string; at: string | null } | null): ServerWorkerStatus[] {
  return workers.map(worker => {
    // A keeper belongs to no room, so no room going down explains its hold.
    if (worker.keeper || worker.desired !== "running" || !worker.hold_reason || worker.folder_missing) return worker;
    let room: ReturnType<typeof downRoom> = null;
    try { room = downRoom(worker.cwd); } catch { /* no room data available */ }
    return room ? { ...worker, down_room_id: room.id,
      ...(isDownRoomRecovery(worker.hold_reason, worker.desired, worker.folder_missing) && !worker.restart_pending &&
           heldSinceRoomDown(worker.bootstrap_hold_at, room.at) ? { can_bring_room_up: true as const } : {})
    } : worker;
  });
}

/** Whether an open room matches a folder: null when that can't be told. */
export type RoomPresence = (cwd: string) => boolean | null;

/**
 * Adds room_missing, which needs the room database, to workers read from the
 * server database alone. A folder that is gone keeps precedence.
 */
export function withRoomStaleness<T extends Pick<ServerWorkerStatus, "hold_reason" | "folder_missing" | "hold_boot_count" |
  "stale" | "stale_reason" | "cwd"> & { keeper?: string }>(workers: readonly T[], roomOpen: RoomPresence): T[] {
  return workers.map((worker) => {
    // A keeper belongs to no room, so a missing room says nothing about it.
    if (!worker.hold_reason || worker.folder_missing || worker.keeper) return worker;
    let open: boolean | null = null;
    try { open = roomOpen(worker.cwd); } catch { open = null; }
    const reason = staleReason(worker, open);
    return { ...worker, stale: reason !== null, stale_reason: reason };
  });
}

/**
 * Read-only room presence straight from the room database, for readers that
 * have no room service: the deepest room on the folder's path, as join uses,
 * open unless it is closed. Null for every folder when there is no database.
 */
export function readRoomPresence(dataDir: string): { roomOpen: RoomPresence; downRoom(cwd: string): { id: string; at: string | null } | null;
  /** Whether the folder's room is archived: closed by the operator and not yet restored. */
  roomArchived(cwd: string): boolean;
  heldDeliveries(): HeldDelivery[]; close(): void } {
  const dbPath = resolveDatabasePath({ dataDir });
  let db: SqliteDatabase | null = null;
  try {
    if (fs.existsSync(dbPath)) db = openSqlite(dbPath, { readonly: true, timeout: 1_000 });
  } catch {
    db = null;
  }
  const roomCache = new Map<string, { canonical_path: string; state: string; room_id: string; archived_at: string | null } | null>();
  const deepestRoom = (cwd: string) => {
    if (!db) return null;
    if (roomCache.has(cwd)) return roomCache.get(cwd) ?? undefined;
    let candidates = [path.resolve(cwd)];
    try {
      candidates = [...new Set([
        path.resolve(cwd),
        ...roomCandidatePaths(resolveContextPath(cwd, { gitRoots: resolveGitRootsFromFilesystem }))
      ])];
    } catch { /* a missing folder still matches a room at its own path */ }
    const rows = db.prepare<string[], { canonical_path: string; state: string; room_id: string; archived_at: string | null }>(
      `SELECT room_id, canonical_path, state, archived_at FROM path_rooms WHERE canonical_path IN (${candidates.map(() => "?").join(", ")})`).all(...candidates);
    const byPath = new Map(rows.map((row) => [row.canonical_path, row]));
    // Candidates come deepest first, as the room service searches them.
    const found = candidates.map((candidate) => byPath.get(candidate)).find(Boolean) ?? null;
    roomCache.set(cwd, found);
    return found ?? undefined;
  };
  return {
    roomOpen: cwd => {
      const room = deepestRoom(cwd);
      return db ? Boolean(room && room.state !== "closed") : null;
    },
    roomArchived: cwd => {
      const room = deepestRoom(cwd);
      return Boolean(room && room.state !== "closed" && room.archived_at);
    },
    downRoom: cwd => {
      const room = deepestRoom(cwd);
      if (!db || !room || room.state === "closed" ||
          db.prepare("SELECT 1 FROM room_moves WHERE source_room_id = ? AND completed_at IS NULL").get(room.room_id)) return null;
      const progress = new RoomDownStore(db).progress(room.room_id);
      return progress?.phase === "down" ? { id: room.room_id, at: progress.started_at } : null;
    },
    heldDeliveries: () => db ? readHeldDeliveries(db) : [],
    close: () => { if (db?.open) db.close(); } };
}

export interface WorkerTotals {
  total: number;
  /** Should be running and can: not held, paused, stopped or missing its folder. */
  running: number;
  held: number;
  stale: number;
  folder_missing: number;
  paused: number;
  stopped: number;
}

/** Running never counts a held, paused, stopped or folder-missing worker. */
export function isRunningWorker(worker: Pick<ServerWorkerStatus, "desired" | "hold_reason" | "folder_missing">): boolean {
  return worker.desired === "running" && !worker.hold_reason && !worker.folder_missing;
}

export function workerTotals(workers: ReadonlyArray<Pick<ServerWorkerStatus, "desired" | "hold_reason" | "folder_missing" | "stale">>): WorkerTotals {
  return {
    total: workers.length,
    running: workers.filter(isRunningWorker).length,
    held: workers.filter((worker) => worker.hold_reason).length,
    stale: workers.filter((worker) => worker.stale).length,
    folder_missing: workers.filter((worker) => worker.folder_missing).length,
    paused: workers.filter((worker) => worker.desired === "paused").length,
    stopped: workers.filter((worker) => worker.desired === "stopped").length
  };
}
export type ServerDaemonStatus = "running" | "stopped" | "unknown";

export interface ServerBuild { id: string; label: string; version: string; commit: string | null }

/**
 * The build the running server says it loaded, or null when no server is
 * running or it is one that does not say. The record counts only for the
 * process that holds the server's lock, so a file left by an earlier server
 * is never mistaken for this one's.
 */
export function readServerBuild(stateDir: string): { pid: number; build: ServerBuild } | null {
  const owner = readServerOwnerLock(path.join(stateDir, "owner.lock"));
  if (owner === "missing" || owner === "unknown") return null;
  try {
    const record = JSON.parse(fs.readFileSync(path.join(stateDir, "build.json"), "utf8")) as {
      pid?: unknown; process_started_at?: unknown; build?: Partial<ServerBuild> | null } | null;
    const build = record?.build;
    if (record?.pid !== owner.pid || typeof record.process_started_at !== "string" ||
        record.process_started_at.trim() !== owner.process_started_at.trim() ||
        !build || typeof build.id !== "string" || typeof build.label !== "string" || typeof build.version !== "string") return null;
    return { pid: owner.pid, build: { id: build.id, label: build.label, version: build.version,
      commit: typeof build.commit === "string" ? build.commit : null } };
  } catch {
    return null;
  }
}
export type ServerSnapshot =
  | { kind: "none" }
  | { kind: "needs_migration" }
  | { kind: "unavailable"; reason: "state" | "database" }
  | {
      kind: "ready";
      daemon: ServerDaemonStatus;
      workers: ServerWorkerStatus[];
      capabilities?: readonly string[];
      /** Active and recently finished settings batches, so progress survives closing and reloading Settings. */
      settings_batches?: SettingsBatchStatus[];
    };

/** Why a snapshot holds no roster, or null when its roster is complete. */
export function snapshotProblem(snapshot: ServerSnapshot): string | null {
  if (snapshot.kind === "needs_migration") return "Server state must move first: stop the server, then run tt server migrate.";
  if (snapshot.kind === "unavailable") {
    return `Server ${snapshot.reason === "state" ? "state" : "database"} is unreadable; see tt server status.`;
  }
  return null;
}

export function readServerDaemonStatus(lockPath: string, liveness?: ProcessLivenessReader): ServerDaemonStatus {
  const owner = readServerOwnerLock(lockPath);
  if (owner === "missing") return "stopped";
  if (owner === "unknown") return "unknown";
  try {
    const result = (liveness ?? systemProcessLiveness())(owner.pid, owner.process_started_at);
    return result === "alive" ? "running" : result === "gone" ? "stopped" : "unknown";
  } catch {
    return "unknown";
  }
}

export function readServerSnapshot(dataDir: string, options: {
  env?: NodeJS.ProcessEnv;
  liveness?: ProcessLivenessReader;
} = {}): ServerSnapshot {
  let state: ReturnType<typeof inspectServerState>;
  try {
    state = inspectServerState(dataDir, options.env);
  } catch {
    return { kind: "unavailable", reason: "state" };
  }
  if (state.kind === "none") return { kind: "none" };
  if (state.kind !== "ready") return { kind: "needs_migration" };

  const paths = serverPaths(state.root.dir);
  let workers: ServerWorkerStatus[];
  let foreignWorkers: ForeignHostedWorkerRecord[] | null = null;
  let history: WorkerHistory | null = null;
  let settingsBatches: SettingsBatchStatus[] = [];
  try {
    const db = openSqlite(paths.database, { readonly: true, timeout: 25 });
    try {
      let roomDb: SqliteDatabase | undefined;
      try {
        const file = resolveDatabasePath({ dataDir });
        if (fs.existsSync(file)) roomDb = openSqlite(file, { readonly: true, timeout: 25 });
      } catch { /* Unavailable receipts leave raw counts visible. */ }
      try {
        workers = readServerWorkers(db, Date.now(), roomDb);
        foreignWorkers = readForeignHostedWorkerRecordsFromDb(db);
        try { history = readWorkerHistory(db); } catch { /* Without it, a lost member simply stays lost. */ }
        try { settingsBatches = recentSettingsBatches(batchReader(db), Date.now()); } catch { /* Progress is optional. */ }
      }
      finally { roomDb?.close(); }
    } finally {
      db.close();
    }
  } catch {
    return { kind: "unavailable", reason: "database" };
  }
  if (workers.some(worker => worker.desired === "running" && worker.hold_reason && !worker.folder_missing)) {
    const rooms = readRoomPresence(dataDir);
    try { workers = withDownRoomRecovery(workers, rooms.downRoom); } finally { rooms.close(); }
  }
  const rawLiveness = options.liveness ?? systemProcessLiveness();
  const livenessCache = new Map<string, ReturnType<ProcessLivenessReader>>();
  const liveness: ProcessLivenessReader = (pid, startedAt) => {
    const key = `${pid}\0${startedAt}`;
    const cached = livenessCache.get(key);
    if (cached !== undefined) return cached;
    const value = rawLiveness(pid, startedAt);
    livenessCache.set(key, value);
    return value;
  };
  const daemon = readServerDaemonStatus(paths.lock, liveness);
  const capabilities = daemon === "running" ? readLiveServerCapabilities(paths.lock, liveness) : [];
  return attachWorkerHistory(attachForeignHostedWorkers(
    { kind: "ready", daemon, workers, ...(capabilities.length ? { capabilities } : {}),
      ...(settingsBatches.length ? { settings_batches: settingsBatches } : {}) },
    foreignWorkers
  ), history);
}
