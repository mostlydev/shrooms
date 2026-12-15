import { ProtocolError } from "../errors.js";
import type { SqliteDatabase } from "../sqlite.js";
import type { WorkerSpec } from "./adapter.js";
import {
  modelReceipts,
  loadModelContext,
  modelDigest,
  prepareModelPlan,
  type ModelContext,
  type ModelEdit,
  type ModelEnvironment
} from "./model-plan.js";
import { parseWorkerModelChange, type ServerStore } from "./state.js";

/** The worker a displayed row edits, and the exact state the operator saw. */
export interface BatchExpected {
  worker_id: string;
  fence: string;
  room_id?: string;
  keeper_inbox?: string;
  contributing_rooms?: string[];
}
export interface BatchModelEdit {
  model?: string | null;
  effort?: string | null;
  expected: BatchExpected;
}
export interface BatchPreviewInput { worker_id: string; edit: BatchModelEdit }
export interface BatchApplyModelInput { worker_id: string; confirmation: string; edit: BatchModelEdit }
export interface BatchApplyInput<Role = unknown> {
  items: BatchApplyModelInput[];
  role_batches?: Array<Role & { room_id: string }>;
  confirmed_restart_workers?: string[];
}

export type BatchPreviewStatus = "ready" | "already_applied" | "blocked" | "drifted" | "conflict";
export interface BatchPreviewItem {
  worker_id: string;
  rows: number;
  rooms: string[];
  status: BatchPreviewStatus;
  state: string | null;
  timing: "next_turn" | "when_idle" | null;
  confirmation: string | null;
  reason: string | null;
  target_model?: string | null;
  target_effort?: string;
  overrides?: string[];
  restart_required: boolean;
}

export type BatchItemStatus = "queued" | "waiting_busy" | "applying" | "applied" | "failed" | "drifted" | "blocked"
  | "conflict" | "superseded" | "uncertain";
const ACTIVE_ITEM: ReadonlySet<string> = new Set(["queued", "waiting_busy", "applying"]);
export interface SettingsBatchItem {
  item_key: string;
  kind: "model" | "role";
  worker_id: string | null;
  room_id: string | null;
  confirmation: string | null;
  status: BatchItemStatus;
  worker_state: string | null;
  timing: string | null;
  target_model: string | null;
  target_effort: string | null;
  error: string | null;
  updated_at: string;
}
export interface SettingsBatchStatus {
  operation_id: string;
  status: "active" | "complete";
  created_at: string;
  updated_at: string;
  counts: Record<"total" | BatchItemStatus, number>;
  items: SettingsBatchItem[];
}

export const MAX_BATCH_ITEMS = 256;
export const MAX_BATCH_ROLE_ROOMS = 64;
const RECENT_BATCH_MS = 30 * 60_000;
const RECENT_BATCH_LIMIT = 5;

function invalid(message: string): never {
  throw new ProtocolError("invalid_input", message);
}

function axis(value: string | null | undefined): unknown {
  return value === undefined ? ["unchanged"] : value;
}

interface WorkerGroup {
  worker_id: string;
  rows: number;
  /** Null when rows for this worker disagree. */
  edit: ModelEdit | null;
  confirmations: Set<string>;
}

/**
 * Rows for one worker coalesce only when they ask for the same thing against the same state.
 * The result is canonical, so preview and apply derive the same confirmation from the same rows.
 */
