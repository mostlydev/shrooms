import { capabilitiesFor } from "./catalog.js";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createProcessEvidence } from "../../server-process-evidence.js";
import { createSystemProcessInspector, type ProcessInspector } from "../../process-utils.js";
import { approvalDetail, approvalSummary } from "../approval-detail.js";
import { AuthModeError, StartProtocolError, TransientStartError, WorkerExecutableError, type Capabilities, type HarnessAdapter, type InputMode, type InputOutcome, type InterruptOutcome, RemoteControlRefused, type RemoteControlEntry, type SpawnedProcess,
  type TurnActivity, type WorkerEvent, type WorkerHandle, type WorkerModelCatalog, type WorkerModelOption, type WorkerSpec } from "../adapter.js";
import { spawnManagedProcess, UnsentInputError, workerEnvironment, type ManagedProcess } from "./process.js";
import { turnDetail } from "./turn-content.js";

// Claude Code headless: `claude -p` speaking stream-json on stdin and stdout,
// with the user's own settings and login. Permission prompts come back as
// can_use_tool control requests through the stdio permission tool, and the
// server denies them at once: nobody is at a headless worker's keyboard.

type Json = Record<string, unknown>;
function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function authenticationError(value: unknown): boolean {
  return /invalid api key|please run \/login|not logged in|authentication|unauthori[sz]ed|401/i.test(JSON.stringify(value ?? ""));
}

/** Rejects empty or synthetic sentinel strings like "<synthetic>" emitted on Claude error turns. */
function isRealClaudeModel(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return Boolean(trimmed) && !trimmed.startsWith("<");
}

function parseClaudeModelCatalog(response: Json, fetchedAt: string): WorkerModelCatalog | null {
  if (!Array.isArray(response.models)) return null;
  let defaultModel: string | null = null;
  const models: WorkerModelOption[] = [];
  const seen = new Set<string>();
  for (const raw of response.models) {
    const entry = object(raw);
    const value = typeof entry.value === "string" ? entry.value.trim() : "";
    if (!value) continue;
    const resolved = isRealClaudeModel(entry.resolvedModel) ? entry.resolvedModel.trim() : null;
    if (value === "default") {
      if (resolved) defaultModel = resolved;
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    const displayName = typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : value;
    const label = resolved && resolved !== displayName ? `${displayName} (${resolved})` : displayName;
    const description = typeof entry.description === "string" && entry.description.trim() ? entry.description.trim() : undefined;
    // Never mark an alias as is_default solely from an equal resolvedModel:
    // default is a distinct reset specifier on Claude.
    models.push({
      id: value,
      label,
      ...(description ? { description } : {}),
      is_default: false,
      resolved_model: resolved
    });
  }
  if (!models.length && !defaultModel) return null;
  return { models, capabilities: capabilitiesFor("claude"), default_model: defaultModel, fetched_at: fetchedAt };
}

class ControlError extends Error {
  constructor(message: string, readonly phase: "unsent" | "uncertain" | "rejected", readonly method: string) {
    super(message);
  }
}

export interface ClaudeAdapterOptions {
  /** Injectable executable and prefix for deterministic protocol fixtures. */
  command?: string;
  argsPrefix?: string[];
  requestTimeoutMs?: number;
  startTimeoutMs?: number;
  authTimeoutMs?: number;
  /** Reads `claude auth status --json`; runs the executable by default. */
  readAuthStatus?: ClaudeAuthReader;
  /** Shared process inspector (e.g. daemon's async tick snapshot) for non-blocking liveness probes. */
  processInspector?: ProcessInspector;
}

/** Runs a non-model status command and parses its JSON, or rejects. */
export type ClaudeAuthReader = (command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, signal?: AbortSignal) => Promise<unknown>;

function createClaudeAuthReader(timeoutMs: number): ClaudeAuthReader {
  return (command, args, env, cwd, signal) => new Promise((resolve, reject) => {
    execFile(command, args, { env, cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 * 1024, ...(signal ? { signal } : {}) }, (error, stdout) => {
      let status: unknown;
      try { status = JSON.parse(stdout); } catch { reject(new Error("unreadable auth status")); return; }
      // A failed command authorizes nothing. The one exception is the signed-out
      // answer, which exits non-zero by design; a killed, timed-out or
      // overflowing command fails whatever it printed.
      if (error && !(typeof error.code === "number" && !error.killed && !error.signal && claudeAuthVerdict(status) === "auth_required")) {
        reject(new Error("auth status failed"));
        return;
      }
      resolve(status);
    });
  });
}

/**
 * Whether `claude auth status` shows a subscription login: claude.ai, or a
 * subscription token from `claude setup-token`, to Anthropic itself. Anything
 * else, unknown values included, is not one.
 */
export function claudeAuthVerdict(status: unknown): "subscription" | "auth_required" | "wrong_auth_mode" {
  const s = object(status);
  if (s.loggedIn === false || s.authMethod === "none") return "auth_required";
  if (s.loggedIn === true && (s.authMethod === "claude.ai" || s.authMethod === "oauth_token") && s.apiProvider === "firstParty") {
    return "subscription";
  }
  return "wrong_auth_mode";
}

/** The native Claude Code executable: an explicit absolute path, or the first on PATH, resolved. */
export function resolveClaudeExecutable(env: NodeJS.ProcessEnv): string {
  const explicit = env.CLAUDE_EXECUTABLE;
  if (explicit && !path.isAbsolute(explicit)) throw new WorkerExecutableError("CLAUDE_EXECUTABLE", "CLAUDE_EXECUTABLE must be an absolute executable path.");
  const candidates = explicit ? [explicit] : (env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, "claude"));
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate);
      // A version-manager shim is not the process the server can own.
      if (path.basename(real) === "mise" || path.basename(real) === "asdf") continue;
      fs.accessSync(real, fs.constants.X_OK);
      return real;
    } catch { /* Try the next PATH entry. */ }
  }
  throw new WorkerExecutableError("CLAUDE_EXECUTABLE", "Cannot find the Claude Code executable. Set an explicit CLAUDE_EXECUTABLE environment reference to its absolute path.");
}

