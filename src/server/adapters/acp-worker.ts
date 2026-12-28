import { acpModels, capabilitiesFor, catalogId, catalogLabel, matchAcpModel } from "./catalog.js";
import type { ModelSetting } from "../adapter.js";
import { ReadObserver } from "../../worker-view.js";
import { createSystemProcessInspector, type ProcessInspector } from "../../process-utils.js";
import { StartProtocolError, type InputOutcome, type InterruptOutcome, type TurnErrorInfo, type WorkerEvent, type WorkerHandle, type WorkerModelCatalog, type WorkerModelOption } from "../adapter.js";
import { approvalDetail, approvalSummary } from "../approval-detail.js";
import { AcpError, AcpRpc, acpObject, type AcpObject } from "./acp-rpc.js";
import type { ManagedProcess } from "./process.js";
import { turnDetail } from "./turn-content.js";

export interface AcpStartupModelSpec {
  workerId?: string;
  configuredModel?: string;
  overrideModel?: string;
  overrideReset?: boolean;
  expectedResolved?: string | null;
}

interface ParsedConfigValues {
  modelValue: string | null;
  thoughtLevelValue: string | null;
  settings: ModelSetting[];
}

function parseAcpConfigOptions(raw: unknown): ParsedConfigValues {
  const out: ParsedConfigValues = { modelValue: null, thoughtLevelValue: null, settings: [] };
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    const opt = acpObject(item);
    const id = typeof opt.id === "string" ? opt.id : "";
    if (!catalogId(id)) continue;
    const current = catalogId(opt.currentValue) ? opt.currentValue : null;
    if (id === "model") out.modelValue = current;
    if (id === "thought_level") out.thoughtLevelValue = current;
    // A value-only event is evidence for a write, not a replacement list of options.
    if (!Array.isArray(opt.options) && !opt.type) continue;
    const values: ModelSetting["values"] = [];
    for (const item of Array.isArray(opt.options) ? opt.options : []) {
      const option = acpObject(item);
      if (!catalogId(option.value) || values.some(v => v.id === option.value)) continue;
      values.push({ id: option.value, label: catalogLabel(option.name, option.value),
        description: catalogLabel(option.description, "") });
    }
    out.settings.push({ id, label: catalogLabel(opt.name, id), current_id: current,
      kind: opt.type === "select" ? "choice" : "unknown", writable: false, values,
      default_id: catalogId(opt.defaultValue) && values.some(v => v.id === opt.defaultValue) ? opt.defaultValue : null });
  }
  return out;
}

function parseAcpAvailableModels(raw: unknown): WorkerModelOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const options: WorkerModelOption[] = [];
  for (const item of raw) {
    const obj = acpObject(item);
    const id = obj.modelId;
    if (!catalogId(id) || seen.has(id)) continue;
    seen.add(id);
    const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : id;
    const description = typeof obj.description === "string" && obj.description.trim() ? obj.description.trim() : undefined;
    options.push({
      id,
      label: catalogLabel(name, id),
      ...(description ? { description: catalogLabel(description, "") } : {}),
      resolved_model: id
    });
  }
  return options;
}

interface Turn {
  id: string;
  inputId: string;
  started: boolean;
  reads: ReadObserver;
  seenTools: Set<string>;
  waiters: Array<(outcome: "success" | "error" | "interrupted") => void>;
}

const MAX_SEEN_TOOLS = 1024;
const TURN_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

