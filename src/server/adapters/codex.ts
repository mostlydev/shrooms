import { confinedKeeperCommand } from "./codex-keeper-profile.js";
import { CodexKeeperSession } from "./codex-keeper-session.js";
import { createHash } from "node:crypto";
import { capabilitiesFor, catalogId, catalogLabel } from "./catalog.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createProcessEvidence } from "../../server-process-evidence.js";
import { createSystemProcessInspector, type ProcessInspector } from "../../process-utils.js";
import { approvalDetail, approvalSummary } from "../approval-detail.js";
import { CatalogFailure, AuthModeError, StartProtocolError, TransientStartError, WorkerExecutableError, type ApprovalRefusal, type Capabilities, type HarnessAdapter, InputMode, InputOutcome, type InterruptOutcome, SpawnedProcess, WorkerEvent, WorkerHandle, type WorkerModelCatalog, type WorkerModelOption, WorkerSpec } from "../adapter.js";
import { spawnManagedProcess, UnsentInputError, workerEnvironment, type ManagedProcess } from "./process.js";
import { turnDetail } from "./turn-content.js";

const TOOL_ITEMS = new Set([
  "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch", "imageView", "imageGeneration"
]);

type Json = Record<string, unknown>;
function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}
function nativeKey(id: string | number): string { return `${typeof id === "number" ? "n" : "s"}:${id}`; }

class RpcError extends Error {
  readonly phase: "unsent" | "uncertain" | "rejected";
  constructor(
    message: string,
    readonly unsent = false,
    readonly code?: number,
    readonly auth = false,
    readonly method?: string,
    phase?: "unsent" | "uncertain" | "rejected"
  ) {
    super(message);
    this.phase = phase ?? (unsent ? "unsent" : "uncertain");
  }
}

class RpcTimeoutError extends RpcError {}

function authenticationError(value: unknown): boolean {
  return /unauth|authentication|not logged|401|login required/i.test(JSON.stringify(value ?? {}));
}

/** One JSON-RPC connection to the app-server process this handle owns. */
class Rpc {
  process: ManagedProcess | null = null;
  private id = 0;
  private pending = new Map<number, { method: string; resolve(value: Json): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  constructor(private notify: (message: Json) => void) {}
  receive(line: string): void {
    let message: Json;
    try { message = object(JSON.parse(line)); } catch { this.close(); throw new Error("Malformed Codex protocol frame."); }
    if (typeof message.method === "string") { this.notify(message); return; }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer); this.pending.delete(message.id);
    if (message.error) {
      const code = object(message.error).code;
      // Do not retain a raw server error: it can contain user or auth data.
      pending.reject(new RpcError("Codex rejected the protocol request.",
        code === -32600 || code === -32601 || code === -32602, typeof code === "number" ? code : undefined,
        authenticationError(message.error), pending.method, "rejected"));
    } else if (message.result !== undefined) pending.resolve(object(message.result));
    else pending.reject(new RpcError("Codex returned an invalid response.", false, undefined, false, pending.method, "rejected"));
  }
  request(method: string, params: Json, timeoutMs: number, written?: () => void): Promise<Json> {
    if (!this.process?.alive()) return Promise.reject(new RpcError("Codex is not connected.", true, undefined, false, method, "unsent"));
    if (this.pending.size >= 64) return Promise.reject(new RpcError("Codex has too many pending requests.", true, undefined, false, method, "unsent"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new RpcTimeoutError("Codex request is unconfirmed.", false, undefined, false, method, "uncertain")); }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.process!.write(JSON.stringify({ id, method, params })).then(written, (error) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(timer); this.pending.delete(id);
        const unsent = error instanceof UnsentInputError;
        reject(new RpcError("Codex write is unconfirmed.", unsent, undefined, false, method, unsent ? "unsent" : "uncertain"));
      });
    });
  }
  send(message: Json): Promise<void> {
    return this.process?.write(JSON.stringify(message)) ?? Promise.reject(new UnsentInputError("Codex is not connected."));
  }
  close(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new RpcError("Codex connection ended.", false, undefined, false, pending.method, "uncertain"));
    }
    this.pending.clear();
  }
}

export interface CodexAdapterOptions {
  /** Injectable executable/prefix for deterministic native-protocol fixtures. */
  command?: string;
  argsPrefix?: string[];
  requestTimeoutMs?: number;
  startTimeoutMs?: number;
  /** The CODEX_HOME to run in; the user's own (CODEX_HOME, else ~/.codex) by default. */
  home?: string;
  /** Shared process inspector (e.g. daemon's async tick snapshot) for non-blocking liveness probes. */
  processInspector?: ProcessInspector;
}

const NATIVE_EXECUTABLE_MAGIC = new Set(["7f454c46", "cffaedfe", "cefaedfe", "feedfacf", "feedface", "cafebabe"]);
const MAX_EXEC_WRAPPER_BYTES = 4096;
const SHELL_SHEBANG = /^#!\s*(?:\/(?:usr\/)?bin\/(?:ba)?sh|\/usr\/bin\/env\s+(?:-S\s+)?(?:ba)?sh)\s*$/;

function isNativeExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    const prefix = Buffer.alloc(4);
    const fd = fs.openSync(filePath, "r");
    let bytesRead = 0;
    try { bytesRead = fs.readSync(fd, prefix, 0, 4, 0); } finally { fs.closeSync(fd); }
    if (bytesRead < 4 || !NATIVE_EXECUTABLE_MAGIC.has(prefix.toString("hex"))) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Recognize literal absolute paths and a forwarding-only command. This is not a shell parser.
