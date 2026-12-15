import { capabilitiesFor, catalogId } from "./adapters/catalog.js";
import { createHash } from "node:crypto";
import { ProtocolError } from "../errors.js";
import type { Harness, WorkerSpec } from "./adapter.js";
import { parseWorkerModelCatalog, parseWorkerModelChange, type ServerStore, type WorkerModelChangeState } from "./state.js";
import { buildWorkerModelSnapshot, catalogBindingDigest, modelProviderPrefix, unsupportedModelVariant,
  type WorkerModelSnapshot } from "./worker-model.js";

export type ModelScope = { worker: string } | { harness: Harness };
export interface ModelEdit {
  model?: string | null;
  effort?: string | null;
  except?: string[];
  retry?: string;
  expected?: { worker_id: string; fence: string; room_id?: string; keeper_inbox?: string; contributing_rooms?: string[] };
}
export interface ModelMembership {
  id: string;
  harness: string;
  session: string | null;
  room: string;
  keeper: boolean;
  inbox?: string;
  blocked?: string;
}
export interface ModelEnvironment {
  members: ModelMembership[];
  available: boolean;
  blocked(cwd: string): string | null;
}
interface Target {
  worker: string;
  keeper: boolean;
  harness: string;
  session: string | null;
  generation: number | null;
  rooms: string[];
  snapshot: WorkerModelSnapshot | null;
  reason: string | null;
  timing: "next_turn" | "when_idle" | null;
  target_model?: string | null;
  target_effort?: string;
  overrides?: string[];
  state: string;
}
export interface ModelPlan {
  scope: ModelScope;
  edit: ModelEdit;
  targets: Target[];
  confirmation: string | null;
}
export function modelDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function roomBinding(env: ModelEnvironment, spec: WorkerSpec, session: string): string {
  return modelDigest([env.blocked(spec.cwd), env.members.filter(m => m.harness === spec.harness && m.session === session)
    .map(m => [m.id, m.room, m.keeper, m.blocked, m.inbox]).sort()]);
}
function invalid(message: string): never {
  throw new ProtocolError("invalid_input", message);
}

function resolve(target: Target, edit: ModelEdit, caps: ReturnType<typeof capabilitiesFor>): string | null {
  const s = target.snapshot!;
  const observed = s.thread_source === "observed" ? s.thread : null;
  const model = edit.model === undefined ? observed : edit.model ?? s.default_model;
  if (!model) return edit.model === null ? "No verified default model" : "Current model unknown";
  let choice = s.choices.find(c => c.id === model);
  const compound = caps.effort === "compound";
  if (edit.model === null && !s.catalog?.reset_model) return "Model reset unsupported";
  if (compound && edit.effort !== undefined) {
    const base = choice?.base_model ?? model;
    if (edit.effort === null) return "No verified effort reset";
    if (edit.model !== undefined && choice?.effort && choice.effort !== edit.effort) return "Conflicting compound model";
    choice = s.choices.find(c => c.base_model === base && c.effort === edit.effort);
  }
  // Claude can advertise a concrete default under an alias.
  const reset = caps.reset === "native" && edit.model === null;
  if (!choice && !reset) return "Model or effort combination absent from live catalog";
  if (choice?.applies_live === false) return "Requires a provider change outside the live session";
  if (unsupportedModelVariant(choice?.variant)) return "Unsupported variant";
  const pin = s.configured_effort;
  const effort = edit.effort === null ? choice?.default_effort : edit.effort;
  if (edit.effort !== undefined) {
    if (!effort || !choice?.efforts?.includes(effort) || !choice.settings?.some(setting =>
      setting.id === "effort" && setting.writable && setting.values.some(value => value.id === effort)) ||
      (edit.effort === null && !s.catalog?.reset_effort)) {
      return "Effort or reset unsupported for this model";
    }
    if (edit.model === undefined && s.configured && s.configured !== observed) return "Model pin differs from observed session";
    target.target_effort = effort;
  } else if (pin && (compound ? choice?.effort !== pin : !choice?.efforts?.includes(pin))) {
    return "Incompatible effort pin. Specify both axes";
  }
  if (compound && choice?.effort && edit.effort === undefined && s.thread_effort && choice.effort !== s.thread_effort) {
    return "Compound ID changes effort. Specify both axes";
  }
  target.target_model = reset ? null : choice!.id;
  const overrides: string[] = [];
  if (s.configured && edit.model !== undefined && edit.model !== s.configured) overrides.push("model");
  if (pin && edit.effort !== undefined && edit.effort !== pin) overrides.push("effort");
  target.overrides = overrides;
  if ((edit.model === undefined || (s.configured === edit.model && observed === (choice?.resolved_model ?? model))) &&
      (edit.effort === undefined || (pin === edit.effort && s.thread_effort === effort))) return "Already applied";
  return null;
}

