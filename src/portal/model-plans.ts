import { ProtocolError } from "../errors.js";
import type { DerivedIdentity } from "../identity.js";
import type { TalkingStickCommands } from "../commands.js";
import type { Harness, WorkerSpec } from "../server/adapter.js";
import { readServerOwnerLock } from "../server/daemon.js";
import { modelEnvironment } from "../server/model-members.js";
import {
  applyModels,
  modelResults,
  previewModels,
  type ModelEdit,
  type ModelScope
} from "../server/model-plan.js";
import { inspectServerState } from "../server/root.js";
import { systemProcessLiveness } from "../server/run.js";
import { parseWorkerModelCatalog, parseWorkerModelChange, ServerStore, serverDatabasePath } from "../server/state.js";
import {
  buildWorkerModelSnapshot,
  modelUpgradeMessage,
  requestCatalogRefresh,
  requiredModelCapability
} from "../server/worker-model.js";

export interface PortalExpectedModelTarget {
  worker_id: string;
  fence: string;
  room_id?: string;
  keeper_inbox?: string;
}

export interface PortalModelEdit extends ModelEdit {
  expected?: PortalExpectedModelTarget;
}

type CatalogMetadata = {
  refresh_status?: "fresh" | "failed" | "pending" | "stale";
  refresh_mode?: "live" | "restart_same_session" | "unsupported";
  refresh_error?: string | null;
};

function readServerAvailability(dataDir: string, harness?: Harness): {
  available: boolean;
  hasCatalogV1: boolean;
  running: boolean;
  capabilities: readonly string[];
  dbPath: string;
} {
  const state = inspectServerState(dataDir);
  if (state.kind !== "ready") {
    throw new ProtocolError("invalid_input", "Worker state is unavailable.");
  }
  const lockPath = `${state.root.dir}/owner.lock`;
  const owner = readServerOwnerLock(lockPath);
  const running = typeof owner === "object" && systemProcessLiveness()(owner.pid, owner.process_started_at) === "alive";
  const capabilities = running && typeof owner === "object" ? (owner.capabilities ?? []) : [];
  if (running && harness && !capabilities.includes(requiredModelCapability(harness))) {
    throw new ProtocolError("daemon_upgrade_required", modelUpgradeMessage(harness));
  }
  const hasCatalogV1 = running && capabilities.includes("model_catalog_v1");
  return {
    available: running && capabilities.includes("model_plans") && hasCatalogV1,
    hasCatalogV1,
    running,
    capabilities,
    dbPath: serverDatabasePath(state.root.dir)
  };
}

function assertCatalogWritable(rawCatalogJson: string | null | undefined, parsedCatalog?: unknown): void {
  let raw: unknown = null;
  if (typeof rawCatalogJson === "string" && rawCatalogJson) {
    try { raw = JSON.parse(rawCatalogJson); } catch { raw = null; }
  }
  const source = raw ?? parsedCatalog;
  const meta = (source && typeof source === "object" ? (source as { catalog?: CatalogMetadata }).catalog ?? source : null) as CatalogMetadata | null;
  if (meta?.refresh_status === "failed") {
    const models = source && typeof source === "object" && Array.isArray((source as { models?: unknown[] }).models)
      ? (source as { models: unknown[] }).models
      : [];
    const rawErr = typeof meta.refresh_error === "string" ? meta.refresh_error.trim() : "";
    const cleanErr = models.length ? rawErr : rawErr.replace(/\s*Showing last known catalog\.?/gi, "").trim();
    throw new ProtocolError(
      "target_active",
      cleanErr
        ? `Model catalog refresh failed (${cleanErr}). Refresh the harness catalog before applying.`
        : "Model catalog refresh failed. Refresh the harness catalog before applying."
    );
  }
  if (meta?.refresh_status === "stale") {
    throw new ProtocolError("target_active", "Model catalog is stale. Refresh the harness catalog before applying.");
  }
}

function validateExpectedTarget(
  store: ServerStore,
  commands: TalkingStickCommands,
  env: ReturnType<typeof modelEnvironment>,
  scope: ModelScope,
  expected: PortalExpectedModelTarget
): PortalExpectedModelTarget {
  if (!("worker" in scope) || scope.worker !== expected.worker_id) {
    throw new ProtocolError("invalid_input", "edit.expected.worker_id must match the single-worker scope.");
  }
  const row = store.worker(expected.worker_id);
  if (!row) {
    throw new ProtocolError("target_active", "The worker no longer exists.");
  }
  const spec = JSON.parse(row.spec_json) as WorkerSpec;
  const gen = store.latestGeneration(row.worker_id);
  const catalog = parseWorkerModelCatalog(row.model_catalog_json);
  const change = parseWorkerModelChange(row.model_change_json);
  const snapshot = buildWorkerModelSnapshot({
    ...row,
    harness: spec.harness,
    configured_model: spec.model ?? null,
    configured_effort: spec.effort ?? null,
    model_change: change,
    model_catalog: catalog,
    generation: gen
  });
  if (!snapshot.fence || snapshot.fence !== expected.fence) {
    throw new ProtocolError("target_active", "This worker changed while the menu was open. Reopen and try again.");
  }
  assertCatalogWritable(row.model_catalog_json, catalog);
  if (expected.room_id !== undefined) {
    const room = commands.peekRoomForPath({ context_path: spec.cwd }).room;
    if (!room || room.room_id !== expected.room_id) {
      throw new ProtocolError("target_active", "The worker no longer belongs to that room.");
    }
    if (room.archived_at) throw new ProtocolError("room_archived", "The room is archived.");
    if (room.lifecycle === "down") throw new ProtocolError("room_down", "The room is down. Reopen it first.");
    if (room.lifecycle || room.move === "moving" || room.move === "moved") {
      throw new ProtocolError("room_closing", "The room is closing or moving. Try again when it is open.");
    }
  }
  if (expected.keeper_inbox !== undefined) {
    if (!spec.keeper?.alias) {
      throw new ProtocolError("target_active", "This worker is not a managed keeper.");
    }
    const keeper = commands.listKeepers({ conversationTokens: true }).find((entry) => entry.alias === spec.keeper!.alias);
    if (!keeper || keeper.conversation_inbox !== expected.keeper_inbox) {
      throw new ProtocolError("target_active", "This keeper changed while the menu was open. Reopen and try again.");
    }
    const member = env.members.find((m) =>
      m.keeper && m.id === keeper.agent_id && m.harness === spec.harness && m.session === (gen?.session_id ?? null) && m.inbox
    );
    if (!member?.inbox) {
      throw new ProtocolError("target_active", "This keeper changed while the menu was open. Reopen and try again.");
    }
    return { ...expected, keeper_inbox: member.inbox };
  }
  return expected;
}