const PACKAGE_EXEC = /^exec[ \t]+(?:'(\/[^']+)'|"(\/[^"\\$`]+)"|(\/[A-Za-z0-9._/@:+-]+))[ \t]+(?:-c[ \t]+(?:check_for_update_on_startup=false|'check_for_update_on_startup=false'|"check_for_update_on_startup=false")[ \t]+)?"\$@"$/;

/**
 * Unwrap a minimal package shell wrapper without executing it. Only an explicit
 * "$@" forwarder is supported. The Arch package's optional update-notice flag
 * does not affect app-server operation and is intentionally not forwarded.
 * Reject other wrapper behavior instead of silently changing the worker config.
 */
function resolveNativeExecWrapper(wrapperPath: string): string | null {
  try {
    const stat = fs.statSync(wrapperPath);
    if (!stat.isFile() || stat.size > MAX_EXEC_WRAPPER_BYTES) return null;
    fs.accessSync(wrapperPath, fs.constants.X_OK);
    const content = fs.readFileSync(wrapperPath, "utf8");
    if (content.includes("\0")) return null;
    const lines = content.split(/\r?\n/);
    if (!SHELL_SHEBANG.test(lines[0] ?? "")) return null;
    let target: string | null = null;
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (target !== null) return null;
      const execMatch = PACKAGE_EXEC.exec(trimmed);
      if (!execMatch) return null;
      target = execMatch[1] ?? execMatch[2] ?? execMatch[3];
    }
    if (!target) return null;
    const resolved = fs.realpathSync(target);
    if (path.basename(resolved) === "mise" || path.basename(resolved) === "asdf") return null;
    return isNativeExecutable(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/** Resolve the official npm shim or a minimal package exec wrapper to the native executable, never own a wrapper process. */
export function resolveCodexExecutable(env: NodeJS.ProcessEnv): string {
  const explicit = env.CODEX_EXECUTABLE;
  if (explicit && !path.isAbsolute(explicit)) throw new WorkerExecutableError("CODEX_EXECUTABLE", "CODEX_EXECUTABLE must be an absolute native executable path.");
  const candidates = explicit ? [explicit] : (env.PATH ?? "").split(path.delimiter).filter(Boolean).map(dir => path.join(dir, "codex"));
  const triple = process.platform === "darwin" ? `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`
    : `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-musl`;
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate);
      // Version-manager shims are not the process the server can own.
      if (path.basename(real) === "mise" || path.basename(real) === "asdf") continue;
      if (isNativeExecutable(real)) return real;
      const wrapped = resolveNativeExecWrapper(real);
      if (wrapped) return wrapped;
      const root = path.dirname(path.dirname(real));
      const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
      if (manifest.name !== "@openai/codex") continue;
      const platformPackage = `@openai/codex-${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch}`;
      let vendor = path.join(root, "vendor");
      try { vendor = path.join(path.dirname(createRequire(path.join(root, "package.json")).resolve(`${platformPackage}/package.json`)), "vendor"); } catch { /* older bundled layout */ }
      const native = path.join(vendor, triple, "bin", "codex");
      fs.accessSync(native, fs.constants.X_OK);
      return fs.realpathSync(native);
    } catch { /* Try the next PATH entry, without executing an arbitrary shim. */ }
  }
  throw new WorkerExecutableError("CODEX_EXECUTABLE", "Cannot find a native Codex executable. Set an explicit CODEX_EXECUTABLE environment reference to its absolute path.");
}