type Intent = { worker: string; change: WorkerModelChangeState };
/** One read of every worker and its latest generation, shared by every plan prepared from it. */
export interface ModelContext {
  workers: Array<{ row: ReturnType<ServerStore["workers"]>[number]; spec: WorkerSpec;
    gen: ReturnType<ServerStore["latestGeneration"]> }>;
}
export function loadModelContext(store: ServerStore): ModelContext {
  return { workers: store.workers().map(row => ({ row, spec: JSON.parse(row.spec_json) as WorkerSpec,
    gen: store.latestGeneration(row.worker_id) })) };
}
/** Busy and idle are scheduling state: a queued next-turn plan waits through either, so neither invalidates consent. */
function consentState(state: string): string {
  return state === "busy" || state === "idle" ? "live" : state;
}
export function prepareModelPlan(store: ServerStore, env: ModelEnvironment, scope: ModelScope, edit: ModelEdit,
  context: ModelContext = loadModelContext(store)) {
  const targets: Target[] = [];
  const intents: Intent[] = [];
  const bindings: unknown[] = [];
  if (("worker" in scope) === ("harness" in scope)) invalid("Select exactly one scope.");
  if (Object.keys(edit).some(key => !["model", "effort", "except", "retry", "expected"].includes(key))) {
    invalid("Unsupported model setting.");
  }
  const contributing = edit.expected?.contributing_rooms;
  if (contributing !== undefined && (!Array.isArray(contributing) || contributing.some(room => typeof room !== "string" || !room))) {
    invalid("Invalid contributing rooms.");
  }
  const changing = edit.model !== undefined || edit.effort !== undefined;
  for (const value of [edit.model, edit.effort]) {
    if (value != null && !catalogId(value)) invalid("Invalid model or effort.");
  }
  const retry = edit.retry ? receipt(store, edit.retry) : null;
  if (edit.retry && !retry) invalid("Unknown prior confirmation.");
  if (retry && (modelDigest(retry.scope) !== modelDigest(scope) || retry.edit.model !== edit.model ||
    retry.edit.effort !== edit.effort)) invalid("Retry must use the original scope and settings.");
  const workers = context.workers;
  const sessions = new Set<string>();
  for (const { row, spec, gen } of workers) {
    const worker = row.worker_id;
    if ("worker" in scope ? worker !== scope.worker : spec.harness !== scope.harness) continue;
    const session = gen?.session_id ?? null;
    if (session) sessions.add(JSON.stringify([spec.harness, session]));
    const members = env.members.filter(m => session && m.session === session && m.harness === spec.harness);
    const rooms = [...new Set(members.map(m => m.room))].sort();
    const change = parseWorkerModelChange(row.model_change_json);
    const catalog = parseWorkerModelCatalog(row.model_catalog_json);
    const snapshot = buildWorkerModelSnapshot({ ...row, harness: spec.harness, configured_model: spec.model ?? null,
      configured_effort: spec.effort ?? null, model_change: change, model_catalog: catalog, generation: gen });
    if (edit.expected && (!("worker" in scope) || edit.expected.worker_id !== worker || edit.expected.fence !== snapshot.fence ||
        (edit.expected.room_id && !rooms.includes(edit.expected.room_id)) ||
        (edit.expected.contributing_rooms ?? []).some(room => !rooms.includes(room)) ||
        (edit.expected.keeper_inbox && !members.some(m => m.keeper && m.inbox === edit.expected!.keeper_inbox)))) {
      invalid("Displayed worker or membership changed. Preview again.");
    }
    const t: Target = { worker, session, harness: spec.harness, keeper: Boolean(spec.keeper), generation: gen?.generation ?? null,
      rooms: rooms.length ? rooms : [spec.cwd], snapshot, reason: null, timing: null,
      state: row.desired !== "running" ? row.desired : gen?.state ?? "unknown" };
    targets.push(t);
    const specHash = modelDigest(row.spec_json);
    const roomHash = roomBinding(env, spec, session ?? "");
    const digest = catalogBindingDigest(catalog);
    bindings.push([worker, snapshot.fence, specHash, roomHash, row.hold_reason, row.restart_next, snapshot.thread,
      snapshot.thread_source, snapshot.thread_effort, change?.request_id, change?.status]);
    const reason = edit.except?.includes(worker) ? "Explicit exception"
      : retry && (!retry.workers.includes(worker) || change?.request_id !== edit.retry || change?.status !== "failed")
        ? "Outside outstanding failures"
      : row.hold_reason ? "Held: " + row.hold_reason
      : row.desired !== "running" ? "Worker " + row.desired
      : !gen || gen.ended_at || !session ? "No live session"
      : row.restart_next || row.fresh_next ? "Restart pending"
      : !["idle", "busy"].includes(gen.state) ? "Worker " + gen.state
      : workers.some(w => w.row !== row && w.spec.harness === spec.harness && w.gen?.session_id === session && !w.gen.ended_at)
        ? "Ambiguous session ownership"
      : change && ["queued", "applying"].includes(change.status) ? "Pending model change"
      : !env.available ? "Requires a running server with catalog v1. Upgrade or activate the Shrooms worker server"
      : !snapshot.supported ? snapshot.unsupported_reason ?? "Unsupported harness"
      : catalog?.refresh_status && catalog.refresh_status !== "fresh" ? "Catalog refresh required"
      : !catalog || !digest || !catalog.models.length ? "No live catalog"
      : members.find(m => m.blocked)?.blocked ?? env.blocked(spec.cwd);
    t.reason = reason ?? (changing ? resolve(t, edit, capabilitiesFor(spec.harness, catalog)) : null);
    if (t.reason || !changing || !gen || !session || !catalog || !digest) continue;
    const model = t.target_model ?? null;
    if (catalog.allowed_providers && !catalog.allowed_providers.includes(modelProviderPrefix(model) ?? "")) {
      t.reason = "Provider outside the current session policy";
      continue;
    }
    if (edit.model === null && unsupportedModelVariant(catalog.default_variant)) {
      t.reason = "Unsupported default variant";
      continue;
    }
    t.timing = snapshot.catalog!.timing;
    intents.push({ worker, change: {
      mode: "next_turn", status: "queued", requested_model: edit.model === undefined ? model : edit.model,
      target_model: model, previous_model: spec.model ?? null,
      expected_resolved_model: catalog.models.find(c => c.id === model)?.resolved_model ?? model ?? catalog.default_model,
      requested_effort: edit.effort, target_effort: t.target_effort,
      plan: { generation: gen.generation, session, desired_version: row.desired_version, catalog: digest,
        spec_hash: specHash, rooms_hash: roomHash, observed: gen.thread_model, effort: gen.thread_effort ?? null, model_omitted: edit.model === undefined },
      error: null, actor: "", requested_at: "", updated_at: "", request_id: "", revision: row.model_revision + 1,
      applying_generation: null, applying_turn_id: null, applied_generation: null, applying_phase: null
    } });
  }
  if ("worker" in scope && !targets.length) invalid("No such managed worker.");
  for (const id of edit.except ?? []) if (!targets.some(t => t.worker === id)) invalid("Unknown exception: " + id);
  const external = new Map<string, Target>();
  for (const m of env.members) {
    if (!("harness" in scope) || m.harness !== scope.harness || sessions.has(JSON.stringify([m.harness, m.session]))) continue;
    const key = JSON.stringify([m.harness, m.session ?? [m.id, m.room]]);
    const previous = external.get(key);
    if (previous) {
      if (!previous.rooms.includes(m.room)) previous.rooms.push(m.room);
      continue;
    }
    external.set(key, { worker: m.id, session: m.session, generation: null, keeper: m.keeper, harness: m.harness, rooms: [m.room],
      reason: "External session", timing: null, state: "external", snapshot: null });
  }
  targets.push(...external.values());
  targets.sort((a, b) => a.worker.localeCompare(b.worker));
  const confirmation = intents.length ? modelDigest([scope, edit.expected, edit.model, edit.model !== undefined, edit.effort,
    edit.effort !== undefined, edit.retry, bindings, targets.map(({snapshot, ...t}) => ({ ...t, state: consentState(t.state) }))]) : null;
  return { plan: { scope, edit, targets, confirmation }, intents };
}

