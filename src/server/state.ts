import type { AsleepSpan } from "./awake-clock.js";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { openSqlite, type SqliteDatabase } from "../sqlite.js";
import { ProtocolError } from "../errors.js";
import { withImmediateTransaction } from "../db.js";
import { hasSharedGeneration, sharingGenerations } from "./membership-gc.js";
import { censusServerHistory, emptyServerHistoryCounts, HISTORY_PRUNE_BATCH, pruneServerHistoryBatch, RECENT_APPROVALS_SHOWN, addHistoryCount, type ServerHistoryPruneResult, type ServerHistoryTable, emptyServerHistoryResult } from "./history.js";
import type { Harness, InputMode, InputOutcome, InterruptOutcome, TurnErrorInfo, TurnErrorKind, TurnPhase, WorkerModelCatalog, WorkerSpec } from "./adapter.js";

export type SanitizedTurnError = TurnErrorInfo & { at: string };
export type TurnOutcome = "success" | "error" | "interrupted";

const TURN_ERROR_KINDS: ReadonlySet<string> = new Set<TurnErrorKind>([
  "provider_exhausted",
  "rate_limited",
  "auth_required",
  "rejected"
]);

const CANONICAL_ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Strictly revalidates a persisted or incoming turn error, retaining only the 5 allowlisted fields. */
export function parseTurnErrorInfo(raw: unknown): SanitizedTurnError | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    if (!raw) return null;
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const candidate = obj as Record<string, unknown>;
  if (typeof candidate.kind !== "string" || !TURN_ERROR_KINDS.has(candidate.kind)) return null;
  if (candidate.method !== "session/prompt") return null;
  if (candidate.phase !== "rejected") return null;
  let code: number | null;
  if (candidate.code === null || candidate.code === undefined) {
    code = null;
  } else if (typeof candidate.code === "number" && Number.isSafeInteger(candidate.code)) {
    code = candidate.code;
  } else {
    return null;
  }
  if (typeof candidate.at !== "string" || !CANONICAL_ISO_UTC.test(candidate.at)) return null;
  const parsedAt = Date.parse(candidate.at);
  if (!Number.isFinite(parsedAt) || new Date(parsedAt).toISOString() !== candidate.at) return null;
  return {
    kind: candidate.kind as TurnErrorKind,
    method: "session/prompt",
    phase: "rejected",
    code,
    at: candidate.at
  };
}

export function parseTurnOutcome(raw: unknown): TurnOutcome | null {
  return raw === "success" || raw === "error" || raw === "interrupted" ? raw : null;
}

export type KeeperRemoteLiveState = "on" | "off" | "refused" | "uncertain" | "unsupported";

export function harnessSupportsKeeperRemoteControl(harness: Harness): boolean {
  return harness === "claude";
}

export type KeeperRemoteRecord =
  | { state: "on"; remote_session_id: string; remote_url: string; version?: number }
  | { state: "off"; clear_session?: boolean; version?: number }
  | { state: "refused" | "uncertain" | "unsupported"; remote_error: string; version?: number }
  | { remote_session_id: string; remote_url: string }
  | { remote_error: string }
  | null;

export type ModelChangeMode = "next_turn" | "restart_same_session" | "restart_fresh";
export type ModelChangeStatus = "queued" | "applying" | "applied" | "failed";

export interface WorkerModelChangeState {
  requested_effort?: string | null;
  target_effort?: string;
  plan?: {
    generation: number; session: string; desired_version: number; catalog: string;
    spec_hash: string; rooms_hash: string; observed: string | null; effort: string | null;
    model_omitted: boolean;
  };
  request_id: string;
  revision: number;
  mode: ModelChangeMode;
  /** Requested model id, or null when resetting to the harness default. */
  requested_model: string | null;
  /** Concrete model id sent to the harness (or null when resetting via native default control). */
  target_model: string | null;
  /** Concrete resolved model id pinned from the live catalog at request time for confirmation. */
  expected_resolved_model?: string | null;
  /** Previous configured spec.model before this change, for honest rollback/audit. */
  previous_model: string | null;
  status: ModelChangeStatus;
  error: string | null;
  actor: string;
  requested_at: string;
  updated_at: string;
  applied_generation: number | null;
  /** Distinguishes startup/restart applying, live next-turn turn override, and live control set_model. */
  applying_phase?: "startup" | "turn" | "control" | null;
  /** Generation currently applying this change. */
  applying_generation?: number | null;
  /** Native turn id once bound for an in-flight next-turn override. */
  applying_turn_id?: string | null;
  /** Which harness observation confirmed an applied change. */
  applied_evidence?: "turn" | "thread_settings" | "startup" | "config_cleared" | null;
}

export function parseWorkerModelChange(raw: string | null | undefined): WorkerModelChangeState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkerModelChangeState>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.request_id !== "string" || typeof parsed.mode !== "string" || typeof parsed.status !== "string") {
      return null;
    }
    return parsed as WorkerModelChangeState;
  } catch {
    return null;
  }
}

export function parseWorkerModelCatalog(raw: string | null | undefined): WorkerModelCatalog | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkerModelCatalog>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.models)) return null;
    return {
      models: parsed.models,
      capabilities: parsed.capabilities,
      settings: parsed.settings,
      refresh_status: parsed.refresh_status,
      refresh_error: parsed.refresh_error,
      account_binding: parsed.account_binding,
      default_model: typeof parsed.default_model === "string" ? parsed.default_model : null,
      ...(parsed.default_pinned === true ? { default_pinned: true } : {}),
      ...(typeof parsed.default_variant === "string" ? { default_variant: parsed.default_variant } : {}),
      ...(Array.isArray(parsed.allowed_providers)
        ? { allowed_providers: parsed.allowed_providers.filter((v): v is string => typeof v === "string") }
        : {}),
      fetched_at: typeof parsed.fetched_at === "string" ? parsed.fetched_at : ""
    };
  } catch {
    return null;
  }
}

// The server's durable desired and observed state, in its own database
// beside the room database, so room migrations never depend on it.

export type DesiredState = "running" | "paused" | "stopped";

export type GenerationState =
  | "starting" | "retrying" | "idle" | "busy" | "awaiting_approval" | "awaiting_input"
  | "disconnected" | "unknown" | "auth_required" | "wrong_auth_mode" | "dead";

export type HoldReason =
  | "crash_loop" | "prior_generation_alive" | "prior_generation_unknown"
  | "resume_failed" | "overflow" | "start_failed" | "executable_ready" | "protocol_error" | "bootstrap_failed"
  /** The keeper alias this server worker previously held is now registered to another session. */
  | "keeper_superseded"
  /** Not on a subscription login: not signed in, or signed in with an API key or another provider. */
  | "auth_required" | "wrong_auth_mode"
  /** Structured provider usage/quota exhaustion reported on an ACP session/prompt rejection. */
  | "provider_exhausted"
  /** Transient startup retries exhausted: auth probe could not complete, or startup handshake timed out. */
  | "auth_check_failed" | "start_timeout"
  /** A permission prompt's denial couldn't be delivered, so the worker may still be waiting on it. */
  | "deny_undelivered"
  /** Recorded by an earlier version's human gate; a resume clears it like any other hold. */
  | "gate_ineligible"
  /** The worker's folder is gone. The record stays, and it starts again when the folder returns. */
  | "folder_missing";

export interface WorkerRow {
  worker_id: string;
  spec_json: string;
  desired: DesiredState;
  desired_version: number;
  created_by: string;
  created_at: string;
  hold_reason: HoldReason | null;
  next_start_at: string | null;
  /** Set by an operator's fresh restart: the next start begins a new conversation. */
  fresh_next: number;
  /** Set by an operator's restart: the running generation is stopped and started again. */
  restart_next: number;
  /** When the pending restart was accepted. Moved to the replacement generation when it is recorded. */
  restart_requested_at?: string | null;
  /** Server startups this worker has stayed held across; 0 whenever it is not held. */
  hold_boot_count: number;
  /** Monotonic revision incremented on each model change intent or settlement. */
  model_revision: number;
  /** Latest model switch intent and lifecycle state (JSON-encoded WorkerModelChangeState). */
  model_change_json: string | null;
  /** Latest live harness-discovered model catalog (JSON-encoded WorkerModelCatalog). */
  model_catalog_json: string | null;
}

export interface KeeperSessionRow {
  worker_id: string;
  alias: string;
  remote_session_id: string | null;
  remote_url: string | null;
  /** Why remote access is off for the running generation, when it was asked for. */
  remote_error: string | null;
  /** The generation this was recorded for; the entry itself outlives it. */
  generation: number;
  updated_at: string;
  /** The title the harness's session list shows for the entry. Null before any was recorded; empty when a request got no answer. */
  remote_title: string | null;
  /** A name the harness would not take, so it is not asked again for the same process. */
  remote_title_tried: string | null;
  /** Last confirmed live outcome for remote control on this generation. */
  remote_state: KeeperRemoteLiveState | null;
  /** Worker desired_version that remote_state answered, or null for pre-toggle startup rows. */
  remote_version: number | null;
}

/** A sibling generation the room already found eligible to stop, fenced by identity and desired version. */
export interface SharedHostCensus {
  worker_id: string;
  generation: number;
  pid: number | null;
  process_started_at: string | null;
  desired_version: number;
}

export interface GenerationRow {
  worker_id: string;
  generation: number;
  /** Null until the adapter reports the spawned child: a start intent. */
  pid: number | null;
  process_started_at: string | null;
  pgid: number | null;
  /** The host boot it started in; null when the host names none or an older server recorded it. */
  host_boot_id?: string | null;
  session_id: string | null;
  state: GenerationState;
  started_at: string;
  ended_at: string | null;
  exit_json: string | null;
  last_model_activity_at: string | null;
  last_progress_at: string | null;
  turn_started_at: string | null;
  turn_phase: TurnPhase | null;
  tool_started_at: string | null;
  tool_notice_ms: number | null;
  queue_notice_ms: number | null;
  delivery_token_hash: string | null;
  /** The accepted restart this generation replaced, if it was started for one. */
  restart_requested_at?: string | null;
  /** Harness-reported model on the thread/session (never inferred as executed turn telemetry). */
  thread_effort?: string | null;
  thread_model: string | null;
  thread_model_source: "observed" | "configured" | "unknown" | null;
  /** Harness-observed model of the last executed turn in this generation. */
  last_turn_model: string | null;
  last_turn_model_source: "observed" | "rerouted" | null;
  /** Outcome of the latest completed turn in this generation. */
  last_turn_outcome?: TurnOutcome | null;
  /** Strictly sanitized summary of the last correlated failed ACP prompt in this generation. */
  last_turn_error_json?: string | null;
}