export const KEEPER_ALLOWED_TOOLS = ["Bash(rooms:*)", "Bash(tt:*)", "Read", "Glob", "Grep"];

export class ClaudeAdapter implements HarnessAdapter {
  readonly harness = "claude" as const;
  constructor(private readonly options: ClaudeAdapterOptions = {}) {}
  capabilities(): Capabilities {
    const supported = process.platform !== "win32";
    // Claude takes no input mid-turn (a message sent while busy waits for its own turn), so prompt but no steer.
    return {
      prompt: supported, steer: false, resume: supported, interrupt: supported, approvals: supported,
      ...(supported ? { model_switch: "next_turn" as const } : {})
    };
  }

  async start(spec: WorkerSpec, generation: number, onSpawn: (process: SpawnedProcess) => void, signal?: AbortSignal): Promise<WorkerHandle> {
    if (spec.harness !== "claude" || spec.permissions.harness !== "claude") throw new Error("Claude needs explicit Claude permissions.");
    const env = workerEnvironment(spec);
    // Claude looks up its subscription credentials using the local username.
    env.USER ??= os.userInfo().username;
    if (signal?.aborted) throw new Error("Claude start aborted.");
    const command = this.options.command ?? resolveClaudeExecutable(env);
    // Before anything that could reach a model: the same executable, home,
    // settings and directory the worker would use must show a subscription
    // login. An unreadable or timed-out probe fails closed and may be retried
    // by the daemon, never mislabeled as an API-key login. Only the verdict is kept.
    const readAuthStatus = this.options.readAuthStatus ?? createClaudeAuthReader(this.options.authTimeoutMs ?? 15_000);
    const status = await readAuthStatus(command,
      [...(this.options.argsPrefix ?? []), "auth", "status", "--json"], env, spec.cwd, signal).catch(() => undefined);
    if (signal?.aborted) throw new Error("Claude start aborted.");
    const verdict = status === undefined ? "unknown" : claudeAuthVerdict(status);
    if (verdict === "auth_required") throw new AuthModeError("auth_required", "Claude is not signed in. Sign in with your subscription (`claude`, then /login).");
    if (verdict === "wrong_auth_mode") {
      throw new AuthModeError("wrong_auth_mode", "Claude is not signed in with a subscription; headless workers never use an API key or another provider.");
    }
    if (verdict === "unknown") {
      throw new TransientStartError("auth_probe_failed", "`claude auth status` couldn't confirm a subscription login, so the worker wasn't started.");
    }
    if (signal?.aborted) throw new Error("Claude start aborted.");
    // A fresh conversation is given its id up front, so the server knows
    // the session before the first turn; a resume names the recorded one.
    const session = spec.resume_session_id ?? randomUUID();
    const evidence = spec.server_env?.TT_SERVER_TOKEN && spec.server_env.TT_SERVER_ENDPOINT && spec.state_dir
      ? createProcessEvidence({ stateDir: spec.state_dir, workerId: spec.worker_id,
        generation, harness: "claude", endpoint: spec.server_env.TT_SERVER_ENDPOINT,
        token: spec.server_env.TT_SERVER_TOKEN }) : null;
    if (evidence) env.TT_SERVER_PROCESS_FILE = evidence.file;
    const startModelArg = spec.model_override_reset ? undefined : (spec.model_override ?? spec.model);
    const args = [...(this.options.argsPrefix ?? []), "-p", "--input-format", "stream-json", "--output-format", "stream-json",
      "--verbose", "--include-partial-messages", "--setting-sources", "user,project,local", "--permission-mode", spec.permissions.mode,
      "--permission-prompt-tool", "stdio", ...(startModelArg ? ["--model", startModelArg] : []),
      // A restricted keeper runs room commands and reads without asking; the server declines anything else.
      ...(spec.keeper && spec.permissions.mode === "default" ? ["--allowedTools", ...KEEPER_ALLOWED_TOOLS] : []),
      ...(spec.resume_session_id ? ["--resume", session] : ["--session-id", session])];
    const handle = new ClaudeHandle(spec, generation, session, this.options);
    try {
      const child = await spawnManagedProcess({ command, args, cwd: spec.cwd, env, signal,
        onSpawn: (process) => {
          evidence?.record(process);
          onSpawn(process);
        },
        onLine: (line) => handle.receive(line),
        onExit: (code, exitSignal) => {
          evidence?.clear();
          handle.exited(code, exitSignal);
        },
        onOverflow: () => handle.overflow() });
      handle.attach(child);
      await handle.initialize();
      if (signal?.aborted) throw new Error("Claude start aborted.");
      return handle;
    } catch (error) {
      await handle.stop(100).catch(() => {});
      evidence?.clear();
      if (error instanceof ControlError) {
        if (error.phase === "uncertain" && !signal?.aborted) {
          throw new TransientStartError("start_timeout", error.message, { method: error.method, phase: error.phase });
        }
        if (error.phase === "rejected") {
          throw new StartProtocolError(error.message, { method: error.method, phase: error.phase });
        }
      }
      throw error;
    }
  }
}