function groupByWorker(items: ReadonlyArray<{ worker_id: string; edit: BatchModelEdit; confirmation?: string }>): WorkerGroup[] {
  const groups = new Map<string, { rows: number; intents: Set<string>; rooms: Set<string>; first: BatchModelEdit;
    confirmations: Set<string> }>();
  for (const item of items) {
    const expected = item.edit?.expected;
    if (!expected || expected.worker_id !== item.worker_id) invalid("Each row must name the worker it displayed.");
    const intent = modelDigest([axis(item.edit.model), axis(item.edit.effort), expected.fence, expected.keeper_inbox ?? null]);
    const group = groups.get(item.worker_id) ?? { rows: 0, intents: new Set<string>(), rooms: new Set<string>(),
      first: item.edit, confirmations: new Set<string>() };
    group.rows++;
    group.intents.add(intent);
    if (expected.room_id) group.rooms.add(expected.room_id);
    for (const room of expected.contributing_rooms ?? []) group.rooms.add(room);
    if (item.confirmation !== undefined) group.confirmations.add(item.confirmation);
    groups.set(item.worker_id, group);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([worker_id, group]) => {
    if (group.intents.size !== 1) return { worker_id, rows: group.rows, edit: null, confirmations: group.confirmations };
    const { model, effort, expected } = group.first;
    const edit: ModelEdit = {
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      expected: {
        worker_id, fence: expected.fence,
        ...(expected.keeper_inbox === undefined ? {} : { keeper_inbox: expected.keeper_inbox }),
        ...(group.rooms.size ? { contributing_rooms: [...group.rooms].sort() } : {})
      }
    };
    return { worker_id, rows: group.rows, edit, confirmations: group.confirmations };
  });
}

function workerState(context: ModelContext, workerId: string): string | null {
  const entry = context.workers.find(w => w.row.worker_id === workerId);
  if (!entry) return null;
  return entry.row.desired !== "running" ? entry.row.desired : entry.gen?.state ?? "unknown";
}

/** One worker census for the whole batch. Conflicting rows block only their worker. */
export function previewModelBatch(store: ServerStore, env: ModelEnvironment, items: readonly BatchPreviewInput[],
  unavailable: (spec: WorkerSpec, workerId: string) => string | null = () => null): { items: BatchPreviewItem[] } {
  if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_ITEMS) {
    invalid(`Preview between 1 and ${MAX_BATCH_ITEMS} rows.`);
  }
  return store.transaction(() => {
    const context = loadModelContext(store);
    return { items: groupByWorker(items).map(group => previewGroup(store, env, context, group, unavailable)) };
  });
}

function previewGroup(store: ServerStore, env: ModelEnvironment, context: ModelContext, group: WorkerGroup,
  unavailable: (spec: WorkerSpec, workerId: string) => string | null): BatchPreviewItem {
  const base = { worker_id: group.worker_id, rows: group.rows, rooms: group.edit?.expected?.contributing_rooms ?? [],
    state: workerState(context, group.worker_id), timing: null, confirmation: null, restart_required: false };
  if (!group.edit) {
    return { ...base, status: "conflict", reason: "Rows for this worker ask for different settings. Make them match." };
  }
  const spec = context.workers.find(w => w.row.worker_id === group.worker_id)?.spec;
  const refusal = spec ? unavailable(spec, group.worker_id) : null;
  if (refusal) return { ...base, status: "blocked", reason: refusal };
  try {
    const { plan } = prepareModelPlan(store, env, { worker: group.worker_id }, group.edit, context);
    const target = plan.targets.find(t => t.worker === group.worker_id);
    const status: BatchPreviewStatus = plan.confirmation ? "ready"
      : target?.reason === "Already applied" ? "already_applied" : "blocked";
    return {
      ...base, status, timing: target?.timing ?? null, confirmation: plan.confirmation, reason: target?.reason ?? null,
      ...(target?.target_model !== undefined ? { target_model: target.target_model } : {}),
      ...(target?.target_effort !== undefined ? { target_effort: target.target_effort } : {}),
      ...(target?.overrides ? { overrides: target.overrides } : {})
    };
  } catch (error) {
    if (error instanceof ProtocolError && error.code === "invalid_input") {
      return { ...base, status: "drifted", reason: error.message };
    }
    throw error;
  }
}