/** A room departure retires this generation's conversation across later pause/stop requests. */
export const MEMBERSHIP_STOP_REASON_SQL = `(SELECT json_extract(a.detail, '$.reason') FROM audit a
  WHERE a.worker_id = g.worker_id AND a.action = 'membership_stop'
    AND json_extract(a.detail, '$.generation') = g.generation ORDER BY a.id DESC LIMIT 1)`;

export interface InputRow {
  input_id: string;
  worker_id: string;
  generation: number;
  mode: InputMode;
  source: string;
  state: InputState;
  native_turn_id: string | null;
  turn_outcome: "success" | "error" | "interrupted" | null;
  batch_token: string | null;
  received_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * An input's life. Dispatching is recorded before the write is attempted, so a
 * crash during it is uncertain, never rejected. States only move forward, and
 * completed, rejected and uncertain are final.
 */
// Written/dispatching inputs are no longer known undelivered, and uncertain is reported separately.
export const WAITING_INPUT_FILTER = "source != 'steer' AND ((source = 'tt_envelope' AND state = 'journalled') OR state = 'queued')";

// Only the untouched server journal can be discounted by a verified read.
export const WAITING_JOURNAL = `json_group_array(json_array(created_at,
  CASE WHEN source='tt_envelope' AND state='journalled' THEN COALESCE(batch_token,'') END))`;

export type InputState = "journalled" | "dispatching" | InputOutcome | "completed";

const INPUT_RANK: Record<string, number> = { journalled: 0, dispatching: 1, written: 2, queued: 3, accepted: 4, completed: 5 };

export function inputAdvances(current: InputState, next: InputState): boolean {
  if (current === "completed" || current === "rejected" || current === "uncertain") return false;
  // A turn that started is certain, so a late uncertain or rejected result cannot undo it.
  if (next === "uncertain" || next === "rejected") return INPUT_RANK[current] < INPUT_RANK.accepted;
  return INPUT_RANK[next] > INPUT_RANK[current];
}

export type SteerOutcome = "accepted" | "rejected" | "not_delivered" | "uncertain";
export type SteerMode = "steered" | "next_turn" | "after_interrupt";

export type ControlRequestKind = "interrupt" | "steer" | "ack_reminder";

export interface ControlRequestRow {
  request_id: string;
  worker_id: string;
  kind: ControlRequestKind;
  actor: string;
  keeper_alias: string | null;
  reason: string | null;
  or_restart: number;
  authorized_generation: number | null;
  authorized_desired_version: number | null;
  authorized_room_id: string | null;
  authorized_is_operator: number;
  authorized_process_json: string | null;
  state: "pending" | "running" | "completed" | "failed";
  outcome: InterruptOutcome | SteerOutcome | null;
  steer_text: string | null;
  held_delivery_token: string | null;
  interrupt_first: number;
  delivery_mode: SteerMode | null;
  input_id: string | null;
  restarted: number;
  generation: number | null;
  native_turn_id: string | null;
  room_event_seq: number | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface ApprovalRow {
  /** Unique per request: a native id reused in one generation is a new request. */
  approval_id: string;
  worker_id: string;
  generation: number;
  native_request_id: string;
  tool: string;
  summary: string;
  /** The whole native request, as a human reviews it, and its SHA-256 in hex; empty for rows recorded before it was kept. */
  detail: string;
  detail_sha256: string;
  status: "pending" | "allowed" | "denied" | "expired";
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  /** Whether the decided answer reached the worker; separate from the decision. */
  answer_status: "pending" | "delivered" | "failed" | null;
}

/** Recorded sleep, oldest first. Empty for a database no current server has opened yet. */
export function readAsleepSpans(db: SqliteDatabase): AsleepSpan[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'asleep_spans'").get()) return [];
  return db.prepare<[], { started_ms: number; ended_ms: number }>("SELECT started_ms, ended_ms FROM asleep_spans ORDER BY started_ms")
    .all().map(row => ({ from: row.started_ms, to: row.ended_ms }));
}

const MIGRATIONS: Array<{ id: number; up: string }> = [{
  id: 1,
  up: `CREATE TABLE workers (
    worker_id TEXT PRIMARY KEY,
    spec_json TEXT NOT NULL,
    desired TEXT NOT NULL,
    desired_version INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    hold_reason TEXT,
    next_start_at TEXT,
    fresh_next INTEGER NOT NULL DEFAULT 0,
    restart_next INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE generations (
    worker_id TEXT NOT NULL REFERENCES workers(worker_id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    pid INTEGER,
    process_started_at TEXT,
    pgid INTEGER,
    session_id TEXT,
    state TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    exit_json TEXT,
    last_model_activity_at TEXT,
    PRIMARY KEY (worker_id, generation)
  );
  CREATE TABLE crashes (worker_id TEXT NOT NULL, at TEXT NOT NULL);
  CREATE TABLE inputs (
    input_id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    mode TEXT NOT NULL,
    source TEXT NOT NULL,
    state TEXT NOT NULL,
    native_turn_id TEXT,
    turn_outcome TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE approvals (
    approval_id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    native_request_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    decided_by TEXT,
    decided_at TEXT,
    answer_status TEXT
  );
  CREATE UNIQUE INDEX approvals_one_pending ON approvals (worker_id, generation, native_request_id)
    WHERE status = 'pending';
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    worker_id TEXT,
    detail TEXT
  );`
}, {
  id: 2,
  // The server bridge: each generation's delivery token, hashed, and the
  // tt batch an intake came from, so a re-sent batch is journalled once.
  up: `ALTER TABLE generations ADD COLUMN delivery_token_hash TEXT;
  ALTER TABLE inputs ADD COLUMN batch_token TEXT;
  CREATE UNIQUE INDEX inputs_batch ON inputs (batch_token) WHERE batch_token IS NOT NULL;`
}, {
  id: 3,
  // An attempted bootstrap is not proof of receipt. It is never replayed on
  // a resumed session; uncertain outcomes require an explicit fresh restart.
  up: `CREATE TABLE bootstrap_sessions (
    worker_id TEXT NOT NULL REFERENCES workers(worker_id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    input_id TEXT NOT NULL REFERENCES inputs(input_id),
    attempted_at TEXT NOT NULL,
    PRIMARY KEY (worker_id, session_id)
  );`
}, {
  id: 4,
  // The whole request behind each approval, so a human never decides on a summary.
  up: `ALTER TABLE approvals ADD COLUMN detail TEXT NOT NULL DEFAULT '';
  ALTER TABLE approvals ADD COLUMN detail_sha256 TEXT NOT NULL DEFAULT '';`
}, {
  id: 5,
  up: `UPDATE audit SET actor = 'server' WHERE actor = 'supervisor';
  UPDATE approvals SET decided_by = 'server' WHERE decided_by = 'supervisor';`
}, {
  id: 6,
  // How many server startups a worker has stayed held across. The trigger
  // resets it wherever a hold clears, including writers that predate it.
  up: `ALTER TABLE workers ADD COLUMN hold_boot_count INTEGER NOT NULL DEFAULT 0;
  CREATE TRIGGER workers_hold_cleared AFTER UPDATE OF hold_reason ON workers
    WHEN NEW.hold_reason IS NULL AND NEW.hold_boot_count != 0
    BEGIN UPDATE workers SET hold_boot_count = 0 WHERE worker_id = NEW.worker_id; END;`
}, {
  // Migration 6 belongs to the stale-worker counters.
  id: 7,
  up: `ALTER TABLE generations ADD COLUMN turn_started_at TEXT;
  ALTER TABLE generations ADD COLUMN turn_phase TEXT;`
}, {
  id: 8,
  up: `CREATE TABLE control_requests (
    request_id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL REFERENCES workers(worker_id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    keeper_alias TEXT,
    reason TEXT,
    or_restart INTEGER NOT NULL DEFAULT 0,
    authorized_generation INTEGER,
    authorized_desired_version INTEGER,
    authorized_room_id TEXT,
    authorized_is_operator INTEGER NOT NULL DEFAULT 0,
    authorized_process_json TEXT,
    state TEXT NOT NULL,
    outcome TEXT,
    restarted INTEGER NOT NULL DEFAULT 0,
    generation INTEGER,
    native_turn_id TEXT,
    room_event_seq INTEGER,
    error TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX control_requests_pending ON control_requests (state, created_at);`
}, {
  id: 9,
  up: `ALTER TABLE generations ADD COLUMN tool_started_at TEXT;
  ALTER TABLE generations ADD COLUMN tool_notice_ms INTEGER;
  ALTER TABLE generations ADD COLUMN queue_notice_ms INTEGER;`
}, {
  id: 10,
  up: `ALTER TABLE control_requests ADD COLUMN steer_text TEXT;
  ALTER TABLE control_requests ADD COLUMN interrupt_first INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE control_requests ADD COLUMN delivery_mode TEXT;
  ALTER TABLE control_requests ADD COLUMN input_id TEXT;
  CREATE UNIQUE INDEX control_requests_input ON control_requests(input_id) WHERE input_id IS NOT NULL;`
}, {
  id: 11,
  up: `ALTER TABLE generations ADD COLUMN last_progress_at TEXT;`
}, {
  // A server-run keeper's remote entry, kept across restarts so the same entry is reattached.
  id: 12,
  up: `CREATE TABLE keeper_sessions (
    worker_id TEXT PRIMARY KEY REFERENCES workers(worker_id) ON DELETE CASCADE,
    alias TEXT NOT NULL UNIQUE,
    remote_session_id TEXT,
    remote_url TEXT,
    remote_error TEXT,
    generation INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );`
}, {
  // The name the harness's own session list shows for a keeper's remote entry, so a rename can be carried there.
  id: 13,
  up: `ALTER TABLE keeper_sessions ADD COLUMN remote_title TEXT;
    ALTER TABLE keeper_sessions ADD COLUMN remote_title_tried TEXT;`
}, {
  // Fences a held-delivery ack steer to its exact unacknowledged delivery token until dispatch.
  id: 14,
  up: `ALTER TABLE control_requests ADD COLUMN held_delivery_token TEXT;`
}, {
  // Per-worker model observation, discovered catalog, and fenced model-change lifecycle.
  id: 15,
  up: `ALTER TABLE workers ADD COLUMN model_revision INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workers ADD COLUMN model_change_json TEXT;
  ALTER TABLE workers ADD COLUMN model_catalog_json TEXT;
  ALTER TABLE generations ADD COLUMN thread_model TEXT;
  ALTER TABLE generations ADD COLUMN thread_model_source TEXT;
  ALTER TABLE generations ADD COLUMN last_turn_model TEXT;
  ALTER TABLE generations ADD COLUMN last_turn_model_source TEXT;`
}, {
  id: 16,
  up: `CREATE TABLE worker_read_proofs (
    worker_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    nonce_hash TEXT NOT NULL,
    PRIMARY KEY (worker_id, generation, nonce_hash),
    FOREIGN KEY (worker_id, generation) REFERENCES generations(worker_id, generation) ON DELETE CASCADE
  );`
}, {
  id: 17,
  up: `ALTER TABLE generations ADD COLUMN thread_effort TEXT;`
}, {
  // When an operator's restart was accepted, and the generation that replaced it, so a restart is shown only on evidence.
  id: 18,
  up: `ALTER TABLE workers ADD COLUMN restart_requested_at TEXT;
  ALTER TABLE generations ADD COLUMN restart_requested_at TEXT;`
}, {
  id: 19,
  up: `CREATE TABLE settings_batches (
    operation_id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    total_targets INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE settings_batch_items (
    operation_id TEXT NOT NULL REFERENCES settings_batches(operation_id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('model', 'role')),
    worker_id TEXT,
    room_id TEXT,
    confirmation TEXT,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL,
    timing TEXT,
    error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (operation_id, item_key)
  );
  CREATE INDEX settings_batches_updated ON settings_batches(updated_at);
  CREATE INDEX settings_batch_items_tracking ON settings_batch_items(worker_id, confirmation) WHERE kind = 'model';
  CREATE TRIGGER settings_batch_item_outcome AFTER UPDATE OF model_change_json ON workers
  WHEN OLD.model_change_json IS NOT NULL
  BEGIN
    UPDATE settings_batch_items SET
      status = CASE
        WHEN json_extract(NEW.model_change_json, '$.request_id') IS confirmation
          THEN CASE json_extract(NEW.model_change_json, '$.status')
            WHEN 'applied' THEN 'applied' WHEN 'failed' THEN 'failed' WHEN 'applying' THEN 'applying' ELSE status END
        ELSE CASE json_extract(OLD.model_change_json, '$.status')
          WHEN 'applied' THEN 'applied' WHEN 'failed' THEN 'failed' ELSE 'superseded' END
      END,
      error = CASE
        WHEN json_extract(NEW.model_change_json, '$.request_id') IS confirmation
          THEN json_extract(NEW.model_change_json, '$.error')
        WHEN json_extract(OLD.model_change_json, '$.status') IN ('applied', 'failed')
          THEN json_extract(OLD.model_change_json, '$.error')
        ELSE 'Another change replaced this one.'
      END,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE kind = 'model' AND worker_id = NEW.worker_id AND status IN ('queued', 'waiting_busy', 'applying')
      AND confirmation = json_extract(OLD.model_change_json, '$.request_id');
  END;`
}, {
  // Strictly sanitized ACP session/prompt rejection summary and latest turn outcome per generation.
  id: 20,
  up: `ALTER TABLE generations ADD COLUMN last_turn_outcome TEXT;
  ALTER TABLE generations ADD COLUMN last_turn_error_json TEXT;`
}, {
  // Separates confirmed live remote-control state and reconciled desired_version from desired spec.
  id: 21,
  up: `ALTER TABLE keeper_sessions ADD COLUMN remote_state TEXT;
  ALTER TABLE keeper_sessions ADD COLUMN remote_version INTEGER;`
}, {
  // The host boot each generation started in: nothing it ran survives a later boot.
  id: 22,
  up: "ALTER TABLE generations ADD COLUMN host_boot_id TEXT;"
}, {
  // Status reads look up each held or retrying worker's latest hold or retry.
  id: 23,
  up: "CREATE INDEX audit_worker_action ON audit (worker_id, action, id);"
}, {
  // When the worker acknowledged a room message whose turn then ended unseen:
  // it arrived, though what came of it is still unknown.
  id: 24,
  up: `ALTER TABLE inputs ADD COLUMN received_at TEXT;
  CREATE INDEX inputs_uncertain ON inputs (worker_id) WHERE state = 'uncertain';`
}, {
  // When the computer slept, in epoch milliseconds, so silence is not counted for that time.
  id: 25,
  up: "CREATE TABLE asleep_spans (started_ms INTEGER PRIMARY KEY, ended_ms INTEGER NOT NULL);"
}];

export function serverDatabasePath(dataDir: string): string {
  return path.join(dataDir, "server.sqlite");
}

export class ServerStore {
  readonly db: SqliteDatabase;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    try { fs.closeSync(fs.openSync(dbPath, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    this.db = openSqlite(dbPath, { timeout: 5000 });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    const applied = new Set(this.db.prepare<[], { id: number }>("SELECT id FROM schema_migrations").all().map((row) => row.id));
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.id)) continue;
      this.transaction(() => {
        this.db.exec(migration.up);
        this.db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(migration.id, new Date().toISOString());
      });
    }
  }