interface ControlWaiter { method: string; resolve(value: Json): void; reject(error: Error): void; timer: NodeJS.Timeout }

class ClaudeHandle implements WorkerHandle {
  private child: ManagedProcess | null = null;
  private listeners: Array<(event: WorkerEvent) => void> = [];
  private queued: WorkerEvent[] = [];
  private controls = new Map<string, ControlWaiter>();
  private pendingApprovals = new Map<string, Json>();
  /** The input being run, and whether its turn has shown output yet. */
  private turn: {
    input_id: string;
    started: boolean;
    interruptRequested: boolean;
    streamedText?: boolean;
    streamedThought?: boolean;
    topLevelModels: Set<string>;
  } | null = null;
  private turnEnds: Array<(outcome: "success" | "error" | "interrupted" | "unconfirmed") => void> = [];
  private closed = false;
  private overflowed = false;
  /** Set once Claude names a session other than this worker's: nothing it says is used after that. */
  private faulted = false;
  /** A turn Claude runs that the server did not send, such as one typed through Remote Control. */
  private foreignTurn = false;
  private catalog: WorkerModelCatalog | null = null;
  private modelSwitchPending: Promise<void> | null = null;
  readonly generation: number;

  constructor(private readonly spec: WorkerSpec, generation: number, private readonly session: string,
    private readonly options: ClaudeAdapterOptions) {
    this.generation = generation;
  }
  get pid(): number { return this.child!.pid; }
  get processStartedAt(): string { return this.child!.processStartedAt; }
  get pgid(): number { return this.child!.pgid; }
  sessionId(): string | null { return this.session; }
  attach(child: ManagedProcess): void { this.child = child; }
  onEvent(listener: (event: WorkerEvent) => void): void {
    this.listeners.push(listener);
    for (const event of this.queued.splice(0)) listener(event);
  }
  private emit(event: WorkerEvent): void {
    if (this.listeners.length) { for (const listener of this.listeners) listener(event); }
    else if (this.queued.length < 64) this.queued.push(event);
    else this.overflow();
  }
  overflow(): void {
    if (this.overflowed) return;
    this.overflowed = true;
    this.queued = [{ type: "overflow" }];
    for (const listener of this.listeners) listener({ type: "overflow" });
    this.failControls();
    void this.child?.stop(100).catch(() => {});
  }