/** Stable over key order, so a resent request matches its first attempt. Includes confirmed bit. */
export function settingsBatchPayloadHash(input: BatchApplyInput, confirmed = false): string {
  const sort = (value: unknown): unknown => Array.isArray(value) ? value.map(sort)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sort(v)]))
      : value;
  return modelDigest({ input: sort(input), confirmed: Boolean(confirmed) });
}

type BatchRow = { operation_id: string; actor: string; payload_hash: string; status: string; total_targets: number;
  created_at: string; updated_at: string };
type ItemRow = { operation_id: string; item_key: string; kind: "model" | "role"; worker_id: string | null;
  room_id: string | null; confirmation: string | null; payload_json: string; status: string; timing: string | null;
  error: string | null; updated_at: string };

function batchRow(db: SqliteDatabase, operationId: string): BatchRow | undefined {
  return db.prepare("SELECT * FROM settings_batches WHERE operation_id = ?").get(operationId) as BatchRow | undefined;
}

export interface AdmittedSettingsBatch<Role> {
  operation_id: string;
  /** Role rooms recorded as applying; the caller applies each and reports with recordRoleResult. */
  roles: Array<Role & { room_id: string }>;
  replay: boolean;
}

/**
 * Admit exactly the confirmed rows, once. The operation and every item are stored before any
 * receipt is returned, and a resent operation id is reconciled before any mutable state is read.
 */