export class CodexAdapter implements HarnessAdapter {
  readonly harness = "codex" as const;
  constructor(private readonly options: CodexAdapterOptions = {}) {}
  capabilities(): Capabilities {
    const supported = process.platform !== "win32";
    return {
      prompt: supported, steer: supported, resume: supported, interrupt: supported, approvals: supported,
      ...(supported ? { model_switch: "next_turn" as const } : {})
    };
  }
  async start(spec: WorkerSpec, generation: number, onSpawn: (process: SpawnedProcess) => void,
    signal?: AbortSignal): Promise<WorkerHandle> {
    if (spec.harness !== "codex" || spec.permissions.harness !== "codex") throw new Error("Codex needs explicit Codex permissions.");
    const keeper = spec.keeper;
    if (keeper && (!keeper.profile_id || !spec.state_dir || keeper.remote_control !== false ||
        spec.permissions.sandbox !== "read-only" || spec.permissions.approval !== "on-request" ||
        spec.env.length || this.options.command || this.options.argsPrefix || this.options.home ||
        spec.server_env?.TT_SERVER_TOKEN || spec.server_env?.TT_SERVER_ENDPOINT)) {
      throw new StartProtocolError("Codex keepers require a private profile and confined launcher.", {});
    }
    const launch = keeper ? confinedKeeperCommand(spec.state_dir!, keeper.profile_id!, resolveCodexExecutable(process.env)) : null;
    if (launch && launch.cwd !== spec.cwd) throw new StartProtocolError("Codex keeper folder changed.", {});
    if (launch?.signInNeeded) throw new AuthModeError("auth_required", "Sign in to the keeper's private Codex profile.");
    const env: NodeJS.ProcessEnv = launch?.env ?? workerEnvironment(spec);
    if (signal?.aborted) throw new Error("Codex start aborted.");
    // The user's own CODEX_HOME, with their config and subscription login,
    // unless the spec names one; nothing is created or copied.
    env.CODEX_HOME ??= this.options.home ?? process.env.CODEX_HOME ?? path.join(env.HOME ?? os.homedir(), ".codex");
    const evidence = spec.server_env?.TT_SERVER_TOKEN && spec.server_env.TT_SERVER_ENDPOINT && spec.state_dir
      ? createProcessEvidence({ stateDir: spec.state_dir, workerId: spec.worker_id,
        generation, harness: "codex", endpoint: spec.server_env.TT_SERVER_ENDPOINT,
        token: spec.server_env.TT_SERVER_TOKEN }) : null;
    if (evidence) env.TT_SERVER_PROCESS_FILE = evidence.file;
    // One app-server process runs more than this worker's conversation: Codex
    // also starts internal threads (memory consolidation, summaries, sub-agents)
    // that inherit its environment. Only the bound conversation is a member.
    const handle = new CodexHandle(spec, generation, this.options, evidence ? (session) => evidence.bindSession(session) : undefined);
    try {
      const command = launch?.command ?? this.options.command ?? resolveCodexExecutable(env);
      const child = await spawnManagedProcess({ command,
        args: launch?.args ?? [...(this.options.argsPrefix ?? []), "app-server", "--listen", "stdio://"], cwd: spec.cwd, env, signal,
        onSpawn: (process) => {
          evidence?.record(process, null);
          onSpawn(process);
        }, onLine: (line) => handle.receive(line), onExit: (code, exitSignal) => {
          evidence?.clear();
          handle.exited(code, exitSignal);
        },
        onOverflow: () => handle.overflow() });
      handle.attach(child);
      await handle.initialize();
      if (signal?.aborted) throw new Error("Codex start aborted.");
      return handle;
    } catch (error) {
      await handle.stop(100).catch(() => {});
      evidence?.clear();
      if (error instanceof RpcError) {
        if (error.auth) throw new AuthModeError("auth_required", "Sign in to Codex before starting this worker.");
        if (error.phase === "uncertain" && !signal?.aborted) {
          throw new TransientStartError("start_timeout", error.message, { method: error.method, phase: error.phase });
        }
        if (error.phase === "rejected") {
          throw new StartProtocolError(error.message, { method: error.method, code: error.code, phase: error.phase });
        }
      }
      throw error;
    }
  }
}

interface PendingApproval { id: string | number; method: string; choices: unknown[] | null }