  private control(request: Json, timeoutMs: number): Promise<Json> {
    const method = typeof request.subtype === "string" ? request.subtype : "control";
    if (!this.child?.alive()) return Promise.reject(new UnsentInputError("Claude is not connected."));
    const id = `tt-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.controls.delete(id); reject(new ControlError("Claude control request is unconfirmed.", "uncertain", method)); }, timeoutMs);
      this.controls.set(id, { method, resolve, reject, timer });
      this.child!.write(JSON.stringify({ type: "control_request", request_id: id, request })).catch((error) => {
        const waiter = this.controls.get(id);
        if (!waiter) return;
        clearTimeout(timer);
        this.controls.delete(id);
        reject(error instanceof UnsentInputError ? error : new ControlError("Claude control write is unconfirmed.", "uncertain", method));
      });
    });
  }
  private failControls(): void {
    for (const waiter of this.controls.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new ControlError("Claude connection ended.", "uncertain", waiter.method));
    }
    this.controls.clear();
  }

  pendingControlWrite(): Promise<void> | null {
    return this.modelSwitchPending;
  }

  private setForeignTurn(active: boolean): void {
    if (this.foreignTurn === active) return;
    this.foreignTurn = active;
    this.emit({ type: "state", state: active ? "busy" : "idle" });
  }

  async initialize(): Promise<void> {
    const timeout = this.options.startTimeoutMs ?? 15_000;
    const response = await this.control({ subtype: "initialize" }, timeout);
    if (response.subtype !== "success") throw new ControlError("Claude did not initialize the session.", "rejected", "initialize");
    this.emit({ type: "session", session_id: this.session });
    const catalog = parseClaudeModelCatalog(response, new Date().toISOString())
      ?? { models: [], default_model: null, fetched_at: new Date().toISOString() };
    this.catalog = catalog;
    // Always publish the current generation's catalog (even when empty) so a
    // restarted generation never inherits stale choices from an earlier one.
    this.emit({ type: "model", catalog });
    // Only invoke set_model during startup when an explicit startup model change
    // (restart or next-start) is pending; ordinary starts and discovery never call it.
    if (this.spec.model_override_reset || this.spec.model_override !== undefined) {
      await this.verifyStartupModelOverride(timeout);
    }
  }

  private async verifyStartupModelOverride(timeoutMs: number): Promise<void> {
    let wireModel: string;
    let expectedConcrete: string;
    const explicitId = this.spec.model_override_reset ? null : (this.spec.model_override ?? null);
    if (this.spec.model_override_reset) {
      const freshDefault = this.catalog?.default_model ?? null;
      if (!freshDefault) {
        throw new StartProtocolError("Claude did not report a verified default model after restart.", { method: "set_model", phase: "rejected" });
      }
      if (this.spec.expected_resolved_model && freshDefault !== this.spec.expected_resolved_model) {
        throw new StartProtocolError(
          `Claude default model changed from ${this.spec.expected_resolved_model} to ${freshDefault}; retry to confirm.`,
          { method: "set_model", phase: "rejected" }
        );
      }
      wireModel = "default";
      expectedConcrete = freshDefault;
    } else {
      const entry = this.catalog?.models.find((m) => m.id === explicitId) ?? null;
      if (!entry) {
        throw new StartProtocolError(
          `Model "${explicitId}" is not in Claude's live model list.`,
          { method: "set_model", phase: "rejected" }
        );
      }
      if (this.spec.expected_resolved_model && entry.resolved_model && entry.resolved_model !== this.spec.expected_resolved_model) {
        throw new StartProtocolError(
          `Model "${explicitId}" now resolves to ${entry.resolved_model} instead of expected ${this.spec.expected_resolved_model}; retry to confirm.`,
          { method: "set_model", phase: "rejected" }
        );
      }
      wireModel = explicitId!;
      expectedConcrete = entry.resolved_model ?? explicitId!;
    }
    let setResp: Json;
    try {
      setResp = await this.control({ subtype: "set_model", model: wireModel }, timeoutMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Claude rejected the requested startup model.";
      throw new StartProtocolError(message, { method: "set_model", phase: error instanceof ControlError ? error.phase : "rejected" });
    }
    const observed = isRealClaudeModel(setResp.model) ? setResp.model.trim() : null;
    if (!observed || (observed !== expectedConcrete && (!explicitId || observed !== explicitId))) {
      throw new StartProtocolError(
        observed
          ? `Claude started on ${observed} instead of expected ${expectedConcrete}.`
          : "Claude did not confirm the requested model after restart.",
        { method: "set_model", phase: "rejected" }
      );
    }
    this.emit({ type: "model", thread_model: observed, thread_model_source: "observed" });
  }

  async setModel(input: { model: string | null }): Promise<
    | { status: "applied"; model: string }
    | { status: "busy"; error?: string }
    | { status: "rejected"; error: string }
    | { status: "uncertain"; error: string }
  > {
    if (this.closed || this.faulted || !this.child?.alive()) {
      return { status: "rejected", error: "Claude worker is not connected." };
    }
    if (this.turn || this.foreignTurn || this.modelSwitchPending) {
      return { status: "busy", error: "Claude worker is busy with an active turn." };
    }
    let release!: () => void;
    this.modelSwitchPending = new Promise<void>((resolve) => { release = resolve; });
    try {
      const wireModel = input.model === null ? "default" : input.model;
      const response = await this.control({ subtype: "set_model", model: wireModel }, this.options.requestTimeoutMs ?? 10_000);
      const observed = isRealClaudeModel(response.model) ? response.model.trim() : null;
      if (!observed) {
        return { status: "uncertain", error: "Claude did not report the active model after set_model." };
      }
      return { status: "applied", model: observed };
    } catch (error) {
      if (error instanceof UnsentInputError) return { status: "rejected", error: "Claude worker is not connected." };
      if (error instanceof ControlError) {
        return error.phase === "rejected"
          ? { status: "rejected", error: error.message }
          : { status: "uncertain", error: error.message };
      }
      return { status: "uncertain", error: error instanceof Error ? error.message : "Claude set_model failed." };
    } finally {
      this.modelSwitchPending = null;
      release();
    }
  }

  receive(line: string): void {
    if (this.faulted) return;
    let message: Json;
    try { message = object(JSON.parse(line)); } catch { this.overflow(); return; }
    const type = message.type;
    // Claude names its session at each turn's init and result; any other session is a fault.
    const init = type === "system" && message.subtype === "init";
    if ((init || type === "result") && (message.session_id !== undefined || init) && message.session_id !== this.session) {
      this.fault();
      return;
    }
    // A second check behind the start's: "none" is a subscription login; anything else would spend API funds.
    if (init && typeof message.apiKeySource === "string" && message.apiKeySource !== "none") {
      this.emit({ type: "state", state: "wrong_auth_mode" });
    }
    if (init && isRealClaudeModel(message.model)) {
      // system/init proves the active thread model only, never last-turn execution.
      this.emit({ type: "model", thread_model: message.model.trim(), thread_model_source: "observed" });
    }
    if (type === "control_response") {
      const response = object(message.response);
      const id = typeof response.request_id === "string" ? response.request_id : null;
      const waiter = id ? this.controls.get(id) : undefined;
      if (!waiter || !id) return;
      clearTimeout(waiter.timer);
      this.controls.delete(id);
      // A raw error can carry user or auth data; keep only its kind.
      if (response.subtype === "success") waiter.resolve({ subtype: "success", ...object(response.response) });
      else if (response.subtype === "error") waiter.reject(new ControlError("Claude rejected the control request.", "rejected", waiter.method));
      // An answer of no known kind proves neither outcome.
      else waiter.reject(new ControlError("Claude's answer to the control request is unreadable.", "uncertain", waiter.method));
      return;
    }
    if (type === "control_request") {
      // A permission prompt with no server input open belongs to a turn Claude started itself.
      if (object(message.request).subtype === "can_use_tool" && !this.turn) this.setForeignTurn(true);
      if (object(message.request).subtype === "can_use_tool") this.observeStart();
      this.request(message);
      return;
    }
    if (type === "control_cancel_request") {
      const id = typeof message.request_id === "string" ? message.request_id : null;
      if (id && this.pendingApprovals.delete(id)) this.emit({ type: "approval_resolved", native_request_id: id });
      return;
    }
    if (type === "result") {
      // The end of a turn the server did not send belongs to no server input.
      // So does a result with no server input open, even when none of that turn's output was seen.
      if (this.foreignTurn || !this.turn) {
        this.setForeignTurn(false);
        // Approvals it ended with were settled by the harness, and a sign-in failure still holds the worker.
        for (const id of this.pendingApprovals.keys()) this.emit({ type: "approval_resolved", native_request_id: id });
        this.pendingApprovals.clear();
        if ((message.subtype !== "success" || message.is_error === true) && authenticationError(message.result ?? message.errors)) {
          this.emit({ type: "state", state: "auth_required" });
        }
        return;
      }
      this.finish(message);
      return;
    }
    // A turn that starts or produces output with no server input open is one Claude started itself:
    // its init comes before any model output, so it already counts.
    if (!this.turn && (init || type === "assistant" || type === "stream_event") &&
        (message.session_id === undefined || message.session_id === this.session)) this.setForeignTurn(true);
    if (message.session_id !== undefined && message.session_id !== this.session) return;
    if (type === "system" || type === "assistant" || type === "user" || type === "stream_event" || type === "tool_progress") {
      this.observeStart();
    }
    const turn = this.turn;
    if (!turn) return;
    let emitted = false;
    const activity = (kind: TurnActivity, id?: unknown, tool?: unknown, text?: unknown) => {
      emitted = true;
      this.emit({ type: "activity", native_turn_id: turn.input_id, kind,
        activity_id: typeof id === "string" ? id : undefined, detail: turnDetail(tool, text) });
    };
    if (type === "stream_event") {
      const event = object(message.event);
      const delta = object(event.delta);
      if (event.type === "content_block_delta") {
        if (delta.type === "text_delta") {
          turn.streamedText = true;
          activity("text", undefined, undefined, delta.text);
        }
        else if (delta.type === "input_json_delta") activity("text");
        else if (delta.type === "thinking_delta") {
          turn.streamedThought = true;
          activity("thought", undefined, undefined, delta.thinking);
        }
      }
      if (!emitted) activity("session_update");
    } else if (type === "assistant" || type === "user") {
      const msgObj = object(message.message);
      // Last-turn evidence comes only from top-level unsynthetic assistant messages
      // (parent_tool_use_id == null); nested Task subagents are excluded.
      if (
        type === "assistant" &&
        (message.parent_tool_use_id === null || message.parent_tool_use_id === undefined) &&
        isRealClaudeModel(msgObj.model)
      ) {
        turn.topLevelModels.add(msgObj.model.trim());
      }
      const content = msgObj.content;
      for (const raw of Array.isArray(content) ? content : []) {
        const block = object(raw);
        // Claude supplies assembled assistant messages after its stream deltas.
        // Use their text only when that assistant message did not stream it.
        if (type === "assistant" && block.type === "text" && !turn.streamedText) activity("text", undefined, undefined, block.text);
        if (type === "assistant" && block.type === "thinking" && !turn.streamedThought) activity("thought", undefined, undefined, block.thinking);
        if (type === "assistant" && block.type === "tool_use" && typeof block.id === "string") activity("tool_started", block.id, block.name, object(block.input).command);
        if (type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") activity("tool_ended", block.tool_use_id, undefined, block.content);
      }
      if (type === "assistant") {
        turn.streamedText = false;
        turn.streamedThought = false;
      }
      if (!emitted) activity("session_update");
    } else if (type === "tool_progress") {
      if (typeof message.tool_use_id === "string") activity("tool_output", message.tool_use_id, message.tool_name, message.output);
      else activity("session_update");
    } else if (!init) {
      activity("session_update");
    }
  }

  private observeStart(): void {
    const turn = this.turn;
    if (!turn || turn.started) return;
    turn.started = true;
    this.emit({ type: "turn_started", native_turn_id: turn.input_id, input_id: turn.input_id });
  }

  private request(message: Json): void {
    const id = typeof message.request_id === "string" ? message.request_id : null;
    const request = object(message.request);
    if (!id) return;
    if (request.subtype !== "can_use_tool") {
      // Only permission prompts are supported; anything else is refused at once.
      if (this.turn && (message.session_id === undefined || message.session_id === this.session)) {
        this.emit({ type: "activity", native_turn_id: this.turn.input_id, kind: "session_update" });
      }
      this.emit({ type: "request_refused", method: String(request.subtype ?? "unknown") });
      void this.child?.write(JSON.stringify({ type: "control_response",
        response: { subtype: "error", request_id: id, error: "This managed adapter does not support that request." } })).catch(() => {});
      return;
    }
    if (this.pendingApprovals.size >= 32 || this.pendingApprovals.has(id)) { this.overflow(); return; }
    const tool = typeof request.tool_name === "string" ? request.tool_name : "tool";
    const input = object(request.input);
    // The detail is the very input an allow sends back, so what a human reads is what runs.
    const detail = approvalDetail({ tool_name: tool, input });
    if (detail === null) {
      // Too large to review whole, so it is never put to a human.
      if (this.turn && (message.session_id === undefined || message.session_id === this.session)) {
        this.emit({ type: "activity", native_turn_id: this.turn.input_id, kind: "session_update" });
      }
      this.emit({ type: "request_refused", method: "can_use_tool" });
      void this.child?.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: id,
        response: { behavior: "deny", message: "This request is too large for the operator to review." } } })).catch(() => {});
      return;
    }
    this.pendingApprovals.set(id, input);
    const text = typeof input.command === "string" ? input.command : typeof request.description === "string" ? request.description : JSON.stringify(input);
    this.emit({ type: "approval_requested", native_request_id: id, tool, summary: approvalSummary(text), detail });
  }

  /** Holds the worker and ends it, leaving any running input unconfirmed. */
  private fault(): void {
    this.faulted = true;
    this.emit({ type: "protocol_error" });
    this.failControls();
    void this.child?.stop(100).catch(() => {});
  }

  private finish(message: Json): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    // Claude ends an interrupted turn as an aborted stream; any other failure is an error.
    const outcome = message.subtype === "success" && message.is_error !== true ? "success"
      : turn.interruptRequested && message.terminal_reason === "aborted_streaming" ? "interrupted" : "error";
    if (!turn.started) this.emit({ type: "turn_started", native_turn_id: turn.input_id, input_id: turn.input_id });
    // An approval the turn ended with was settled by the harness.
    for (const id of this.pendingApprovals.keys()) this.emit({ type: "approval_resolved", native_request_id: id });
    this.pendingApprovals.clear();
    if (outcome === "success") {
      if (turn.topLevelModels.size === 1) {
        const [executedModel] = [...turn.topLevelModels];
        this.emit({ type: "model", last_turn_model: executedModel, last_turn_model_source: "observed" });
      } else {
        // Clear stale last-turn evidence on unobserved or ambiguous (mixed top-level) success.
        this.emit({ type: "model", last_turn_model: null, last_turn_model_source: null });
      }
    }
    this.emit({ type: "turn_completed", native_turn_id: turn.input_id, outcome });
    for (const done of this.turnEnds.splice(0)) done(outcome);
    if (outcome !== "success" && authenticationError(message.result ?? message.errors)) this.emit({ type: "state", state: "auth_required" });
  }

  async submit(input: { input_id: string; text: string; mode: InputMode }): Promise<InputOutcome> {
    // A message sent while Claude is busy would wait for its own turn, so a
    // steer is refused, and so is a second turn while one runs.
    // While Claude runs a turn of its own, a written input would be mistaken for it.
    if (this.closed || input.mode === "steer" || this.turn || this.foreignTurn || this.modelSwitchPending) return "rejected";
    this.turn = { input_id: input.input_id, started: false, interruptRequested: false, topLevelModels: new Set() };
    try {
      await this.child!.write(JSON.stringify({ type: "user", message: { role: "user", content: input.text } }));
    } catch (error) {
      if (!(error instanceof UnsentInputError)) return "uncertain";
      // Only input proven unsent frees the turn; otherwise it is Claude's until its result or exit.
      this.turn = null;
      return "rejected";
    }
    this.emit({ type: "input", input_id: input.input_id, outcome: "written" });
    return "written";
  }

  async interrupt(expectedTurnId?: string): Promise<InterruptOutcome> {
    const turn = this.turn;
    if (!turn || (expectedTurnId !== undefined && turn.input_id !== expectedTurnId)) return "not_busy";
    turn.interruptRequested = true;
    // Waits for the turn's end before asking, since its result can arrive before the reply.
    let timer: NodeJS.Timeout | undefined;
    let waiter: (value: "success" | "error" | "interrupted" | "unconfirmed") => void = () => {};
    const forget = () => {
      clearTimeout(timer);
      const index = this.turnEnds.indexOf(waiter);
      if (index >= 0) this.turnEnds.splice(index, 1);
    };
    const ended = new Promise<"success" | "error" | "interrupted" | "unconfirmed">((resolve) => {
      waiter = (value) => { clearTimeout(timer); resolve(value); };
      timer = setTimeout(() => { forget(); resolve("unconfirmed"); }, this.options.requestTimeoutMs ?? 10_000);
      this.turnEnds.push(waiter);
    });
    try {
      await this.control({ subtype: "interrupt" }, this.options.requestTimeoutMs ?? 10_000);
    } catch (error) {
      forget();
      if (this.turn === turn) turn.interruptRequested = false;
      return error instanceof ControlError && error.phase === "rejected" ? "unsupported" : "unconfirmed";
    }
    const outcome = await ended;
    return outcome === "interrupted" ? "interrupted" : outcome === "success" ? "not_busy" : "unconfirmed";
  }

  async answerApproval(id: string, decision: "allow" | "deny", note?: string): Promise<void> {
    const input = this.pendingApprovals.get(id);
    if (!input || this.closed) throw new Error("That native approval is no longer pending.");
    this.pendingApprovals.delete(id);
    await this.child!.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: id,
      response: decision === "allow" ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: note ?? "Denied by the operator." } } }));
  }

  async remoteControl(input: { enabled: boolean; name?: string; reattach_session_id?: string }): Promise<RemoteControlEntry | null> {
    const response = await this.control({ subtype: "remote_control", enabled: input.enabled,
      ...(input.enabled ? { keep_session_on_exit: true, ...(input.name ? { name: input.name } : {}),
        ...(input.reattach_session_id ? { reattach_session_id: input.reattach_session_id } : {}) } : {}) },
      this.options.requestTimeoutMs ?? 10_000).catch((error) => {
      // Only Claude's own error answer is a refusal; a lost or late answer may still have taken effect.
      throw error instanceof ControlError && error.phase === "rejected" ? new RemoteControlRefused() : error;
    });
    if (!input.enabled) return null;
    const id = response.bridge_session_id;
    const url = response.session_url;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || typeof url !== "string" || !/^https:\/\/[^\s]{1,512}$/.test(url)) {
      throw new ControlError("Claude did not name a Remote Control session.", "uncertain", "remote_control");
    }
    return { remote_session_id: id, url };
  }

  async renameRemoteControl(entryId: string, title: string): Promise<boolean> {
    // The entry's id in Claude's session list is the last part of the link remote_control answered with.
    try {
      const response = await this.control({ subtype: "update_cloud_session", session_id: entryId, action: "rename", title },
        this.options.requestTimeoutMs ?? 10_000);
      return response.status === "ok";
    } catch (error) {
      // A Claude Code without this request answers with an error: the name stays as it was.
      if (error instanceof ControlError && error.phase === "rejected") return false;
      throw error;
    }
  }

  async probe(): Promise<"alive" | "gone" | "unknown"> {
    if (!this.child?.alive()) return "gone";
    const inspection = (this.options.processInspector ?? createSystemProcessInspector()).inspect(this.pid);
    if (!inspection) return inspection === null ? "gone" : "unknown";
    if (inspection.startTime?.trim() !== this.processStartedAt) return inspection.startTime ? "gone" : "unknown";
    // Claude's stream has no cheap ping, so liveness is the exact process.
    return "alive";
  }

  exited(code: number | null, signal: string | null): void {
    if (this.closed) return;
    this.closed = true;
    this.failControls();
    this.pendingApprovals.clear();
    for (const done of this.turnEnds.splice(0)) done("unconfirmed");
    this.emit({ type: "exited", code, signal });
  }

  async stop(graceMs: number): Promise<void> {
    await this.child?.stop(graceMs);
    this.failControls();
  }
}
