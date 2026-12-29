import { randomBytes } from "node:crypto";
import { createSystemProcessInspector, type ProcessInspector } from "../../process-utils.js";
import { AuthModeError, StartProtocolError, type InputOutcome, type InterruptOutcome, type SpawnedProcess, type WorkerEvent, type WorkerHandle, type WorkerModelCatalog } from "../adapter.js";
import { approvalDetail, approvalSummary } from "../approval-detail.js";
import { spawnManagedProcess, type ManagedProcess } from "./process.js";
import { turnDetail } from "./turn-content.js";

// The transport for an OpenCode 2.4+ worker: a private `opencode serve --stdio`
// in the server's own process group. It announces one loopback URL on
// stdout, takes requests only with this generation's random password, and
// exits when its stdin closes. Nothing registers it as an adapter yet: the
// model and permission gate is checked separately.

/** A catalog model as OpenCode names it: its provider and the model's catalog id. */
export interface OpencodeModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** The authenticated server, offered to a gate before any conversation is opened. */
export interface OpencodeServerAccess {
  url: string;
  authorization: string;
  cwd: string;
  signal: AbortSignal;
}

export interface OpencodeStartOptions {
  command: string;
  /** Before `serve`, such as a script path when the command is an interpreter. */
  argsPrefix?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  generation: number;
  /** Resume this conversation; a start that cannot find it fails. */
  resumeSessionId?: string;
  /**
   * Runs against this generation's authenticated server before any
   * conversation is opened. Throwing (an AuthModeError) refuses the start;
   * a model it returns is pinned on a new conversation and must match a
   * resumed one, before every prompt.
   */
  beforeSession?: (server: OpencodeServerAccess) => Promise<{
    model?: OpencodeModelRef;
    catalog?: WorkerModelCatalog;
    applyModelOnResume?: boolean;
  } | void>;
  /** Confirm that the same native guard is still active immediately before admitting input. */
  beforePrompt?: (server: OpencodeServerAccess) => Promise<void>;
  /**
   * Re-runs the full OAuth subscription gate and request-guard check before a live
   * `POST /api/session/:id/model` write, returning the verified route and fresh catalog.
   */
  verifyModelSwitch?: (server: OpencodeServerAccess, requestedModel: string | null) => Promise<{
    model: OpencodeModelRef;
    catalog: WorkerModelCatalog;
  }>;
  /** The model to require when no beforeSession supplies one. */
  model?: OpencodeModelRef;
  onSpawn(process: SpawnedProcess): void;
  onExit?(): void;
  signal?: AbortSignal;
  startTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** How long an admitted prompt may wait for its delivery or another outcome; a running turn has no cap. */
  ackTimeoutMs?: number;
  processInspector?: ProcessInspector;
}

interface Turn {
  inputId: string;
  /** Null while the prompt's admission is in flight; then the exact inbox item. */
  inboxId: string | null;
  /** Set only by session.inbox.delivered for that inbox item. */
  running: boolean;
  waiters: Array<(outcome: "success" | "error" | "interrupted") => void>;
}

type Json = Record<string, unknown>;

const MAX_PENDING_APPROVALS = 32;
const MAX_HELD_EVENTS = 256;
const MAX_ANCESTRY = 8;
const MAX_EVENT_BYTES = 256 * 1024;

function object(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

/** Only the exact loopback address this process announced is trusted. */
export function parseAnnouncedUrl(line: string): string | null {
  let url: unknown;
  try { url = object(JSON.parse(line)).url; } catch { return null; }
  if (typeof url !== "string") return null;
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(url);
  return match && Number(match[1]) > 0 && Number(match[1]) < 65536 ? url : null;
}

/** Splits a server-sent event stream into the JSON of each data line, bounded. */
export class SseParser {
  private buffer = "";
  constructor(private readonly onFrame: (frame: Json) => void, private readonly onOverflow: () => void) {}
  push(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > MAX_EVENT_BYTES) {
        this.buffer = "";
        this.onOverflow();
        return;
      }
      if (!line.startsWith("data:")) continue;
      let frame: unknown;
      try { frame = JSON.parse(line.slice(5).trimStart()); } catch { continue; }
      const parsed = object(frame);
      // Frames may carry the event itself or wrap it.
      this.onFrame(Object.keys(object(parsed.event)).length ? object(parsed.event) : parsed);
    }
    if (this.buffer.length > MAX_EVENT_BYTES) {
      this.buffer = "";
      this.onOverflow();
    }
  }
}

