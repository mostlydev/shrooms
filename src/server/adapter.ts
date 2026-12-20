// The contract between the server and one harness's headless mode. An
// adapter starts a worker process and speaks its native protocol; the
// server owns every decision about when to start, stop, prompt or answer.
// See docs/server.md.

export type Harness = "claude" | "codex" | "grok" | "antigravity" | "opencode";

/** Normalized setting. Only an adapter with a verified writer can enable it. */
export interface ModelSetting {
  id: string;
  label: string;
  kind: "ordered" | "choice" | "unknown";
  writable: boolean;
  values: Array<{ id: string; label: string; description?: string }>;
  default_id: string | null;
  current_id?: string | null;
}

export interface CatalogCapabilities {
  timing: "next_turn" | "when_idle";
  refresh_mode: "live" | "restart_same_session" | "unsupported";
  effort: "turn" | "compound" | "unsupported";
  allow_fresh_clear?: boolean;
  reset: "native" | "concrete" | "pinned" | "unsupported";
}

export interface WorkerModelOption {
  settings?: ModelSetting[];
  efforts?: string[];
  default_effort?: string;
  /** ACP model IDs can encode both axes. Only expose mappings proved by configOptions. */
  base_model?: string;
  effort?: string;
  id: string;
  label: string;
  description?: string;
  is_default?: boolean;
  /** Concrete resolved model id when `id` is an alias or variant specifier. */
  resolved_model?: string | null;
  /** Normalized model variant when the harness scopes model identity by variant (e.g. OpenCode "default"). */
  variant?: string | null;
  /** Whether this choice can be applied live without restarting the current generation. Defaults to true when omitted. */
  applies_live?: boolean;
}

/** Safe to surface. Never include transport errors, model data or account details. */
export class CatalogFailure extends Error {
  constructor(readonly stage: `${"account/read" | "model/list"}:${"unsent" | "uncertain" | "rejected"}` |
    "account/read:auth" | "account/read:timeout" | "model/list:data" | "model/list:cursor" | "model/list:echo" | "model/list:cycle" |
    "model/list:limit" | "publish" | "superseded", readonly rpcCode?: number) {
    super(stage === "account/read:auth" ? "Sign-in required." : "Catalog " + stage);
  }

  get diagnostic(): string {
    return Number.isSafeInteger(this.rpcCode) ? this.stage + ":" + this.rpcCode : this.stage;
  }
}

/** Live model catalog and effective default observed from a harness without prompting. */
export interface WorkerModelCatalog {
  capabilities?: CatalogCapabilities;
  settings?: ModelSetting[];
  refresh_status?: "fresh" | "failed" | "pending" | "stale";
  refresh_error?: string | null;
  /** Opaque adapter account binding. Never expose account credentials. */
  account_binding?: string;
  models: WorkerModelOption[];
  /**
   * Concrete resolved default model for display and response comparison.
   * Never sent directly as a Claude specifier (Claude resets use literal "default").
   */
  default_model: string | null;
  /** True when resetting to default pins the thread to the concrete default model id (no native "default" reset control). */
  default_pinned?: boolean;
  /** Normalized default variant when the harness scopes model identity by variant. */
  default_variant?: string | null;
  /** Providers allowed by the current running generation's policy (e.g. OpenCode OAuth provider policy). */
  allowed_providers?: string[];
  fetched_at: string;
}

/** What an adapter has proven it can do. False means unavailable, never assumed. */
export interface Capabilities {
  prompt: boolean;
  /** A proven native mid-turn input path. Absent means next turn only. */
  steer?: boolean;
  resume: boolean;
  interrupt: boolean;
  approvals: boolean;
  /** Proven model switching path. Absent means unsupported. */
  model_switch?: "next_turn" | "restart_only";
}

/** Explicit per-harness permissions, applied on top of the user's own harness settings. */
export type WorkerPermissions =
  | { harness: "claude"; mode: "default" | "plan" | "bypassPermissions" }
  | { harness: "codex"; sandbox: "read-only" | "workspace-write" | "danger-full-access"; approval: "on-request" | "untrusted" | "never" }
  | { harness: "grok"; mode?: "default" | "bypassPermissions" }
  | { harness: "antigravity"; mode: "default" | "bypassPermissions" }
  | { harness: "opencode"; mode: "default" | "bypassPermissions" };

/**
 * Where a worker's environment value comes from. Specs store references and
 * non-secret literals only. Workers run on the user's own subscription logins,
 * so no reference may name a model API key.
 */
