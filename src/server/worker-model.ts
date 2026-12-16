import { capabilitiesFor, describeModel, catalogId } from "./adapters/catalog.js";
import type { CatalogCapabilities, ModelSetting } from "./adapter.js";
import { createHash } from "node:crypto";
import { ProtocolError } from "../errors.js";
import type { Harness, WorkerModelCatalog, WorkerModelOption, WorkerSpec } from "./adapter.js";
import {
  parseWorkerModelCatalog, parseWorkerModelChange,
  type DesiredState, type GenerationRow, type GenerationState, type HoldReason,
  type ModelChangeMode, type ServerStore, type WorkerModelChangeState, type WorkerRow
} from "./state.js";

export type WorkerModelActionMode = ModelChangeMode | "cancel_queued";

export type WorkerModelTimingKind =
  | "now"
  | "next_turn"
  | "next_start"
  | "restart_same_session"
  | "restart_fresh";

export interface WorkerModelModeOption {
  mode: ModelChangeMode;
  applies: WorkerModelTimingKind;
  label: string;
  timing: string;
  continuity: string;
  enabled: boolean;
  reason: string | null;
  requires_confirmation: boolean;
  warning: string | null;
}

export interface WorkerModelSnapshot {
  catalog?: {
    version: 1;
    digest: string;
    fetched_at: string;
    refresh_status: NonNullable<WorkerModelCatalog["refresh_status"]>;
    refresh_error: string | null;
    refresh_mode: CatalogCapabilities["refresh_mode"];
    timing: CatalogCapabilities["timing"];
    reset_model: boolean;
    reset_effort: boolean;
    settings: ModelSetting[];
  };
  configured_effort?: string | null;
  thread_effort?: string | null;
  default_effort?: string | null;
  worker_id: string | null;
  configured: string | null;
  thread: string | null;
  thread_source: "observed" | "configured" | "unknown";
  last_turn: string | null;
  last_turn_source: "observed" | "rerouted" | null;
  default_model: string | null;
  /** True when resetting to default sends the concrete default model id and pins the thread to it. */
  default_pinned?: boolean;
  choices: WorkerModelOption[];
  catalog_fetched_at: string | null;
  supported: boolean;
  unsupported_reason: string | null;
  modes: WorkerModelModeOption[];
  change: WorkerModelChangeState | null;
  fence: string | null;
  revision: number;
}

const HARNESS_LABELS: Record<Harness, string> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode"
};