export class AcpWorkerHandle implements WorkerHandle {
  readonly generation: number;
  private readonly rpc = new AcpRpc();
  private child?: ManagedProcess;
  private session: string | null = null;
  private turn?: Turn;
  private listener?: (event: WorkerEvent) => void;
  private queued: WorkerEvent[] = [];
  private requested = new Map<string, number | string>();
  private terminal = false;
  /** Tracks an in-flight session/cancel transport write independently of confirmation timeout. */
  private pendingCancelWrite: Promise<void> | null = null;
  /** Tracks an in-flight session/set_model write so prompts and controls serialize against it. */
  private pendingModelWrite: Promise<void> | null = null;
  /** Quarantined after an uncertain or unproved model write so late updates cannot prove later work. */
  private quarantined = false;
  /** Live catalog discovered during initialize / session open. */
  private catalog: WorkerModelCatalog | null = null;
  /** Known Antigravity config option values for compound model + thought_level proof. */
  private readonly configSettings = new Map<string, ModelSetting>();
  private wireModels: WorkerModelOption[] = [];
  /** Post-write session-scoped config_option_update waiter armed ONLY during an active set_model call. */
  private activeModelWaiter: {
    updates: ParsedConfigValues[];
    notify?: () => void;
  } | null = null;

  constructor(generation: number, private readonly native: {
    name: string;
    recordViewTurn?: (turn: string) => void;
    resumeEchoesSession: boolean;
    journalPermissions: boolean;
    requestTimeoutMs?: number;
    modelProtocol?: "grok" | "antigravity";
    processInspector?: ProcessInspector;
  }) { this.generation = generation; }
  get pid(): number { return this.child!.pid; }
  get processStartedAt(): string { return this.child!.processStartedAt; }
  get pgid(): number { return this.child!.pgid; }
  attach(child: ManagedProcess): void { this.child = child; this.rpc.process = child; }
  sessionId(): string | null { return this.session; }
  pendingControlWrite(): Promise<void> | null { return this.pendingCancelWrite ?? this.pendingModelWrite; }

  onEvent(listener: (event: WorkerEvent) => void): void {
    this.listener = listener;
    for (const event of this.queued.splice(0)) listener(event);
  }

  private emit(event: WorkerEvent): void {
    if (this.listener) this.listener(event);
    else if (this.queued.length < 64) this.queued.push(event);
    else this.fail({ type: "overflow" });
  }

  fail(event: WorkerEvent): void {
    if (this.terminal) return;
    this.terminal = true;
    const turn = this.turn;
    this.turn = undefined;
    if (turn) for (const resolve of turn.waiters.splice(0)) resolve("error");
    if (this.listener) this.listener(event);
    else this.queued = [event];
    this.rpc.close();
    void this.child?.stop(100).catch(() => {});
  }

  exit(code: number | null, signal: string | null): void {
    this.rpc.close();
    this.terminal = true;
    const turn = this.turn;
    this.turn = undefined;
    if (turn) for (const resolve of turn.waiters.splice(0)) resolve("error");
    this.emit({ type: "exited", code, signal });
  }

  private recordConfigOptions(raw: unknown): ParsedConfigValues {
    const parsed = parseAcpConfigOptions(raw);
    for (const setting of parsed.settings) this.configSettings.set(setting.id, setting);
    if (this.native.modelProtocol === "antigravity" && parsed.thoughtLevelValue) {
      this.emit({ type: "model", thread_effort: parsed.thoughtLevelValue });
    }
    return parsed;
  }

  private resolveAntigravityExpectation(modelId: string): { baseModel: string; thoughtLevel: string | null } | null {
    return matchAcpModel(modelId, new Set(this.configSettings.get("model")?.values.map(v => v.id)),
      new Set(this.configSettings.get("thought_level")?.values.map(v => v.id)));
  }

  private publishCatalog(candidate: string | null): WorkerModelCatalog {
    const protocol = this.native.modelProtocol!;
    const available = protocol === "antigravity" ? acpModels(this.wireModels, this.configSettings) : this.wireModels;
    const verified = available.some(m => m.id === candidate && m.applies_live !== false) ? candidate : null;
    this.catalog = {
      capabilities: capabilitiesFor(protocol),
      settings: [...this.configSettings.values()],
      models: available.map(m => verified === m.id ? { ...m, is_default: true } : m),
      default_model: verified, ...(verified ? { default_pinned: true } : {}),
      fetched_at: new Date().toISOString()
    };
    this.emit({ type: "model", catalog: this.catalog });
    return this.catalog;
  }