  saveAsleepSpans(spans: readonly AsleepSpan[]): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM asleep_spans").run();
      const add = this.db.prepare("INSERT INTO asleep_spans (started_ms, ended_ms) VALUES (?, ?)");
      for (const span of spans) add.run(span.from, span.to);
    });
  }

  close(): void {
    if (this.db.open) this.db.close();
  }

  transaction<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : withImmediateTransaction(this.db, fn);
  }

  audit(at: string, actor: string, action: string, workerId: string | null, detail?: unknown): void {
    this.db.prepare("INSERT INTO audit (at, actor, action, worker_id, detail) VALUES (?, ?, ?, ?, ?)")
      .run(at, actor, action, workerId, detail === undefined ? null : JSON.stringify(detail));
  }

  addWorker(spec: WorkerSpec, actor: string, at: string): WorkerRow {
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO workers (worker_id, spec_json, desired, desired_version, created_by, created_at)
        VALUES (?, ?, 'running', 1, ?, ?)`).run(spec.worker_id, JSON.stringify(spec), actor, at);
      this.audit(at, actor, "add", spec.worker_id, { harness: spec.harness });
      return this.worker(spec.worker_id)!;
    });
  }

  /** Reuse the source row only after shutdown, preserving its generation history. */
  relocateStoppedWorker(spec: WorkerSpec, source: Pick<WorkerRow, "created_at" | "spec_json">,
    actor: string, at: string): boolean {
    return this.transaction(() => {
      const changed = this.db.prepare(`UPDATE workers SET spec_json = ?
        WHERE worker_id = ? AND created_at = ? AND spec_json = ? AND desired = 'stopped' AND restart_next = 0
          AND NOT EXISTS (SELECT 1 FROM generations g WHERE g.worker_id = workers.worker_id AND g.ended_at IS NULL)`)
        .run(JSON.stringify(spec), spec.worker_id, source.created_at, source.spec_json);
      if (changed.changes !== 1) return false;
      this.requestRestart(spec.worker_id, true, actor, at);
      this.audit(at, actor, "room_move", spec.worker_id);
      return true;
    });
  }

  worker(workerId: string): WorkerRow | null {
    return this.db.prepare<[string], WorkerRow>("SELECT * FROM workers WHERE worker_id = ?").get(workerId) ?? null;
  }

  /**
   * Removes a worker and every worker-owned record in server.sqlite. Deleting
   * the worker row first cascades generations and bootstrap_sessions so inputs
   * can be removed cleanly without violating bootstrap_sessions.input_id FK.
   */
  removeWorker(workerId: string): boolean {
    return this.transaction(() => {
      const removed = this.db.prepare("DELETE FROM workers WHERE worker_id = ?").run(workerId).changes === 1;
      this.db.prepare("DELETE FROM crashes WHERE worker_id = ?").run(workerId);
      this.db.prepare("DELETE FROM inputs WHERE worker_id = ?").run(workerId);
      this.db.prepare("DELETE FROM approvals WHERE worker_id = ?").run(workerId);
      this.db.prepare("DELETE FROM control_requests WHERE worker_id = ?").run(workerId);
      this.db.prepare("DELETE FROM audit WHERE worker_id = ?").run(workerId);
      this.db.prepare("DELETE FROM keeper_sessions WHERE worker_id = ?").run(workerId);
      this.db.prepare("DELETE FROM settings_batch_items WHERE worker_id = ?").run(workerId);
      return removed;
    });
  }

  /** Every process the server has started for this worker, each with the session it ran. */
  generationProcesses(workerId: string): Array<{ session_id: string; pid: number; process_started_at: string }> {
    return this.db.prepare<[string], { session_id: string; pid: number; process_started_at: string }>(
      `SELECT session_id, pid, process_started_at FROM generations
       WHERE worker_id = ? AND pid IS NOT NULL AND session_id IS NOT NULL AND process_started_at IS NOT NULL`).all(workerId);
  }

  keeperSession(workerId: string): KeeperSessionRow | null {
    return this.db.prepare<[string], KeeperSessionRow>("SELECT * FROM keeper_sessions WHERE worker_id = ?").get(workerId) ?? null;
  }

  keeperSessions(): KeeperSessionRow[] {
    return this.db.prepare<[], KeeperSessionRow>("SELECT * FROM keeper_sessions ORDER BY alias").all();
  }

  /** Records what became of a remote-control request; failures and uncertainty never erase a prior entry or prove disable. */
  recordKeeperRemote(workerId: string, alias: string, generation: number, at: string,
    remote: KeeperRemoteRecord): void {
    // Each new process may be asked once more for a name the last one would not take.
    this.db.prepare(`INSERT INTO keeper_sessions (worker_id, alias, generation, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET alias = excluded.alias, generation = excluded.generation, updated_at = excluded.updated_at,
        remote_title_tried = NULL`)
      .run(workerId, alias, generation, at);
    if (remote === null) {
      this.db.prepare(`UPDATE keeper_sessions
        SET remote_session_id = NULL, remote_url = NULL, remote_error = NULL, remote_state = 'off', remote_version = NULL
        WHERE worker_id = ?`).run(workerId);
    } else if ("state" in remote) {
      const version = remote.version ?? null;
      if (remote.state === "on") {
        this.db.prepare(`UPDATE keeper_sessions
          SET remote_session_id = ?, remote_url = ?, remote_error = NULL, remote_state = 'on', remote_version = ?
          WHERE worker_id = ?`).run(remote.remote_session_id, remote.remote_url, version, workerId);
      } else if (remote.state === "off") {
        if (remote.clear_session) {
          this.db.prepare(`UPDATE keeper_sessions
            SET remote_session_id = NULL, remote_url = NULL, remote_error = NULL, remote_state = 'off', remote_version = ?
            WHERE worker_id = ?`).run(version, workerId);
        } else {
          this.db.prepare(`UPDATE keeper_sessions
            SET remote_url = NULL, remote_error = NULL, remote_state = 'off', remote_version = ?
            WHERE worker_id = ?`).run(version, workerId);
        }
      } else {
        this.db.prepare(`UPDATE keeper_sessions
          SET remote_error = ?, remote_state = ?, remote_version = ?
          WHERE worker_id = ?`).run(remote.remote_error, remote.state, version, workerId);
      }
    } else if ("remote_error" in remote) {
      const inferred: KeeperRemoteLiveState = remote.remote_error === "unsupported" ? "unsupported"
        : remote.remote_error === "uncertain" ? "uncertain" : "refused";
      this.db.prepare("UPDATE keeper_sessions SET remote_error = ?, remote_state = ?, remote_version = NULL WHERE worker_id = ?")
        .run(remote.remote_error, inferred, workerId);
    } else {
      this.db.prepare(`UPDATE keeper_sessions
        SET remote_session_id = ?, remote_url = ?, remote_error = NULL, remote_state = 'on', remote_version = NULL
        WHERE worker_id = ?`).run(remote.remote_session_id, remote.remote_url, workerId);
    }
  }

  /**
   * Requests a live remote-control change for an exact running server-run keeper.
   * Updates only desired state (`spec.keeper.remote_control`) and bumps `desired_version`;
   * live confirmation happens in the daemon and is recorded separately in `keeper_sessions`.
   */
  setKeeperRemoteControl(input: {
    worker_id: string;
    alias: string;
    generation: number;
    session_id: string;
    expected_version: number;
    enabled: boolean;
    actor: string;
    at: string;
  }): WorkerRow {
    const worker = this.worker(input.worker_id);
    if (!worker) throw new ProtocolError("unknown_target", "No server-run keeper matches that target.");
    let spec: WorkerSpec;
    try { spec = JSON.parse(worker.spec_json) as WorkerSpec; }
    catch { throw new ProtocolError("unknown_target", "Keeper configuration could not be read."); }
    if (!spec.keeper) throw new ProtocolError("unknown_target", "Remote control toggle is only available for server-run keepers.");
    if (spec.keeper.alias !== input.alias) {
      throw new ProtocolError("keeper_changed", "This keeper was renamed or replaced. Refresh and try again.");
    }
    if (!harnessSupportsKeeperRemoteControl(spec.harness)) {
      throw new ProtocolError("unsupported", `Remote control is not supported for ${spec.harness} keepers.`);
    }
    if (worker.desired !== "running" || worker.hold_reason || worker.restart_next) {
      throw new ProtocolError("target_active", `Keeper ${input.alias} is not running right now. Refresh and try again.`);
    }
    if (worker.desired_version !== input.expected_version) {
      throw new ProtocolError("target_active", `Keeper ${input.alias} changed. Refresh and try again.`);
    }
    const gen = this.latestGeneration(input.worker_id);
    if (!gen || gen.ended_at !== null || gen.generation !== input.generation ||
        !gen.session_id || gen.session_id !== input.session_id) {
      throw new ProtocolError("target_active", `Keeper ${input.alias} restarted or changed sessions. Refresh and try again.`);
    }
    if (gen.state === "starting") {
      throw new ProtocolError("target_active", `Keeper ${input.alias} is still starting. Wait for it to finish starting.`);
    }
    const session = this.keeperSession(input.worker_id);
    if (!session || session.generation !== gen.generation) {
      throw new ProtocolError("target_active", `Keeper ${input.alias} is still initializing remote control. Wait a moment and try again.`);
    }
    if (session.remote_version !== null && session.remote_version !== worker.desired_version) {
      throw new ProtocolError("target_active", `A remote control change is already in progress for ${input.alias}.`);
    }
    const liveState: KeeperRemoteLiveState | null = session.remote_state
      ?? (session.remote_error === "unsupported" ? "unsupported"
        : session.remote_error === "uncertain" ? "uncertain"
          : session.remote_error ? "refused"
            : session.remote_url ? "on"
              : !spec.keeper.remote_control ? "off" : null);
    if (input.enabled && liveState === "unsupported") {
      throw new ProtocolError("unsupported", `Remote control is not supported for ${input.alias}.`);
    }
    if (input.enabled && liveState === "uncertain") {
      throw new ProtocolError("target_active",
        `Remote control state for ${input.alias} is uncertain after an unanswered request. Restart the keeper before turning remote control on again.`);
    }
    if (spec.keeper.remote_control === input.enabled &&
        ((input.enabled && liveState === "on") || (!input.enabled && liveState === "off"))) {
      throw new ProtocolError("target_active", `Remote control is already ${input.enabled ? "on" : "off"} for ${input.alias}.`);
    }
    const nextSpec: WorkerSpec = { ...spec, keeper: { ...spec.keeper, remote_control: input.enabled } };
    const nextVersion = worker.desired_version + 1;
    const changed = this.db.prepare(`UPDATE workers
      SET spec_json = ?, desired_version = ?
      WHERE worker_id = ? AND desired = 'running' AND desired_version = ? AND hold_reason IS NULL AND restart_next = 0`)
      .run(JSON.stringify(nextSpec), nextVersion, input.worker_id, input.expected_version);
    if (changed.changes !== 1) {
      throw new ProtocolError("target_active", `Keeper ${input.alias} changed while updating remote control. Refresh and try again.`);
    }
    this.audit(input.at, input.actor, input.enabled ? "keeper_remote_requested_on" : "keeper_remote_requested_off",
      input.worker_id, { generation: gen.generation, desired_version: nextVersion });
    return this.worker(input.worker_id)!;
  }

  /**
   * Gives a keeper's record its new name. The worker, its session and its remote entry are the same ones.
   * The entry keeps the title it had until the harness takes the new one.
   */
  renameKeeper(workerId: string, from: string, to: string, actor: string, at: string): void {
    const worker = this.worker(workerId);
    if (!worker) throw new Error(`No worker ${workerId}.`);
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    if (!spec.keeper) throw new Error(`${workerId} is not a keeper.`);
    spec.keeper = { ...spec.keeper, alias: to };
    this.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = ?").run(JSON.stringify(spec), workerId);
    this.db.prepare(`UPDATE keeper_sessions SET alias = ?, remote_title = COALESCE(remote_title, ?), updated_at = ?
      WHERE worker_id = ?`).run(to, `keeper ${from}`, at, workerId);
    this.audit(at, actor, "keeper_renamed", workerId, { from, to });
  }

  /**
   * Records what the harness answered when asked to give one remote entry a title. The answer belongs to
   * that entry alone, whatever the keeper is called by now: `taken` is the title its session list shows,
   * `refused` a title this process will not take, and `unknown` (no answer) leaves the shown title unknown.
   * Nothing is recorded when the keeper has a different entry by now.
   */
  recordKeeperRemoteTitle(workerId: string, remoteUrl: string, title: string, outcome: "taken" | "refused" | "unknown"): void {
    if (outcome === "unknown") {
      this.db.prepare("UPDATE keeper_sessions SET remote_title = '' WHERE worker_id = ? AND remote_url = ?").run(workerId, remoteUrl);
      return;
    }
    this.db.prepare(outcome === "taken"
      ? "UPDATE keeper_sessions SET remote_title = ?, remote_title_tried = NULL WHERE worker_id = ? AND remote_url = ?"
      : "UPDATE keeper_sessions SET remote_title_tried = ? WHERE worker_id = ? AND remote_url = ?").run(title, workerId, remoteUrl);
  }

  /** Sweeps pre-existing worker-owned rows whose worker no longer exists. */
  pruneOrphanedWorkerRecords(limit = 50): number {
    return this.transaction(() => {
      let deleted = 0;
      deleted += this.db.prepare(`DELETE FROM crashes WHERE rowid IN (
        SELECT rowid FROM crashes WHERE worker_id NOT IN (SELECT worker_id FROM workers) LIMIT ?)`).run(limit).changes;
      deleted += this.db.prepare(`DELETE FROM approvals WHERE approval_id IN (
        SELECT approval_id FROM approvals WHERE worker_id NOT IN (SELECT worker_id FROM workers) LIMIT ?)`).run(limit).changes;
      deleted += this.db.prepare(`DELETE FROM control_requests WHERE request_id IN (
        SELECT request_id FROM control_requests WHERE worker_id NOT IN (SELECT worker_id FROM workers) LIMIT ?)`).run(limit).changes;
      deleted += this.db.prepare(`DELETE FROM inputs WHERE input_id IN (
        SELECT input_id FROM inputs WHERE worker_id NOT IN (SELECT worker_id FROM workers)
          AND input_id NOT IN (SELECT input_id FROM bootstrap_sessions) LIMIT ?)`).run(limit).changes;
      deleted += this.db.prepare(`DELETE FROM audit WHERE id IN (
        SELECT id FROM audit WHERE worker_id IS NOT NULL AND worker_id NOT IN (SELECT worker_id FROM workers) LIMIT ?)`).run(limit).changes;
      deleted += this.db.prepare(`DELETE FROM settings_batch_items WHERE rowid IN (
        SELECT rowid FROM settings_batch_items WHERE worker_id IS NOT NULL
          AND worker_id NOT IN (SELECT worker_id FROM workers) LIMIT ?)`).run(limit).changes;
      return deleted;
    });
  }

  workers(): WorkerRow[] {
    return this.db.prepare<[], WorkerRow>("SELECT * FROM workers ORDER BY worker_id").all();
  }

  /**
   * Reserves the one enrolment prompt for a native session.
   * A second call is refused. `replaceCompleted` is the exception: a resumed
   * session that is not in the room, and whose last enrolment turn ended in an
   * earlier generation, gets a new prompt, whether that turn succeeded or was
   * cut short. An attempt whose delivery is uncertain is never replaced.
   */
  claimBootstrap(workerId: string, sessionId: string, inputId: string, generation: number, at: string,
    options?: { replaceCompleted?: boolean; replaceAny?: boolean }): boolean {
    return this.transaction(() => {
      const existing = this.db.prepare<[string, string], { input_id: string }>(
        "SELECT input_id FROM bootstrap_sessions WHERE worker_id = ? AND session_id = ?").get(workerId, sessionId);
      if (existing) {
        if (!options?.replaceCompleted && !options?.replaceAny) return false;
        const prior = this.db.prepare<[string], InputRow>("SELECT * FROM inputs WHERE input_id = ?").get(existing.input_id);
        // An idempotent prompt may follow any earlier generation's attempt, whatever became of it.
        if (options.replaceAny && (!prior || prior.generation < generation)) {
          this.journalInput({ input_id: inputId, worker_id: workerId, generation, mode: "start_turn", source: "bootstrap", created_at: at });
          this.db.prepare("UPDATE bootstrap_sessions SET input_id = ?, attempted_at = ? WHERE worker_id = ? AND session_id = ?")
            .run(inputId, at, workerId, sessionId);
          return true;
        }
        if (!options.replaceCompleted) return false;
        // The same generation's idle tick must not send the prompt again just because
        // membership dropped. Only a later generation may replace a completed one.
        if (!prior || prior.state !== "completed" || prior.generation >= generation) return false;
        this.journalInput({ input_id: inputId, worker_id: workerId, generation, mode: "start_turn", source: "bootstrap", created_at: at });
        this.db.prepare("UPDATE bootstrap_sessions SET input_id = ?, attempted_at = ? WHERE worker_id = ? AND session_id = ?")
          .run(inputId, at, workerId, sessionId);
        return true;
      }
      this.journalInput({ input_id: inputId, worker_id: workerId, generation, mode: "start_turn", source: "bootstrap", created_at: at });
      this.db.prepare("INSERT INTO bootstrap_sessions (worker_id, session_id, input_id, attempted_at) VALUES (?, ?, ?, ?)")
        .run(workerId, sessionId, inputId, at);
      return true;
    });
  }

  /** Releases only an exact, never-submitted bootstrap claim so the same generation can retry cleanly. */
  releaseUnsentBootstrapClaim(workerId: string, inputId: string): void {
    this.db.prepare("DELETE FROM bootstrap_sessions WHERE worker_id = ? AND input_id = ?").run(workerId, inputId);
  }

  /** Explicit operator opt-in toggle for bounded auto-interrupt on model silence (room workers only). */
  setWorkerAutoInterruptStalled(workerId: string, enabled: boolean, actor: string, at: string): WorkerRow {
    return this.transaction(() => {
      const before = this.worker(workerId);
      if (!before) throw new Error(`No worker named ${workerId}.`);
      const spec = JSON.parse(before.spec_json) as WorkerSpec;
      if (spec.keeper) {
        throw new Error(`Keeper worker ${workerId} does not support stall auto-interrupt.`);
      }
      const nextSpec: WorkerSpec = { ...spec };
      if (enabled) nextSpec.auto_interrupt_stalled = true;
      else delete nextSpec.auto_interrupt_stalled;
      this.db.prepare("UPDATE workers SET spec_json = ?, desired_version = desired_version + 1 WHERE worker_id = ?")
        .run(JSON.stringify(nextSpec), workerId);
      this.audit(at, actor, "worker_stall_policy", workerId, { auto_interrupt_stalled: enabled });
      return this.worker(workerId)!;
    });
  }

  /** A control change: bumps the version so any in-flight action on the old one loses. */
  /**
   * A stop or pause that lands on an unfinished restart cancels it in the same
   * transaction, so a later resume does not carry out a restart the operator took back.
   * While the old process still runs, the request for a new conversation goes too.
   * Once it is gone, that request stays: the old conversation was already ended for it.
   */
  setDesired(workerId: string, desired: DesiredState, actor: string, at: string, clearHold = false):
    WorkerRow & { cancelled_restart?: true } {
    return this.transaction(() => {
      if (desired === "running") this.requireFreshAfterDeparture(workerId);
      const before = this.worker(workerId);
      const cancelled = desired !== "running" && before?.desired === "running" && Boolean(before.restart_next);
      const live = cancelled && this.latestGeneration(workerId)?.ended_at === null;
      const changed = this.db.prepare(`UPDATE workers SET desired = ?, desired_version = desired_version + 1
        ${clearHold ? ", hold_reason = NULL, next_start_at = NULL" : ""}
        ${cancelled ? ", restart_next = 0" : ""}${live ? ", fresh_next = 0" : ""}
        ${desired !== "running" ? ", restart_requested_at = NULL" : ""} WHERE worker_id = ?`).run(desired, workerId);
      if (changed.changes !== 1) throw new Error(`No worker named ${workerId}.`);
      this.audit(at, actor, desired === "running" ? "resume" : desired === "paused" ? "pause" : "stop", workerId,
        cancelled ? { cancelled_restart: true } : undefined);
      return { ...this.worker(workerId)!, ...(cancelled ? { cancelled_restart: true as const } : {}) };
    });
  }

  private membershipStopReason(workerId: string): string | null {
    return this.db.prepare<[string], { reason: string | null }>(`SELECT ${MEMBERSHIP_STOP_REASON_SQL} AS reason
      FROM generations g WHERE g.worker_id = ? ORDER BY g.generation DESC LIMIT 1`).get(workerId)?.reason ?? null;
  }

  /** Whether the worker's latest run stopped because its room membership ended, which retires its conversation. */
  stoppedByDeparture(workerId: string): boolean {
    return this.membershipStopReason(workerId) !== null;
  }

  /**
   * Closing a room removes this worker's member, so its saved conversation is retired like any
   * other departure and the kept record starts a new one. A worker that never ran has none to retire.
   */
  recordRoomClosed(workerId: string, actor: string, at: string, roomId: string): void {
    this.transaction(() => {
      const latest = this.latestGeneration(workerId);
      if (!latest || this.membershipStopReason(workerId)) return;
      this.audit(at, actor, "membership_stop", workerId, { reason: "room_closed", room_id: roomId, generation: latest.generation });
    });
  }

  private requireFreshAfterDeparture(workerId: string): void {
    if (this.membershipStopReason(workerId)) {
      throw new Error(`Worker ${workerId} stopped after its room membership ended. Run tt server restart ${workerId} --fresh.`);
    }
  }

  /** Older CLI clients can change desired state without checking the departure audit. */
  refuseDepartedResume(worker: WorkerRow, at: string): boolean {
    return this.transaction(() => {
      const current = this.worker(worker.worker_id);
      if (!current || current.desired_version !== worker.desired_version || current.desired !== "running") return true;
      if (current.fresh_next || !this.membershipStopReason(worker.worker_id)) return false;
      this.db.prepare(`UPDATE workers SET desired = 'stopped', desired_version = desired_version + 1,
        restart_next = 0, restart_requested_at = NULL, next_start_at = NULL WHERE worker_id = ?`).run(worker.worker_id);
      this.audit(at, "server", "membership_resume_refused", worker.worker_id);
      return true;
    });
  }

  /**
   * Request a stop only while the exact generation still owns this process.
   * `census` is the sibling generations the room transaction found eligible.
   * It is checked again here, including each sibling's desired version, so a
   * change before this transaction commits does not stop a shared host.
   */
  requestGenerationStop(target: { worker_id: string; generation: number; pid: number; process_started_at: string;
    desired_version: number; created_at?: string; cwd?: string; owner_path?: string; room_path?: string }, actor: string, at: string,
    detail: { reason: string; room_id: string; agent_id: string },
    census: SharedHostCensus[] = []): boolean {
    return this.transaction(() => {
      const worker = this.worker(target.worker_id);
      const current = this.latestGeneration(target.worker_id);
      if (!worker || worker.desired !== "running" || worker.restart_next || worker.hold_reason?.startsWith("prior_generation_") ||
          worker.desired_version !== target.desired_version ||
          (target.created_at !== undefined && worker.created_at !== target.created_at) ||
          !current || current.ended_at || current.generation !== target.generation || current.pid !== target.pid ||
          current.process_started_at?.trim() !== target.process_started_at.trim() ||
          !this.sharedCensusMatches(current, census)) return false;
      if (target.cwd !== undefined || target.owner_path !== undefined) {
        let workerCwd: unknown;
        try { workerCwd = (JSON.parse(worker.spec_json) as { cwd?: unknown }).cwd; } catch { return false; }
        if (typeof workerCwd !== "string" || !workerCwd) return false;
        if (target.cwd !== undefined && workerCwd !== target.cwd) return false;
        if (target.owner_path !== undefined) {
          let workerReal: string;
          let roomReal: string;
          try {
            workerReal = fs.realpathSync(workerCwd);
            roomReal = fs.realpathSync(target.room_path ?? target.owner_path);
          } catch { return false; }
          if (workerReal !== target.owner_path || roomReal !== target.owner_path) return false;
        }
      }
      this.db.prepare(`UPDATE workers SET desired = 'stopped', desired_version = desired_version + 1,
        next_start_at = NULL WHERE worker_id = ?`).run(target.worker_id);
      this.audit(at, actor, "membership_stop", target.worker_id, { ...detail, generation: target.generation, pid: target.pid, desired_version: worker.desired_version + 1 });
      return true;
    });
  }

  /**
   * A managed generation that never enrolled. A live sibling on the same host
   * keeps the process. The worker is left held, so the stop is shown with its
   * reason and remedy.
   */
  stopForJoinTimeout(target: { worker_id: string; generation: number; pid: number; process_started_at: string;
    desired_version: number }, at: string): boolean {
    return this.transaction(() => {
      const worker = this.worker(target.worker_id);
      const current = this.generation(target.worker_id, target.generation);
      if (!worker || worker.desired !== "running" || worker.restart_next || worker.hold_reason ||
          worker.desired_version !== target.desired_version ||
          !current || current.ended_at || current.pid !== target.pid ||
          current.process_started_at?.trim() !== target.process_started_at.trim() ||
          hasSharedGeneration(this.liveGenerations(), current)) return false;
      this.db.prepare(`UPDATE workers SET desired = 'stopped', desired_version = desired_version + 1,
        next_start_at = NULL WHERE worker_id = ?`).run(target.worker_id);
      this.audit(at, "server", "join_timeout", target.worker_id, { generation: target.generation, pid: target.pid });
      this.hold(target.worker_id, "bootstrap_failed", at);
      return true;
    });
  }

  private sharedCensusMatches(current: GenerationRow, census: SharedHostCensus[]): boolean {
    const peers = sharingGenerations(this.liveGenerations(), current);
    if (peers.length !== census.length) return false;
    return peers.every(peer => {
      const expected = census.find(row => row.worker_id === peer.worker_id && row.generation === peer.generation);
      const worker = expected ? this.worker(expected.worker_id) : undefined;
      return !!expected && !!worker && worker.desired === "running" && !worker.restart_next &&
        !worker.hold_reason?.startsWith("prior_generation_") && worker.desired_version === expected.desired_version &&
        peer.pid === expected.pid &&
        (peer.process_started_at?.trim() ?? "") === (expected.process_started_at?.trim() ?? "");
    });
  }

  hold(workerId: string, reason: HoldReason, at: string): void {
    // A held start is no longer the restart's replacement; a resume starts without restart evidence.
    this.db.prepare(`UPDATE workers SET hold_reason = ?, next_start_at = NULL,
      restart_requested_at = CASE WHEN restart_next = 1 THEN restart_requested_at END WHERE worker_id = ?`).run(reason, workerId);
    this.audit(at, "server", "hold", workerId, { reason });
  }

  /** Drops one hold reason when its condition has cleared. Other holds stay. */
  releaseHold(workerId: string, reason: HoldReason, at: string): boolean {
    const changed = this.db.prepare("UPDATE workers SET hold_reason = NULL WHERE worker_id = ? AND hold_reason = ?")
      .run(workerId, reason);
    if (changed.changes !== 1) return false;
    this.audit(at, "server", "hold_released", workerId, { reason });
    return true;
  }

  /** One more server startup for every worker still held from before it. */
  countHeldStartup(): number {
    return this.db.prepare("UPDATE workers SET hold_boot_count = hold_boot_count + 1 WHERE hold_reason IS NOT NULL").run().changes;
  }

  setNextStart(workerId: string, at: string | null): void {
    this.db.prepare("UPDATE workers SET next_start_at = ? WHERE worker_id = ?").run(at, workerId);
  }

  liveGenerations(): GenerationRow[] {
    return this.db.prepare<[], GenerationRow>("SELECT * FROM generations WHERE ended_at IS NULL").all();
  }

  generation(workerId: string, generation: number): GenerationRow | null {
    return this.db.prepare<[string, number], GenerationRow>(
      "SELECT * FROM generations WHERE worker_id = ? AND generation = ?").get(workerId, generation) ?? null;
  }

  /**
   * Held workers that should be running and need someone, with their latest
   * generation (0 when none started). A worker waiting for its previous process
   * to exit is left out: that hold clears by itself and follows every restart.
   */
  heldWorkers(): Array<WorkerRow & { hold_reason: HoldReason; generation: number }> {
    return this.db.prepare<[], WorkerRow & { hold_reason: HoldReason; generation: number }>(`SELECT w.*,
      COALESCE((SELECT MAX(g.generation) FROM generations g WHERE g.worker_id = w.worker_id), 0) AS generation
      FROM workers w WHERE w.desired = 'running' AND w.hold_reason IS NOT NULL
        AND w.hold_reason != 'prior_generation_alive' ORDER BY w.worker_id`).all();
  }

  latestGeneration(workerId: string): GenerationRow | null {
    return this.db.prepare<[string], GenerationRow>(
      "SELECT * FROM generations WHERE worker_id = ? ORDER BY generation DESC LIMIT 1").get(workerId) ?? null;
  }

  nextGenerationNumber(workerId: string): number {
    return (this.latestGeneration(workerId)?.generation ?? 0) + 1;
  }

  recordGeneration(row: Omit<GenerationRow, "restart_requested_at" | "ended_at" | "exit_json" | "last_model_activity_at" | "last_progress_at" | "turn_started_at" | "turn_phase" | "tool_started_at" | "tool_notice_ms" | "queue_notice_ms" | "delivery_token_hash" | "thread_effort" | "thread_model" | "thread_model_source" | "last_turn_model" | "last_turn_model_source">
    & { delivery_token_hash?: string | null }): void {
    // A restart's acceptance moves to the generation that replaces it, so only that generation shows as restarting.
    this.transaction(() => {
      this.db.prepare(`INSERT INTO generations (worker_id, generation, pid, process_started_at, pgid, session_id, state, started_at,
        delivery_token_hash, host_boot_id, restart_requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        (SELECT restart_requested_at FROM workers WHERE worker_id = ? AND restart_next = 0))`).run(row.worker_id, row.generation,
          row.pid, row.process_started_at, row.pgid, row.session_id, row.state, row.started_at, row.delivery_token_hash ?? null,
          row.host_boot_id ?? null, row.worker_id);
      this.db.prepare("UPDATE workers SET restart_requested_at = NULL WHERE worker_id = ? AND restart_next = 0").run(row.worker_id);
    });
  }

  updateGeneration(workerId: string, generation: number, fields: Partial<Pick<GenerationRow,
    "session_id" | "state" | "last_model_activity_at" | "last_progress_at" | "turn_started_at" | "turn_phase" | "tool_started_at" | "tool_notice_ms" | "queue_notice_ms" | "pid" | "process_started_at" | "pgid" | "thread_effort" | "thread_model" | "thread_model_source" | "last_turn_model" | "last_turn_model_source">>): void {
    const entries = Object.entries(fields);
    if (!entries.length) return;
    this.db.prepare(`UPDATE generations SET ${entries.map(([key]) => `${key} = ?`).join(", ")}
      WHERE worker_id = ? AND generation = ? AND ended_at IS NULL`)
      .run(...entries.map(([, value]) => value as string | number | null), workerId, generation);
  }

  updateWorkerModelCatalog(workerId: string, catalog: WorkerModelCatalog): void {
    this.db.prepare("UPDATE workers SET model_catalog_json = ? WHERE worker_id = ?")
      .run(JSON.stringify(catalog), workerId);
  }

  updateWorkerModelChange(workerId: string, change: WorkerModelChangeState | null, nextSpec?: WorkerSpec): void {
    if (nextSpec) {
      this.db.prepare("UPDATE workers SET spec_json = ?, model_change_json = ?, model_revision = model_revision + 1 WHERE worker_id = ?")
        .run(JSON.stringify(nextSpec), change ? JSON.stringify(change) : null, workerId);
    } else {
      this.db.prepare("UPDATE workers SET model_change_json = ?, model_revision = model_revision + 1 WHERE worker_id = ?")
        .run(change ? JSON.stringify(change) : null, workerId);
    }
  }

  /**
   * Atomically claims a queued next-turn model change right before dispatch so
   * concurrent cancel_queued or replacement requests cannot race an in-flight
   * override already on the wire.
   */
  claimQueuedNextTurnModel(
    workerId: string,
    generation: number,
    phase: "startup" | "turn" | "control",
    at: string
  ): WorkerModelChangeState | null {
    return this.transaction(() => {
      const worker = this.worker(workerId);
      const change = parseWorkerModelChange(worker?.model_change_json);
      if (!worker || !change || change.mode !== "next_turn" || change.status !== "queued") return null;
      const nextRevision = worker.model_revision + 1;
      const claimed: WorkerModelChangeState = {
        ...change,
        revision: nextRevision,
        status: "applying",
        updated_at: at,
        applying_phase: phase,
        applying_generation: generation,
        applying_turn_id: null
      };
      this.db.prepare("UPDATE workers SET model_change_json = ?, model_revision = ? WHERE worker_id = ?")
        .run(JSON.stringify(claimed), nextRevision, workerId);
      return claimed;
    });
  }

  /**
   * Releases a claimed next-turn model change back to queued ONLY if the turn
   * submit was provably unsent (rejected locally before writing) and no native
   * turn id was bound.
   */
  unclaimQueuedNextTurnModel(workerId: string, requestId: string, at: string): boolean {
    return this.transaction(() => {
      const worker = this.worker(workerId);
      const change = parseWorkerModelChange(worker?.model_change_json);
      if (
        !worker || !change ||
        change.request_id !== requestId ||
        change.mode !== "next_turn" ||
        change.status !== "applying" ||
        (change.applying_phase !== "turn" && change.applying_phase !== "control") ||
        change.applying_turn_id
      ) {
        return false;
      }
      const nextRevision = worker.model_revision + 1;
      const restored: WorkerModelChangeState = {
        ...change,
        revision: nextRevision,
        status: "queued",
        updated_at: at,
        applying_phase: null,
        applying_generation: null,
        applying_turn_id: null
      };
      this.db.prepare("UPDATE workers SET model_change_json = ?, model_revision = ? WHERE worker_id = ?")
        .run(JSON.stringify(restored), nextRevision, workerId);
      return true;
    });
  }

  /** Records the exact native turn id executing a claimed next-turn model change. */
  bindApplyingModelTurn(workerId: string, generation: number, nativeTurnId: string): void {
    this.transaction(() => {
      const worker = this.worker(workerId);
      const change = parseWorkerModelChange(worker?.model_change_json);
      if (
        !worker || !change ||
        change.status !== "applying" ||
        change.applying_phase !== "turn" ||
        change.applying_generation !== generation ||
        change.applying_turn_id
      ) {
        return;
      }
      const bound: WorkerModelChangeState = { ...change, applying_turn_id: nativeTurnId };
      this.db.prepare("UPDATE workers SET model_change_json = ? WHERE worker_id = ?")
        .run(JSON.stringify(bound), workerId);
    });
  }

  /**
   * A generation has ended. Inputs it wrote but never saw complete become
   * uncertain, and its pending approvals expire: nothing carries over.
   */
  endGeneration(workerId: string, generation: number, at: string, exit: unknown): { uncertain: number } {
    return this.transaction(() => {
      this.db.prepare(`UPDATE generations SET ended_at = ?, state = 'dead', exit_json = ?, turn_started_at = NULL, turn_phase = NULL, tool_started_at = NULL, last_progress_at = NULL
        WHERE worker_id = ? AND generation = ? AND ended_at IS NULL`).run(at, JSON.stringify(exit), workerId, generation);
      // Anything that may have reached the process is uncertain; only input
      // never dispatched is rejected.
      const uncertain = this.db.prepare(`UPDATE inputs SET state = 'uncertain', updated_at = ?
        WHERE worker_id = ? AND generation = ? AND state IN ('dispatching', 'written', 'queued', 'accepted')`).run(at, workerId, generation).changes;
      this.db.prepare(`UPDATE inputs SET state = 'rejected', updated_at = ?
        WHERE worker_id = ? AND generation = ? AND state = 'journalled'`).run(at, workerId, generation);
      this.db.prepare(`UPDATE approvals SET status = 'expired', decided_by = 'server', decided_at = ?, answer_status = 'failed'
        WHERE worker_id = ? AND generation = ? AND status = 'pending'`).run(at, workerId, generation);
      return { uncertain };
    });
  }

  recordCrash(workerId: string, at: string): void {
    this.db.prepare("INSERT INTO crashes (worker_id, at) VALUES (?, ?)").run(workerId, at);
  }

  crashesSince(workerId: string, since: string): number {
    return this.db.prepare<[string, string], { count: number }>(
      "SELECT COUNT(*) AS count FROM crashes WHERE worker_id = ? AND at >= ?").get(workerId, since)?.count ?? 0;
  }

  journalInput(row: Omit<InputRow, "state" | "native_turn_id" | "turn_outcome" | "updated_at" | "batch_token" | "received_at">
    & { batch_token?: string | null }): void {
    this.db.prepare(`INSERT INTO inputs (input_id, worker_id, generation, mode, source, state, created_at, updated_at, batch_token)
      VALUES (?, ?, ?, ?, ?, 'journalled', ?, ?, ?)`).run(row.input_id, row.worker_id, row.generation, row.mode,
        row.source, row.created_at, row.created_at, row.batch_token ?? null);
  }

  inputForBatch(batchToken: string): InputRow | null {
    return this.db.prepare<[string], InputRow>("SELECT * FROM inputs WHERE batch_token = ?").get(batchToken) ?? null;
  }

  claimWorkerRead(workerId: string, generation: number, session: string, nonceHash: string): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO worker_read_proofs(worker_id,generation,nonce_hash)
      SELECT worker_id,generation,? FROM generations
      WHERE worker_id=? AND generation=? AND session_id=? AND ended_at IS NULL`)
      .run(nonceHash, workerId, generation, session).changes === 1;
  }

  waitingWorkerInputs(workerId: string, generation: number): { count: number; oldest_at: string | null } {
    return this.db.prepare<[string, number], { count: number; oldest_at: string | null }>(`SELECT COUNT(*) count,
      MIN(created_at) oldest_at FROM inputs WHERE worker_id = ? AND generation = ? AND (${WAITING_INPUT_FILTER})`)
      .get(workerId, generation)!;
  }

  /** Room messages of any age written to a worker whose turn end was never seen, and with no receipt noted yet. */
  uncertainBatchTokens(): string[] {
    return this.db.prepare<[], { batch_token: string }>(`SELECT batch_token FROM inputs WHERE state = 'uncertain'
      AND source = 'tt_envelope' AND batch_token IS NOT NULL AND received_at IS NULL`)
      .all().map(row => row.batch_token);
  }

  /** Notes that the worker acknowledged this message. The outcome of its turn stays uncertain. */
  noteReceived(batchToken: string, at: string): void {
    this.db.prepare("UPDATE inputs SET received_at = ? WHERE batch_token = ? AND state = 'uncertain' AND received_at IS NULL").run(at, batchToken);
  }

  /** The next tt envelope this generation journalled but has not dispatched. */
  /** Batches journalled for this generation and not yet written to it. */
  waitingBatchTokens(workerId: string, generation: number): string[] {
    return this.db.prepare<[string, number], { batch_token: string }>(`SELECT batch_token FROM inputs WHERE worker_id = ?
      AND generation = ? AND source = 'tt_envelope' AND state = 'journalled' AND batch_token IS NOT NULL`)
      .all(workerId, generation).map(row => row.batch_token);
  }

  nextIntake(workerId: string, generation: number): InputRow | null {
    return this.db.prepare<[string, number], InputRow>(`SELECT * FROM inputs WHERE worker_id = ? AND generation = ?
      AND source = 'tt_envelope' AND state = 'journalled' ORDER BY created_at, rowid LIMIT 1`).get(workerId, generation) ?? null;
  }

  setInputMode(inputId: string, mode: InputMode): void {
    this.db.prepare("UPDATE inputs SET mode = ? WHERE input_id = ? AND state = 'journalled'").run(mode, inputId);
  }

  /** Moves one generation's input forward only; final states never change. */
  updateInput(inputId: string, workerId: string, generation: number, state: InputState, at: string, nativeTurnId?: string): void {
    this.transaction(() => {
      const current = this.db.prepare<[string, string, number], InputRow>(
        "SELECT * FROM inputs WHERE input_id = ? AND worker_id = ? AND generation = ?").get(inputId, workerId, generation);
      if (!current) return;
      if (nativeTurnId && !current.native_turn_id) {
        this.db.prepare("UPDATE inputs SET native_turn_id = ? WHERE input_id = ?").run(nativeTurnId, inputId);
      }
      if (!inputAdvances(current.state, state)) return;
      this.db.prepare("UPDATE inputs SET state = ?, updated_at = ? WHERE input_id = ?").run(state, at, inputId);
    });
  }

  /** The inputs that started or joined a turn are done when it completes, with its outcome. */
  completeTurn(workerId: string, generation: number, nativeTurnId: string,
    outcome: "success" | "error" | "interrupted", at: string): void {
    this.db.prepare(`UPDATE inputs SET state = 'completed', turn_outcome = ?, updated_at = ?
      WHERE worker_id = ? AND generation = ? AND native_turn_id = ?
      AND state IN ('dispatching', 'written', 'queued', 'accepted')`)
      .run(outcome, at, workerId, generation, nativeTurnId);
  }

  /**
   * Reconciles a bootstrap input whose RPC dispatch timed out as uncertain after
   * the worker already proved live room enrollment on the exact same generation.
   */
  completeEnrolledBootstrap(inputId: string, workerId: string, generation: number, at: string): boolean {
    const result = this.db.prepare(`UPDATE inputs SET state = 'completed', turn_outcome = 'success', updated_at = ?
      WHERE input_id = ? AND worker_id = ? AND generation = ? AND source = 'bootstrap' AND state = 'uncertain'`)
      .run(at, inputId, workerId, generation);
    return result.changes === 1;
  }

  /**
   * Persists latest turn outcome and strictly validated last turn error separately.
   * An unclassified error (e.g. max_tokens) clears stale error metadata so prior reasons are never
   * misattributed to the new failure, while a later success keeps prior error history without
   * attributing it to the current outcome.
   */
  recordTurnOutcome(workerId: string, generation: number, outcome: TurnOutcome, error?: SanitizedTurnError | null): void {
    const validError = error ? parseTurnErrorInfo(error) : null;
    if (validError) {
      this.db.prepare(`UPDATE generations SET last_turn_outcome = ?, last_turn_error_json = ?
        WHERE worker_id = ? AND generation = ?`)
        .run(outcome, JSON.stringify(validError), workerId, generation);
    } else if (outcome === "error") {
      this.db.prepare(`UPDATE generations SET last_turn_outcome = ?, last_turn_error_json = NULL
        WHERE worker_id = ? AND generation = ?`)
        .run(outcome, workerId, generation);
    } else {
      this.db.prepare(`UPDATE generations SET last_turn_outcome = ?
        WHERE worker_id = ? AND generation = ?`)
        .run(outcome, workerId, generation);
    }
  }

  /**
   * An operator's restart: the running generation stops and the next one
   * resumes its session, or with fresh, begins a new conversation.
   */
  requestRestart(workerId: string, fresh: boolean, actor: string, at: string): WorkerRow {
    return this.transaction(() => {
      if (!fresh) this.requireFreshAfterDeparture(workerId);
      const changed = this.db.prepare(`UPDATE workers SET desired = 'running', desired_version = desired_version + 1,
        hold_reason = NULL, next_start_at = NULL, restart_next = 1, fresh_next = ?, restart_requested_at = ?
        WHERE worker_id = ?`).run(fresh ? 1 : 0, at, workerId);
      if (changed.changes !== 1) throw new Error(`No worker named ${workerId}.`);
      this.audit(at, actor, fresh ? "restart_fresh" : "restart", workerId);
      return this.worker(workerId)!;
    });
  }

  /**
   * Requests a restart only if the worker is still running at the exact
   * authorized desired_version and generation, so an older control request can
   * never overwrite a newer operator stop, pause, or restart.
   */
  requestRestartIfExpected(
    workerId: string,
    expectedDesiredVersion: number,
    expectedGeneration: number,
    fresh: boolean,
    actor: string,
    at: string
  ): boolean {
    return this.transaction(() => {
      const worker = this.worker(workerId);
      const latest = this.latestGeneration(workerId);
      if (!worker || worker.desired !== "running" || worker.desired_version !== expectedDesiredVersion ||
          worker.hold_reason || worker.restart_next ||
          !latest || latest.ended_at !== null || latest.generation !== expectedGeneration) {
        return false;
      }
      if (!fresh) this.requireFreshAfterDeparture(workerId);
      const changed = this.db.prepare(`UPDATE workers SET desired = 'running', desired_version = desired_version + 1,
        hold_reason = NULL, next_start_at = NULL, restart_next = 1, fresh_next = ?, restart_requested_at = ?
        WHERE worker_id = ? AND desired = 'running' AND desired_version = ? AND hold_reason IS NULL AND restart_next = 0`)
        .run(fresh ? 1 : 0, at, workerId, expectedDesiredVersion);
      if (changed.changes !== 1) return false;
      this.audit(at, actor, fresh ? "restart_fresh" : "restart", workerId);
      return true;
    });
  }

  clearRestart(workerId: string): void {
    this.db.prepare("UPDATE workers SET restart_next = 0 WHERE worker_id = ?").run(workerId);
  }

  clearFresh(workerId: string): void {
    this.db.prepare("UPDATE workers SET fresh_next = 0 WHERE worker_id = ?").run(workerId);
  }

  input(inputId: string): InputRow | null {
    return this.db.prepare<[string], InputRow>("SELECT * FROM inputs WHERE input_id = ?").get(inputId) ?? null;
  }

  /**
   * Records a request. A native id still pending in the same generation is a
   * protocol error, so the worker is held; a reused id after it settled is a
   * new request with its own approval id.
   */
  recordApproval(row: Omit<ApprovalRow, "status" | "decided_by" | "decided_at" | "answer_status" | "detail_sha256">): boolean {
    if (this.pendingApproval(row.worker_id, row.generation, row.native_request_id)) return false;
    this.db.prepare(`INSERT INTO approvals (approval_id, worker_id, generation, native_request_id, tool, summary, detail, detail_sha256,
      status, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(row.approval_id, row.worker_id, row.generation,
        row.native_request_id, row.tool, row.summary, row.detail, createHash("sha256").update(row.detail).digest("hex"), row.requested_at);
    return true;
  }

  /**
   * Records a permission request already cancelled by an adapter that does not
   * expose answerApproval: stored directly as denied without creating a pending row.
   */
  recordRefusedApproval(row: Omit<ApprovalRow, "status" | "decided_by" | "decided_at" | "answer_status" | "detail_sha256">): void {
    this.db.prepare(`INSERT INTO approvals (approval_id, worker_id, generation, native_request_id, tool, summary, detail, detail_sha256,
      status, requested_at, decided_by, decided_at, answer_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'denied', ?, 'server', ?, 'delivered')`)
      .run(row.approval_id, row.worker_id, row.generation, row.native_request_id, row.tool, row.summary, row.detail,
        createHash("sha256").update(row.detail).digest("hex"), row.requested_at, row.requested_at);
  }

  approval(approvalId: string): ApprovalRow | null {
    return this.db.prepare<[string], ApprovalRow>("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId) ?? null;
  }

  pendingApproval(workerId: string, generation: number, nativeRequestId: string): ApprovalRow | null {
    return this.db.prepare<[string, number, string], ApprovalRow>(`SELECT * FROM approvals
      WHERE worker_id = ? AND generation = ? AND native_request_id = ? AND status = 'pending'`)
      .get(workerId, generation, nativeRequestId) ?? null;
  }

  pendingApprovals(): ApprovalRow[] {
    return this.db.prepare<[], ApprovalRow>("SELECT * FROM approvals WHERE status = 'pending' ORDER BY requested_at").all();
  }

  /** The most recent requests, newest first: what workers asked for and what became of it. */
  recentApprovals(limit = RECENT_APPROVALS_SHOWN): ApprovalRow[] {
    return this.db.prepare<[number], ApprovalRow>("SELECT * FROM approvals ORDER BY requested_at DESC, rowid DESC LIMIT ?").all(limit);
  }

  /** Settles one pending request; false when it was not pending. */
  settleApproval(approvalId: string, status: "allowed" | "denied" | "expired", actor: string, at: string): boolean {
    return this.db.prepare(`UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, answer_status = 'pending'
      WHERE approval_id = ? AND status = 'pending'`).run(status, actor, at, approvalId).changes === 1;
  }

  recordAnswer(approvalId: string, answer: "delivered" | "failed"): void {
    this.db.prepare("UPDATE approvals SET answer_status = ? WHERE approval_id = ?").run(answer, approvalId);
  }

  /**
   * Bounds worker history by count (see history.ts). A real call runs up
   * to `maxBatches` batches of at most `batch` rows per table, each in its own
   * short transaction. A dry run deletes nothing and reports every row that
   * repeated passes would delete, from the same predicates.
   */
  pruneHistory(options: { dryRun?: boolean; batch?: number; maxBatches?: number; at?: string } = {}): ServerHistoryPruneResult {
    if (options.dryRun) return censusServerHistory(this.db);
    const total = emptyServerHistoryResult(false);
    for (let batch = 0; batch < Math.max(1, options.maxBatches ?? 1); batch++) {
      const result = this.transaction(() => pruneServerHistoryBatch(this.db, options.at ?? new Date().toISOString(),
        options.batch ?? HISTORY_PRUNE_BATCH));
      total.more = result.more;
      for (const [workerId, counts] of Object.entries(result.workers)) {
        for (const [table, count] of Object.entries(counts) as Array<[ServerHistoryTable, number]>) addHistoryCount(total, table, workerId || null, count);
      }
      if (!result.more) break;
    }
    return total;
  }

  createControlRequest(input: {
    request_id: string;
    worker_id: string;
    kind: ControlRequestKind;
    steer_text?: string;
    held_delivery_token?: string | null;
    interrupt_first?: boolean;
    actor: string;
    keeper_alias?: string | null;
    reason?: string | null;
    or_restart?: boolean;
    authorized_generation?: number | null;
    authorized_desired_version?: number | null;
    authorized_room_id?: string | null;
    authorized_is_operator?: boolean;
    authorized_process_json?: string | null;
    created_at: string;
  }): ControlRequestRow {
    return this.transaction(() => {
      if (!this.worker(input.worker_id)) throw new Error(`No worker named ${input.worker_id}.`);
      this.db.prepare(`INSERT INTO control_requests
        (request_id, worker_id, kind, actor, keeper_alias, reason, or_restart,
         authorized_generation, authorized_desired_version, authorized_room_id,
         authorized_is_operator, authorized_process_json, state, created_at,
         steer_text, held_delivery_token, interrupt_first)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
        .run(
          input.request_id,
          input.worker_id,
          input.kind,
          input.actor,
          input.keeper_alias ?? null,
          input.reason ?? null,
          input.or_restart ? 1 : 0,
          input.authorized_generation ?? null,
          input.authorized_desired_version ?? null,
          input.authorized_room_id ?? null,
          input.authorized_is_operator ? 1 : 0,
          input.authorized_process_json ?? null,
          input.created_at,
          input.steer_text ?? null,
          input.held_delivery_token ?? null,
          input.interrupt_first ? 1 : 0
        );
      return this.controlRequest(input.request_id)!;
    });
  }

  controlRequest(requestId: string): ControlRequestRow | null {
    return this.db.prepare<[string], ControlRequestRow>(
      "SELECT * FROM control_requests WHERE request_id = ?"
    ).get(requestId) ?? null;
  }

  workerSteers(workerId: string, generation: number): ControlRequestRow[] {
    return this.db.prepare<[string, number], ControlRequestRow>(`SELECT * FROM control_requests
      WHERE worker_id = ? AND authorized_generation = ? AND kind IN ('steer', 'ack_reminder')
      AND state IN ('pending', 'running') ORDER BY created_at, rowid`).all(workerId, generation);
  }

  runningSteers(): ControlRequestRow[] {
    return this.db.prepare<[], ControlRequestRow>(
      "SELECT * FROM control_requests WHERE kind IN ('steer', 'ack_reminder') AND state = 'running'").all();
  }

  inputRow(inputId: string, workerId: string, generation: number): InputRow | null {
    return this.db.prepare<[string, string, number], InputRow>(
      "SELECT * FROM inputs WHERE input_id = ? AND worker_id = ? AND generation = ?")
      .get(inputId, workerId, generation) ?? null;
  }

  steerForInput(inputId: string): ControlRequestRow | null {
    return this.db.prepare<[string], ControlRequestRow>(
      "SELECT * FROM control_requests WHERE kind IN ('steer', 'ack_reminder') AND input_id = ? AND state = 'running'").get(inputId) ?? null;
  }

  linkSteerInput(requestId: string, inputId: string, mode: SteerMode): void {
    this.db.prepare(`UPDATE control_requests SET input_id = ?, delivery_mode = ?
      WHERE request_id = ? AND kind IN ('steer', 'ack_reminder') AND state = 'running'`).run(inputId, mode, requestId);
  }

  requeueUnwrittenSteer(requestId: string): boolean {
    return this.db.prepare(`UPDATE control_requests SET state = 'pending', started_at = NULL,
      input_id = NULL, delivery_mode = 'next_turn' WHERE request_id = ? AND kind = 'steer' AND state = 'running'`)
      .run(requestId).changes === 1;
  }

  pendingControlRequests(): ControlRequestRow[] {
    return this.db.prepare<[], ControlRequestRow>(
      "SELECT * FROM control_requests WHERE state = 'pending' ORDER BY created_at, rowid"
    ).all();
  }

  hasActiveControlRequest(workerId: string): boolean {
    return Boolean(this.db.prepare<[string], { ok: number }>(
      "SELECT 1 AS ok FROM control_requests WHERE worker_id = ? AND state IN ('pending', 'running') LIMIT 1"
    ).get(workerId));
  }

  claimControlRequest(requestId: string, at: string): boolean {
    return this.db.prepare(
      "UPDATE control_requests SET state = 'running', started_at = ? WHERE request_id = ? AND state = 'pending'"
    ).run(at, requestId).changes === 1;
  }

  completeControlRequest(requestId: string, result: {
    state: "completed" | "failed";
    outcome: InterruptOutcome | SteerOutcome | null;
    restarted?: boolean;
    generation?: number | null;
    native_turn_id?: string | null;
    room_event_seq?: number | null;
    error?: string | null;
    finished_at: string;
  }): void {
    this.db.prepare(`UPDATE control_requests
      SET state = ?, outcome = ?, restarted = ?, generation = ?, native_turn_id = ?, room_event_seq = ?, error = ?, finished_at = ?, steer_text = NULL, held_delivery_token = NULL
      WHERE request_id = ? AND state IN ('pending', 'running')`)
      .run(
        result.state,
        result.outcome,
        result.restarted ? 1 : 0,
        result.generation ?? null,
        result.native_turn_id ?? null,
        result.room_event_seq ?? null,
        result.error ?? null,
        result.finished_at,
        requestId
      );
  }

  failRunningControlRequests(at: string, error = "daemon_restarted"): void {
    this.db.prepare(`UPDATE control_requests
      SET state = 'failed', outcome = CASE WHEN kind IN ('steer', 'ack_reminder') THEN 'uncertain' ELSE 'unconfirmed' END,
        error = ?, finished_at = ?, steer_text = NULL, held_delivery_token = NULL
      WHERE state = 'running'`)
      .run(error, at);
  }

  auditRows(workerId?: string): Array<{ at: string; actor: string; action: string; worker_id: string | null; detail: string | null }> {
    return workerId
      ? this.db.prepare<[string], { at: string; actor: string; action: string; worker_id: string | null; detail: string | null }>(
        "SELECT at, actor, action, worker_id, detail FROM audit WHERE worker_id = ? ORDER BY id").all(workerId)
      : this.db.prepare<[], { at: string; actor: string; action: string; worker_id: string | null; detail: string | null }>(
        "SELECT at, actor, action, worker_id, detail FROM audit ORDER BY id").all();
  }
}