/** Deterministic digest of live catalog alias/default/provider/live-eligibility bindings so drift invalidates stale fences. */
export function catalogBindingDigest(catalog: WorkerModelCatalog | null | undefined): string | null {
  if (!catalog) return null;
  // Current values can echo a write. Only the descriptor belongs to the catalog.
  // Observed model and effort are fenced separately by the plan.
  const descriptors = (settings?: ModelSetting[]) =>
    settings?.map(({ current_id: _current, ...descriptor }) => descriptor);
  const payload = JSON.stringify([
    catalog.account_binding, catalog.capabilities, descriptors(catalog.settings),
    catalog.default_model ?? null,
    Boolean(catalog.default_pinned),
    catalog.default_variant ?? null,
    catalog.allowed_providers ? [...catalog.allowed_providers].sort() : null,
    catalog.models.map((entry) => [
      entry.id, entry.label, entry.description, descriptors(entry.settings), entry.is_default,
      entry.resolved_model ?? null,
      entry.variant ?? null,
      entry.applies_live ?? true,
      entry.base_model, entry.effort, entry.default_effort, entry.efforts
    ])
  ]);
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/** Exact single-target fence covering worker incarnation, desired version, model revision, generation, session and catalog bindings. */
export function workerModelFingerprint(input: {
  worker_id: string;
  created_at: string;
  desired_version: number;
  model_revision: number;
  generation: number | null;
  session_id: string | null;
  catalog_digest?: string | null;
}): string {
  const payload = JSON.stringify([
    input.worker_id,
    input.created_at,
    input.desired_version,
    input.model_revision,
    input.generation,
    input.session_id,
    input.catalog_digest ?? null
  ]);
  return createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

export function externalModelSnapshot(
  reason = "External session — shrooms cannot inspect or switch its model."
): WorkerModelSnapshot {
  return {
    worker_id: null,
    configured: null,
    thread: null,
    thread_source: "unknown",
    last_turn: null,
    last_turn_source: null,
    default_model: null,
    choices: [],
    catalog_fetched_at: null,
    supported: false,
    unsupported_reason: reason,
    modes: [],
    change: null,
    fence: null,
    revision: 0
  };
}

export function codexModelSwitchingSupported(): boolean {
  return process.platform !== "win32";
}

export function claudeModelSwitchingSupported(): boolean {
  return process.platform !== "win32";
}

export function opencodeModelSwitchingSupported(): boolean {
  return process.platform === "darwin" || process.platform === "linux";
}

export function grokModelSwitchingSupported(): boolean {
  return process.platform !== "win32";
}

export function antigravityModelSwitchingSupported(): boolean {
  return process.platform !== "win32";
}

export function workerModelSwitchingSupported(harness: Harness): boolean {
  if (harness === "codex") return codexModelSwitchingSupported();
  if (harness === "claude") return claudeModelSwitchingSupported();
  if (harness === "opencode") return opencodeModelSwitchingSupported();
  if (harness === "grok") return grokModelSwitchingSupported();
  if (harness === "antigravity") return antigravityModelSwitchingSupported();
  return false;
}

export function requiredModelCapability(
  harness: string
): "worker_model" | "worker_model_claude" | "worker_model_opencode" | "worker_model_grok" | "worker_model_antigravity" {
  if (harness === "claude") return "worker_model_claude";
  if (harness === "opencode") return "worker_model_opencode";
  if (harness === "grok") return "worker_model_grok";
  if (harness === "antigravity") return "worker_model_antigravity";
  return "worker_model";
}

export function modelUpgradeMessage(harness: string | null | undefined): string {
  if (harness === "claude") return "Restart the rooms server to enable live Claude model switching.";
  if (harness === "opencode") return "Restart the rooms server to enable live OpenCode model switching.";
  if (harness === "grok") return "Restart the rooms server to enable live Grok model switching.";
  if (harness === "antigravity") return "Restart the rooms server to enable live Antigravity model switching.";
  return "Restart the rooms server to enable live worker model switching.";
}

/** Extracts the provider prefix from a `providerID/modelID` identifier, or null if not provider-scoped. */
export function modelProviderPrefix(modelId: string | null | undefined): string | null {
  if (!modelId) return null;
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return null;
  return modelId.slice(0, slash);
}

/** Returns the unsupported variant string if a catalog binding deviates from the default-only invariant. */
export function unsupportedModelVariant(variant: string | null | undefined): string | null {
  if (variant == null || variant === "default") return null;
  return variant;
}

export interface WorkerModelSnapshotInput {
  configured_effort?: string | null;
  worker_id: string;
  harness: Harness;
  created_at: string;
  configured_model: string | null;
  desired: DesiredState;
  desired_version: number;
  hold_reason: HoldReason | null;
  restart_next: number;
  model_revision: number;
  model_change: WorkerModelChangeState | null;
  model_catalog: WorkerModelCatalog | null;
  generation: {
    generation: number;
    state: GenerationState;
    session_id: string | null;
    ended_at: string | null;
    thread_effort?: string | null;
    thread_model: string | null;
    thread_model_source: "observed" | "configured" | "unknown" | null;
    last_turn_model: string | null;
    last_turn_model_source: "observed" | "rerouted" | null;
  } | null;
}

function generationBusyReason(state: GenerationState | null | undefined): string | null {
  if (!state) return null;
  if (state === "busy" || state === "awaiting_approval") {
    return "Worker is busy. Wait for the current turn to finish before switching models.";
  }
  if (state === "starting" || state === "retrying") {
    return "Worker is still starting. Wait until it is idle before switching models.";
  }
  if (state === "disconnected" || state === "unknown") {
    return "Worker state is ambiguous. Wait for it to settle before switching models.";
  }
  if (state === "auth_required" || state === "wrong_auth_mode") {
    return "Worker needs sign-in before switching models.";
  }
  return null;
}

export function buildWorkerModelSnapshot(input: WorkerModelSnapshotInput): WorkerModelSnapshot {
  const liveGen = input.generation && input.generation.ended_at === null ? input.generation : null;
  const observedThread = liveGen?.thread_model ?? null;
  const thread = observedThread ?? input.configured_model ?? null;
  const thread_source: "observed" | "configured" | "unknown" = observedThread
    ? (liveGen?.thread_model_source ?? "observed")
    : input.configured_model ? "configured" : "unknown";
  const last_turn = liveGen?.last_turn_model ?? null;
  const last_turn_source = last_turn ? (liveGen?.last_turn_model_source ?? "observed") : null;
  const catalog = input.model_catalog;
  const caps = capabilitiesFor(input.harness, catalog);
  const choices = catalog?.models.filter(m => catalogId(m.id)).map(m => describeModel(m, caps)) ?? [];
  const info: WorkerModelSnapshot["catalog"] = catalog ? {
    version: 1, digest: catalogBindingDigest(catalog)!, fetched_at: catalog.fetched_at,
    refresh_status: !liveGen ? "stale" : catalog.refresh_status ?? "fresh", refresh_error: catalog.refresh_error ?? null,
    refresh_mode: !liveGen ? "unsupported" : caps.refresh_mode,
    timing: caps.timing, reset_model: caps.reset !== "unsupported" && !!catalog.default_model,
    reset_effort: caps.effort === "turn" && choices.some(c => !!c.default_effort),
    settings: (catalog.settings ?? []).map(s => ({ ...s, writable: false }))
  } : undefined;
  const effort = caps.effort !== "unsupported" || input.configured_effort ? {
    configured_effort: input.configured_effort ?? catalog?.models.find(m => m.id === input.configured_model)?.effort ?? null,
    thread_effort: liveGen?.thread_effort ?? null,
    default_effort: catalog?.models.find(m => m.id === thread)?.default_effort ?? null
  } : {};
  const fence = workerModelFingerprint({
    worker_id: input.worker_id,
    created_at: input.created_at,
    desired_version: input.desired_version,
    model_revision: input.model_revision,
    generation: input.generation?.generation ?? null,
    session_id: input.generation?.session_id ?? null,
    catalog_digest: catalogBindingDigest(catalog)
  });

  if (!workerModelSwitchingSupported(input.harness)) {
    const label = HARNESS_LABELS[input.harness] ?? input.harness;
    return {
      worker_id: input.worker_id,
      configured: input.configured_model,
      ...effort,
      thread,
      thread_source,
      last_turn,
      last_turn_source,
      default_model: catalog?.default_model ?? null,
      choices, ...(info ? { catalog: info } : {}),
      catalog_fetched_at: catalog?.fetched_at ?? null,
      supported: false,
      unsupported_reason: `Managed ${label} model switching is unavailable on this platform.`,
      modes: [],
      change: input.model_change,
      fence,
      revision: input.model_revision
    };
  }

  const running = input.desired === "running" && liveGen !== null;
  const stopped = input.desired !== "running" && liveGen === null;
  let globalBlock: string | null = null;
  if (input.restart_next) globalBlock = "Worker is already restarting.";
  else if (input.model_change?.status === "applying") globalBlock = "A model change is already being applied. Wait for it to settle.";
  else if (input.hold_reason) globalBlock = "Resolve the worker hold before switching models.";
  else if (liveGen) globalBlock = generationBusyReason(liveGen.state);
  else if (input.desired === "running") globalBlock = "Worker is starting. Wait until it is idle before switching models.";

  if (catalog?.refresh_status && catalog.refresh_status !== "fresh") globalBlock ??= "Refresh the stale model catalog.";
  const nextTurnReason = globalBlock;
  const sameSessionReason = globalBlock
    ?? (!running ? "Worker is not running. Use next start instead." : null)
    ?? (!liveGen?.session_id ? "No resumable session id yet." : null);
  const freshReason = globalBlock
    ?? (!running ? "Worker is not running. Use next start instead." : null);

  const immediateHarness = caps.timing === "when_idle";
  const defaultPinned = Boolean(
    catalog?.default_model &&
    (catalog.default_pinned || caps.reset === "pinned")
  );
  const modes: WorkerModelModeOption[] = [
    {
      mode: "next_turn",
      applies: stopped ? "next_start" : immediateHarness ? "now" : "next_turn",
      label: stopped ? "Next start" : immediateHarness ? "Now" : "Next turn",
      timing: stopped ? "Applies when the worker starts"
        : immediateHarness ? "Changes the thread now" : "Applies on the next turn",
      continuity: stopped ? "Keeps saved conversation"
        : immediateHarness ? "same session · no restart" : "Keeps this session · no restart",
      enabled: nextTurnReason === null,
      reason: nextTurnReason,
      requires_confirmation: false,
      warning: null
    },
    {
      mode: "restart_same_session",
      applies: "restart_same_session",
      label: "Restart (same session)",
      timing: "Graceful restart now",
      continuity: "Keeps this conversation and queued work",
      enabled: sameSessionReason === null,
      reason: sameSessionReason,
      requires_confirmation: true,
      warning: null
    },
    {
      mode: "restart_fresh",
      applies: "restart_fresh",
      label: "New session",
      timing: "Restart into a new session now",
      continuity: "Starts a brand-new conversation",
      enabled: freshReason === null,
      reason: freshReason,
      requires_confirmation: true,
      warning: "Starts a brand-new conversation and clears prior session context."
    }
  ];

  return {
    worker_id: input.worker_id,
    configured: input.configured_model,
    ...effort,
    thread,
    thread_source,
    last_turn,
    last_turn_source,
    default_model: catalog?.default_model ?? null,
    ...(defaultPinned ? { default_pinned: true } : {}),
    choices, ...(info ? { catalog: info } : {}),
    catalog_fetched_at: catalog?.fetched_at ?? null,
    supported: true,
    unsupported_reason: null,
    modes,
    change: input.model_change,
    fence,
    revision: input.model_revision
  };
}

export interface RequestWorkerModelChangeInput {
  worker_id: string;
  /** Target model id, or null to reset to the harness default. Ignored when mode is "cancel_queued". */
  model: string | null;
  mode: WorkerModelActionMode;
  /** Exact fence token from the inspected snapshot, or null only for CLI direct invocation that builds its own fence right before calling. */
  fence: string;
  request_id: string;
  actor: string;
  at: string;
  roomCheck?: (cwd: string) => void;
}

export interface RequestWorkerModelChangeResult {
  worker_id: string;
  harness: Harness;
  mode: WorkerModelActionMode;
  running: boolean;
  applies_immediately: boolean;
  change: WorkerModelChangeState | null;
  configured_model: string | null;
  desired_version: number;
  model_revision: number;
  restart_pending: boolean;
  fence: string;
}

function validateModelName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\r\n\t\0]/.test(trimmed) || /\s/.test(trimmed)) {
    throw new ProtocolError("invalid_input", "Model name must be a non-empty identifier without whitespace.");
  }
  return trimmed;
}