export class OpencodeWorkerHandle implements WorkerHandle {
  readonly generation: number;
  private child?: ManagedProcess;
  private baseUrl?: string;
  private readonly authorization: string;
  private session: string | null = null;
  private turn?: Turn;
  private listener?: (event: WorkerEvent) => void;
  private queued: WorkerEvent[] = [];
  /** Pending permission requests: request id to the asking conversation, the root or a descendant. */
  private readonly pending = new Map<string, string>();
  /** Requests whose asking conversation is still being checked; they count toward the cap. */
  private readonly reserved = new Map<string, string>();
  /** Recently answered request ids, so a repeated frame is never answered twice. */
  private readonly answered = new Set<string>();
  private ackTimer?: ReturnType<typeof setTimeout>;
  private terminal = false;
  private readonly events = new AbortController();
  private announced?: (url: string | null) => void;
  /** This conversation's events that arrived while a prompt's admission was in flight. */
  private held: Json[] = [];
  private expected?: { cwd: string; model?: OpencodeModelRef };
  /** Tracks an in-flight live model control request so submit() and drain serialize against it. */
  private pendingControl: Promise<void> | null = null;
  /** Set on uncertain model writes or route/guard violations so no queued prompt can run unverified. */
  private quarantined = false;

  constructor(generation: number, readonly password: string, private readonly requestTimeoutMs = 10_000,
    private readonly ackTimeoutMs = 30_000,
    private readonly beforePrompt?: OpencodeStartOptions["beforePrompt"],
    private readonly verifyModelSwitch?: OpencodeStartOptions["verifyModelSwitch"],
    private readonly processInspector?: ProcessInspector) {
    this.generation = generation;
    this.authorization = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
  }