function assertTargetedCatalogsWritable(store: ServerStore, workerIds: readonly string[]): void {
  for (const workerId of workerIds) {
    const row = store.worker(workerId);
    if (!row) continue;
    const catalog = parseWorkerModelCatalog(row.model_catalog_json);
    assertCatalogWritable(row.model_catalog_json, catalog);
  }
}

function stripExpectedFromResult<T extends { edit?: PortalModelEdit }>(result: T): T {
  if (!result.edit || !("expected" in result.edit)) return result;
  const { expected: _expected, ...restEdit } = result.edit;
  return { ...result, edit: restEdit };
}

export function previewPortalModels(
  commands: TalkingStickCommands,
  dataDir: string,
  scope: ModelScope,
  edit: PortalModelEdit = {}
) {
  const { available, dbPath } = readServerAvailability(dataDir, "harness" in scope ? scope.harness : undefined);
  const store = new ServerStore(dbPath);
  try {
    return store.transaction(() => {
      const env = modelEnvironment(dataDir, available);
      const normalizedEdit = edit.expected
        ? { ...edit, expected: validateExpectedTarget(store, commands, env, scope, edit.expected) }
        : edit;
      return stripExpectedFromResult(previewModels(store, env, scope, normalizedEdit));
    });
  } finally {
    store.close();
  }
}

export function applyPortalModels(
  commands: TalkingStickCommands,
  dataDir: string,
  operator: DerivedIdentity,
  scope: ModelScope,
  edit: PortalModelEdit,
  confirmation: string,
  at: string
) {
  if (!operator.agent_id.startsWith("human:")) {
    throw new ProtocolError("operator_only", "Only the operator can apply model plans from the portal.");
  }
  if (!confirmation || typeof confirmation !== "string") {
    throw new ProtocolError("invalid_input", "Confirmation token is required.");
  }
  const { available, dbPath } = readServerAvailability(dataDir, "harness" in scope ? scope.harness : undefined);
  const store = new ServerStore(dbPath);
  try {
    return store.transaction(() => {
      const env = () => modelEnvironment(dataDir, available);
      const currentEnv = env();
      const normalizedEdit = edit.expected
        ? { ...edit, expected: validateExpectedTarget(store, commands, currentEnv, scope, edit.expected) }
        : edit;
      const preview = previewModels(store, currentEnv, scope, normalizedEdit);
      if (preview.confirmation === confirmation) {
        const eligibleIds = preview.targets.filter((t) => t.reason === null && t.timing !== null).map((t) => t.worker);
        assertTargetedCatalogsWritable(store, eligibleIds);
      }
      return stripExpectedFromResult(applyModels(store, env, scope, normalizedEdit, confirmation, operator.agent_id, at));
    });
  } finally {
    store.close();
  }
}

export function portalModelResults(dataDir: string, confirmation: string) {
  if (!confirmation || typeof confirmation !== "string") {
    throw new ProtocolError("invalid_input", "Confirmation token is required.");
  }
  const { dbPath } = readServerAvailability(dataDir);
  const store = new ServerStore(dbPath);
  try {
    return stripExpectedFromResult(modelResults(store, confirmation));
  } finally {
    store.close();
  }
}

export function refreshPortalModelCatalog(
  dataDir: string,
  operator: DerivedIdentity,
  workerId: string,
  fence: string
): { status: "pending"; worker_id: string } {
  if (!operator.agent_id.startsWith("human:")) {
    throw new ProtocolError("operator_only", "Only the operator can refresh a worker's model catalog.");
  }
  const { running, hasCatalogV1, dbPath } = readServerAvailability(dataDir);
  if (!running) {
    throw new ProtocolError("target_active", "The rooms server is not running. Start it to refresh live catalogs.");
  }
  if (!hasCatalogV1) {
    throw new ProtocolError(
      "daemon_upgrade_required",
      "Upgrade and restart the rooms server to enable live harness catalog refresh (missing model_catalog_v1)."
    );
  }
  const store = new ServerStore(dbPath);
  try {
    return requestCatalogRefresh(store, workerId, fence);
  } finally {
    store.close();
  }
}