function liveGenerationForWorker(store: ServerStore, workerId: string): GenerationRow | null {
  const latest = store.latestGeneration(workerId);
  return latest && latest.ended_at === null ? latest : null;
}

export function requestWorkerModelChange(
  store: ServerStore,
  input: RequestWorkerModelChangeInput
): RequestWorkerModelChangeResult {
  return store.transaction(() => {
    const worker: WorkerRow | null = store.worker(input.worker_id);
    if (!worker) throw new ProtocolError("invalid_input", `No worker named ${input.worker_id}.`);
    const latest = store.latestGeneration(input.worker_id);
    const catalog = parseWorkerModelCatalog(worker.model_catalog_json);
    if (latest && !latest.ended_at && input.mode === "next_turn" && catalog?.refresh_status && catalog.refresh_status !== "fresh") {
      throw new ProtocolError("invalid_input", "Refresh the stale model catalog.");
    }
    const catalogDigest = catalogBindingDigest(catalog);
    const currentFence = workerModelFingerprint({
      worker_id: worker.worker_id,
      created_at: worker.created_at,
      desired_version: worker.desired_version,
      model_revision: worker.model_revision,
      generation: latest?.generation ?? null,
      session_id: latest?.session_id ?? null,
      catalog_digest: catalogDigest
    });
    if (input.fence !== currentFence) {
      throw new ProtocolError("target_active", "The worker changed since you opened it. Refresh and try again.");
    }

    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    if (!workerModelSwitchingSupported(spec.harness)) {
      const label = HARNESS_LABELS[spec.harness] ?? spec.harness;
      throw new ProtocolError("unsupported", `Managed ${label} model switching is unavailable on this platform.`);
    }

    input.roomCheck?.(spec.cwd);

    const existingChange = parseWorkerModelChange(worker.model_change_json);
    const liveGen = liveGenerationForWorker(store, input.worker_id);

    if (input.mode === "cancel_queued") {
      if (existingChange?.status === "applying") {
        throw new ProtocolError("worker_busy", "This model change is already being applied and can no longer be cancelled.");
      }
      if (!existingChange || existingChange.status !== "queued" || existingChange.mode !== "next_turn") {
        throw new ProtocolError("target_active", "There is no queued next-turn model change to cancel.");
      }
      // A queued plan has written nothing to the worker yet, so a busy turn cannot be holding it.
      // Legacy requests already rewrote the pin and still wait for an idle worker.
      const queuedPlanWhileBusy = Boolean(existingChange.plan) && liveGen?.state === "busy";
      if (liveGen && !queuedPlanWhileBusy) {
        const busy = generationBusyReason(liveGen.state);
        if (busy) throw new ProtocolError("worker_busy", busy);
      }
      const revertedSpec: WorkerSpec = { ...spec };
      // A confirmed plan has not written its pin yet. Only legacy requests need a rollback.
      if (!existingChange.plan) {
        if (existingChange.previous_model) revertedSpec.model = existingChange.previous_model;
        else delete revertedSpec.model;
      }
      const nextRevision = worker.model_revision + 1;
      store.db.prepare("UPDATE workers SET spec_json = ?, model_change_json = NULL, model_revision = ? WHERE worker_id = ?")
        .run(existingChange.plan ? worker.spec_json : JSON.stringify(revertedSpec), nextRevision, worker.worker_id);
      store.audit(input.at, input.actor, "worker_model_cancelled", worker.worker_id, {
        request_id: input.request_id,
        cancelled_request_id: existingChange.request_id,
        reverted_to: revertedSpec.model ?? null
      });
      return {
        worker_id: worker.worker_id,
        harness: spec.harness,
        mode: "cancel_queued",
        running: worker.desired === "running" && liveGen !== null,
        applies_immediately: false,
        change: null,
        configured_model: revertedSpec.model ?? null,
        desired_version: worker.desired_version,
        model_revision: nextRevision,
        restart_pending: Boolean(worker.restart_next),
        fence: workerModelFingerprint({
          worker_id: worker.worker_id,
          created_at: worker.created_at,
          desired_version: worker.desired_version,
          model_revision: nextRevision,
          generation: latest?.generation ?? null,
          session_id: latest?.session_id ?? null,
          catalog_digest: catalogDigest
        })
      };
    }

    if (existingChange?.plan && existingChange.status === "queued") {
      throw new ProtocolError("worker_busy", "Cancel the confirmed change before replacing it.");
    }
    if (worker.restart_next) {
      throw new ProtocolError("target_active", "Worker is already restarting.");
    }
    if (existingChange?.status === "applying") {
      throw new ProtocolError("worker_busy", "A model change is already being applied. Wait for it to settle.");
    }
    if (worker.hold_reason) {
      throw new ProtocolError("target_active", "Resolve the worker hold before switching models.");
    }
    if (liveGen) {
      const busy = generationBusyReason(liveGen.state);
      if (busy) throw new ProtocolError("worker_busy", busy);
    } else if (worker.desired === "running") {
      throw new ProtocolError("worker_busy", "Worker is still starting. Wait until it is idle before switching models.");
    }

    const running = worker.desired === "running" && liveGen !== null;
    if ((input.mode === "restart_same_session" || input.mode === "restart_fresh") && !running) {
      throw new ProtocolError("target_active", "Worker is not running. Use next-turn/next-start to set its model while stopped.");
    }
    if (input.mode === "restart_same_session" && !liveGen?.session_id) {
      throw new ProtocolError("target_active", "Worker has no resumable session id yet.");
    }

    const label = HARNESS_LABELS[spec.harness] ?? spec.harness;
    const requestedModel = input.model === null ? null : validateModelName(input.model);
    let targetModel: string | null = requestedModel;
    let expectedResolvedModel: string | null = requestedModel;

    if (requestedModel !== null) {
      if (!catalog || catalog.models.length === 0) {
        throw new ProtocolError(
          "invalid_input",
          `Cannot switch to an explicit model until the worker's live ${label} model list is discovered.`
        );
      }
      const entry = catalog.models.find((item) => item.id === requestedModel);
      if (!entry) {
        throw new ProtocolError("invalid_input", `Model "${requestedModel}" is not in this worker's verified ${label} model list.`);
      }
      const badVariant = unsupportedModelVariant(entry.variant);
      if (badVariant !== null) {
        throw new ProtocolError(
          "invalid_input",
          `Model "${requestedModel}" specifies unsupported variant "${badVariant}"; only the default variant is supported.`
        );
      }
      if (input.mode === "next_turn" && running) {
        if (entry.applies_live === false) {
          throw new ProtocolError(
            "invalid_input",
            `Model "${requestedModel}" requires a restart under this worker's current provider policy.`
          );
        }
        if (catalog.allowed_providers) {
          const provider = modelProviderPrefix(entry.id);
          if (!provider || !catalog.allowed_providers.includes(provider)) {
            throw new ProtocolError(
              "invalid_input",
              `Model "${requestedModel}" requires a restart under this worker's current provider policy.`
            );
          }
        }
      }
      targetModel = entry.id;
      expectedResolvedModel = entry.resolved_model ?? entry.id;
    } else {
      // Never reset without verifying the harness's effective default on any path that
      // writes an explicit model id. For Claude and OpenCode, even fresh restarts require
      // a proved default because startup revalidates the route. For ACP (Grok/Antigravity),
      // restart_fresh may clear spec.model without a wire write (and without claiming a thread model).
      const reset = capabilitiesFor(spec.harness, catalog).reset;
      if (reset === "unsupported") throw new ProtocolError("invalid_input", "Reset is unsupported.");
      const isAcp = reset === "pinned";
      const effectiveDefault = catalog?.default_model ?? null;
      if (!effectiveDefault && (reset === "native" || (reset === "concrete" && !capabilitiesFor(spec.harness, catalog).allow_fresh_clear) || input.mode !== "restart_fresh")) {
        throw new ProtocolError(
          "invalid_input",
          "Cannot reset to default until the harness default model is verified from its live catalog."
        );
      }
      const defaultEntry = effectiveDefault
        ? (catalog?.models.find((item) => item.id === effectiveDefault) ?? null)
        : null;
      if (isAcp && input.mode !== "restart_fresh") {
        if (!catalog || catalog.models.length === 0 || !defaultEntry) {
          throw new ProtocolError(
            "invalid_input",
            `Cannot reset to default until the verified ${label} default model is present in the live model list.`
          );
        }
      }
      const badDefaultVariant = unsupportedModelVariant(catalog?.default_variant) ?? unsupportedModelVariant(defaultEntry?.variant);
      if (badDefaultVariant !== null) {
        throw new ProtocolError(
          "invalid_input",
          `Resetting to default${effectiveDefault ? ` (${effectiveDefault})` : ""} specifies unsupported variant "${badDefaultVariant}"; only the default variant is supported.`
        );
      }
      if (input.mode === "next_turn" && running && effectiveDefault) {
        if (defaultEntry?.applies_live === false) {
          throw new ProtocolError(
            "invalid_input",
            `Resetting to default (${effectiveDefault}) requires a restart under this worker's current provider policy.`
          );
        }
        if (catalog?.allowed_providers) {
          const provider = modelProviderPrefix(effectiveDefault);
          if (!provider || !catalog.allowed_providers.includes(provider)) {
            throw new ProtocolError(
              "invalid_input",
              `Resetting to default (${effectiveDefault}) requires a restart under this worker's current provider policy.`
            );
          }
        }
      }
      // Claude has a verified native "default" reset control that clears the pinned model;
      // ACP restart_fresh clears spec.model with zero wire write (no guessed specifier);
      // Codex, OpenCode, and non-fresh ACP resets send the proved concrete default id.
      if (reset === "native" || (isAcp && input.mode === "restart_fresh")) {
        targetModel = null;
        expectedResolvedModel = reset === "native" ? effectiveDefault : null;
      } else {
        targetModel = effectiveDefault;
        expectedResolvedModel = effectiveDefault;
      }
    }

    if (spec.effort && !catalog?.models.find(m => m.id === targetModel)?.efforts?.includes(spec.effort)) {
      throw new ProtocolError("invalid_input", "The target does not verify the pinned effort. Preview both axes with tt server models.");
    }
    // Preserve the original baseline when replacing an unapplied queued or failed change
    // so A -> B -> C -> cancel always restores A rather than unobserved B.
    const previousModel = existingChange && (existingChange.status === "queued" || existingChange.status === "failed")
      ? existingChange.previous_model
      : (spec.model ?? null);
    const currentObserved = liveGen?.thread_model ?? null;
    if (
      input.mode === "next_turn" &&
      running &&
      existingChange?.status !== "queued" &&
      expectedResolvedModel !== null &&
      currentObserved === expectedResolvedModel &&
      (spec.model ?? null) === requestedModel
    ) {
      throw new ProtocolError("invalid_input", `Worker is already using ${expectedResolvedModel}.`);
    }

    const nextSpec: WorkerSpec = { ...spec };
    if (requestedModel) nextSpec.model = requestedModel;
    else delete nextSpec.model;

    const nextRevision = worker.model_revision + 1;
    const needsRestart = input.mode === "restart_same_session" || input.mode === "restart_fresh";
    const nextDesiredVersion = needsRestart ? worker.desired_version + 1 : worker.desired_version;
    const change: WorkerModelChangeState = {
      request_id: input.request_id,
      revision: nextRevision,
      mode: input.mode,
      requested_model: requestedModel,
      target_model: targetModel,
      expected_resolved_model: expectedResolvedModel,
      previous_model: previousModel,
      status: needsRestart ? "applying" : "queued",
      error: null,
      actor: input.actor,
      requested_at: input.at,
      updated_at: input.at,
      applied_generation: null,
      applying_phase: needsRestart ? "startup" : null,
      applying_generation: null,
      applying_turn_id: null
    };

    if (needsRestart) {
      store.db.prepare(`UPDATE workers
        SET spec_json = ?, model_change_json = ?, model_revision = ?,
            desired_version = ?, restart_next = 1, fresh_next = ?, next_start_at = NULL
        WHERE worker_id = ?`).run(
        JSON.stringify(nextSpec),
        JSON.stringify(change),
        nextRevision,
        nextDesiredVersion,
        input.mode === "restart_fresh" ? 1 : 0,
        worker.worker_id
      );
    } else {
      store.db.prepare("UPDATE workers SET spec_json = ?, model_change_json = ?, model_revision = ? WHERE worker_id = ?")
        .run(JSON.stringify(nextSpec), JSON.stringify(change), nextRevision, worker.worker_id);
    }

    store.audit(input.at, input.actor, "worker_model_change", worker.worker_id, {
      request_id: input.request_id,
      mode: input.mode,
      requested_model: requestedModel,
      target_model: targetModel,
      previous_model: previousModel,
      desired_version: nextDesiredVersion,
      model_revision: nextRevision
    });

    return {
      worker_id: worker.worker_id,
      harness: spec.harness,
      mode: input.mode,
      running,
      applies_immediately: capabilitiesFor(spec.harness, catalog).timing === "when_idle" && input.mode === "next_turn" && running,
      change,
      configured_model: nextSpec.model ?? null,
      desired_version: nextDesiredVersion,
      model_revision: nextRevision,
      restart_pending: needsRestart,
      fence: workerModelFingerprint({
        worker_id: worker.worker_id,
        created_at: worker.created_at,
        desired_version: nextDesiredVersion,
        model_revision: nextRevision,
        generation: latest?.generation ?? null,
        session_id: latest?.session_id ?? null,
        catalog_digest: catalogDigest
      })
    };
  });
}