export type EnvReference =
  | { name: string; from: "inherit" }
  | { name: string; from: "literal"; value: string };

export interface WorkerSpec {
  worker_id: string;
  harness: Harness;
  cwd: string;
  model?: string;
  effort?: string;
  /**
   * Transient single-start model target set by the daemon (never persisted in spec_json),
   * for example passing a proven effective default to `thread/resume` during reset.
   */
  model_override?: string;
  /**
   * Transient per-start flag indicating an explicit pending reset-to-default
   * startup override (never persisted in spec_json).
   */
  model_override_reset?: boolean;
  /**
   * Transient concrete resolved model pinned when a startup override was
   * requested, so startup revalidation can detect catalog alias/default drift.
   */
  expected_resolved_model?: string | null;
  permissions: WorkerPermissions;
  /** Explicit operator opt-in: attempt at most one bounded interrupt on model silence >= threshold (default false). */
  auto_interrupt_stalled?: boolean;
  /** Resume this native session; a worker that cannot resume is held, never restarted fresh. */
  resume_session_id?: string;
  env: EnvReference[];
  /**
   * Marks a keeper the server runs: an outside session that joins no room and
   * gets no room endpoint. Claude registers its harness inbox. For Codex
   * only the owning daemon can register and deliver to the private thread.
   */
  keeper?: { alias: string; remote_control: boolean; profile_id?: string };
  /**
   * Set by the server for one start and never stored: the server's
   * TALKING_STICK_DATA_DIR, and for workers that can take a prompt their
   * server endpoint and delivery token. Adapters build the child's
   * environment from env references and these alone: never the daemon's whole
   * environment, so no inherited TT_ROOM or harness identity marker leaks in.
   */
  server_env?: Record<string, string>;
  /**
   * The server's state root, set at spawn: this worker's process evidence
   * lives under it. It never enters the environment.
   */
  state_dir?: string;
}

export class WorkerExecutableError extends Error {
  constructor(readonly envName: "CLAUDE_EXECUTABLE" | "CODEX_EXECUTABLE" | "AGY_EXECUTABLE" | "GROK_EXECUTABLE" | "OPENCODE_EXECUTABLE", message: string) {
    super(message);
    this.name = "WorkerExecutableError";
  }
}

/**
 * A start refused because the harness isn't on a subscription login: not
 * signed in (auth_required), or signed in some other way, such as an API key
 * or another provider (wrong_auth_mode). The server holds the worker
 * instead of counting a crash. The message never carries identity or secrets.
 */
export class AuthModeError extends Error {
  constructor(readonly reason: "auth_required" | "wrong_auth_mode", message: string) {
    super(message);
    this.name = "AuthModeError";
  }
}

export type TransientStartKind = "auth_probe_failed" | "start_timeout";

export interface SanitizedRpcFailure {
  method?: string;
  code?: number;
  phase?: "unsent" | "uncertain" | "rejected";
  /** True when ordinary ACP startup held because a configured model pin could not be verified in the live catalog. */
  pin_unavailable?: true;
}

/** Keeps only safe method characters before recording RPC context in SQLite or UI. */
export function sanitizeRpcMethod(method: string | undefined): string | undefined {
  if (!method) return undefined;
  const cleaned = method.replace(/[^A-Za-z0-9/._-]/g, "?").slice(0, 80);
  return cleaned || undefined;
}

/** Extracts only sanitized (method, code, phase) metadata — never raw error payloads. */
export function sanitizeRpcFailure(rpc?: SanitizedRpcFailure | null): SanitizedRpcFailure | undefined {
  if (!rpc) return undefined;
  const out: SanitizedRpcFailure = {};
  const method = sanitizeRpcMethod(rpc.method);
  if (method) out.method = method;
  if (typeof rpc.code === "number" && Number.isFinite(rpc.code) && Number.isInteger(rpc.code)) out.code = rpc.code;
  if (rpc.phase === "unsent" || rpc.phase === "uncertain" || rpc.phase === "rejected") out.phase = rpc.phase;
  if (rpc.pin_unavailable === true) out.pin_unavailable = true;
  return Object.keys(out).length ? out : undefined;
}