  get pid(): number { return this.child!.pid; }
  get processStartedAt(): string { return this.child!.processStartedAt; }
  get pgid(): number { return this.child!.pgid; }
  get url(): string | undefined { return this.baseUrl; }
  get authorizationHeader(): string { return this.authorization; }
  sessionId(): string | null { return this.session; }
  pendingControlWrite(): Promise<void> | null { return this.pendingControl; }
  attach(child: ManagedProcess): void { this.child = child; }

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
    clearTimeout(this.ackTimer);
    const turn = this.turn;
    this.turn = undefined;
    if (turn) for (const resolve of turn.waiters.splice(0)) resolve("error");
    this.events.abort();
    if (this.listener) this.listener(event);
    else this.queued = [event];
    void this.child?.stop(100).catch(() => {});
  }

  exit(code: number | null, signal: string | null): void {
    this.terminal = true;
    clearTimeout(this.ackTimer);
    const turn = this.turn;
    this.turn = undefined;
    if (turn) for (const resolve of turn.waiters.splice(0)) resolve("error");
    this.events.abort();
    this.announced?.(null);
    this.emit({ type: "exited", code, signal });
  }

  /** The first stdout line announces the URL; anything after it is ignored. */
  receive(line: string): void {
    if (this.baseUrl !== undefined || !this.announced) return;
    const url = parseAnnouncedUrl(line);
    this.announced(url);
  }

  waitForUrl(timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.announced = undefined; reject(new Error("OpenCode did not announce its server.")); }, timeoutMs);
      this.announced = (url) => {
        clearTimeout(timer);
        this.announced = undefined;
        if (!url) { reject(new Error("OpenCode announced no loopback server.")); return; }
        this.baseUrl = url;
        resolve(url);
      };
    });
  }

  private async request(method: string, route: string, body?: unknown, timeoutMs = this.requestTimeoutMs): Promise<{ status: number; json: Json }> {
    const response = await fetch(this.baseUrl + route, {
      method,
      headers: { Authorization: this.authorization, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let json: Json = {};
    if (text) { try { json = object(JSON.parse(text)); } catch { /* not JSON: status decides */ } }
    return { status: response.status, json };
  }

  /** Opens the event stream before any conversation exists, so no event of it is missed. */
  async subscribe(timeoutMs: number): Promise<void> {
    // The timer bounds only the connection: a fetch signal would also end the
    // body, so it is cleared once the stream answers, and only stop() ends it.
    const connection = new AbortController();
    const stop = () => connection.abort();
    if (this.events.signal.aborted) stop();
    else this.events.signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/event`, {
        headers: { Authorization: this.authorization, Accept: "text/event-stream" },
        redirect: "error",
        signal: connection.signal
      });
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 401) throw new Error("OpenCode refused this generation's credentials.");
    if (!response.ok || !response.body) throw new Error(`OpenCode's event stream answered ${response.status}.`);
    const parser = new SseParser((frame) => this.handle(frame), () => this.fail({ type: "overflow" }));
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.push(value);
        }
        if (!this.terminal && this.child?.alive()) this.fail({ type: "protocol_error" });
      } catch {
        if (!this.terminal && this.child?.alive()) this.fail({ type: "protocol_error" });
      }
    })();
  }

  async openSession(
    cwd: string,
    resume: string | undefined,
    model: OpencodeModelRef | undefined,
    catalog?: WorkerModelCatalog,
    applyModelOnResume = false
  ): Promise<void> {
    let id: string;
    if (resume) {
      id = resume;
      if (applyModelOnResume && model) {
        // Verify session existence and folder BEFORE posting any startup model override.
        const pre = await this.request("GET", `/api/session/${encodeURIComponent(id)}`);
        const preInfo = object(pre.json.data);
        if (pre.status !== 200 || preInfo.id !== id) {
          throw new Error("OpenCode could not find the conversation to resume.");
        }
        if (object(preInfo.location).directory !== cwd) {
          throw new Error("The OpenCode conversation belongs to another folder.");
        }
        const post = await this.request("POST", `/api/session/${encodeURIComponent(id)}/model`, {
          model: {
            providerID: model.providerID,
            id: model.id,
            ...(model.variant ? { variant: model.variant } : {})
          }
        });
        if (post.status !== 200 && post.status !== 204) {
          throw new StartProtocolError(
            `OpenCode rejected the requested model after restart (${post.status}).`,
            { method: "session/model", code: post.status, phase: "rejected" }
          );
        }
      }
    } else {
      const created = await this.request("POST", "/api/session", { location: { directory: cwd }, ...(model ? { model } : {}) });
      const createdId = object(created.json.data).id;
      if (created.status !== 200 || typeof createdId !== "string" || !createdId) throw new Error(`OpenCode did not create a conversation (${created.status}).`);
      id = createdId;
    }
    this.expected = { cwd, ...(model ? { model } : {}) };
    const checked = await this.checkSessionDetailed(id);
    if (checked.status === "missing") {
      throw new Error(resume ? "OpenCode could not find the conversation to resume." : "OpenCode lost the conversation it created.");
    }
    if (checked.status === "folder") throw new Error("The OpenCode conversation belongs to another folder.");
    if (checked.status === "model") {
      if (applyModelOnResume) {
        throw new StartProtocolError(
          "OpenCode did not confirm the requested model after restart.",
          { method: "session/model", phase: "rejected" }
        );
      }
      throw new AuthModeError("wrong_auth_mode", "The OpenCode conversation is not on the verified subscription model.");
    }
    this.session = id;
    this.emit({ type: "session", session_id: id });
    if (catalog) {
      this.emit({ type: "model", catalog });
    }
    if (checked.status === "ok" && checked.observedModel) {
      this.emit({ type: "model", thread_model: checked.observedModel, thread_model_source: "observed" });
    }
  }

  private modelMatches(info: Json, required: OpencodeModelRef): boolean {
    const model = object(info.model);
    // OpenCode stores a model without a variant as its "default" variant.
    return model.providerID === required.providerID && model.id === required.id &&
      (model.variant ?? "default") === (required.variant ?? "default");
  }

  private formatObservedModel(info: Json): string | null {
    const model = object(info.model);
    if (typeof model.providerID !== "string" || !model.providerID || typeof model.id !== "string" || !model.id) {
      return null;
    }
    return `${model.providerID}/${model.id}`;
  }

  /**
   * Reads the conversation back: exactly this one, in this worker's folder,
   * and on the verified provider, model and variant when one is required.
   */
  private async checkSessionDetailed(id: string): Promise<
    | { status: "ok"; observedModel: string | null }
    | { status: "missing" | "folder" | "model" }
  > {
    const found = await this.request("GET", `/api/session/${encodeURIComponent(id)}`);
    const info = object(found.json.data);
    if (found.status !== 200 || info.id !== id) return { status: "missing" };
    if (object(info.location).directory !== this.expected?.cwd) return { status: "folder" };
    const required = this.expected?.model;
    if (required && !this.modelMatches(info, required)) return { status: "model" };
    return { status: "ok", observedModel: this.formatObservedModel(info) };
  }

  private async checkSession(id: string): Promise<"ok" | "missing" | "folder" | "model"> {
    return (await this.checkSessionDetailed(id)).status;
  }

  async setModel(input: { model: string | null; expectedResolved?: string | null }): Promise<
    | { status: "applied"; model: string }
    | { status: "busy"; error?: string }
    | { status: "rejected"; error: string; quarantine?: "protocol_error" | "wrong_auth_mode" }
    | { status: "uncertain"; error: string; quarantine?: "protocol_error" | "wrong_auth_mode" }
  > {
    if (
      this.turn || this.terminal || this.quarantined ||
      !this.session || !this.baseUrl || !this.expected || this.pendingControl !== null
    ) {
      return { status: "busy", error: "OpenCode worker is not idle for a live model switch." };
    }
    if (!this.verifyModelSwitch) {
      return { status: "rejected", error: "OpenCode model switch verification gate is unavailable." };
    }
    const sessionId = this.session;
    const baseUrl = this.baseUrl;
    const cwd = this.expected.cwd;
    let releaseControl!: () => void;
    const controlPromise = new Promise<void>((resolve) => { releaseControl = resolve; });
    this.pendingControl = controlPromise;
    try {
      // 1. Verify exact session ID, folder, and prior expected model BEFORE any POST.
      let preCheck: Awaited<ReturnType<OpencodeWorkerHandle["checkSessionDetailed"]>>;
      try {
        preCheck = await this.checkSessionDetailed(sessionId);
      } catch {
        return { status: "rejected", error: "Could not verify OpenCode session state before switching models." };
      }
      if (preCheck.status !== "ok") {
        this.quarantined = true;
        if (preCheck.status === "model") {
          return {
            status: "uncertain",
            error: "The OpenCode conversation drifted from its verified subscription model; worker held for reconciliation.",
            quarantine: "wrong_auth_mode"
          };
        }
        return {
          status: "rejected",
          error: preCheck.status === "folder"
            ? "The OpenCode conversation belongs to another folder; worker held for reconciliation."
            : "OpenCode could not find the active conversation; worker held for reconciliation.",
          quarantine: "protocol_error"
        };
      }

      // 2. Re-run the full OAuth subscription gate and active request-guard check BEFORE POST.
      let verified: { model: OpencodeModelRef; catalog: WorkerModelCatalog };
      try {
        verified = await this.verifyModelSwitch({
          url: baseUrl,
          authorization: this.authorization,
          cwd,
          signal: AbortSignal.any([this.events.signal, AbortSignal.timeout(this.requestTimeoutMs)])
        }, input.model);
      } catch (error) {
        const message = error instanceof Error ? error.message : "OpenCode subscription gate refused the model switch.";
        if (error instanceof AuthModeError) {
          this.quarantined = true;
          return {
            status: "rejected",
            error: message,
            quarantine: error.reason === "wrong_auth_mode" ? "wrong_auth_mode" : "protocol_error"
          };
        }
        if (error instanceof Error && error.name === "TimeoutError") {
          return { status: "rejected", error: "OpenCode did not confirm its subscription in time, so the model was not changed." };
        }
        return { status: "rejected", error: message };
      }

      const verifiedKey = `${verified.model.providerID}/${verified.model.id}`;
      const expectedVariant = verified.model.variant ?? "default";
      if (input.expectedResolved && verifiedKey !== input.expectedResolved) {
        // Publish the freshly verified catalog WITHOUT changing Thread so a retry can
        // confirm the newly verified default/route instead of repeating a stale selection.
        this.emit({ type: "model", catalog: verified.catalog });
        return {
          status: "rejected",
          error: `OpenCode model route changed from ${input.expectedResolved} to ${verifiedKey} before applying; retry to confirm.`
        };
      }
      if (this.turn || this.terminal || this.quarantined) {
        return { status: "busy", error: "OpenCode worker became busy before sending the model switch." };
      }

      // 3. Submit POST /api/session/:id/model; never treat 204 alone as proof.
      let post: { status: number; json: Json };
      try {
        post = await this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/model`, {
          model: {
            providerID: verified.model.providerID,
            id: verified.model.id,
            ...(verified.model.variant ? { variant: verified.model.variant } : {})
          }
        });
      } catch (error) {
        if ((error as { cause?: { code?: string } })?.cause?.code === "ECONNREFUSED") {
          return { status: "rejected", error: "OpenCode refused the model switch connection." };
        }
        this.quarantined = true;
        return {
          status: "uncertain",
          error: "OpenCode model switch timed out unconfirmed; worker held for reconciliation.",
          quarantine: "protocol_error"
        };
      }
      if (post.status === 401) {
        this.quarantined = true;
        return { status: "rejected", error: "OpenCode refused this generation's credentials.", quarantine: "protocol_error" };
      }
      if (post.status >= 400 && post.status < 500) {
        return { status: "rejected", error: `OpenCode rejected the model switch (${post.status}).` };
      }
      if (post.status !== 200 && post.status !== 204) {
        this.quarantined = true;
        return {
          status: "uncertain",
          error: `OpenCode model switch returned unexpected status ${post.status}; worker held for reconciliation.`,
          quarantine: "protocol_error"
        };
      }

      // 4. Mandatory exact GET /api/session/:id read-back including normalized variant.
      let verifyResp: { status: number; json: Json };
      try {
        verifyResp = await this.request("GET", `/api/session/${encodeURIComponent(sessionId)}`);
      } catch {
        this.quarantined = true;
        return {
          status: "uncertain",
          error: "Could not verify OpenCode session model after switch; worker held for reconciliation.",
          quarantine: "protocol_error"
        };
      }
      const info = object(verifyResp.json.data);
      if (verifyResp.status !== 200 || info.id !== sessionId || object(info.location).directory !== cwd) {
        this.quarantined = true;
        return {
          status: "uncertain",
          error: "OpenCode session verification failed after model switch; worker held for reconciliation.",
          quarantine: "protocol_error"
        };
      }
      if (!this.modelMatches(info, verified.model)) {
        const rawModel = object(info.model);
        const obsModel = this.formatObservedModel(info) ?? "unknown";
        const obsVariant = typeof rawModel.variant === "string" ? rawModel.variant : "default";
        this.quarantined = true;
        return {
          status: "uncertain",
          error: `OpenCode reported ${obsModel} (variant ${obsVariant}) instead of ${verifiedKey} (variant ${expectedVariant}); worker held for reconciliation.`,
          quarantine: "protocol_error"
        };
      }

      // 5. Verified exact match: update expected model and publish catalog + Thread (observed).
      this.expected = { cwd, model: verified.model };
      this.emit({ type: "model", catalog: verified.catalog, thread_model: verifiedKey, thread_model_source: "observed" });
      return { status: "applied", model: verifiedKey };
    } finally {
      if (this.pendingControl === controlPromise) this.pendingControl = null;
      releaseControl();
    }
  }

  private handle(event: Json): void {
    if (this.terminal) return;
    const data = object(event.data);
    if (!this.session) return;
    // Permission requests from any conversation on this private server are
    // answered (a subagent's included); everything else is the root's alone.
    const permission = event.type === "permission.asked" || event.type === "permission.replied";
    if (data.sessionID !== this.session && !permission) return;
    // Until the admission response names the inbox item, nothing can be
    // attributed to it: hold this conversation's events and apply them after.
    if (this.turn && this.turn.inboxId === null) {
      if (this.held.length >= MAX_HELD_EVENTS) { this.fail({ type: "overflow" }); return; }
      this.held.push(event);
      return;
    }
    this.apply(event, data);
  }

  private release(): void {
    for (const event of this.held.splice(0)) {
      if (this.terminal) return;
      this.apply(event, object(event.data));
    }
  }

  private readonly toolNames = new Map<string, string>();

  private apply(event: Json, data: Json): void {
    const turn = this.turn;
    switch (event.type) {
      case "session.inbox.delivered":
        if (turn && !turn.running && turn.inboxId !== null && data.inboxID === turn.inboxId) {
          clearTimeout(this.ackTimer);
          turn.running = true;
          this.toolNames.clear();
          this.emit({ type: "turn_started", native_turn_id: turn.inboxId, input_id: turn.inputId });
        }
        return;
      case "session.inbox.cancelled":
        // Admitted but never delivered: it is not retried, and this generation ends.
        if (turn && !turn.running && turn.inboxId !== null && data.inboxID === turn.inboxId) this.abandon(turn);
        return;
      case "session.execution.succeeded":
        this.finish("success");
        return;
      case "session.execution.failed":
        this.finish("error");
        return;
      case "session.execution.interrupted":
        this.finish("interrupted");
        return;
      case "permission.asked":
        void this.ask(data);
        return;
      case "permission.replied":
        // Only the conversation that owns the pending request can settle it.
        if (typeof data.requestID === "string" && typeof data.sessionID === "string" &&
            this.pending.get(data.requestID) === data.sessionID) {
          this.pending.delete(data.requestID);
          this.settled(data.requestID);
          this.emit({ type: "approval_resolved", native_request_id: data.requestID });
        }
        return;
      case "session.execution.started":
        return;
      case "session.tool.input.started": {
        if (!turn?.running || !turn.inboxId || data.sessionID !== this.session) return;
        if (typeof data.id === "string" && this.toolNames.size < 256 && typeof data.name === "string") {
          this.toolNames.set(data.id, data.name);
        }
        this.emit({ type: "activity", native_turn_id: turn.inboxId, kind: "session_update" });
        return;
      }
      case "session.text.started":
      case "session.text.delta":
      case "session.text.ended":
      case "session.reasoning.started":
      case "session.reasoning.delta":
      case "session.reasoning.ended":
      case "session.tool.called":
      case "session.tool.progress":
      case "session.tool.success":
      case "session.tool.failed": {
        if (!turn?.running || !turn.inboxId || data.sessionID !== this.session) return;
        const kind = event.type.startsWith("session.text.") ? "text" : event.type.startsWith("session.reasoning.") ? "thought" :
          event.type === "session.tool.called" ? "tool_started" : event.type === "session.tool.progress" ? "tool_output" : "tool_ended";
        if (kind.startsWith("tool_") && typeof data.id !== "string") {
          this.emit({ type: "activity", native_turn_id: turn.inboxId, kind: "session_update" });
          return;
        }
        const tool = typeof data.id === "string" ? this.toolNames.get(data.id) ?? data.name : undefined;
        if (kind === "tool_ended" && typeof data.id === "string") this.toolNames.delete(data.id);
        const text = data.delta ?? (event.type === "session.tool.called" ? object(data.input).command :
          event.type === "session.tool.progress" ? object(data.metadata).output : data.content);
        this.emit({ type: "activity", native_turn_id: turn.inboxId, kind, activity_id: typeof data.id === "string" ? data.id : undefined,
          detail: turnDetail(tool, text) });
        return;
      }
      case "session.deleted":
        this.fail({ type: "protocol_error" });
        return;
      default:
        if (turn?.running && turn.inboxId && data.sessionID === this.session) {
          this.emit({ type: "activity", native_turn_id: turn.inboxId, kind: "session_update" });
        }
        return;
    }
  }

  /**
   * Every request is answered. The running turn's own, from the root or a
   * verified descendant, goes to the server; anything else is refused.
   */
  private async ask(data: Json): Promise<void> {
    const id = data.id;
    const sessionId = data.sessionID;
    if (typeof id !== "string" || !id || typeof sessionId !== "string" || !sessionId) return;
    // One answer per request, however many frames repeat it: reserve it before any lookup.
    if (this.pending.has(id) || this.reserved.has(id) || this.answered.has(id)) return;
    if (this.pending.size + this.reserved.size >= MAX_PENDING_APPROVALS) { this.fail({ type: "protocol_error" }); return; }
    this.reserved.set(id, sessionId);
    // The turn it would belong to is fixed now; a slow lookup cannot hand it to a later turn.
    const turn = this.turn;
    let ours: boolean;
    try {
      ours = sessionId === this.session || await this.descends(sessionId);
    } finally {
      this.reserved.delete(id);
    }
    if (this.terminal) return;
    if (!ours || !turn?.running || this.turn !== turn) { await this.refuse(sessionId, id); return; }
    const detail = approvalDetail(data);
    if (detail === null) {
      if (turn.inboxId) this.emit({ type: "activity", native_turn_id: turn.inboxId, kind: "session_update" });
      await this.refuse(sessionId, id);
      return;
    }
    this.pending.set(id, sessionId);
    const action = typeof data.action === "string" ? data.action : "tool";
    const message = typeof data.message === "string" ? data.message : `OpenCode asks to ${action}.`;
    this.emit({ type: "approval_requested", native_request_id: id, tool: `OpenCode ${action}`,
      summary: approvalSummary(message), detail });
  }

  /** Whether the conversation's parent chain reaches this worker's root conversation. */
  private async descends(sessionId: string): Promise<boolean> {
    let current = sessionId;
    for (let depth = 0; depth < MAX_ANCESTRY; depth++) {
      let info: Json;
      try {
        const found = await this.request("GET", `/api/session/${encodeURIComponent(current)}`);
        if (found.status !== 200) return false;
        info = object(found.json.data);
      } catch {
        return false;
      }
      if (info.id !== current) return false;
      const parent = info.parentID;
      if (typeof parent !== "string" || !parent) return false;
      if (parent === this.session) return true;
      current = parent;
    }
    return false;
  }

  private settled(requestId: string): void {
    this.answered.add(requestId);
    if (this.answered.size > MAX_HELD_EVENTS) this.answered.delete(this.answered.values().next().value!);
  }

  private async refuse(sessionId: string, requestId: string): Promise<void> {
    this.settled(requestId);
    this.emit({ type: "request_refused", method: "permission.asked" });
    try {
      const result = await this.request("POST",
        `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
        { decision: "reject", message: "No supervised turn asked for this." });
      if (result.status !== 204 && result.status !== 200) this.fail({ type: "protocol_error" });
    } catch {
      this.fail({ type: "protocol_error" });
    }
  }

  /** An admitted prompt that will never run: journalled uncertain, never retried, and the generation ends. */
  private abandon(turn: Turn): void {
    if (this.turn !== turn || this.terminal) return;
    clearTimeout(this.ackTimer);
    this.turn = undefined;
    this.emit({ type: "input", input_id: turn.inputId, outcome: "uncertain" });
    this.fail({ type: "protocol_error" });
  }

  /** Only a turn its own inbox item started can end. */
  private finish(outcome: "success" | "error" | "interrupted"): void {
    const turn = this.turn;
    if (!turn?.running || turn.inboxId === null) return;
    this.turn = undefined;
    for (const id of this.pending.keys()) {
      this.settled(id);
      this.emit({ type: "approval_resolved", native_request_id: id });
    }
    this.pending.clear();
    this.emit({ type: "turn_completed", native_turn_id: turn.inboxId, outcome });
    for (const resolve of turn.waiters.splice(0)) resolve(outcome);
  }

  async submit(input: { input_id: string; text: string; mode: "start_turn" | "steer" }): Promise<InputOutcome> {
    if (input.mode !== "start_turn" || this.turn || !this.session || this.terminal || this.quarantined || !this.baseUrl || this.pendingControl !== null) return "rejected";
    const turn: Turn = { inputId: input.input_id, inboxId: null, running: false, waiters: [] };
    this.turn = turn;
    const refused = (): InputOutcome => {
      this.turn = undefined;
      this.release();
      return "rejected";
    };
    // Every prompt goes to the same verified conversation, folder and model.
    let check: Awaited<ReturnType<OpencodeWorkerHandle["checkSession"]>>;
    try { check = await this.checkSession(this.session); } catch { return refused(); }
    if (check !== "ok") {
      const result = refused();
      this.fail(check === "model" ? { type: "state", state: "wrong_auth_mode" } : { type: "protocol_error" });
      return result;
    }
    if (this.beforePrompt) {
      try {
        await this.beforePrompt({ url: this.baseUrl, authorization: this.authorization, cwd: this.expected!.cwd,
          signal: AbortSignal.any([this.events.signal, AbortSignal.timeout(this.requestTimeoutMs)]) });
      } catch {
        const result = refused();
        this.fail({ type: "state", state: "wrong_auth_mode" });
        return result;
      }
    }
    if (this.terminal) return refused();
    // It may have been admitted: record that, then end this generation so no
    // later work in the conversation is attributed to another input.
    const uncertain = (): InputOutcome => {
      this.turn = undefined;
      this.held = [];
      this.emit({ type: "input", input_id: input.input_id, outcome: "uncertain" });
      this.fail({ type: "protocol_error" });
      return "uncertain";
    };
    let result: { status: number; json: Json };
    try {
      result = await this.request("POST", `/api/session/${encodeURIComponent(this.session)}/prompt`,
        { text: input.text, delivery: "queue" });
    } catch (error) {
      // A refused connection sent nothing; any other failure may have.
      return (error as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED" ? refused() : uncertain();
    }
    const inbox = object(result.json.data);
    if (result.status === 200 && typeof inbox.id === "string" && inbox.id && inbox.sessionID === this.session) {
      turn.inboxId = inbox.id;
      this.release();
      // Delivery, or another outcome, must follow within a bounded time.
      if (this.turn === turn && !turn.running && !this.terminal) {
        this.ackTimer = setTimeout(() => this.abandon(turn), this.ackTimeoutMs);
      }
      return "written";
    }
    if (result.status === 401) {
      this.fail({ type: "protocol_error" });
      return refused();
    }
    return result.status >= 400 && result.status < 500 ? refused() : uncertain();
  }

  async interrupt(expectedTurnId?: string): Promise<InterruptOutcome> {
    const turn = this.turn;
    if (!turn?.running || !this.session || (expectedTurnId && turn.inboxId !== expectedTurnId)) return "not_busy";
    let timer: NodeJS.Timeout | undefined;
    let waiter: (outcome: "success" | "error" | "interrupted" | "unconfirmed") => void = () => {};
    const forget = () => {
      clearTimeout(timer);
      const index = turn.waiters.indexOf(waiter);
      if (index >= 0) turn.waiters.splice(index, 1);
    };
    const ended = new Promise<"success" | "error" | "interrupted" | "unconfirmed">(resolve => {
      waiter = value => { clearTimeout(timer); resolve(value); };
      timer = setTimeout(() => { forget(); resolve("unconfirmed"); }, this.requestTimeoutMs);
      turn.waiters.push(waiter);
    });
    let result: { status: number; json: Json };
    try {
      result = await this.request("POST", `/api/session/${encodeURIComponent(this.session)}/interrupt`);
    } catch {
      forget();
      return "unconfirmed";
    }
    if (result.status === 404 || result.status === 405 || result.status === 501) {
      forget();
      return "unsupported";
    }
    if (result.status !== 200 || result.json.interrupted !== true) {
      forget();
      return "not_busy";
    }
    const outcome = await ended;
    return outcome === "interrupted" ? "interrupted" : outcome === "success" ? "not_busy" : "unconfirmed";
  }

  async answerApproval(nativeRequestId: string, decision: "allow" | "deny", note?: string): Promise<void> {
    const sessionId = this.pending.get(nativeRequestId);
    if (decision !== "deny" || !sessionId || !this.session) {
      throw new Error("OpenCode has no matching denial to deliver.");
    }
    const result = await this.request("POST",
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(nativeRequestId)}/reply`,
      { decision: "reject", ...(note ? { message: note } : {}) });
    if (result.status !== 204 && result.status !== 200) throw new Error(`OpenCode did not take the denial (${result.status}).`);
    this.settled(nativeRequestId);
    if (this.pending.delete(nativeRequestId)) this.emit({ type: "approval_resolved", native_request_id: nativeRequestId });
  }

  async probe(): Promise<"alive" | "gone" | "unknown"> {
    if (!this.child?.alive()) return "gone";
    if (!this.session || this.terminal) return "unknown";
    const inspection = (this.processInspector ?? createSystemProcessInspector()).inspect(this.pid);
    if (!inspection?.startTime) return inspection === null ? "gone" : "unknown";
    if (inspection.startTime.trim() !== this.processStartedAt) return "gone";
    try {
      const result = await this.request("GET", `/api/session/${encodeURIComponent(this.session)}`, undefined, 2_000);
      return result.status === 200 && object(result.json.data).id === this.session ? "alive" : "unknown";
    } catch {
      return this.child.alive() ? "unknown" : "gone";
    }
  }

  async stop(graceMs: number): Promise<void> {
    this.terminal = true;
    clearTimeout(this.ackTimer);
    this.events.abort();
    await this.child?.stop(graceMs);
  }
}

/**
 * Starts a private OpenCode server for one worker generation and opens its
 * conversation. The password is fresh for each generation and is never
 * stored, so a server that outlives its server cannot be driven again.
 */
export async function startOpencodeWorker(options: OpencodeStartOptions): Promise<OpencodeWorkerHandle> {
  const password = randomBytes(24).toString("hex");
  const handle = new OpencodeWorkerHandle(options.generation, password, options.requestTimeoutMs,
    options.ackTimeoutMs, options.beforePrompt, options.verifyModelSwitch, options.processInspector);
  const timeout = options.startTimeoutMs ?? 15_000;
  const announced = handle.waitForUrl(timeout);
  announced.catch(() => {});
  try {
    const child = await spawnManagedProcess({
      command: options.command,
      args: [...(options.argsPrefix ?? []), "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
      cwd: options.cwd,
      env: { ...options.env, OPENCODE_SERVER_PASSWORD: password },
      signal: options.signal,
      onSpawn: options.onSpawn,
      onLine: (line) => handle.receive(line),
      onExit: (code, signal) => {
        options.onExit?.();
        handle.exit(code, signal);
      },
      onOverflow: () => handle.fail({ type: "overflow" })
    });
    handle.attach(child);
    const url = await announced;
    await handle.subscribe(timeout);
    const decided = options.beforeSession
      ? await options.beforeSession({ url, authorization: handle.authorizationHeader, cwd: options.cwd,
        signal: options.signal ?? new AbortController().signal })
      : undefined;
    if (options.signal?.aborted) throw new Error("OpenCode start aborted.");
    await handle.openSession(
      options.cwd,
      options.resumeSessionId,
      decided?.model ?? options.model,
      decided?.catalog,
      Boolean(decided?.applyModelOnResume)
    );
    if (options.signal?.aborted) throw new Error("OpenCode start aborted.");
    return handle;
  } catch (error) {
    await handle.stop(100).catch(() => {});
    throw error;
  }
}