export function admitSettingsBatch<Role>(store: ServerStore, env: () => ModelEnvironment,
  input: BatchApplyInput<Role>, operationId: string, actor: string, at: string,
  unavailable: (spec: WorkerSpec, workerId: string) => string | null = () => null,
  options: { confirmed?: boolean; normalizeItems?: (context: ModelContext, environment: ModelEnvironment) => BatchApplyModelInput[] } = {}): AdmittedSettingsBatch<Role> {
  if (!operationId) invalid("An operation id is required.");
  const rawItems = input.items ?? [];
  const roles = input.role_batches ?? [];
  if (!Array.isArray(rawItems) || rawItems.length > MAX_BATCH_ITEMS) invalid(`Apply at most ${MAX_BATCH_ITEMS} rows.`);
  if (!Array.isArray(roles) || roles.length > MAX_BATCH_ROLE_ROOMS) invalid(`Apply roles in at most ${MAX_BATCH_ROLE_ROOMS} rooms.`);
  if (!rawItems.length && !roles.length) invalid("Nothing to apply.");
  if (new Set(roles.map(r => r.room_id)).size !== roles.length) invalid("Each room appears once in a role batch.");
  const payloadHash = settingsBatchPayloadHash(input, Boolean(options.confirmed));
  return store.transaction(() => {
    const prior = batchRow(store.db, operationId);
    if (prior) {
      if (prior.payload_hash !== payloadHash) {
        throw new ProtocolError("request_id_conflict", "This operation id was used for a different set of changes.");
      }
      return { operation_id: operationId, roles: [], replay: true };
    }
    const context = loadModelContext(store);
    const environment = rawItems.length ? env() : null;
    const items = rawItems.length && options.normalizeItems ? options.normalizeItems(context, environment!) : rawItems;
    const rows: Array<Omit<ItemRow, "operation_id" | "updated_at">> = [];
    const groups = groupByWorker(items);
    const admittedBefore = modelReceipts(store, [...new Set(groups.flatMap(group => [...group.confirmations]))]);
    for (const group of groups) {
      const key = "model:" + group.worker_id;
      const confirmation = group.confirmations.size === 1 ? [...group.confirmations][0]! : null;
      const payload = JSON.stringify({ edit: group.edit });
      const row = (status: BatchItemStatus, error: string | null, timing: string | null = null) =>
        rows.push({ item_key: key, kind: "model", worker_id: group.worker_id, room_id: null, confirmation, payload_json: payload,
          status, timing, error });
      if (!group.edit || !confirmation) {
        row("conflict", "Rows for this worker ask for different settings. Make them match.");
        continue;
      }
      const spec = context.workers.find(w => w.row.worker_id === group.worker_id)?.spec;
      const refusal = spec ? unavailable(spec, group.worker_id) : null;
      if (refusal) {
        row("blocked", refusal);
        continue;
      }
      const priorReceipt = admittedBefore.get(confirmation);
      if (priorReceipt) {
        const matchesPrior =
          priorReceipt.workers.length === 1 &&
          priorReceipt.workers[0] === group.worker_id &&
          modelDigest(priorReceipt.scope) === modelDigest({ worker: group.worker_id }) &&
          priorReceipt.edit.model === group.edit.model &&
          priorReceipt.edit.effort === group.edit.effort &&
          modelDigest(priorReceipt.edit.expected ?? null) === modelDigest(group.edit.expected ?? null);
        if (!matchesPrior) {
          row("drifted", "Confirmation belongs to a different worker or edit. Preview it again.");
          continue;
        }
        // Admitted before under this exact confirmation + worker + normalized edit.
        // Preserve any already-recorded terminal outcome if the worker record has since moved on.
        const recorded = store.db.prepare(
          `SELECT status, error, timing FROM settings_batch_items
           WHERE kind = 'model' AND worker_id = ? AND confirmation = ?
             AND status IN ('applied', 'failed')
           ORDER BY updated_at DESC LIMIT 1`
        ).get(group.worker_id, confirmation) as { status: BatchItemStatus; error: string | null; timing: string | null } | undefined;
        if (recorded) {
          row(recorded.status, recorded.error, recorded.timing);
        } else {
          row("queued", null);
        }
        continue;
      }
      let prepared: ReturnType<typeof prepareModelPlan>;
      try {
        prepared = prepareModelPlan(store, environment!, { worker: group.worker_id }, group.edit, context);
      } catch (error) {
        if (error instanceof ProtocolError && error.code === "invalid_input") {
          row("drifted", error.message);
          continue;
        }
        throw error;
      }
      const { plan, intents } = prepared;
      const target = plan.targets.find(t => t.worker === group.worker_id);
      if (target?.reason === "Already applied") {
        row("applied", null);
        continue;
      }
      if (plan.confirmation !== confirmation || intents.length !== 1 || intents[0]!.worker !== group.worker_id) {
        row(plan.confirmation ? "drifted" : "blocked", target?.reason ?? "This worker changed after preview. Preview it again.");
        continue;
      }
      const { change } = intents[0]!;
      store.updateWorkerModelChange(group.worker_id, { ...change, request_id: confirmation, actor, requested_at: at, updated_at: at });
      store.audit(at, actor, "models_confirmed", null, { id: confirmation, scope: { worker: group.worker_id }, edit: group.edit,
        workers: [group.worker_id], operation_id: operationId });
      row("queued", null, target?.timing ?? null);
    }
    const restartWorkers: string[] = [];
    const confirmedRestarts = [...new Set(input.confirmed_restart_workers ?? [])].sort();
    if (modelDigest(confirmedRestarts) !== modelDigest(restartWorkers)) {
      invalid("Restart consent must name exactly the targets that need a restart.");
    }
    for (const role of roles) {
      rows.push({ item_key: "role:" + role.room_id, kind: "role", worker_id: null, room_id: role.room_id, confirmation: null,
        payload_json: JSON.stringify(role), status: "queued", timing: null, error: null });
    }
    store.db.prepare(`INSERT INTO settings_batches (operation_id, actor, payload_hash, status, total_targets, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(operationId, actor, payloadHash,
      rows.some(r => ACTIVE_ITEM.has(r.status)) ? "active" : "complete", rows.length, at, at);
    const insert = store.db.prepare(`INSERT INTO settings_batch_items (operation_id, item_key, kind, worker_id, room_id,
      confirmation, payload_json, status, timing, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of rows) {
      insert.run(operationId, r.item_key, r.kind, r.worker_id, r.room_id, r.confirmation, r.payload_json, r.status, r.timing, r.error, at);
    }
    store.audit(at, actor, "settings_batch_admitted", null, { operation_id: operationId, items: rows.length,
      queued: rows.filter(r => r.status === "queued").length });
    return { operation_id: operationId, roles, replay: false };
  });
}

/** Reserves one room's role edit right before dispatch (queued -> applying). Never dispatches twice. */
export function claimRoleItem(store: ServerStore, operationId: string, roomId: string, at: string): boolean {
  const res = store.db.prepare(`UPDATE settings_batch_items SET status = 'applying', updated_at = ?
    WHERE operation_id = ? AND item_key = ? AND status = 'queued'`).run(at, operationId, "role:" + roomId);
  return res.changes === 1;
}

/** Records the outcome of one room's role edit. Only an applying item moves, so a replay cannot rewrite it. */
export function recordRoleResult(store: ServerStore, operationId: string, roomId: string,
  status: "applied" | "failed" | "drifted", error: string | null, at: string): void {
  store.db.prepare(`UPDATE settings_batch_items SET status = ?, error = ?, updated_at = ?
    WHERE operation_id = ? AND item_key = ? AND status = 'applying'`).run(status, error, at, operationId, "role:" + roomId);
}

function emptyCounts(): SettingsBatchStatus["counts"] {
  return { total: 0, queued: 0, waiting_busy: 0, applying: 0, applied: 0, failed: 0, drifted: 0, blocked: 0, conflict: 0,
    superseded: 0, uncertain: 0 };
}

/** Projects each model item from its worker's live change; the worker's change record is the single source of truth. */
const ROLE_OUTCOME_GRACE_MS = 2 * 60_000;

/** What progress needs to read: the store, or a read-only connection for snapshots. */
export interface BatchReader {
  db: SqliteDatabase;
  worker(workerId: string): { desired: string; model_change_json: string | null } | null;
  latestGeneration(workerId: string): { state: string } | null;
}
export function batchReader(db: SqliteDatabase): BatchReader {
  return {
    db,
    worker: id => db.prepare("SELECT desired, model_change_json FROM workers WHERE worker_id = ?").get(id) as
      { desired: string; model_change_json: string | null } | undefined ?? null,
    latestGeneration: id => db.prepare("SELECT state FROM generations WHERE worker_id = ? ORDER BY generation DESC LIMIT 1")
      .get(id) as { state: string } | undefined ?? null
  };
}

function project(store: BatchReader, batch: BatchRow, rows: ItemRow[], now: number): { status: SettingsBatchStatus; changed: ItemRow[] } {
  const changed: ItemRow[] = [];
  const items = rows.map((row): SettingsBatchItem => {
    let status = row.status as BatchItemStatus;
    let error = row.error;
    let workerStateValue: string | null = null;
    let target_model: string | null = null;
    let target_effort: string | null = null;
    if (row.kind === "model" && row.worker_id) {
      const worker = store.worker(row.worker_id);
      const gen = worker ? store.latestGeneration(row.worker_id) : null;
      workerStateValue = !worker ? null : worker.desired !== "running" ? worker.desired : gen?.state ?? "unknown";
      const change = parseWorkerModelChange(worker?.model_change_json);
      if (change?.request_id === row.confirmation) {
        target_model = change.target_model ?? null;
        target_effort = change.target_effort ?? null;
      }
      if (ACTIVE_ITEM.has(status)) {
        if (!change || change.request_id !== row.confirmation) {
          status = "superseded";
          error = "Another change replaced this one.";
        } else if (change.status === "queued") {
          status = workerStateValue === "busy" ? "waiting_busy" : "queued";
        } else {
          status = change.status;
          error = change.status === "failed" ? change.error : null;
        }
      }
      if (status !== row.status || error !== row.error) changed.push({ ...row, status, error });
    } else if (row.kind === "role" && (status === "applying" || status === "queued") && now - Date.parse(row.updated_at) > ROLE_OUTCOME_GRACE_MS) {
      if (status === "applying") {
        // The portal stopped after dispatching this room, before recording its result. Report uncertain; never replay.
        status = "uncertain";
        error = "The outcome of this role change is unknown. Check the room's roles before changing them again.";
      } else {
        // The portal stopped before dispatching this room. Report not applied; never replay automatically.
        status = "failed";
        error = "The portal stopped before applying this room's roles.";
      }
      changed.push({ ...row, status, error });
    }
    return { item_key: row.item_key, kind: row.kind, worker_id: row.worker_id, room_id: row.room_id,
      confirmation: row.confirmation, status, worker_state: workerStateValue, timing: row.timing, target_model, target_effort,
      error, updated_at: row.updated_at };
  });
  const counts = emptyCounts();
  for (const item of items) { counts.total++; counts[item.status]++; }
  const active = items.some(item => ACTIVE_ITEM.has(item.status));
  return { status: { operation_id: batch.operation_id, status: active ? "active" : "complete", created_at: batch.created_at,
    updated_at: batch.updated_at, counts, items }, changed };
}

function itemRows(db: SqliteDatabase, operationId: string): ItemRow[] {
  return db.prepare("SELECT * FROM settings_batch_items WHERE operation_id = ? ORDER BY item_key").all(operationId) as ItemRow[];
}

/** Current per-target progress. Terminal transitions are stored so a later reader sees the same outcome. */
export function settingsBatchStatus(store: ServerStore, operationId: string, at: string): SettingsBatchStatus {
  return store.transaction(() => {
    const batch = batchRow(store.db, operationId);
    if (!batch) throw new ProtocolError("operation_not_found", "No settings batch with that operation id.");
    const { status, changed } = project(store, batch, itemRows(store.db, operationId), Date.parse(at));
    // Waiting on a busy worker is a reading, not a stored outcome; only lasting transitions are written.
    const lasting = changed.filter(row => row.status !== "waiting_busy" && row.status !== "queued");
    if (lasting.length) {
      const update = store.db.prepare(`UPDATE settings_batch_items SET status = ?, error = ?, updated_at = ?
        WHERE operation_id = ? AND item_key = ?`);
      for (const row of lasting) update.run(row.status, row.error, at, operationId, row.item_key);
    }
    if (lasting.length || status.status !== batch.status) {
      store.db.prepare("UPDATE settings_batches SET status = ?, updated_at = ? WHERE operation_id = ?")
        .run(status.status, at, operationId);
      return { ...status, updated_at: at,
        items: status.items.map(item => lasting.some(row => row.item_key === item.item_key) ? { ...item, updated_at: at } : item) };
    }
    return status;
  });
}

/** Read-only: active batches and those finished in the last half hour, newest first, for reopen and reload. */
export function recentSettingsBatches(store: BatchReader, now: number): SettingsBatchStatus[] {
  const since = new Date(now - RECENT_BATCH_MS).toISOString();
  const table = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings_batches'").get();
  if (!table) return [];
  const batches = store.db.prepare(`SELECT * FROM settings_batches
    WHERE (status = 'active' OR updated_at >= ?)
      AND EXISTS (SELECT 1 FROM settings_batch_items i WHERE i.operation_id = settings_batches.operation_id)
    ORDER BY created_at DESC, operation_id LIMIT ?`).all(since, RECENT_BATCH_LIMIT) as BatchRow[];
  return batches
    .map(batch => project(store, batch, itemRows(store.db, batch.operation_id), now).status)
    .filter(status => {
      if (status.status === "active") return true;
      const latestAt = status.items.reduce((max, item) => (item.updated_at > max ? item.updated_at : max), status.updated_at);
      return latestAt >= since;
    });
}