/** Reads sanitized RPC failure metadata from a stored generation exit_json string. */
export function parseExitRpc(exitJson: string | null | undefined): SanitizedRpcFailure | undefined {
  if (!exitJson) return undefined;
  try {
    const parsed = JSON.parse(exitJson) as { rpc?: SanitizedRpcFailure };
    return parsed && typeof parsed === "object" ? sanitizeRpcFailure(parsed.rpc) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Startup failed for a likely transient reason (auth probe timed out or could
 * not complete, or startup handshake went unconfirmed). The daemon may retry
 * boundedly inside the same generation after confirming any child is gone.
 */
export class TransientStartError extends Error {
  readonly rpc?: SanitizedRpcFailure;
  constructor(readonly kind: TransientStartKind, message: string, rpc?: SanitizedRpcFailure) {
    super(message);
    this.name = "TransientStartError";
    this.rpc = sanitizeRpcFailure(rpc);
  }
}

/**
 * Startup was explicitly rejected by the harness protocol (for example, a
 * JSON-RPC error on initialize or thread/resume). Never retried automatically;
 * carries only sanitized (method, code, phase) metadata.
 */
export class StartProtocolError extends Error {
  readonly rpc: SanitizedRpcFailure;
  constructor(message: string, rpc: SanitizedRpcFailure) {
    super(message);
    this.name = "StartProtocolError";
    this.rpc = sanitizeRpcFailure(rpc) ?? {};
  }
}

/**
 * The harness answered that remote access cannot be turned on as asked, for
 * example because the earlier entry can no longer be attached. A timeout or
 * an unreadable answer is not this: the request may still have taken effect.
 */
export class RemoteControlRefused extends Error {
  constructor(message = "The harness refused remote access.") {
    super(message);
    this.name = "RemoteControlRefused";
  }
}

export type InputMode = "start_turn" | "steer";

/**
 * What became of one journalled input. Written means the bytes reached the
 * pipe; accepted means the harness started (or, for a steer, joined) a turn;
 * uncertain means it was written but never acknowledged, and is never retried.
 */
export type InputOutcome = "written" | "accepted" | "queued" | "rejected" | "uncertain";
export type InterruptOutcome = "interrupted" | "not_busy" | "unsupported" | "unconfirmed";

export type TurnPhase = "model" | "tool" | "permission";
export type TurnActivity = "text" | "thought" | "plan" | "tool_started" | "tool_output" | "tool_ended"
  | "permission_requested" | "permission_resolved" | "session_update";

export type TurnErrorKind = "provider_exhausted" | "rate_limited" | "auth_required" | "rejected";

/** Strictly sanitized, secret-free summary of a correlated ACP session/prompt rejection. */
export interface TurnErrorInfo {
  kind: TurnErrorKind;
  method: "session/prompt";
  phase: "rejected";
  code: number | null;
}

export type WorkerEvent =
  | { type: "session"; session_id: string }
  | {
      type: "model";
      thread_effort?: string | null;
      thread_model?: string | null;
      thread_model_source?: "observed" | "configured" | "unknown";
      last_turn_model?: string | null;
      last_turn_model_source?: "observed" | "rerouted" | null;
      catalog?: WorkerModelCatalog;
    }
  | { type: "input"; input_id: string; outcome: InputOutcome; native_turn_id?: string }
  | { type: "turn_started"; native_turn_id: string; input_id?: string }
  /** Only the private turn log may serialize detail. Never write it to shared logs or SQLite. */
  | { type: "activity"; native_turn_id: string; kind: TurnActivity; read?: import("../worker-view.js").ObservedRead; activity_id?: string; detail?: { tool?: string; text?: string } }
  | { type: "turn_completed"; native_turn_id: string; outcome: "success" | "error" | "interrupted"; error?: TurnErrorInfo }
  /** The summary is one short line; detail is the whole native request, as a human reviews it. */
  | { type: "approval_requested"; native_request_id: string; tool: string; summary: string; detail: string }
  /** A permission request refused and cancelled directly by the adapter without offering an answer. */
  | { type: "approval_refused"; native_request_id: string; tool: string; summary: string; detail: string }
  /** The harness settled a pending request itself, such as Codex's serverRequest/resolved after an interrupt. */
  | { type: "approval_resolved"; native_request_id: string }
  /** wrong_auth_mode: the harness is signed in with an API key, not a subscription; the server holds it. */
  | { type: "state"; state: "idle" | "busy" | "awaiting_input" | "auth_required" | "wrong_auth_mode" | "disconnected" }
  | { type: "resume_failed" }
  | { type: "request_refused"; method: string }
  /** The harness broke its protocol, such as naming another session: the server holds the worker. */
  | { type: "protocol_error" }
  /** A protocol queue overflowed: the server holds the worker. */
  | { type: "overflow" }
  | { type: "exited"; code: number | null; signal: string | null };

/** Native refusal forms that do not carry a denial explanation. */
export type ApprovalRefusal = "decline" | "cancel";

export interface WorkerHandle {
  readonly pid: number;
  readonly processStartedAt: string;
  readonly pgid: number;
  readonly generation: number;
  sessionId(): string | null;
  /** Events in order. Adapters drain the child's output continuously. */
  onEvent(listener: (event: WorkerEvent) => void): void;
  /** Private Codex keeper only. Ordinary prompts and steering are refused. */
  askKeeper?(question: import("./adapters/codex-keeper-session.js").KeeperQuestion): Promise<string | null>;
  /** Writes one journalled input; a timeout after writing resolves uncertain. */
  submit(input: { input_id: string; text: string; mode: InputMode }): Promise<InputOutcome>;
  /** With a native turn id, interrupts only that turn: any other, or none, is not_busy. */
  interrupt(expectedTurnId?: string): Promise<InterruptOutcome>;
  /**
   * When an interrupt returned before its underlying session-wide cancel write
   * settled on the child transport, returns a promise that settles when that
   * write finishes (or null when no cancel write is pending). The daemon keeps
   * same-worker prompts and controls fenced until it settles.
   */
  pendingControlWrite?(): Promise<void> | null;
  /**
   * Answers the request with this native id on this handle's generation only.
   * It rejects when the harness no longer has that request pending.
   */
  answerApproval(nativeRequestId: string, decision: "allow" | "deny", note?: string): Promise<ApprovalRefusal | void>;
  /**
   * Turns the harness's own remote access for this session on or off, where it
   * has one. Resolves with the remote entry, or null when it was turned off.
   * Rejects when the harness refused or did not answer.
   */
  /** Rejects with RemoteControlRefused only on the harness's own refusal; any other failure leaves the outcome unknown. */
  remoteControl?(input: { enabled: boolean; name?: string; reattach_session_id?: string }): Promise<RemoteControlEntry | null>;
  /**
   * Renames this session's remote entry in the harness's own session list. False means the harness
   * would not; it rejects when the answer was lost, since the rename may still have happened.
   */
  renameRemoteControl?(entryId: string, title: string): Promise<boolean>;
  /** A non-model liveness check: the process, and a protocol ping where one exists. */
  probe(): Promise<"alive" | "gone" | "unknown">;
  /**
   * Arms (or clears) a native next-turn model override on this running generation
   * without interrupting an active turn or restarting the process.
   */
  setNextTurnModel?(model: string | null, effort?: string): void;
  /**
   * Applies a model change immediately on an idle running generation via a native
   * control request (e.g. Claude Code `set_model`, OpenCode `POST /api/session/:id/model`) without restarting.
   */
  setModel?(input: { model: string | null; expectedResolved?: string | null }): Promise<
    | { status: "applied"; model: string }
    | { status: "busy"; error?: string }
    | { status: "rejected"; error: string; quarantine?: "protocol_error" | "wrong_auth_mode" }
    | { status: "uncertain"; error: string; quarantine?: "protocol_error" | "wrong_auth_mode" }
  >;
  /** Reads the harness's live model catalog and effective default without prompting or restarting. */
  refreshModelCatalog?(): Promise<WorkerModelCatalog>;
  /** Only a still-current catalog may be saved after a transient store failure. */
  catalogRevision?(): number;
  /** Stdin EOF, then the process group, then SIGKILL after the grace. */
  stop(graceMs: number): Promise<void>;
}

/** The harness's remote entry for one session: its stable id and the page that opens it. */
export interface RemoteControlEntry { remote_session_id: string; url: string }

/** The child's exact identity, reported the moment it exists. */
export interface SpawnedProcess {
  pid: number;
  processStartedAt: string;
  pgid: number;
}

export interface HarnessAdapter {
  readonly harness: Harness;
  capabilities(): Capabilities;
  /**
   * Spawns and handshakes only; it never takes a prompt. It must call onSpawn
   * synchronously right after spawning, before the handshake, so the
   * server owns the child even if it crashes mid-handshake. A child whose
   * handshake fails is stopped before start rejects. When signal aborts, the
   * server is stopping: stop the child and reject promptly.
   */
  start(spec: WorkerSpec, generation: number, onSpawn: (process: SpawnedProcess) => void, signal?: AbortSignal): Promise<WorkerHandle>;
}