class CodexHandle implements WorkerHandle {
  private child: ManagedProcess | null = null;
  private readonly rpc: Rpc;
  private readonly keeperSession?: CodexKeeperSession;
  readonly askKeeper?: WorkerHandle["askKeeper"];
  private thread: string | null = null;
  private turn: string | null = null;
  private inputStarting: string | null = null;
  private listeners: Array<(event: WorkerEvent) => void> = [];
  private queued: WorkerEvent[] = [];
  private pendingApprovals = new Map<string, PendingApproval>();
  private turnEnds = new Map<string, Array<(outcome: string) => void>>();
  private completed = new Map<string, "success" | "error" | "interrupted">();
  private catalogSequence = 0;
  private publication = 0;
  private accountBinding?: string;
  private accountEpoch = 0;
  private initialized = false;
  private closed = false;
  private overflowed = false;
  private authRequired = false;
  private disconnected = false;
  private resumeFailed = false;
  private reloading: Promise<boolean> | null = null;
  private threadModel: string | null = null;
  private pendingEffort?: string;
  private pendingNextTurnModel: string | null = null;
  private turnModels = new Map<string, { model: string; source: "observed" | "rerouted" }>();
  private seenTurns = new Set<string>();
  readonly generation: number;
  constructor(private readonly spec: WorkerSpec, generation: number, private readonly options: CodexAdapterOptions,
    private readonly bindSession?: (session: string) => void) {
    this.generation = generation;
    this.rpc = new Rpc((message) => this.notification(message));
    if (spec.keeper) {
      const session = this.keeperSession = new CodexKeeperSession(spec,
        (method, params) => this.rpc.request(method, params, this.options.startTimeoutMs ?? 15_000));
      this.askKeeper = question => session.ask(question);
    }
  }
  get pid(): number { return this.child!.pid; }
  get processStartedAt(): string { return this.child!.processStartedAt; }
  get pgid(): number { return this.child!.pgid; }
  sessionId(): string | null { return this.thread; }
  attach(child: ManagedProcess): void { this.child = child; this.rpc.process = child; }
  receive(line: string): void { this.rpc.receive(line); }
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
    this.rpc.close();
    void this.child?.stop(100).catch(() => {});
  }
  async initialize(): Promise<void> {
    const timeout = this.options.startTimeoutMs ?? 15_000;
    await this.rpc.request("initialize", { clientInfo: { name: "talking_stick_server", version: "1" },
      capabilities: { experimentalApi: true } }, timeout);
    await this.rpc.send({ method: "initialized", params: {} });
    if (this.keeperSession) {
      const opened = await this.keeperSession.open();
      this.thread = opened.threadId;
      this.threadModel = opened.threadModel;
      this.emit({ type: "session", session_id: this.thread });
      this.emit({
        type: "model",
        thread_model: opened.threadModel,
        thread_model_source: opened.threadModelSource,
        thread_effort: opened.threadEffort
      });
      this.initialized = true;
      return;
    }
    await this.openThread(this.spec.resume_session_id);
    // Initial workspace routing can finish before the thread is ready. Never
    // launch a parallel unbound list from that notification.
    const auth = await this.checkAuthentication();
    if (auth === "wrong") {
      throw new AuthModeError("wrong_auth_mode", "Codex is not signed in with a ChatGPT subscription; headless workers never use an API key or another provider.");
    }
    this.initialized = true;
    if (auth === "missing") return;
    // Discover the live model catalog asynchronously so startup never blocks on model/list.
    this.discoverCatalog(true);
  }

  private discoverCatalog(authenticated = false): void {
    const expected = this.catalogSequence + 1;
    void this.loadCatalog(authenticated).catch(error => {
      if (expected !== this.catalogSequence || this.closed) return;
      const stage = error instanceof CatalogFailure ? error.diagnostic : "internal";
      if (stage === "publish" || stage === "superseded" || (stage === "account/read:auth" && this.authRequired)) return;
      this.publishCatalog({ models: [], default_model: null, capabilities: capabilitiesFor("codex"),
        refresh_status: "failed", refresh_error: "Model discovery failed [" + stage + "].",
        fetched_at: new Date().toISOString() });
    });
  }

  catalogRevision(): number {
    return this.closed ? -1 : this.publication;
  }

  private publishCatalog(catalog: WorkerModelCatalog): boolean {
    this.publication++;
    try {
      this.emit({ type: "model", catalog });
      return true;
    } catch {
      // A listener may already have saved this result. Never emit a second, empty catalog.
      process.emitWarning("Codex catalog delivery failed [publish].");
      return false;
    }
  }

  setNextTurnModel(model: string | null, effort?: string): void {
    this.pendingEffort = effort;
    this.pendingNextTurnModel = model;
  }

  private get catalogRequestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? 10_000;
  }

  refreshModelCatalog(): Promise<WorkerModelCatalog> {
    if (this.keeperSession) return Promise.reject(new CatalogFailure("model/list:unsent"));
    // Idle and explicit reloads can wait longer than startup and liveness probes.
    return this.loadCatalog(false, this.catalogRequestTimeoutMs);
  }

  private async loadCatalog(authenticated: boolean, accountTimeoutMs?: number): Promise<WorkerModelCatalog> {
    const sequence = ++this.catalogSequence;
    this.publication++;
    try {
      if (!authenticated && await this.checkAuthentication(accountTimeoutMs) !== "ok") throw new CatalogFailure("account/read:auth");
    } catch (error) {
      if (error instanceof RpcTimeoutError) throw new CatalogFailure("account/read:timeout");
      if (error instanceof RpcError) throw new CatalogFailure(`account/read:${error.phase}`, error.code);
      throw error;
    }
    if (sequence !== this.catalogSequence || this.closed) throw new CatalogFailure("superseded");
    const binding = this.accountBinding;
    const catalog = await this.fetchModelCatalog();
    if (this.closed || this.catalogSequence !== sequence || binding !== this.accountBinding) {
      throw new CatalogFailure("superseded");
    }
    if (!this.publishCatalog(catalog)) throw new CatalogFailure("publish");
    return catalog;
  }

  private async fetchModelCatalog(): Promise<WorkerModelCatalog> {
    const timeout = this.catalogRequestTimeoutMs;
    const models: WorkerModelOption[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
      const page: Json = await this.rpc.request("model/list", { cursor, limit: 50, includeHidden: false }, timeout)
        .catch(error => {
          if (error instanceof RpcError) throw new CatalogFailure(`model/list:${error.phase}`, error.code);
          throw error;
        });
      if (!Array.isArray(page.data)) throw new CatalogFailure("model/list:data");
      const data = page.data;
      for (const entry of data) {
        const item = object(entry);
        const id = item.model || item.id;
        if (!catalogId(id) || item.hidden === true || seen.has(id)) continue;
        seen.add(id);
        const values = new Map<string, { id: string; label: string; description?: string }>();
        for (const raw of Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : []) {
          const option = object(raw);
          const value = option.reasoningEffort;
          if (!catalogId(value) || values.has(value)) continue;
          values.set(value, { id: value, label: catalogLabel(option.displayName ?? option.label, value),
            description: catalogLabel(option.description, "") });
        }
        const efforts = [...values.keys()];
        models.push({
          ...(efforts.length ? { efforts, settings: [{ id: "effort", label: "Effort", kind: "ordered" as const,
            writable: true, values: [...values.values()], default_id: null }] } : {}),
          ...(typeof item.defaultReasoningEffort === "string" && efforts.includes(item.defaultReasoningEffort)
            ? { default_effort: item.defaultReasoningEffort } : {}),
          id,
          label: catalogLabel(item.displayName, id),
          ...(typeof item.description === "string" && item.description.trim() ? { description: catalogLabel(item.description, "") } : {}),
          ...(item.isDefault === true ? { is_default: true } : {})
        });
      }
      const next = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : null;
      if (page.nextCursor != null && typeof page.nextCursor !== "string") throw new CatalogFailure("model/list:cursor");
      if (!next) break;
      if (next === cursor) throw new CatalogFailure("model/list:echo");
      if (cursors.has(next)) throw new CatalogFailure("model/list:cycle");
      if (pageIndex === 19) throw new CatalogFailure("model/list:limit");
      cursors.add(next);
      cursor = next;
    }
    let configDefault: string | null = null;
    let configEffort: unknown;
    try {
      const cfg = await this.rpc.request("config/read", { cwd: this.spec.cwd }, Math.min(timeout, 3_000));
      const configured = object(cfg.config).model;
      configEffort = object(cfg.config).model_reasoning_effort;
      if (typeof configured === "string" && configured.trim()) configDefault = configured.trim();
    } catch { /* Older app-server or stub without config/read falls back to model/list isDefault. */ }
    // An explicit profile default takes precedence. An unsupported profile
    // value cannot be silently replaced by the model's built-in default.
    if (configEffort != null) {
      for (const entry of models) {
        if (typeof configEffort === "string" && entry.efforts?.includes(configEffort)) entry.default_effort = configEffort;
        else delete entry.default_effort;
      }
    }
    const listedDefault = models.find((m) => m.is_default)?.id ?? null;
    return {
      models,
      capabilities: capabilitiesFor("codex"), account_binding: this.accountBinding,
      default_model: configDefault ?? listedDefault,
      fetched_at: new Date().toISOString()
    };
  }

  private async openThread(resume?: string): Promise<void> {
    const timeout = this.options.startTimeoutMs ?? 15_000;
    const permissions = this.spec.permissions;
    if (permissions.harness !== "codex") throw new Error("Invalid Codex permission settings.");
    const dataDir = this.spec.server_env?.TALKING_STICK_DATA_DIR;
    const config: Json = { "sandbox_workspace_write.network_access": false };
    if (permissions.sandbox === "workspace-write" && dataDir) config["sandbox_workspace_write.writable_roots"] = [path.resolve(dataDir)];
    if (this.spec.effort) config.model_reasoning_effort = this.spec.effort;
    const requestedModel = this.spec.model_override ?? this.spec.model;
    const result = await this.rpc.request(resume ? "thread/resume" : "thread/start", {
      ...(resume ? { threadId: resume, excludeTurns: true } : {}),
      cwd: this.spec.cwd, sandbox: permissions.sandbox, approvalPolicy: permissions.approval, config,
      ...(requestedModel ? { model: requestedModel } : {}),
      developerInstructions: "You are a managed shrooms worker. Use the rooms skill for coordination. " +
        "Never change approval or permission settings, adopt another session, or repeat unconfirmed side effects after a crash." }, timeout);
    const thread = object(result.thread);
    const sandbox = object(result.sandbox);
    const expected = {
      "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess"
    }[permissions.sandbox];
    if (typeof thread.id !== "string" || (resume && thread.id !== resume) ||
        result.approvalPolicy !== permissions.approval || sandbox.type !== expected ||
        (expected !== "dangerFullAccess" && sandbox.networkAccess === true)) {
      throw new Error("Codex did not establish the requested session and permissions.");
    }
    if (expected === "workspaceWrite" && dataDir &&
        !(Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.includes(path.resolve(dataDir)))) {
      throw new Error("Codex did not establish the explicit Talking Stick metadata writable root.");
    }
    if (object(thread.status).type !== "idle") throw new Error("Codex did not establish an idle owned session.");
    // Bound before any prompt, so the worker's first tt command finds it.
    this.bindSession?.(thread.id);
    this.thread = thread.id;
    this.emit({ type: "session", session_id: this.thread });
    // Name our new chat before a bootstrap prompt can supply the sidebar title.
    // Even a blank resumed title belongs to the operator. A cosmetic RPC failure
    // must never retry startup or create another conversation.
    if (!resume) {
      const name = this.spec.keeper?.alias ?? this.spec.worker_id;
      await this.rpc.request("thread/name/set", { threadId: this.thread, name },
        Math.min(this.options.requestTimeoutMs ?? 2_000, 2_000)).catch(() => {});
    }
    const observedModel = typeof result.model === "string" && result.model.trim()
      ? result.model.trim()
      : typeof thread.model === "string" && thread.model.trim() ? thread.model.trim() : null;
    this.threadModel = observedModel;
    this.emit({
      type: "model",
      thread_effort: typeof result.reasoningEffort === "string" ? result.reasoningEffort : null,
      thread_model: observedModel,
      thread_model_source: observedModel ? "observed" : "unknown"
    });
  }

  private invalidateAccount(): void {
    this.accountBinding = undefined;
    this.publishCatalog({ models: [], default_model: null,
      capabilities: capabilitiesFor("codex"), refresh_status: "stale",
      refresh_error: "Account changed. Reload required.", fetched_at: "" });
  }

  /** Only a ChatGPT login is eligible. A missing login waits. Other providers are refused. */
  private async checkAuthentication(timeoutMs = 2_000): Promise<"ok" | "missing" | "wrong"> {
    const epoch = this.accountEpoch;
    let result = await this.rpc.request("account/read", { refreshToken: false }, timeoutMs);
    if (epoch !== this.accountEpoch) {
      if (this.initialized) throw new CatalogFailure("superseded");
      const retryEpoch = this.accountEpoch;
      result = await this.rpc.request("account/read", { refreshToken: false }, timeoutMs);
      if (retryEpoch !== this.accountEpoch) throw new CatalogFailure("superseded");
    }
    const account = result.account === null || result.account === undefined ? null : object(result.account);
    const binding = createHash("sha256").update(JSON.stringify([result.userId, account?.type, account?.id, account?.email, account?.planType])).digest("hex");
    if (this.accountBinding && this.accountBinding !== binding) this.invalidateAccount();
    this.accountBinding = binding;
    const verdict = account?.type === "chatgpt" ? "ok" : !account && result.requiresOpenaiAuth !== false ? "missing" : "wrong";
    if (verdict === "wrong") {
      this.emit({ type: "state", state: "wrong_auth_mode" });
    } else if (verdict === "missing") {
      if (!this.authRequired) {
        this.publishCatalog({ models: [], default_model: null, capabilities: capabilitiesFor("codex"),
          refresh_status: "pending", refresh_error: "Waiting for sign-in [account/read:auth].", fetched_at: "" });
      }
      this.authRequired = true;
      this.emit({ type: "state", state: "auth_required" });
    } else if (this.authRequired) {
      this.authRequired = false;
      if (!this.turn && !this.disconnected) this.emit({ type: "state", state: "idle" });
    }
    return verdict;
  }

  private observeActivity(method: string, params: Json): void {
    if (this.keeperSession) return;
    if (!this.turn) return;
    // Untagged-turn notifications on this thread refresh activity metadata only
    // and never enter typed turn-log or tool-state tracking.
    if (params.turnId === undefined) {
      this.emit({ type: "activity", native_turn_id: this.turn, kind: "session_update" });
      return;
    }
    if (params.turnId !== this.turn) return;
    const item = object(params.item);
    const kind = method === "item/agentMessage/delta" ? "text" :
      ["item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded"].includes(method) ? "thought" :
        method === "item/plan/delta" || method === "turn/plan/updated" ? "plan" :
          ["item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/mcpToolCall/progress"].includes(method) ? "tool_output" :
            typeof item.type === "string" && TOOL_ITEMS.has(item.type)
              ? method === "item/started" ? "tool_started" : method === "item/completed" ? "tool_ended" : null : null;
    const id = typeof item.id === "string" ? item.id : params.itemId;
    if (!kind || (kind.startsWith("tool_") && typeof id !== "string")) {
      this.emit({ type: "activity", native_turn_id: this.turn, kind: "session_update" });
      return;
    }
    const tool = kind.startsWith("tool_") ? item.tool ?? item.type : undefined;
    const text = params.delta ?? params.message ?? (kind === "tool_started" ? item.command :
      kind === "tool_ended" && item.type !== "commandExecution" ? object(item.result).content : undefined);
    this.emit({ type: "activity", native_turn_id: this.turn, kind, activity_id: typeof id === "string" ? id : undefined,
      detail: turnDetail(tool, text) });
  }

  private recordSeenTurn(id: string): void {
    this.seenTurns.add(id);
    if (this.seenTurns.size > 128) this.seenTurns.delete(this.seenTurns.values().next().value!);
  }
  private recordTurnModel(id: string, entry: { model: string; source: "observed" | "rerouted" }): void {
    this.turnModels.set(id, entry);
    if (this.turnModels.size > 64) this.turnModels.delete(this.turnModels.keys().next().value!);
  }
  private requireAuthentication(): void {
    this.keeperSession?.close();
    this.authRequired = true;
    this.emit({ type: "state", state: "auth_required" });
  }

  private notification(message: Json): void {
    const method = message.method as string;
    const params = object(message.params);
    if (typeof message.id === "number" || typeof message.id === "string") {
      this.approval(message.id, method, params); return;
    }
    if (this.keeperSession) {
      if (method === "account/updated" && this.initialized) {
        this.keeperSession.close();
        this.emit({ type: "protocol_error" });
        return;
      }
      this.keeperSession.observe(method, params);
    }
    if (method === "account/updated") {
      this.accountEpoch++;
      if (!this.initialized) return;
      this.discoverCatalog();
      this.invalidateAccount();
      return;
    }
    if (params.threadId !== this.thread) return;
    if (method === "turn/started") {
      const turn = object(params.turn);
      const id = turn.id;
      if (typeof id === "string") {
        this.turn = id;
        this.recordSeenTurn(id);
        const explicitModel = typeof turn.model === "string" && turn.model.trim() ? turn.model.trim() : null;
        if (explicitModel && !this.turnModels.has(id)) {
          this.recordTurnModel(id, { model: explicitModel, source: "observed" });
        }
        this.emit({ type: "turn_started", native_turn_id: id, ...(this.inputStarting ? { input_id: this.inputStarting } : {}) });
      }
    } else if (method === "turn/completed") {
      const turn = object(params.turn);
      if (typeof turn.id !== "string") return;
      const alreadyCompleted = this.completed.has(turn.id);
      const isMatchingTurn = !alreadyCompleted && (
        this.turn === turn.id ||
        (this.turn === null && this.inputStarting !== null && !this.seenTurns.has(turn.id))
      );
      const outcome = turn.status === "completed" ? "success" : turn.status === "interrupted" ? "interrupted" : "error";
      this.completed.set(turn.id, outcome);
      if (this.completed.size > 64) this.completed.delete(this.completed.keys().next().value!);
      this.recordSeenTurn(turn.id);
      if (this.turn === turn.id) this.turn = null;
      const recorded = this.turnModels.get(turn.id) ?? null;
      this.turnModels.delete(turn.id);
      for (const resolve of this.turnEnds.get(turn.id) ?? []) resolve(outcome);
      this.turnEnds.delete(turn.id);
      if (isMatchingTurn && outcome === "success") {
        const explicitModel = typeof turn.model === "string" && turn.model.trim() ? turn.model.trim() : null;
        const evidence = recorded ?? (explicitModel ? { model: explicitModel, source: "observed" as const } : null);
        if (evidence) {
          this.emit({ type: "model", last_turn_model: evidence.model, last_turn_model_source: evidence.source });
        } else {
          // Clear stale last-turn evidence when a newer turn succeeds without
          // correlated per-turn model evidence.
          this.emit({ type: "model", last_turn_model: null, last_turn_model_source: null });
        }
      }
      if (!alreadyCompleted) {
        this.emit({ type: "turn_completed", native_turn_id: turn.id, outcome });
      }
      if (authenticationError(turn.error)) this.requireAuthentication();
    } else if (method === "thread/settings/updated") {
      const updatedModel = object(params.threadSettings).model;
      const effort = object(params.threadSettings).effort;
      if (typeof updatedModel === "string" && updatedModel.trim()) {
        const normalized = updatedModel.trim();
        this.threadModel = normalized;
        // thread/settings/updated supports Thread model only, never last-turn proof.
        this.emit({ type: "model", thread_model: normalized, thread_model_source: "observed",
          thread_effort: typeof effort === "string" ? effort : null });
      }
    } else if (method === "model/rerouted") {
      const turnId = typeof params.turnId === "string" ? params.turnId.trim() : "";
      const toModel = typeof params.toModel === "string" ? params.toModel.trim() : "";
      if (turnId && toModel && !this.completed.has(turnId)) {
        const matchesActive = this.turn !== null
          ? turnId === this.turn
          : (this.inputStarting !== null && !this.seenTurns.has(turnId));
        if (matchesActive) {
          // Defer publishing until matching turn/completed so late/non-active
          // reroutes cannot leak or settle before completion.
          this.recordTurnModel(turnId, { model: toModel, source: "rerouted" });
        }
      }
    } else if (method === "serverRequest/resolved" && (typeof params.requestId === "number" || typeof params.requestId === "string")) {
      const key = nativeKey(params.requestId);
      this.pendingApprovals.delete(key);
      this.emit({ type: "approval_resolved", native_request_id: key });
    } else if (method === "thread/closed" || (method === "thread/status/changed" && object(params.status).type === "notLoaded")) {
      this.keeperSession?.close();
      this.disconnected = true;
      this.emit({ type: "state", state: "disconnected" });
    } else if (method === "error") {
      if (authenticationError(params.error)) this.requireAuthentication();
      else this.observeActivity(method, params);
    } else {
      this.observeActivity(method, params);
    }
  }

  private approval(id: string | number, method: string, params: Json): void {
    // A request too large to review whole is never put to a human.
    const detail = approvalDetail({ method, params });
    if (this.keeperSession || params.threadId !== this.thread || detail === null ||
        (method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval")) {
      // This request is refused immediately: no pending question remains.
      if (this.turn && params.threadId === this.thread && (params.turnId === undefined || params.turnId === this.turn)) {
        this.emit({ type: "activity", native_turn_id: this.turn, kind: "session_update" });
      }
      this.emit({ type: "request_refused", method });
      void this.rpc.send({ id, error: { code: -32601, message: "This managed adapter does not support that request." } }).catch(() => {
        this.disconnected = true;
        this.emit({ type: "state", state: "disconnected" });
      });
      return;
    }
    if (this.pendingApprovals.size >= 32) { this.overflow(); return; }
    const key = nativeKey(id);
    if (this.pendingApprovals.has(key)) { this.overflow(); return; }
    const pending: PendingApproval = { id, method, choices: Array.isArray(params.availableDecisions) ? params.availableDecisions : null };
    const text = method.includes("commandExecution") ? String(params.command ?? params.reason ?? "Command approval") : JSON.stringify(params);
    const summary = approvalSummary(text);
    this.pendingApprovals.set(key, pending);
    this.emit({ type: "approval_requested", native_request_id: key,
      tool: method.includes("commandExecution") ? "shell" : "file change", summary, detail });
  }

  async submit(input: { input_id: string; text: string; mode: InputMode }): Promise<InputOutcome> {
    if (this.keeperSession || !this.thread || this.closed || this.disconnected || this.resumeFailed || this.reloading ||
        (input.mode === "steer" && !this.turn) || (input.mode === "start_turn" && this.turn)) return "rejected";
    if (this.inputStarting) return "rejected";
    const target = this.turn;
    const nextTurnModel = input.mode === "start_turn" ? this.pendingNextTurnModel : null;
    const effort = input.mode === "start_turn" ? this.pendingEffort : undefined;
    if (input.mode === "start_turn") {
      this.pendingNextTurnModel = null;
      this.pendingEffort = undefined;
    }
    this.inputStarting = input.input_id;
    try {
      const result = await this.rpc.request(input.mode === "steer" ? "turn/steer" : "turn/start", {
        threadId: this.thread, input: [{ type: "text", text: input.text }], clientUserMessageId: input.input_id,
        ...(input.mode === "steer" ? { expectedTurnId: target } : {}),
        ...(effort ? { effort } : {}), ...(nextTurnModel ? { model: nextTurnModel } : {}) }, this.options.requestTimeoutMs ?? 10_000,
      () => this.emit({ type: "input", input_id: input.input_id, outcome: "written" }));
      const id = input.mode === "steer" ? result.turnId : object(result.turn).id;
      if (typeof id !== "string" || (target && id !== target)) return "uncertain";
      if (!this.completed.has(id) && this.turn !== id) {
        this.turn = id;
        this.recordSeenTurn(id);
        this.emit({ type: "turn_started", native_turn_id: id, input_id: input.input_id });
      }
      this.emit({ type: "input", input_id: input.input_id, outcome: "accepted", native_turn_id: id });
      // A steer can finish before its RPC response links this input to the
      // turn. Reassert the known completion after that link, so its journal
      // cannot remain accepted forever. Completing a turn is idempotent.
      const completed = this.completed.get(id);
      if (completed) {
        this.emit({ type: "turn_completed", native_turn_id: id, outcome: completed });
        // A newer native unload/auth notification still wins over this
        // journal-link repair; it must not make a blocked worker idle.
        if (this.authRequired) this.emit({ type: "state", state: "auth_required" });
        else if (this.disconnected) this.emit({ type: "state", state: "disconnected" });
      }
      return "accepted";
    } catch (error) {
      if (error instanceof RpcError && error.auth) this.requireAuthentication();
      return error instanceof RpcError && error.unsent ? "rejected" : "uncertain";
    }
    finally { this.inputStarting = null; }
  }
  async interrupt(expectedTurnId?: string): Promise<InterruptOutcome> {
    const turn = this.turn;
    if (!turn || !this.thread || (expectedTurnId !== undefined && turn !== expectedTurnId)) return "not_busy";
    try {
      await this.rpc.request("turn/interrupt", { threadId: this.thread, turnId: turn }, this.options.requestTimeoutMs ?? 10_000);
      if (this.completed.get(turn) === "interrupted") return "interrupted";
      if (this.completed.get(turn) === "success") return "not_busy";
      if (this.completed.has(turn)) return "unconfirmed";
      const outcome = await new Promise<string>((resolve) => {
        const done = (value: string) => {
          clearTimeout(timer);
          const remaining = (this.turnEnds.get(turn) ?? []).filter((callback) => callback !== done);
          if (remaining.length) this.turnEnds.set(turn, remaining); else this.turnEnds.delete(turn);
          resolve(value);
        };
        const timer = setTimeout(() => done("unconfirmed"), this.options.requestTimeoutMs ?? 10_000);
        this.turnEnds.set(turn, [...(this.turnEnds.get(turn) ?? []), done]);
      });
      return outcome === "interrupted" ? "interrupted" : outcome === "success" ? "not_busy" : "unconfirmed";
    } catch (error) {
      return error instanceof RpcError && error.code === -32601 ? "unsupported" : "unconfirmed";
    }
  }
  async answerApproval(key: string, decision: "allow" | "deny"): Promise<ApprovalRefusal | void> {
    const pending = this.pendingApprovals.get(key);
    if (!pending || this.closed) throw new Error("That native approval is no longer pending.");
    // Prefer a local refusal. Cancel requests turn cancellation, but is the
    // only safe answer to some prompts. Never manufacture an offered choice.
    const choice = decision === "allow" ? "accept"
      : !pending.choices || pending.choices.includes("decline") ? "decline"
      : pending.choices.includes("cancel") ? "cancel" : null;
    if (!choice || (pending.choices && !pending.choices.includes(choice))) {
      throw new Error("The native request does not permit that decision.");
    }
    await this.rpc.send({ id: pending.id, result: { decision: choice } });
    if (choice !== "accept") return choice;
  }
  async probe(): Promise<"alive" | "gone" | "unknown"> {
    if (!this.child?.alive()) return "gone";
    const inspection = (this.options.processInspector ?? createSystemProcessInspector()).inspect(this.pid);
    if (!inspection) return inspection === null ? "gone" : "unknown";
    if (inspection.startTime?.trim() !== this.processStartedAt) return inspection.startTime ? "gone" : "unknown";
    if (!this.thread) return "unknown";
    if (this.resumeFailed) return "unknown";
    try {
      if (this.authRequired) {
        if (this.keeperSession) return "unknown";
        if (await this.checkAuthentication() !== "ok") return "alive";
        this.discoverCatalog(true);
      }
      const result = await this.rpc.request("thread/read", { threadId: this.thread, includeTurns: false }, 2_000);
      const thread = object(result.thread);
      const state = object(thread.status).type;
      if (thread.id === this.thread && (state === "notLoaded" || this.disconnected)) {
        return await this.reloadIdleThread() ? "alive" : "unknown";
      }
      return thread.id === this.thread && (state === "active" || state === "idle") ? "alive" : "unknown";
    } catch {
      // A closed-thread notification is sufficient evidence to try its exact
      // persisted session even if thread/read can no longer find it loaded.
      return this.disconnected && !this.resumeFailed && await this.reloadIdleThread() ? "alive" : "unknown";
    }
  }
  private reloadIdleThread(): Promise<boolean> {
    if (this.keeperSession) {
      this.keeperSession.close();
      this.emit({ type: "resume_failed" });
      return Promise.resolve(false);
    }
    if (this.reloading) return this.reloading;
    if (this.resumeFailed || !this.thread) return Promise.resolve(false);
    this.disconnected = true;
    this.emit({ type: "state", state: "disconnected" });
    // Lost completion of a potentially running turn is not permission to
    // reload or replay side effects. Keep its inputs uncertain and hold.
    if (this.turn || this.inputStarting || this.pendingApprovals.size) {
      this.resumeFailed = true; this.emit({ type: "resume_failed" }); return Promise.resolve(false);
    }
    const session = this.thread;
    this.reloading = (async () => {
      try {
        await this.openThread(session);
        this.disconnected = false;
        // A reload is checked again: the login may have changed while it was unloaded.
        if (await this.checkAuthentication() !== "ok") return true;
        this.emit({ type: "state", state: "idle" });
        return true;
      } catch {
        this.resumeFailed = true;
        this.emit({ type: "resume_failed" });
        return false;
      } finally { this.reloading = null; }
    })();
    return this.reloading;
  }
  exited(code: number | null, signal: string | null): void {
    if (this.closed) return;
    this.keeperSession?.close();
    this.closed = true; this.rpc.close();
    this.pendingApprovals.clear();
    for (const callbacks of this.turnEnds.values()) for (const callback of callbacks) callback("unconfirmed");
    this.turnEnds.clear();
    this.emit({ type: "exited", code, signal });
  }
  async stop(graceMs: number): Promise<void> { this.keeperSession?.close(); await this.child?.stop(graceMs); this.rpc.close(); }
}