export function previewModels(store: ServerStore, env: ModelEnvironment, scope: ModelScope, edit: ModelEdit = {}): ModelPlan {
  return store.transaction(() => prepareModelPlan(store, env, scope, edit).plan);
}

interface Receipt { scope: ModelScope; edit: ModelEdit; workers: string[] }
function receipt(store: ServerStore, id: string): Receipt | null {
  const row = store.db.prepare("SELECT detail FROM audit WHERE action = 'models_confirmed' AND json_extract(detail,'$.id') = ?")
    .get(id) as { detail: string } | undefined;
  return row ? JSON.parse(row.detail) as Receipt : null;
}

export function modelResults(store: ServerStore, id: string) {
  const prior = receipt(store, id);
  if (!prior) invalid("Unknown confirmation.");
  return { id, ...prior, results: prior.workers.map(worker => {
    const row = store.worker(worker);
    const change = parseWorkerModelChange(row?.model_change_json);
    return { worker, status: change?.request_id === id ? change.status : "superseded",
      error: change?.request_id === id ? change.error : null };
  }) };
}

/** Previously admitted confirmation receipts with full scope/edit metadata, in one pass over the audit log. */
export function modelReceipts(store: ServerStore, ids: readonly string[]): Map<string, Receipt> {
  const found = new Map<string, Receipt>();
  if (!ids.length) return found;
  const rows = store.db.prepare(`SELECT json_extract(detail,'$.id') AS id, detail FROM audit WHERE action = 'models_confirmed'
    AND json_extract(detail,'$.id') IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as Array<{ id: string; detail: string }>;
  for (const row of rows) {
    if (!found.has(row.id)) {
      try { found.set(row.id, JSON.parse(row.detail) as Receipt); } catch { /* ignore malformed audit rows */ }
    }
  }
  return found;
}

/** One write transaction. Only queue intents. The normal idle/turn path owns all adapter writes. */
export function applyModels(store: ServerStore, environment: () => ModelEnvironment, scope: ModelScope,
  edit: ModelEdit, id: string, actor: string, at: string,
  options: { context?: ModelContext; beforeWrite?: (plan: ModelPlan) => void } = {}) {
  return store.transaction(() => {
    const prior = receipt(store, id);
    if (prior && (modelDigest(prior.scope) !== modelDigest(scope) || prior.edit.model !== edit.model ||
        modelDigest(prior.edit.expected ?? null) !== modelDigest(edit.expected ?? null) || prior.edit.effort !== edit.effort || prior.edit.retry !== edit.retry ||
        modelDigest(prior.edit.except ?? []) !== modelDigest(edit.except ?? []))) invalid("Confirmation belongs to a different request.");
    if (!prior) {
      const { plan, intents } = prepareModelPlan(store, environment(), scope, edit, options.context);
      if (!id || plan.confirmation !== id) invalid("Preview changed. Inspect the current targets and confirm again.");
      options.beforeWrite?.(plan);
      for (const { worker, change } of intents) {
        store.updateWorkerModelChange(worker, { ...change, request_id: id, actor, requested_at: at, updated_at: at });
      }
      store.audit(at, actor, "models_confirmed", null, { id, scope, edit, workers: intents.map(i => i.worker) });
    }
    return modelResults(store, id);
  });
}