  private async executeSetModel(modelId: string, timeoutMs: number): Promise<void> {
    if (!this.session) throw new Error(`${this.native.name} has no active session.`);
    const protocol = this.native.modelProtocol;
    if (!protocol) throw new Error(`${this.native.name} does not support model switching.`);
    let agyExpected: { baseModel: string; thoughtLevel: string | null } | null = null;
    if (protocol === "antigravity") {
      agyExpected = this.resolveAntigravityExpectation(modelId);
      if (!agyExpected) {
        throw new AcpError(
          `Cannot verify Antigravity model/thinking mapping for "${modelId}".`,
          "rejected",
          false,
          "session/set_model"
        );
      }
    }
    const waiter: { updates: ParsedConfigValues[]; notify?: () => void } = { updates: [] };
    this.activeModelWaiter = waiter;
    const deadline = Date.now() + timeoutMs;
    try {
      const result = await this.rpc.request("session/set_model", { sessionId: this.session, modelId }, timeoutMs);
      if (protocol === "grok") {
        const okModel = acpObject(acpObject(result._meta).model).Ok;
        if (typeof okModel !== "string" || okModel !== modelId) {
          throw new AcpError(
            `${this.native.name} did not confirm model "${modelId}" after session/set_model.`,
            "uncertain",
            false,
            "session/set_model"
          );
        }
        const conflicting = waiter.updates.find((u) => u.modelValue !== null && u.modelValue !== modelId);
        if (conflicting) {
          throw new AcpError(
            `${this.native.name} reported conflicting config model "${conflicting.modelValue}" instead of "${modelId}".`,
            "uncertain",
            false,
            "session/set_model"
          );
        }
        return;
      }

      // Antigravity returns `{}` and proves the switch via a fresh post-write
      // session-scoped `config_option_update` naming BOTH model and thought_level.
      const matchesUpdate = (u: ParsedConfigValues): "match" | "mismatch" | "incomplete" => {
        if (u.modelValue === null) return "incomplete";
        if (agyExpected!.thoughtLevel !== null && u.thoughtLevelValue === null) return "incomplete";
        if (u.modelValue !== agyExpected!.baseModel) return "mismatch";
        if (agyExpected!.thoughtLevel !== null && u.thoughtLevelValue !== agyExpected!.thoughtLevel) return "mismatch";
        return "match";
      };
      const checkBuffered = (): "match" | "mismatch" | null => {
        let hasMatch = false;
        for (const u of waiter.updates) {
          const verdict = matchesUpdate(u);
          if (verdict === "mismatch") return "mismatch";
          if (verdict === "match") hasMatch = true;
        }
        return hasMatch ? "match" : null;
      };
      let verdict = checkBuffered();
      const postRpcGraceMs = Math.min(2_000, Math.max(50, deadline - Date.now()));
      if (verdict === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            waiter.notify = undefined;
            resolve();
          }, postRpcGraceMs);
          waiter.notify = () => {
            verdict = checkBuffered();
            if (verdict !== null) {
              clearTimeout(timer);
              waiter.notify = undefined;
              resolve();
            }
          };
        });
        verdict = checkBuffered();
      }
      if (verdict !== "match") {
        const bad = waiter.updates.find((u) => matchesUpdate(u) === "mismatch")
          ?? waiter.updates[waiter.updates.length - 1];
        const detail = bad
          ? `reported model=${bad.modelValue ?? "none"}, thought_level=${bad.thoughtLevelValue ?? "none"}`
          : "sent no post-write config_option_update confirmation";
        throw new AcpError(
          `Antigravity did not confirm "${modelId}" (${detail}).`,
          "uncertain",
          false,
          "session/set_model"
        );
      }
    } finally {
      if (this.activeModelWaiter === waiter) this.activeModelWaiter = null;
    }
  }

  async initialize(
    cwd: string,
    resume: string | undefined,
    timeout: number,
    startupModel?: AcpStartupModelSpec
  ): Promise<void> {
    const initialized = await this.rpc.request("initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "talking_stick_server", version: "0" }
    }, timeout);
    if (initialized.protocolVersion !== 1) throw new Error(`${this.native.name} did not negotiate ACP version 1.`);
    const params = { cwd, mcpServers: [] };
    const result = resume
      ? await this.rpc.request("session/resume", { ...params, sessionId: resume }, timeout)
      : await this.rpc.request("session/new", params, timeout);
    const session = resume && !this.native.resumeEchoesSession && result.sessionId === undefined
      ? resume : result.sessionId;
    if (typeof session !== "string" || !session || (resume && session !== resume)) {
      throw new Error(`${this.native.name} did not confirm the requested conversation.`);
    }
    this.session = session;
    this.emit({ type: "session", session_id: this.session });

    if (!this.native.modelProtocol) return;

    this.recordConfigOptions(result.configOptions);
    const modelsObj = acpObject(result.models);
    const initModelState = acpObject(acpObject(initialized._meta).modelState);
    const available = parseAcpAvailableModels(modelsObj.availableModels);
    const observedCurrent = typeof modelsObj.currentModelId === "string" && modelsObj.currentModelId.trim()
      ? modelsObj.currentModelId.trim()
      : null;

    // Default provenance: NEVER derive default from a resumed session's currentModelId!
    // Grok advertises the harness default in initialize._meta.modelState.currentModelId;
    // Antigravity only proves its default on a fresh session/new (which carries no model flag).
    let candidateDefault: string | null = null;
    if (this.native.modelProtocol === "grok") {
      const initDefault = typeof initModelState.currentModelId === "string" && initModelState.currentModelId.trim()
        ? initModelState.currentModelId.trim()
        : null;
      candidateDefault = initDefault ?? (!resume ? observedCurrent : null);
    } else if (!resume) {
      candidateDefault = observedCurrent;
    }
    this.wireModels = available;
    const catalog = this.publishCatalog(candidateDefault);
    const verifiedDefault = catalog.default_model;

    // Startup model enforcement:
    // 1. Explicit startup override (restart_same_session / restart_fresh explicit / stopped next_start)
    // 2. Explicit fresh-session reset (overrideReset && !overrideModel): ZERO set_model write, observe session/new only
    // 3. Ordinary configured pin (spec.model):
    //    - If session-scoped currentModelId already matches the pin, skip the no-op set_model write
    //      and publish Thread directly from that session-scoped evidence (zero writes, no Last turn claim).
    //    - Otherwise, enforce strictly: fail closed with a clear hold naming the configured ID and
    //      valid recovery commands whenever the catalog is empty/missing or omits the configured ID.
    // 4. Ordinary unpinned boot or resume: ZERO set_model write
    const explicitOverride = startupModel?.overrideModel;
    const isFreshReset = Boolean(startupModel?.overrideReset && !explicitOverride);
    const configuredPin = !explicitOverride && !isFreshReset ? startupModel?.configuredModel : undefined;
    const pinAlreadyMatched = Boolean(configuredPin && observedCurrent === configuredPin);
    const targetToEnforce = explicitOverride ?? (configuredPin && !pinAlreadyMatched ? configuredPin : undefined);

    if (targetToEnforce !== undefined) {
      if (catalog.models.length === 0 || !catalog.models.some((entry) => entry.id === targetToEnforce)) {
        const workerRef = startupModel?.workerId ?? "<worker-id>";
        const recovery = explicitOverride
          ? `Model "${targetToEnforce}" is not in ${this.native.name}'s live model list.`
          : `Configured model "${targetToEnforce}" cannot be verified in ${this.native.name}'s live model list` +
            ` (${catalog.models.length === 0 ? "catalog empty or omitted" : "model unavailable"}).` +
            ` Restore availability of "${targetToEnforce}" and run tt server resume ${workerRef};` +
            ` if "${targetToEnforce}" is permanently unavailable, leave ${workerRef} held to preserve its records and start a separate worker (without implicit continuity).`;
        throw new StartProtocolError(recovery, {
          method: "session/set_model",
          phase: "rejected",
          ...(explicitOverride ? {} : { pin_unavailable: true as const })
        });
      }
      if (explicitOverride && startupModel?.expectedResolved && targetToEnforce !== startupModel.expectedResolved) {
        throw new StartProtocolError(
          `${this.native.name} model "${targetToEnforce}" does not match expected ${startupModel.expectedResolved}; retry to confirm.`,
          { method: "session/set_model", phase: "rejected" }
        );
      }
      try {
        await this.executeSetModel(targetToEnforce, timeout);
      } catch (error) {
        const message = error instanceof Error ? error.message : `${this.native.name} did not confirm the requested startup model.`;
        throw new StartProtocolError(message, {
          method: "session/set_model",
          phase: error instanceof AcpError ? error.phase : "rejected"
        });
      }
      this.emit({ type: "model", thread_model: targetToEnforce, thread_model_source: "observed" });
    } else if (observedCurrent) {
      this.emit({ type: "model", thread_model: observedCurrent, thread_model_source: "observed" });
    }
  }

  async setModel(input: { model: string | null; expectedResolved?: string | null }): Promise<
    | { status: "applied"; model: string }
    | { status: "busy"; error?: string }
    | { status: "rejected"; error: string; quarantine?: "protocol_error" | "wrong_auth_mode" }
    | { status: "uncertain"; error: string; quarantine?: "protocol_error" | "wrong_auth_mode" }
  > {
    if (!this.native.modelProtocol) {
      return { status: "rejected", error: `${this.native.name} does not support live model switching.` };
    }
    if (
      this.turn || this.terminal || this.quarantined ||
      !this.session || this.pendingCancelWrite !== null || this.pendingModelWrite !== null
    ) {
      return { status: "busy", error: `${this.native.name} worker is not idle for a live model switch.` };
    }
    const catalog = this.catalog;
    if (!catalog || catalog.models.length === 0) {
      return { status: "rejected", error: `${this.native.name} live model list is unavailable.` };
    }
    const targetId = input.model === null ? catalog.default_model : input.model;
    if (!targetId || !catalog.models.some((entry) => entry.id === targetId)) {
      return {
        status: "rejected",
        error: input.model === null
          ? `Cannot reset to default until ${this.native.name}'s default model is verified in its live catalog.`
          : `Model "${targetId}" is not in ${this.native.name}'s live model list.`
      };
    }
    if (input.expectedResolved && targetId !== input.expectedResolved) {
      return {
        status: "rejected",
        error: `${this.native.name} model changed from ${input.expectedResolved} to ${targetId} before applying; retry to confirm.`
      };
    }

    let releaseWrite!: () => void;
    const writePromise = new Promise<void>((resolve) => { releaseWrite = resolve; });
    this.pendingModelWrite = writePromise;
    try {
      await this.executeSetModel(targetId, this.native.requestTimeoutMs ?? 10_000);
      this.emit({ type: "model", thread_model: targetId, thread_model_source: "observed" });
      return { status: "applied", model: targetId };
    } catch (error) {
      const message = error instanceof Error ? error.message : `${this.native.name} model switch failed.`;
      if (error instanceof AcpError && (error.phase === "unsent" || error.phase === "rejected")) {
        return { status: "rejected", error: message };
      }
      // Timeout, transport drop, `{}` with no fresh proof, or mismatched proof:
      // quarantine handle so late notifications cannot prove a later request.
      this.quarantined = true;
      return { status: "uncertain", error: message, quarantine: "protocol_error" };
    } finally {
      if (this.pendingModelWrite === writePromise) this.pendingModelWrite = null;
      releaseWrite();
    }
  }

  receive(line: string): void {
    if (this.terminal) return;
    let message: AcpObject;
    try {
      message = acpObject(JSON.parse(line));
    } catch {
      this.fail({ type: "protocol_error" });
      return;
    }
    if (message.jsonrpc !== "2.0") {
      this.fail({ type: "protocol_error" });
      return;
    }
    if (typeof message.method !== "string") {
      this.rpc.complete(message);
      return;
    }
    const params = acpObject(message.params);
    if (message.method === "session/update") {
      const update = acpObject(params.update);
      const kind = update.sessionUpdate;
      if (params.sessionId === this.session && kind === "config_option_update" && Array.isArray(update.configOptions)) {
        const parsed = this.recordConfigOptions(update.configOptions);
        if (this.catalog && !this.quarantined && (parsed.settings.length || Array.isArray(acpObject(update.models).availableModels))) {
          const models = acpObject(update.models);
          if (Array.isArray(models.availableModels)) this.wireModels = parseAcpAvailableModels(models.availableModels);
          this.publishCatalog(this.configSettings.get("model")?.default_id ?? this.catalog.default_model);
        }
        if (!this.quarantined && this.activeModelWaiter) {
          this.activeModelWaiter.updates.push(parsed);
          this.activeModelWaiter.notify?.();
        }
      }
      const turn = this.turn;
      if (params.sessionId !== this.session || !turn) return;
      // Metadata must not prove a turn started, yet it still proves the session is alive.
      if (typeof kind !== "string" || (!TURN_UPDATES.has(kind) && !turn.started)) {
        this.emit({ type: "activity", native_turn_id: turn.id, kind: "session_update" });
        return;
      }
      this.started(turn);
      const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      const read = id && (kind === "tool_call" || kind === "tool_call_update")
        ? turn.reads.observe(update, !turn.seenTools.has(id)) : undefined;
      let activity: "text" | "thought" | "plan" | "tool_started" | "tool_output" | "tool_ended" | "session_update";
      if (kind === "agent_message_chunk") activity = "text";
      else if (kind === "agent_thought_chunk") activity = "thought";
      else if (kind === "plan") activity = "plan";
      else if (!id || (kind !== "tool_call" && kind !== "tool_call_update")) activity = "session_update";
      else {
        const key = id.slice(0, 512);
        const terminal = update.status === "completed" || update.status === "failed" || update.status === "cancelled";
        const seen = turn.seenTools.has(key);
        if (!seen) {
          if (turn.seenTools.size >= MAX_SEEN_TOOLS) {
            const oldest = turn.seenTools.values().next().value;
            if (oldest !== undefined) turn.seenTools.delete(oldest);
          }
          turn.seenTools.add(key);
        }
        // Normalize a first non-terminal ACP tool_call_update sighting to tool_started
        // so TurnObservation never has to open tools from generic tool_output heartbeats.
        activity = terminal ? "tool_ended" : (kind === "tool_call" || !seen) ? "tool_started" : "tool_output";
      }
      let detail: ReturnType<typeof turnDetail>;
      if (activity !== "session_update") {
        const content = Array.isArray(update.content) ? update.content.map(value => {
          const item = acpObject(value);
          return item.type === "content" ? item.content : item;
        }) : acpObject(update.content).text ?? update.content;
        detail = turnDetail(update.title,
          content ?? (activity === "tool_started" ? acpObject(update.rawInput).command : update.rawOutput));
      }
      if (read || /view_proof|"(nonce|mac)":/.test(detail?.text ?? "") || detail?.tool?.includes("view_proof")) {
        detail = undefined;
      }
      this.emit({ type: "activity", native_turn_id: turn.id, kind: activity, activity_id: id, detail, ...(read ? { read } : {}) });
      return;
    }
    if (typeof message.id !== "number" && typeof message.id !== "string") {
      if (params.sessionId === this.session && this.turn) {
        this.emit({ type: "activity", native_turn_id: this.turn.id, kind: "session_update" });
      }
      return;
    }
    if (message.method === "session/request_permission" && params.sessionId === this.session && this.turn) {
      this.started(this.turn);
      const key = JSON.stringify(message.id);
      if (this.requested.has(key) || this.requested.size >= 32) {
        this.fail({ type: "protocol_error" });
        return;
      }
      const detail = approvalDetail(params);
      if (!detail) {
        this.emit({ type: "activity", native_turn_id: this.turn.id, kind: "session_update" });
        this.emit({ type: "request_refused", method: message.method });
        void this.cancelPermission(message.id).catch(() => this.fail({ type: "protocol_error" }));
        return;
      }
      const title = acpObject(params.toolCall).title;
      const tool = `${this.native.name} tool`;
      const summary = approvalSummary(typeof title === "string" ? title : "Permission requested.");
      if (!this.native.journalPermissions) {
        const turnId = this.turn.id;
        this.emit({ type: "activity", native_turn_id: turnId, kind: "permission_requested", activity_id: key });
        void this.cancelPermission(message.id).then(
          () => {
            if (!this.terminal) {
              this.emit({ type: "activity", native_turn_id: turnId, kind: "permission_resolved", activity_id: key });
              this.emit({ type: "approval_refused", native_request_id: key, tool, summary, detail });
            }
          },
          () => {
            this.fail({ type: "protocol_error" });
          }
        );
        return;
      }
      this.requested.set(key, message.id);
      this.emit({ type: "approval_requested", native_request_id: key, tool, summary, detail });
      return;
    }
    if (params.sessionId === this.session && this.turn) {
      this.emit({ type: "activity", native_turn_id: this.turn.id, kind: "session_update" });
    }
    this.emit({ type: "request_refused", method: message.method });
    void this.respond({ id: message.id, error: { code: -32601, message: "Method not available." } })
      .catch(() => this.fail({ type: "protocol_error" }));
  }

  private started(turn: Turn): void {
    if (turn.started) return;
    turn.started = true;
    this.emit({ type: "turn_started", native_turn_id: turn.id, input_id: turn.inputId });
  }

  submit(input: Parameters<WorkerHandle["submit"]>[0]): Promise<InputOutcome> {
    if (
      input.mode !== "start_turn" || this.turn || !this.session || this.terminal ||
      this.quarantined || this.pendingCancelWrite !== null || this.pendingModelWrite !== null
    ) {
      return Promise.resolve("rejected");
    }
    const turn: Turn = { id: input.input_id, inputId: input.input_id, started: false, seenTools: new Set(), reads: new ReadObserver(), waiters: [] };
    this.turn = turn;
    try { this.native.recordViewTurn?.(turn.id); } catch { /* A stale binding cannot confirm a view. */ }
    return new Promise(resolve => {
      void this.rpc.request("session/prompt", { sessionId: this.session,
        prompt: [{ type: "text", text: input.text }] }, undefined,
      () => resolve("written")).then(result => {
        if (typeof result.stopReason !== "string" ||
            (result.sessionId !== undefined && result.sessionId !== this.session)) {
          resolve("uncertain");
          this.fail({ type: "protocol_error" });
          return;
        }
        this.started(turn);
        this.finish(turn, result.stopReason === "cancelled" ? "interrupted" : result.stopReason === "end_turn" ? "success" : "error");
        resolve("accepted");
      }).catch((error: unknown) => {
        if (error instanceof AcpError && error.phase === "unsent") {
          this.turn = undefined;
          resolve("rejected");
          return;
        }
        resolve("uncertain");
        if (error instanceof AcpError && error.phase === "rejected") {
          const turnError: TurnErrorInfo = {
            kind: error.auth ? "auth_required" : (error.errorKind ?? "rejected"),
            method: "session/prompt",
            phase: "rejected",
            code: typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : null
          };
          this.emit({ type: "input", input_id: turn.inputId, outcome: "uncertain", native_turn_id: turn.id });
          if (error.auth) this.emit({ type: "state", state: "auth_required" });
          this.finish(turn, "error", turnError);
          return;
        }
        this.fail({ type: "protocol_error" });
      });
    });
  }

  private finish(turn: Turn, outcome: "success" | "error" | "interrupted", error?: TurnErrorInfo): void {
    if (this.turn === turn) this.turn = undefined;
    for (const native_request_id of this.requested.keys()) this.emit({ type: "approval_resolved", native_request_id });
    this.requested.clear();
    this.emit({ type: "turn_completed", native_turn_id: turn.id, outcome, ...(error ? { error } : {}) });
    for (const resolve of turn.waiters.splice(0)) resolve(outcome);
  }

  async interrupt(expectedTurnId?: string): Promise<InterruptOutcome> {
    if (this.pendingCancelWrite !== null) return "unconfirmed";
    const turn = this.turn;
    if (!turn || (expectedTurnId && turn.id !== expectedTurnId) || !this.session || this.terminal) return "not_busy";
    let timer: NodeJS.Timeout | undefined;
    let waiter: (outcome: "success" | "error" | "interrupted" | "unconfirmed") => void = () => {};
    const forget = () => {
      clearTimeout(timer);
      const index = turn.waiters.indexOf(waiter);
      if (index >= 0) turn.waiters.splice(index, 1);
    };
    const timeoutMs = this.native.requestTimeoutMs ?? 10_000;
    const ended = new Promise<"success" | "error" | "interrupted" | "unconfirmed">(resolve => {
      waiter = value => { clearTimeout(timer); resolve(value); };
      timer = setTimeout(() => { forget(); resolve("unconfirmed"); }, timeoutMs);
      turn.waiters.push(waiter);
    });
    const writePromise = this.respond({ method: "session/cancel", params: { sessionId: this.session } });
    const trackedWrite = writePromise.then(() => {}, () => {}).finally(() => {
      if (this.pendingCancelWrite === trackedWrite) this.pendingCancelWrite = null;
    });
    this.pendingCancelWrite = trackedWrite;
    const writeResult = await Promise.race([
      writePromise.then(() => "sent" as const, () => "failed" as const),
      ended
    ]);
    if (writeResult === "failed") {
      forget();
      return "unconfirmed";
    }
    const outcome = writeResult === "sent" ? await ended : writeResult;
    if (outcome === "interrupted") return "interrupted";
    if (outcome === "success") return "not_busy";
    return "unconfirmed";
  }

  async answerApproval(nativeRequestId: string, decision: "allow" | "deny"): Promise<void> {
    const id = this.requested.get(nativeRequestId);
    if (id === undefined || decision !== "deny") throw new Error(`${this.native.name} has no matching denial to deliver.`);
    this.requested.delete(nativeRequestId);
    await this.cancelPermission(id);
  }

  private cancelPermission(id: number | string): Promise<void> {
    return this.respond({ id, result: { outcome: { outcome: "cancelled" } } });
  }

  private async respond(body: AcpObject): Promise<void> {
    if (!this.child?.alive()) throw new Error(`${this.native.name} ACP connection ended.`);
    await this.child.write(JSON.stringify({ jsonrpc: "2.0", ...body }));
  }

  async probe(): Promise<"alive" | "gone" | "unknown"> {
    if (!this.child?.alive()) return "gone";
    if (!this.session || this.terminal) return "unknown";
    const inspection = (this.native.processInspector ?? createSystemProcessInspector()).inspect(this.pid);
    if (!inspection?.startTime) return inspection === null ? "gone" : "unknown";
    if (inspection.startTime.trim() !== this.processStartedAt) return "gone";
    try {
      const result = await this.rpc.request("session/list", {}, 2_000);
      return Array.isArray(result.sessions) && result.sessions.some(item => acpObject(item).sessionId === this.session)
        ? "alive" : "unknown";
    } catch {
      return this.child.alive() ? "unknown" : "gone";
    }
  }

  async stop(graceMs: number): Promise<void> {
    await this.child?.stop(graceMs);
    this.rpc.close();
  }
}