/** Queue a read-only reload. Only the daemon owning the live handle performs I/O. */
export function requestCatalogRefresh(store: ServerStore, workerId: string, fence: string) {
  return store.transaction(() => {
    const worker = store.worker(workerId);
    const generation = store.latestGeneration(workerId);
    if (!worker || !generation?.session_id || generation.ended_at || worker.desired !== "running" ||
        worker.hold_reason || worker.restart_next || worker.fresh_next) {
      throw new ProtocolError("invalid_input", "A running session is required for catalog reload.");
    }
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    const catalog = parseWorkerModelCatalog(worker.model_catalog_json);
    if (!catalog || fence !== workerModelFingerprint({
      worker_id: workerId, created_at: worker.created_at, desired_version: worker.desired_version,
      model_revision: worker.model_revision, generation: generation.generation, session_id: generation.session_id,
      catalog_digest: catalogBindingDigest(catalog)
    })) throw new ProtocolError("target_active", "Worker or catalog changed. Inspect again.");
    const mode = capabilitiesFor(spec.harness, catalog).refresh_mode;
    if (mode !== "live") throw new ProtocolError("invalid_input", mode === "restart_same_session"
      ? "Catalog reload requires a separately confirmed same-session restart." : "Catalog reload unavailable.");
    store.updateWorkerModelCatalog(workerId, { ...catalog, refresh_status: "pending", refresh_error: null });
    return { status: "pending" as const, worker_id: workerId };
  });
}
