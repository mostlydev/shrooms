import { pumpCodexKeeper } from "./codex-keeper.js";
import { capabilitiesFor } from "./adapters/catalog.js";
import { turnDigest, verifyWorkerView } from "../worker-view.js";
import fs from "node:fs";
import { heldDeliveryReminder, heldDeliverySteerText, type HeldDelivery } from "../held-delivery.js";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { writeFileAtomic } from "../atomic-write.js";
import { CatalogFailure, AuthModeError, RemoteControlRefused, parseExitRpc, sanitizeRpcFailure, StartProtocolError, TransientStartError, WorkerExecutableError,
  type ApprovalRefusal, type Harness, type HarnessAdapter, type InputMode, type InputOutcome, type InterruptOutcome, type RemoteControlEntry, type SpawnedProcess, type TransientStartKind,
  type WorkerEvent, type WorkerModelCatalog, type WorkerHandle, type WorkerSpec } from "./adapter.js";
import { parseTurnErrorInfo, parseWorkerModelCatalog, parseWorkerModelChange, WAITING_INPUT_FILTER, WAITING_JOURNAL, type ControlRequestRow, type GenerationRow, type GenerationState, type HoldReason, type KeeperRemoteRecord, type SharedHostCensus, type ServerStore, type SteerMode, type SteerOutcome, type WorkerModelChangeState, type WorkerRow } from "./state.js";
import { modelEnvironment } from "./model-members.js";
import { modelDigest, roomBinding } from "./model-plan.js";
import { catalogBindingDigest, modelProviderPrefix, unsupportedModelVariant } from "./worker-model.js";
import type { IntakeAnswer, IntakeMessage } from "./intake.js";
import { ageMs, DEFAULT_MODEL_SILENCE_NOTICE_MS, DEFAULT_QUEUE_NOTICE_MS, DEFAULT_TOOL_NOTICE_MS, longToolOverdue, modelSilenceOverdue, queuedInputOverdue, type WorkerAttentionNotice } from "./worker-attention.js";
import {
  DEFAULT_ROOM_IDLE_CHECK_MS,
  DEFAULT_ROOM_IDLE_GRACE_MS,
  type IdleRoomEndpointRef
} from "../room-idle.js";
import { TurnLog, removeWorkerTurnLog, workerTurnLogPath, type TurnLogEvent } from "./turn-log.js";
import { isRemovableUnverifiedStartingGenerations } from "./worker-control.js";
import type { AwakeClock } from "./awake-clock.js";
import { TurnObservation } from "./turn-activity.js";
import type { HeldWorkerDigestEntry, HeldWorkerNotice, RoomBridge } from "./room-bridge.js";
import { resolveBundledSkillPath } from "../skill-install.js";
import { keeperRemoteTitle, keeperServerLine } from "../keeper-open.js";
import { checkWorkerExecutable, executableFailure } from "./executable.js";
import { compareStartOrder, startRank } from "./start-order.js";
import { parseServerAddress } from "../native-wake.js";
import { raiseMessageFlag } from "../interrupt-flags.js";
import { isFromEarlierBoot, parseHostBootId, terminateKnownProcess, type ProcessInspector, type ProcessSignaler } from "../process-utils.js";
import { displayText, safeDetail } from "./approval-detail.js";
import { ENROLMENT_TURN_MS, MEMBERSHIP_RECOVERY_MS, sharedHostBlocks, sharingGenerations } from "./membership-gc.js";
import { CRASH_LIMIT } from "./history.js";

// The reconcile loop: it compares each worker's desired state with what is
// running and acts. Its probes never prompt a worker or touch room presence. The
// sole initial enrolment prompt is journalled once per native session. See docs/server.md.

export const BACKOFF_BASE_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
export const CRASH_WINDOW_MS = 15 * 60_000;
export { CRASH_LIMIT };
/** What a denied worker is told: nobody is at a headless worker's keyboard to approve a prompt. */
export const DENY_NOTE = "Denied: this headless worker has no one to approve prompts. " +
  "Work within what the harness settings already allow, or ask the operator through the room.";
export const STOP_GRACE_MS = 10_000;
/** How long a denial may take to reach the worker before it's held as undelivered. */
export const ANSWER_TIMEOUT_MS = 10_000;
/** No one worker's start, probe or stop may hold up a tick longer than this. */
export const TICK_WAIT_MS = 15_000;
/** Maximum time a live interrupt or post-interrupt reason write may wait before treating as uncertain. */
export const CONTROL_TIMEOUT_MS = 15_000;
export const PROBE_TIMEOUT_MS = 5_000;
/** How long a keeper's start waits for the harness to turn remote access on. */
const KEEPER_REMOTE_TIMEOUT_MS = 15_000;
/** How long before a keeper title request that got no answer is asked again. */
const KEEPER_TITLE_RETRY_MS = 60_000;
/** How many desired-running workers a tick may start. Serialized to prevent boot storms. */
export const BOOT_START_CAP = 1;
export const BOOT_STAGGER_MS = 3_000;
/** Bounded retries inside one generation for transient startup timeouts / auth-probe failures. */
export const START_RETRY_LIMIT = 3;
export const START_RETRY_BASE_MS = 2_000;
export const START_RETRY_MAX_MS = 16_000;
/** How often the server bounds its own history once it has caught up. */
export const HISTORY_PRUNE_INTERVAL_MS = 60 * 60_000;
/** Batches one history pass may run; a longer backlog continues on the next tick. */
export const HISTORY_PRUNE_BATCHES = 10;
/**
 * The longest the post-boot digest waits for paced boot starts to settle.
 * Past it, the digest goes with the holds known so far and later ones are
 * announced one by one.
 */
export const BOOT_DIGEST_MAX_WAIT_MS = 5 * 60_000;
/** Base cadence for periodic live model catalog refreshes on idle workers. */
export const CATALOG_REFRESH_INTERVAL_MS = 15 * 60_000;
/** Deterministic per-worker spread added to periodic catalog refreshes to prevent thundering herds. */
export const CATALOG_REFRESH_JITTER_MS = 120_000;
/** Initial retry backoff after a transient catalog refresh failure (e.g. account/read:timeout). */
export const CATALOG_RETRY_BASE_MS = 30_000;
/** Maximum retry backoff for transient catalog refresh failures while idle. */
export const CATALOG_RETRY_MAX_MS = 5 * 60_000;
/** Small deterministic spread on transient failure retries so failed workers do not retry in lockstep. */
export const CATALOG_RETRY_JITTER_MS = 15_000;
/** Maximum simultaneous scheduled background catalog refreshes across the daemon. */
export const MAX_CONCURRENT_SCHEDULED_CATALOG_REFRESHES = 1;
/** Maximum total simultaneous catalog refreshes (allowing an explicit operator refresh alongside one scheduled refresh). */
export const MAX_CONCURRENT_CATALOG_REFRESHES = 2;

function catalogJitterMs(workerId: string, maxMs: number): number {
  if (maxMs <= 0) return 0;
  let hash = 2166136261;
  for (let i = 0; i < workerId.length; i++) {
    hash ^= workerId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % maxMs;
}

/** Journal states that prove an envelope arrived; `uncertain` and `rejected` do not say it can still be read. */
const RECEIVED_INPUT_STATES: ReadonlySet<string> = new Set(["journalled", "dispatching", "written", "queued", "accepted", "completed"]);

type PriorGenerationHold = "prior_generation_alive" | "prior_generation_unknown";

export type ProcessLivenessReader = (pid: number, processStartedAt: string) => "alive" | "gone" | "unknown";

export interface ServerOptions {
  store: ServerStore;
  adapters: Partial<Record<Harness, HarnessAdapter>>;
  processLiveness: ProcessLivenessReader;
  /** Fresh liveness check for newly-spawned failed-start children (never judged against an older pre-tick snapshot). */
  childProcessLiveness?: ProcessLivenessReader;
  /** Returns false when the daemon's tick process-table snapshot failed/timed out, so live probes skip instead of marking every worker unknown. */
  processSnapshotOk?: () => boolean;
  /** This host's boot, where it names one: nothing recorded in another boot still runs. */
  hostBootId?: string | null;
  now?: () => Date;
  guardInspector?: ProcessInspector;
  /** Uncached fresh inspector used strictly before signaling a process; never authorize SIGTERM from a cached snapshot. */
  guardSignalInspector?: ProcessInspector;
  guardSignaler?: ProcessSignaler;
  newId?: () => string;
  /** How long one worker may hold up a tick; TICK_WAIT_MS by default. */
  tickWaitMs?: number;
  /** How long a single handle.probe() waits before the tick moves on; PROBE_TIMEOUT_MS by default. */
  probeTimeoutMs?: number;
  /** How long a live interrupt or post-interrupt reason write may wait before timing out as uncertain. */
  controlTimeoutMs?: number;
  /** Asks the owner of the tick loop for a tick now, without waiting out the interval. */
  requestTick?: () => void;
  /** The room side and the intake socket; without them workers get no server endpoint. */
  bridge?: RoomBridge;
  socketPath?: string;
  /** Earlier socket paths (e.g. legacy state-dir socket or prior fallback) whose stale room rows should also be cleaned up. */
  priorSocketPaths?: string[];
  /** Explicit opt-in for the production daemon; one enrolment turn per native session. */
  bootstrap?: boolean;
  ownsKeeperServer?: () => boolean;
  /** The server's tt data directory, given to every worker so its tt calls land in this room database. */
  dataDir?: string;
  /** The root for server-owned state; each worker's process evidence goes under it. */
  stateDir?: string;
  /** How long a denial may take to reach a worker; ANSWER_TIMEOUT_MS by default. */
  answerTimeoutMs?: number;
  /** Max automatic retries within one generation for transient startup failures; START_RETRY_LIMIT by default. */
  startRetryLimit?: number;
  /** Base backoff delay for transient startup retries; START_RETRY_BASE_MS by default. */
  startRetryBaseMs?: number;
  /** Max backoff delay (before jitter) for transient startup retries; START_RETRY_MAX_MS by default. */
  startRetryMaxMs?: number;
  /** Jitter source in [0, 1) for transient startup retry backoff; Math.random by default. */
  retryJitter?: () => number;
  /**
   * Explicit opt-in for the production daemon: holds found after startup go
   * to each room's keeper as one digest per keeper instead of one notice per worker.
   */
  toolNoticeMs?: number;
  /** Kept marked by the caller. Without one, silence is plain wall time. */
  awake?: AwakeClock;
  queueNoticeMs?: number;
  roomIdleCheckIntervalMs?: number;
  roomIdleGraceMs?: number;
  bootDigest?: boolean;
  /** How long that digest may wait for boot starts; BOOT_DIGEST_MAX_WAIT_MS by default. */
  bootDigestMaxWaitMs?: number;
  /** Optional logger for daemon reconciliation failures. */
  log?: (line: string) => void;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The promise, or a rejection after ms; the promise keeps running. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Waits for a promise for at most ms; the promise keeps running. */
async function bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const CONTROL_TIMEOUT = Symbol("control_timeout");

async function boundedControl<T>(promise: Promise<T>, ms: number): Promise<T | typeof CONTROL_TIMEOUT> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof CONTROL_TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(CONTROL_TIMEOUT), ms); })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const RESUME_RPC_METHODS = new Set(["thread/resume", "session/resume", "session/load"]);
function isResumeRpcMethod(method?: string): boolean {
  return Boolean(method && RESUME_RPC_METHODS.has(method));
}

export class ServerError extends Error {}

export class Server {
  private readonly store: ServerStore;
  private readonly adapters: Partial<Record<Harness, HarnessAdapter>>;
  private readonly processLiveness: ProcessLivenessReader;
  private readonly childProcessLiveness: ProcessLivenessReader;
  private readonly processSnapshotOk: (() => boolean) | null;
  private readonly hostBootId: string | null;
  private readonly guardInspector: ProcessInspector | undefined;
  private readonly guardSignalInspector: ProcessInspector | undefined;
  private readonly guardSignaler: ProcessSignaler | undefined;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly handles = new Map<string, WorkerHandle>();
  private readonly starting = new Set<string>();
  private readonly probingHandles = new WeakSet<WorkerHandle>();
  private readonly stopping = new Set<string>();
  private readonly interrupting = new Set<string>();
  private readonly promptWriting = new Set<string>();
  /** In-flight background control tasks, at most one per worker. */
  private readonly controlInFlight = new Map<string, Promise<void>>();
  /** Handles with an unsettled timed-out control write; no overlapping writes may start on them. */
  private readonly blockedControlHandles = new WeakSet<WorkerHandle>();
  /** The last state a generation's own events reported, restored after an unknown probe. */
  private readonly reportedState = new Map<string, GenerationState>();
  private reconciled = false;
  private priorWorkers = new Map<string, PriorGenerationHold>();
  /** Spawned children whose PID write failed; retained in memory so their fence is never downgraded to unknown and persistence is retried. */
  private readonly unrecordedChildren = new Map<string, { generation: number; child: SpawnedProcess }>();
  private readonly log: ((line: string) => void) | null;
  private readonly tickWaitMs: number;
  private readonly probeTimeoutMs: number;
  private readonly controlTimeoutMs: number;
  private readonly requestTick: (() => void) | null;
  private readonly bridge: RoomBridge | null;
  private readonly socketPath: string | null;
  private readonly priorSocketPaths: string[];
  private readonly bootstrap: boolean;
  private readonly dataDir: string | null;
  private readonly ownsKeeperServer: () => boolean;
  private keeperPumps = new WeakSet<WorkerHandle>();
  private readonly stateDir: string | null;
  private readonly answerTimeoutMs: number;
  private readonly startRetryLimit: number;
  private readonly startRetryBaseMs: number;
  private readonly startRetryMaxMs: number;
  private readonly retryJitter: () => number;
  /** Single-generation transient retry state: only populated while sleeping in backoff (never while in-flight). */
  private readonly startRetries = new Map<string, {
    generation: number;
    attempts: number;
    kind: TransientStartKind;
    resume: string | undefined;
    desiredVersion: number;
    supervised: { token: string; address: string } | null;
  }>();
  /** Native request ids whose denial is still on its way, per worker and generation. */
  private readonly denying = new Map<string, Set<string>>();
  /** This daemon's delivery tokens; only hashes are stored. */
  private readonly deliveryTokens = new Map<string, { generation: number; token: string; address: string }>();
  /** Envelope text is kept in memory only, never in the journal. */
  private readonly intakeText = new Map<string, string>();
  private readonly draining = new Map<string, Promise<void>>();
  /** Exact endpoint/generation that refused a stale batch and awaits one idle rearm flush. */
  private readonly pendingRearmFlush = new Map<string, { address: string; token: string; generation: number }>();
  private readonly rearmFlushing = new Set<string>();
  private readonly recoveryRefused = new Set<string>();
  private readonly sessionsStarted = new Set<string>();
  /** Bumped by every state a generation's own events report, so a late submit result never overrides it. */
  private readonly stateVersion = new Map<string, number>();
  private readonly turnLogs = new Map<string, TurnLog>();
  private readonly turnObservation = new Map<string, TurnObservation>();
  /** The enrolment prompt sent to each worker's current process. */
  private readonly enrolmentInput = new Map<string, { handle: WorkerHandle; inputId: string }>();
  private readonly toolNoticeMs: number;
  private readonly awake: AwakeClock | null;
  private readonly queueNoticeMs: number;
  private readonly roomIdleCheckIntervalMs: number;
  private readonly roomIdleGraceMs: number;
  private readonly queueEpisodes = new Map<string, { generation: number; key: string }>();
  private readonly stallEpisodes = new Map<string, {
    generation: number;
    observation: TurnObservation;
    startedAt: string;
    key: string;
    attemptedCancel: boolean;
    cancelOutcome?: "interrupted" | "unconfirmed" | "unsupported";
    cancelSessionId?: string;
    cancelRoomId?: string;
    noticeSent: boolean;
  }>();
  private readonly activeTurn = new Map<string, string>();
  private readonly catalogLoading = new Set<WorkerHandle>();
  private readonly catalogRetry = new WeakMap<WorkerHandle, number>();
  private readonly catalogFailureStreak = new WeakMap<WorkerHandle, number>();
  private readonly catalogEpoch = new WeakMap<WorkerHandle, number>();
  private scheduledCatalogLoading = 0;
  /** Workers whose last probe could not be read get no input until it reads alive. */
  private readonly probeUnknown = new Set<string>();
  private shuttingDown = false;
  /** The first pass runs on the first tick after startup reconciliation. */
  private nextHistoryPruneAt = 0;
  private readonly pendingStarts = new Map<string, { controller: AbortController; done: Promise<void> }>();
  /** Whether the post-boot digest is still owed, and until when it may wait for boot starts. */
  private bootDigestPending: boolean;
  private bootDigestDeadline = 0;
  private readonly bootDigestMaxWaitMs: number;
  /** Ticks finished since startup reconciliation; the digest waits for the first one's folder checks. */
  private ticksSinceStartup = 0;
  /** Keepers whose remote entry is being renamed right now. */
  private readonly keeperTitling = new Set<string>();
  /** Keepers whose remote-control toggle or startup check is in flight right now. */
  private readonly keeperRemoteBusy = new Set<string>();
  /** When a title request that got no answer may be asked again. */
  private readonly keeperTitleRetry = new Map<string, number>();
  /** This startup's identity: each keeper gets at most one summary per value. */
  private bootId = "";
  /** This startup is still to be recorded in the room database for keeper summaries. */
  private startupPending = false;
  /** Per-turn observed model evidence used to settle claimed next-turn overrides on completion. */
  private turnModelEvidence = new Map<string, {
    generation: number;
    turnId: string | null;
    threadEffort: string | null;
    threadModel: string | null;
    lastTurnModel: string | null;
    lastTurnSource: "observed" | "rerouted" | null;
    earlyCompletions: Map<string, {
      outcome: "success" | "error" | "interrupted";
      at: string;
      threadEffort: string | null;
      threadModel: string | null;
      lastTurnModel: string | null;
      lastTurnSource: "observed" | "rerouted" | null;
    }>;
  }>();
  /** Completed native turn ids per worker generation, so duplicate completions never consume newer claims. */
  private completedTurns = new Map<string, Set<string>>();
  /** Live dispatched start_turn prompts per worker, keyed by inputId, kept across turn_started until completion or replacement. */
  private inFlightPrompts = new Map<string, Map<string, { handle: WorkerHandle; generation: number; inputId: string; nativeTurnId: string | null }>>();
  /** Workers currently executing an in-flight live set_model control request. */
  private modelSwitching = new Set<string>();

  constructor(options: ServerOptions) {
    this.store = options.store;
    this.adapters = options.adapters;
    this.processLiveness = options.processLiveness;
    this.childProcessLiveness = options.childProcessLiveness ?? options.processLiveness;
    this.processSnapshotOk = options.processSnapshotOk ?? null;
    this.hostBootId = options.hostBootId ?? null;
    this.guardInspector = options.guardInspector;
    this.guardSignalInspector = options.guardSignalInspector ?? options.guardInspector;
    this.guardSignaler = options.guardSignaler;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    this.tickWaitMs = options.tickWaitMs ?? TICK_WAIT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.controlTimeoutMs = options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
    this.requestTick = options.requestTick ?? null;
    this.bridge = options.bridge ?? null;
    this.socketPath = options.socketPath ?? null;
    this.priorSocketPaths = [...new Set((options.priorSocketPaths ?? []).filter((sock) => Boolean(sock) && sock !== this.socketPath))];
    this.ownsKeeperServer = options.ownsKeeperServer ?? (() => false);
    this.bootstrap = options.bootstrap ?? false;
    this.dataDir = options.dataDir ?? null;
    this.stateDir = options.stateDir ?? null;
    this.answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    this.startRetryLimit = Math.max(0, options.startRetryLimit ?? START_RETRY_LIMIT);
    this.startRetryBaseMs = Math.max(0, options.startRetryBaseMs ?? START_RETRY_BASE_MS);
    this.startRetryMaxMs = Math.max(this.startRetryBaseMs, options.startRetryMaxMs ?? START_RETRY_MAX_MS);
    this.retryJitter = options.retryJitter ?? Math.random;
    this.awake = options.awake ?? null;
    this.toolNoticeMs = options.toolNoticeMs ?? DEFAULT_TOOL_NOTICE_MS;
    this.queueNoticeMs = options.queueNoticeMs ?? DEFAULT_QUEUE_NOTICE_MS;
    this.roomIdleCheckIntervalMs = Math.max(1, options.roomIdleCheckIntervalMs ?? DEFAULT_ROOM_IDLE_CHECK_MS);
    this.roomIdleGraceMs = Math.max(1, options.roomIdleGraceMs ?? DEFAULT_ROOM_IDLE_GRACE_MS);
    this.bootDigestPending = options.bootDigest ?? false;
    this.bootDigestMaxWaitMs = Math.max(0, options.bootDigestMaxWaitMs ?? BOOT_DIGEST_MAX_WAIT_MS);
    this.log = options.log ?? null;
  }

  private at(): string {
    return this.now().toISOString();
  }

  handle(workerId: string): WorkerHandle | undefined {
    return this.handles.get(workerId);
  }

  /**
   * Runs once before any start. A generation recorded as running whose exact
   * process may still be alive holds its worker: the daemon never starts a
   * second copy or adopts a process it cannot prove it owns. A start intent
   * with no recorded child may have spawned one, so it holds too. It must run
   * before the first tick.
   */
  reconcileStartup(): void {
    // Counted before this startup sets any hold of its own: only a hold that
    // was already there has lasted across a restart.
    this.store.countHeldStartup();
    this.refreshPriorGenerations("gone_at_startup");
    for (const worker of this.store.workers()) {
      const change = parseWorkerModelChange(worker.model_change_json);
      if (
        change?.status === "applying" &&
        (change.applying_phase === "turn" || change.applying_phase === "control") &&
        change.applying_generation != null
      ) {
        const gen = this.store.generation(worker.worker_id, change.applying_generation);
        if (!gen || gen.ended_at !== null) {
          this.failInFlightModelChange(
            worker.worker_id,
            change.applying_generation,
            "Server restarted before confirming the in-flight model change."
          );
        }
      }
    }
    // A daemon crash must not silently lose enrolment between reserving it
    // and writing it, or replay a possibly accepted bootstrap prompt.
    // Only the latest generation's own bootstrap counts: an accepted restart's
    // replacement, recorded or not yet (restart_requested_at still on the worker),
    // never inherits the old generation's unfinished one.
    for (const row of this.store.db.prepare<[], { worker_id: string; generation: number }>(`SELECT DISTINCT b.worker_id, g.generation
      FROM bootstrap_sessions b JOIN inputs i ON i.input_id = b.input_id
      JOIN generations g ON g.worker_id = b.worker_id AND g.session_id = b.session_id AND g.generation = i.generation
      JOIN workers w ON w.worker_id = b.worker_id
      WHERE (i.state != 'completed' OR i.turn_outcome != 'success') AND w.fresh_next = 0 AND w.restart_next = 0
        AND w.restart_requested_at IS NULL
        AND g.generation = (SELECT MAX(generation) FROM generations WHERE worker_id = b.worker_id)`).all()) {
      // A keeper's registration line is safe to send twice, so its next start sends it again.
      if (this.keeperSpec(row.worker_id)) continue;
      this.holdBootstrapFailed(row.worker_id, row.generation, "startup_incomplete");
    }
    // Reclassify old pre-spawn failures without silently resuming a held worker.
    for (const worker of this.store.workers()) {
      if (worker.desired !== "running" ||
          (worker.hold_reason !== "start_failed" && worker.hold_reason !== "crash_loop" &&
           worker.hold_reason !== "executable_ready")) continue;
      const latest = this.store.latestGeneration(worker.worker_id);
      if (!latest?.ended_at) continue;
      const spec = JSON.parse(worker.spec_json) as WorkerSpec;
      if (!executableFailure(spec.harness, latest.exit_json, latest.pid)) continue;
      let reason: "executable_ready" | "start_failed" = "start_failed";
      try {
        checkWorkerExecutable(spec);
        reason = "executable_ready";
      } catch { /* The executable is still unavailable in this daemon environment. */ }
      this.store.transaction(() => {
        const current = this.store.worker(worker.worker_id);
        if (!current || current.desired_version !== worker.desired_version || current.hold_reason !== worker.hold_reason) return;
        if (current.hold_reason !== reason) this.store.hold(worker.worker_id, reason, this.at());
        else if (current.next_start_at) this.store.setNextStart(worker.worker_id, null);
      });
    }
    this.store.pruneOrphanedWorkerRecords();
    for (const request of this.store.runningSteers()) {
      this.finishInterruptedSteer(request, "daemon_restarted");
    }
    this.store.failRunningControlRequests(this.at());
    this.reconciled = true;
    this.ticksSinceStartup = 0;
    // Its own random id, so the ids that inputs and approvals draw from newId are unchanged.
    this.bootId = randomUUID();
    // Recorded before anything of this startup can re-arm or flush; retried by the next notice pass if the room database is busy.
    this.startupPending = this.bootDigestPending && Boolean(this.bridge?.beginHoldDigestStartup);
    this.recordStartup();
    this.bootDigestDeadline = this.now().getTime() + this.bootDigestMaxWaitMs;
  }

  /** Each worker is reconciled independently and boundedly: one hung handshake freezes no other. */
  async tick(): Promise<number | null> {
    if (!this.reconciled) throw new ServerError("Reconcile recorded generations before the first tick.");
    this.store.pruneOrphanedWorkerRecords();
    this.refreshPriorGenerations("prior_generation_gone");
    this.refreshFolderHolds();
    // Control requests run per-worker off the global tick so one unresponsive
    // child write can never block reconciliation or restarts for other workers.
    this.startControlRequests();
    this.noteReceipts();
    for (const workerId of this.handles.keys()) this.offerDuringTurn(workerId);
    const starts = this.scheduleStarts();
    const workers = this.store.workers();
    const settled = await Promise.allSettled(workers.map((worker) => bounded(this.reconcileWorker(worker, starts.has(worker.worker_id)), this.tickWaitMs)));
    if (this.log) {
      for (let i = 0; i < settled.length; i++) {
        const result = settled[i]!;
        if (result.status === "rejected") {
          const raw = result.reason instanceof Error ? result.reason.message : String(result.reason);
          this.log(`reconcile failed (${workers[i]!.worker_id}): ${raw.replace(/[\r\n]+/g, " ")}`);
        }
      }
    }
    if (!this.shuttingDown) this.reapGuards();
    this.ticksSinceStartup++;
    const failed = workers.filter((_, i) => settled[i]?.status === "rejected");
    return this.nextStartDelay(new Set(failed.map(worker => worker.worker_id)));
  }

  /**
   * Starts pending durable control requests without blocking the global tick.
   * Requests for distinct workers may run concurrently, while requests targeting the
   * same worker are strictly serialized and never overlap a wedged control write.
   */
  startControlRequests(onlyWorker?: string): boolean {
    if (this.shuttingDown) return false;
    const pending = this.store.pendingControlRequests();
    if (!pending.length) return false;
    let started = false;
    for (const request of pending) {
      const workerId = request.worker_id;
      if (onlyWorker && workerId !== onlyWorker) continue;
      if (this.interrupting.has(workerId) || this.controlInFlight.has(workerId) || this.promptWriting.has(workerId)) continue;
      if (isSteerRequest(request) && !this.canDispatchSteer(request)) continue;
      const liveHandle = this.handles.get(workerId);
      if (liveHandle && (this.blockedControlHandles.has(liveHandle) || liveHandle.pendingControlWrite?.())) continue;
      if (!this.store.claimControlRequest(request.request_id, this.at())) continue;
      this.interrupting.add(workerId);
      started = true;
      let task!: Promise<void>;
      task = this.executeClaimedControlRequest(request).catch(() => {
        if (!this.store.db.open || !isSteerRequest(request)) return;
        const current = this.store.controlRequest(request.request_id);
        this.finishSteer(request, current?.input_id ? "uncertain" : "not_delivered", {
          error: "control_failed", showText: false
        });
      }).finally(() => {
        if (this.controlInFlight.get(workerId) === task) this.controlInFlight.delete(workerId);
        if (!this.shuttingDown) {
          this.drain(workerId);
          if (this.store.pendingControlRequests().length > 0) this.requestTick?.();
        }
      });
      this.controlInFlight.set(workerId, task);
    }
    return started;
  }

  /**
   * Starts and awaits all runnable pending control requests until no unblocked
   * requests remain in flight. Distinct workers run concurrently; requests for
   * the same worker run strictly sequentially.
   */
  async processControlRequests(): Promise<void> {
    while (!this.shuttingDown) {
      const started = this.startControlRequests();
      if (!started && this.controlInFlight.size === 0) return;
      await Promise.allSettled([...this.controlInFlight.values()]);
      if (!this.startControlRequests() && this.controlInFlight.size === 0) return;
    }
  }

  private revalidateControlAuthority(request: ControlRequestRow, spec: WorkerSpec, handle: WorkerHandle): boolean {
    if (request.authorized_is_operator === 1) return true;
    if (!this.bridge?.verifyWorkerOperator || !request.authorized_room_id || !request.authorized_process_json) return false;
    try {
      this.bridge.verifyWorkerOperator({
        cwd: spec.cwd,
        agent_id: request.actor,
        is_operator: false,
        process_metadata: JSON.parse(request.authorized_process_json) as import("../types.js").ProcessMetadata,
        expected_room_id: request.authorized_room_id,
        expected_keeper_alias: request.keeper_alias,
        live_generation: {
          harness: spec.harness, session_id: handle.sessionId(), pid: handle.pid,
          process_started_at: handle.processStartedAt
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  private blockControlWrite(workerId: string, handle: WorkerHandle, pending: Promise<unknown>): void {
    this.blockedControlHandles.add(handle);
    const settled = () => {
      const latest = handle.pendingControlWrite?.();
      if (latest && latest !== pending) {
        this.blockControlWrite(workerId, handle, latest);
        return;
      }
      this.blockedControlHandles.delete(handle);
      if (!this.shuttingDown) { this.drain(workerId); this.requestTick?.(); }
    };
    void pending.then(settled, settled);
  }

  private async performInterrupt(
    workerId: string,
    handle: WorkerHandle,
    turnId: string | null,
    beforeSend?: () => boolean
  ): Promise<{ outcome: InterruptOutcome; error: string | null; fenced?: boolean }> {
    let fenced = false;
    const pending = Promise.resolve().then(() => {
      if (beforeSend && !beforeSend()) {
        fenced = true;
        return "not_busy" as const;
      }
      return handle.interrupt(turnId ?? undefined);
    });
    try {
      const outcome = await boundedControl(pending, this.controlTimeoutMs);
      if (fenced) return { outcome: "not_busy", error: null, fenced: true };
      if (outcome === CONTROL_TIMEOUT) {
        this.blockControlWrite(workerId, handle, pending);
        return { outcome: "unconfirmed", error: "control_timeout" };
      }
      const write = handle.pendingControlWrite?.();
      if (write) this.blockControlWrite(workerId, handle, write);
      return { outcome, error: null };
    } catch {
      const write = handle.pendingControlWrite?.();
      if (write) this.blockControlWrite(workerId, handle, write);
      return { outcome: "unconfirmed", error: null };
    }
  }

  private steerFenceError(request: ControlRequestRow, worker: WorkerRow | null, handle: WorkerHandle | undefined): string | null {
    if (worker?.restart_next || (handle && handle.generation !== request.authorized_generation)) return "worker_restarted";
    if (!worker || worker.desired !== "running" || worker.hold_reason || this.stopping.has(request.worker_id)) return "not_running";
    if (!handle) return request.authorized_generation === null ? "not_running" : "worker_restarted";
    if (worker.desired_version !== request.authorized_desired_version) return "not_running";
    return null;
  }

  private heldDeliveryDispatchError(request: ControlRequestRow, spec: WorkerSpec, handle: WorkerHandle): string | null {
    if (!isHeldReminderRequest(request)) return null;
    if (!request.held_delivery_token) return "invalid_request";
    const state = this.reportedState.get(request.worker_id) ?? "idle";
    if (state !== "idle" || this.activeTurn.has(request.worker_id) ||
        this.store.waitingWorkerInputs(request.worker_id, handle.generation).count > 0) {
      return "worker_busy";
    }
    const endpoint = this.deliveryTokens.get(request.worker_id);
    if (!endpoint || endpoint.generation !== handle.generation || !this.bridge?.heldDelivery) {
      return "held_delivery_cleared";
    }
    let held: HeldDelivery | null = null;
    try {
      held = this.bridge.heldDelivery(endpoint.address);
    } catch {
      return "held_delivery_cleared";
    }
    if (!held || held.worker_id !== request.worker_id || held.generation !== handle.generation) {
      return "held_delivery_cleared";
    }
    if (held.token !== request.held_delivery_token) {
      return "held_delivery_changed";
    }
    if (!request.authorized_room_id || held.room_id !== request.authorized_room_id) {
      return "room_mismatch";
    }
    if (!this.bridge.verifyWorkerOperator) {
      return "room_mismatch";
    }
    try {
      const routed = this.bridge.verifyWorkerOperator({
        cwd: spec.cwd,
        agent_id: request.actor,
        is_operator: true,
        expected_room_id: request.authorized_room_id
      });
      if (!routed.room_id || routed.room_id !== request.authorized_room_id) {
        return "room_mismatch";
      }
    } catch {
      return "room_mismatch";
    }
    return null;
  }

  private canDispatchSteer(request: ControlRequestRow): boolean {
    const worker = this.store.worker(request.worker_id);
    const handle = this.handles.get(request.worker_id);
    if (this.steerFenceError(request, worker, handle)) return true;
    const spec = JSON.parse(worker!.spec_json) as WorkerSpec;
    if (!this.revalidateControlAuthority(request, spec, handle!)) return true;
    // Held-delivery reminders never steer an active turn: claim immediately so
    // executeSteer can either dispatch while idle or fail fast if busy/cleared/changed.
    if (isHeldReminderRequest(request)) return true;
    if (this.probeUnknown.has(request.worker_id) || this.turnObservation.get(request.worker_id)?.phase === "permission") return false;
    const state = this.reportedState.get(request.worker_id) ?? "idle";
    if (state === "idle") return true;
    if (state !== "busy") return false;
    return request.interrupt_first === 1 || (request.delivery_mode !== "next_turn" &&
      this.adapters[spec.harness]?.capabilities().steer === true && this.activeTurn.has(request.worker_id));
  }

  private finishSteer(request: ControlRequestRow, outcome: SteerOutcome, opts: {
    error?: string | null; nativeTurnId?: string | null; showText?: boolean;
  } = {}): void {
    const current = this.store.controlRequest(request.request_id);
    if (!current || (current.state !== "pending" && current.state !== "running")) return;
    let eventSeq: number | null = null;
    const worker = this.store.worker(current.worker_id);
    const handle = this.handles.get(current.worker_id);
    if (worker && current.authorized_room_id) {
      const spec = JSON.parse(worker.spec_json) as WorkerSpec;
      const isHeldReminder = isHeldReminderRequest(current);
      const canShowText = !isHeldReminder && opts.showText !== false && (current.authorized_is_operator === 1 ||
        (handle && handle.generation === current.authorized_generation && this.revalidateControlAuthority(current, spec, handle)));
      let recordRoomId: string | null = current.authorized_room_id;
      if (isHeldReminder) {
        if (opts.error === "room_mismatch") {
          recordRoomId = null;
        } else if (this.bridge?.verifyWorkerOperator) {
          try {
            const routed = this.bridge.verifyWorkerOperator({
              cwd: spec.cwd, agent_id: current.actor, is_operator: true, expected_room_id: current.authorized_room_id
            });
            if (!routed.room_id || routed.room_id !== current.authorized_room_id) recordRoomId = null;
          } catch {
            recordRoomId = null;
          }
        }
      }
      if (recordRoomId) {
        try {
          eventSeq = this.bridge?.recordWorkerSteer?.({
            cwd: spec.cwd, room_id: recordRoomId, actor: current.actor,
            keeper_alias: current.keeper_alias, worker_id: current.worker_id, outcome, how: current.delivery_mode,
            request_id: current.request_id, text: canShowText ? current.steer_text : null
          })?.event_seq ?? null;
        } catch { /* A room write failure must not change the receipt or replay the steer. */ }
      }
    }
    this.store.completeControlRequest(current.request_id, {
      state: outcome === "accepted" ? "completed" : "failed",
      outcome, generation: current.authorized_generation, native_turn_id: opts.nativeTurnId ?? null,
      error: opts.error ?? null, room_event_seq: eventSeq, finished_at: this.at()
    });
  }

  private finishInterruptedSteer(request: ControlRequestRow, error: string): void {
    const input = request.input_id && request.authorized_generation !== null
      ? this.store.inputRow(request.input_id, request.worker_id, request.authorized_generation) : null;
    if (input?.state === "accepted" || input?.state === "completed") {
      this.finishSteer(request, "accepted", { nativeTurnId: input.native_turn_id, showText: false });
    } else {
      this.finishSteer(request, request.input_id ? "uncertain" : "not_delivered", { error, showText: false });
    }
  }

  private observeSteerInput(workerId: string, generation: number, inputId: string | undefined): void {
    if (!inputId) return;
    const request = this.store.steerForInput(inputId);
    if (request?.worker_id !== workerId || request.authorized_generation !== generation) return;
    const input = this.store.inputRow(inputId, workerId, generation);
    if (input?.state === "accepted" || input?.state === "completed") {
      this.finishSteer(request, "accepted", { nativeTurnId: input.native_turn_id });
    } else if (input?.state === "uncertain") {
      this.finishSteer(request, "uncertain", { error: "harness_unconfirmed" });
    }
  }

  private async executeSteer(request: ControlRequestRow): Promise<void> {
    const workerId = request.worker_id;
    const worker = this.store.worker(workerId);
    const handle = this.handles.get(workerId);
    const isHeldReminder = isHeldReminderRequest(request);
    const steerText = request.kind === "ack_reminder"
      ? (request.held_delivery_token ? heldDeliverySteerText(request.held_delivery_token) : null)
      : request.steer_text;
    const invalid = this.steerFenceError(request, worker, handle);
    if (invalid || !worker || !handle || !steerText) {
      this.finishSteer(request, "not_delivered", { error: invalid ?? "invalid_request", showText: false });
      return;
    }
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    const capabilities = this.adapters[spec.harness]?.capabilities();
    const authorized = () => this.revalidateControlAuthority(request, spec, handle);
    if (!authorized()) {
      this.finishSteer(request, "not_delivered", { error: "authorization_revoked", showText: false });
      return;
    }
    if (!capabilities?.prompt) {
      this.finishSteer(request, "not_delivered", { error: "unsupported" });
      return;
    }

    if (isHeldReminder) {
      const heldError = this.heldDeliveryDispatchError(request, spec, handle);
      if (heldError) {
        this.finishSteer(request, "not_delivered", { error: heldError, showText: false });
        return;
      }
    }

    let how: SteerMode = "next_turn";
    const state = () => this.reportedState.get(workerId) ?? "idle";
    if (!isHeldReminder) {
      if (state() === "busy" && request.interrupt_first === 1) {
        const result = capabilities.interrupt
          ? await this.performInterrupt(workerId, handle, this.activeTurn.get(workerId) ?? null)
          : { outcome: "unsupported", error: null };
        if (result.outcome === "interrupted") {
          for (const approval of this.store.pendingApprovals()) {
            if (approval.worker_id === workerId && approval.generation === handle.generation) {
              this.store.settleApproval(approval.approval_id, "denied", "server", this.at());
            }
          }
          how = "after_interrupt";
          // An ACP turn can report completion before the outstanding write's
          // callback settles. Keep the control fence through the actual write.
          const pendingCancel = handle.pendingControlWrite?.();
          if (pendingCancel) {
            const settled = await boundedControl(pendingCancel.then(() => true, () => false), this.controlTimeoutMs);
            if (settled !== true) {
              this.finishSteer(request, "not_delivered", { error: "interrupt_write_unconfirmed" });
              return;
            }
          }
        } else if (result.outcome !== "not_busy" || state() !== "idle") {
          this.finishSteer(request, "not_delivered", { error: result.error ?? `interrupt_${result.outcome}` });
          return;
        }
      } else if (state() === "busy" && capabilities.steer && request.delivery_mode !== "next_turn" && this.activeTurn.has(workerId)) {
        how = "steered";
      }
    }

    // Nothing except the exact generation, running state and keeper proof
    // captured here can authorize the write after an awaited interrupt.
    const latest = this.store.worker(workerId);
    const sameHandle = this.handles.get(workerId) === handle;
    const fenceError = sameHandle ? this.steerFenceError(request, latest, handle) : "worker_restarted";
    if (this.shuttingDown || fenceError || !authorized()) {
      this.finishSteer(request, "not_delivered", { error: fenceError ?? (this.shuttingDown ? "daemon_stopping" : "authorization_revoked"),
        showText: false });
      return;
    }
    if (isHeldReminder) {
      const heldError = this.heldDeliveryDispatchError(request, spec, handle);
      if (heldError) {
        this.finishSteer(request, "not_delivered", { error: heldError, showText: false });
        return;
      }
    }
    const running = how === "steered" ? state() === "busy" && this.activeTurn.has(workerId) : state() === "idle";
    if (!running || this.probeUnknown.has(workerId) || this.turnObservation.get(workerId)?.phase === "permission" ||
        this.blockedControlHandles.has(handle) || handle.pendingControlWrite?.()) {
      if (request.interrupt_first === 1 || isHeldReminder) {
        this.finishSteer(request, "not_delivered", { error: isHeldReminder && !running ? "worker_busy" : "worker_not_ready",
          showText: false });
      } else {
        this.store.requeueUnwrittenSteer(request.request_id);
      }
      return;
    }

    const mode: InputMode = how === "steered" ? "steer" : "start_turn";
    const inputId = this.newId();
    this.store.transaction(() => {
      this.store.journalInput({ input_id: inputId, worker_id: workerId, generation: handle.generation,
        mode, source: isHeldReminder ? "ack_reminder" : "steer", created_at: this.at() });
      this.store.linkSteerInput(request.request_id, inputId, how);
    });
    const who = request.keeper_alias ? `keeper ${request.keeper_alias}` : request.actor;
    const body = steerText.split(/\r\n?|\n/).map(line => `  ${line}`).join("\n");
    const pending = this.dispatchInput(handle, workerId, inputId, `[talking-stick] Steer from ${who}\n${body}\n[/talking-stick]`, mode);
    const dispatch = await boundedControl(pending, this.controlTimeoutMs);
    if (dispatch === CONTROL_TIMEOUT) {
      this.blockControlWrite(workerId, handle, pending);
      this.observeSteerInput(workerId, handle.generation, inputId);
      this.store.updateInput(inputId, workerId, handle.generation, "uncertain", this.at());
      this.finishSteer(request, "uncertain", { error: "steer_timeout" });
      return;
    }
    this.observeSteerInput(workerId, handle.generation, inputId);
    if (dispatch.outcome === "rejected") {
      // The adapter's rejected outcome is definite: no delivery to a turn.
      // A different eligible turn is the only retry target, never this one.
      if (how === "steered" && this.store.requeueUnwrittenSteer(request.request_id)) return;
      this.finishSteer(request, "rejected", { error: "harness_rejected" });
    } else if (dispatch.outcome === "uncertain") {
      this.finishSteer(request, "uncertain", { error: "harness_unconfirmed" });
    }
    // Written/queued stays running until a linked turn start or input
    // acknowledgement arrives. That is a receipt, not a retry reservation.
  }

  private async executeClaimedControlRequest(request: ControlRequestRow): Promise<void> {
    const workerId = request.worker_id;
    let shouldDrain = false;
    try {
      if (isSteerRequest(request)) {
        await this.executeSteer(request);
        return;
      }
      if (request.kind !== "interrupt") {
        this.store.completeControlRequest(request.request_id, {
          state: "failed", outcome: "unsupported", error: `unknown_kind:${request.kind}`, finished_at: this.at()
        });
        return;
      }

      const worker = this.store.worker(workerId);
      const handle = this.handles.get(workerId);
      if (!worker || !handle || worker.desired !== "running" || worker.hold_reason || worker.restart_next || this.stopping.has(workerId)) {
        const reason = worker?.restart_next ? "worker_restarting" : undefined;
        this.store.audit(this.at(), request.actor, "worker_interrupt", workerId, {
          request_id: request.request_id, outcome: "not_busy", restarted: false, generation: handle?.generation ?? null,
          ...(reason ? { reason } : {})
        });
        this.store.completeControlRequest(request.request_id, {
          state: "completed", outcome: "not_busy", restarted: false, generation: handle?.generation ?? null,
          ...(reason ? { error: reason } : {}), finished_at: this.at()
        });
        return;
      }

      // Fence the request to the exact generation and desired_version authorized at submission.
      if (request.authorized_generation === null || handle.generation !== request.authorized_generation) {
        this.store.audit(this.at(), request.actor, "worker_interrupt", workerId, {
          request_id: request.request_id, outcome: "not_busy", restarted: false,
          generation: handle.generation, reason: "generation_mismatch"
        });
        this.store.completeControlRequest(request.request_id, {
          state: "completed", outcome: "not_busy", restarted: false, generation: handle.generation,
          error: "generation_mismatch", finished_at: this.at()
        });
        return;
      }
      if (request.authorized_desired_version === null || worker.desired_version !== request.authorized_desired_version) {
        this.store.audit(this.at(), request.actor, "worker_interrupt", workerId, {
          request_id: request.request_id, outcome: "not_busy", restarted: false,
          generation: handle.generation, reason: "worker_state_changed"
        });
        this.store.completeControlRequest(request.request_id, {
          state: "completed", outcome: "not_busy", restarted: false, generation: handle.generation,
          error: "worker_state_changed", finished_at: this.at()
        });
        return;
      }

      const spec = JSON.parse(worker.spec_json) as WorkerSpec;

      const revalidateAuthority = (currentSpec: WorkerSpec, currentHandle: WorkerHandle): boolean =>
        this.revalidateControlAuthority(request, currentSpec, currentHandle);

      // Revalidate keeper incarnation, room designation, and native room scope at dispatch.
      if (!revalidateAuthority(spec, handle)) {
        this.store.audit(this.at(), request.actor, "worker_interrupt_refused", workerId, {
          request_id: request.request_id, generation: handle.generation, reason: "authorization_revoked"
        });
        this.store.completeControlRequest(request.request_id, {
          state: "failed", outcome: null, restarted: false, generation: handle.generation,
          error: "authorization_revoked", finished_at: this.at()
        });
        return;
      }

      const state = this.reportedState.get(workerId) ?? "idle";
      const activeTurnId = this.activeTurn.get(workerId) ?? null;
      const busy = state === "busy" || state === "awaiting_approval" || this.turnObservation.has(workerId);
      if (!busy) {
        this.store.audit(this.at(), request.actor, "worker_interrupt", workerId, {
          request_id: request.request_id, outcome: "not_busy", restarted: false, generation: handle.generation
        });
        this.store.completeControlRequest(request.request_id, {
          state: "completed", outcome: "not_busy", restarted: false, generation: handle.generation, finished_at: this.at()
        });
        return;
      }

      const { outcome, error: interruptError } = this.adapters[spec.harness]?.capabilities().interrupt
        ? await this.performInterrupt(workerId, handle, activeTurnId)
        : { outcome: "unsupported" as const, error: null };
      let completionError: string | null = interruptError;

      const stillSameHandle = !this.shuttingDown && this.handles.get(workerId) === handle &&
        handle.generation === request.authorized_generation;
      const currentWorker = this.store.worker(workerId);
      const currentSpec = currentWorker ? JSON.parse(currentWorker.spec_json) as WorkerSpec : null;
      const stillAuthorized = Boolean(currentWorker && currentSpec && revalidateAuthority(currentSpec, handle));

      if (outcome === "interrupted") {
        for (const approval of this.store.pendingApprovals()) {
          if (approval.worker_id === workerId && approval.generation === handle.generation) {
            this.store.settleApproval(approval.approval_id, "denied", "server", this.at());
          }
        }
      }

      let restarted = false;
      if ((outcome === "unconfirmed" || outcome === "unsupported") && request.or_restart === 1 && stillSameHandle && stillAuthorized) {
        try {
          restarted = this.store.requestRestartIfExpected(
            workerId,
            request.authorized_desired_version,
            handle.generation,
            false,
            request.actor,
            this.at()
          );
          if (restarted) this.requestTick?.();
        } catch {
          restarted = false;
        }
      }

      let roomEventSeq: number | null = null;
      if (outcome !== "not_busy" || restarted) {
        try {
          roomEventSeq = this.bridge?.recordWorkerInterrupt?.({
            worker_id: workerId,
            cwd: spec.cwd,
            room_id: request.authorized_room_id,
            generation: handle.generation,
            actor: request.actor,
            keeper_alias: request.keeper_alias,
            outcome,
            restarted,
            reason: stillAuthorized ? request.reason : null
          })?.event_seq ?? null;
        } catch {
          // A busy room DB must not lose the durable interrupt result.
        }
      }

      // Deliver --reason BEFORE releasing the drain fence so queued room inputs
      // can never jump ahead of the interrupt reason. Re-check keeper authority
      // and worker state after the await; if keeper scope changed, skip the new
      // prompt while retaining the completed interrupt outcome.
      if (outcome === "interrupted" && stillSameHandle && !this.blockedControlHandles.has(handle)) {
        const workerRunnable = Boolean(currentWorker && currentWorker.desired === "running" &&
          currentWorker.desired_version === request.authorized_desired_version &&
          !currentWorker.hold_reason && !currentWorker.restart_next && !this.stopping.has(workerId));
        if (workerRunnable) {
          const reasonText = stillAuthorized ? request.reason?.trim() : undefined;
          const canPrompt = Boolean(this.adapters[spec.harness]?.capabilities().prompt);
          if (reasonText && canPrompt && (this.reportedState.get(workerId) ?? "idle") === "idle") {
            const who = request.keeper_alias ? `keeper ${request.keeper_alias}` : request.actor;
            const note = `[talking-stick] Previous turn interrupted by ${who}: ${displayText(reasonText, 400)}`;
            const inputId = this.newId();
            this.store.journalInput({
              input_id: inputId, worker_id: workerId, generation: handle.generation,
              mode: "start_turn", source: "interrupt_reason", created_at: this.at()
            });
            const reasonPromise = this.dispatchInput(handle, workerId, inputId, note, "start_turn");
            const dispatched = await boundedControl(reasonPromise, this.controlTimeoutMs);
            if (dispatched === CONTROL_TIMEOUT) {
              this.store.updateInput(inputId, workerId, handle.generation, "uncertain", this.at());
              completionError = "reason_timeout";
              this.blockedControlHandles.add(handle);
              void reasonPromise.then(
                () => {
                  this.blockedControlHandles.delete(handle);
                  if (!this.shuttingDown) { this.drain(workerId); this.requestTick?.(); }
                },
                () => {
                  this.blockedControlHandles.delete(handle);
                  if (!this.shuttingDown) { this.drain(workerId); this.requestTick?.(); }
                }
              );
            } else if (dispatched.outcome === "rejected" || (this.reportedState.get(workerId) ?? "idle") === "idle") {
              shouldDrain = true;
            }
          } else {
            shouldDrain = true;
          }
        }
      }

      this.store.audit(this.at(), request.actor, "worker_interrupt", workerId, {
        request_id: request.request_id,
        generation: handle.generation,
        native_turn_id: activeTurnId,
        outcome,
        restarted,
        ...(completionError ? { error: completionError } : {}),
        ...(request.keeper_alias ? { keeper_alias: request.keeper_alias } : {}),
        ...(stillAuthorized && request.reason ? { reason: displayText(request.reason, 200) } : {})
      });

      this.store.completeControlRequest(request.request_id, {
        state: "completed",
        outcome,
        restarted,
        generation: handle.generation,
        native_turn_id: activeTurnId,
        room_event_seq: roomEventSeq,
        error: completionError,
        finished_at: this.at()
      });
    } finally {
      this.interrupting.delete(workerId);
    }

    if (shouldDrain && !this.shuttingDown) {
      this.drain(workerId);
    }
  }

  /**
   * Bounds the server's history (ServerStore.pruneHistory): once after startup, then
   * hourly. Each batch is its own short transaction, so a first pass over an
   * old profile never holds the write lock for long. Returns rows deleted.
   */
  pruneHistory(): number {
    if (!this.reconciled || this.shuttingDown || this.now().getTime() < this.nextHistoryPruneAt) return 0;
    const result = this.store.pruneHistory({ maxBatches: HISTORY_PRUNE_BATCHES, at: this.at() });
    this.nextHistoryPruneAt = result.more ? 0 : this.now().getTime() + HISTORY_PRUNE_INTERVAL_MS;
    return result.deleted;
  }

  /**
   * Tells each held worker's room, and its designated keeper, once per
   * (worker, generation, reason). Runs apart from tick so a busy room
   * database delays only the notice; the next call retries what failed.
   */
  async noticeHolds(): Promise<number> {
    if (!this.bridge?.noticeHold) return 0;
    let announced = 0;
    let failure: unknown;
    this.recordStartup();
    if (this.startupPending) throw new ServerError("This startup could not be recorded for keeper summaries yet.");
    if (this.bootDigestPending) {
      // Until boot settles, every hold waits for the digest, so a keeper is
      // not sent one notice per worker for what one restart left behind.
      if (!this.bootSettled()) return 0;
      if (this.bridge.noticeHoldDigest) {
        try {
          announced += this.bridge.noticeHoldDigest(this.digestEntries(), this.bootId);
        } catch (error) {
          // The digests commit together or not at all; the next pass tries again.
          failure ??= error;
        }
      }
      if (failure === undefined) this.bootDigestPending = false;
      else {
        try { await this.bridge.flushHoldNotices?.(); } catch { /* the first failure is reported */ }
        throw failure;
      }
    }
    if (this.bridge.invalidateHoldDigests) {
      try {
        this.bridge.invalidateHoldDigests();
      } catch (error) {
        failure ??= error;
      }
    }
    for (const { notice } of this.heldNotices()) {
      try {
        if (this.bridge.noticeHold(notice)) announced++;
      } catch (error) {
        failure ??= error;
      }
    }
    if (this.bootId) {
      try {
        this.bridge.rearmHoldDigest?.(this.bootId);
      } catch (error) {
        failure ??= error;
      }
    }
    try {
      await this.bridge.flushHoldNotices?.();
    } catch (error) {
      failure ??= error;
    }
    if (failure !== undefined) throw failure;
    return announced;
  }

  /**
   * An idle worker that never acknowledged its last delivery is offered nothing
   * newer. Tell it the ack command once per held delivery; the delivery's
   * content is never written again.
   */
  remindHeldDeliveries(): number {
    const bridge = this.bridge;
    if (this.shuttingDown || !bridge?.heldDelivery || !bridge.claimHeldDeliveryReminder) return 0;
    let reminded = 0;
    for (const [workerId, handle] of this.handles) {
      const worker = this.store.worker(workerId);
      const token = this.deliveryTokens.get(workerId);
      if (!worker || !token || token.generation !== handle.generation || worker.desired !== "running" || worker.hold_reason ||
          worker.restart_next || this.stopping.has(workerId) || this.probeUnknown.has(workerId) || this.interrupting.has(workerId) ||
          this.promptWriting.has(workerId) || this.blockedControlHandles.has(handle) || handle.pendingControlWrite?.()) continue;
      // Only a worker known to be idle has passed the delivery by.
      if (this.reportedState.get(workerId) !== "idle" || this.activeTurn.has(workerId) ||
          this.store.waitingWorkerInputs(workerId, handle.generation).count) continue;
      const spec = JSON.parse(worker.spec_json) as WorkerSpec;
      if (!this.adapters[spec.harness]?.capabilities().prompt) continue;
      let held: HeldDelivery | null = null;
      try { held = bridge.heldDelivery(token.address); } catch { continue; }
      if (!held || held.reminded_at) continue;
      // Claimed on the delivery itself before anything is written: once per delivery, whatever is pruned or restarted.
      try { if (!bridge.claimHeldDeliveryReminder(token.address, held.token)) continue; } catch { continue; }
      const inputId = this.newId();
      this.store.journalInput({ input_id: inputId, worker_id: workerId, generation: handle.generation,
        mode: "start_turn", source: "ack_reminder", created_at: this.at() });
      this.store.audit(this.at(), "server", "ack_reminder", workerId, { batch_token: held.token, unread: held.unread });
      void this.dispatchInput(handle, workerId, inputId, heldDeliveryReminder(held), "start_turn").catch(() => {});
      reminded += 1;
    }
    return reminded;
  }

  private isBootstrapTurnRunning(workerId: string, generation: number, nativeId: string | null): boolean {
    const enrolled = this.enrolmentInput.get(workerId);
    if (enrolled && enrolled.handle === this.handles.get(workerId)) {
      const row = this.store.input(enrolled.inputId);
      if (row && row.generation === generation && row.source === "bootstrap" &&
          (row.state === "dispatching" || row.state === "written" || row.state === "queued" || row.state === "accepted")) {
        return true;
      }
    }
    return Boolean(this.store.db.prepare<[string, number, string | null, string | null], { ok: number }>(
      `SELECT 1 AS ok FROM inputs
       WHERE worker_id = ? AND generation = ? AND source = 'bootstrap'
         AND (state IN ('dispatching', 'written', 'queued', 'accepted')
              OR (? IS NOT NULL AND native_turn_id = ? AND state != 'completed'))
       LIMIT 1`
    ).get(workerId, generation, nativeId, nativeId));
  }

  private waitingInputsForNotice(
    workerId: string,
    generation: number,
    handle: WorkerHandle,
    bridge: RoomBridge
  ): { count: number; oldest_at: string | null } {
    const queue = this.store.waitingWorkerInputs(workerId, generation);
    if (queue.count && queue.count <= 128 && bridge.outstandingWork) {
      const token = this.deliveryTokens.get(workerId);
      if (token?.generation === generation) {
        const rows = this.store.db.prepare<[string, number], { waiting: string }>(`SELECT
          ${WAITING_JOURNAL} waiting
          FROM inputs WHERE worker_id=? AND generation=? AND (${WAITING_INPUT_FILTER})`).get(workerId, generation);
        const work = bridge.outstandingWork({ worker_id: workerId, generation, session_id: handle.sessionId(),
          delivery_token_hash: hashToken(token.token), queued_inputs: queue.count, oldest_queued_at: queue.oldest_at,
          waiting: rows?.waiting ?? null });
        queue.count = work.outstanding_inputs;
        queue.oldest_at = work.oldest_outstanding_at;
      }
    }
    return queue;
  }

  /** The time now, noting first whether the computer has just slept: a check can run before the next heartbeat. */
  private awakeNow(): number {
    const now = this.now().getTime();
    this.awake?.observe(now);
    return now;
  }

  private stillSilent(turn: TurnObservation): boolean {
    return modelSilenceOverdue(turn.startedAt, turn.lastProgressAt, turn.phase, DEFAULT_MODEL_SILENCE_NOTICE_MS, this.awakeNow(), this.awake);
  }

  private settlingAfterSleep(): boolean {
    return this.awake?.settling(this.awakeNow()) ?? false;
  }

  private checkStallNoticeEligible(
    workerId: string,
    handle: WorkerHandle,
    expectedObservation: TurnObservation,
    scope?: { expectedSessionId?: string | null; expectedRoomId?: string }
  ): { spec: WorkerSpec; turn: TurnObservation; roomId: string } | null {
    if (this.shuttingDown || this.handles.get(workerId) !== handle) return null;
    if (this.stopping.has(workerId) || this.probeUnknown.has(workerId)) return null;
    const worker = this.store.worker(workerId);
    if (!worker || worker.desired !== "running" || worker.hold_reason || worker.restart_next) return null;
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    if (spec.keeper) return null;
    if (this.reportedState.get(workerId) !== "busy") return null;
    const sessionId = handle.sessionId();
    if (scope?.expectedSessionId !== undefined && sessionId !== scope.expectedSessionId) return null;
    const turn = this.turnObservation.get(workerId);
    if (!turn || turn !== expectedObservation || turn.phase !== "model") return null;
    if (!this.stillSilent(turn)) return null;
    if (this.isBootstrapTurnRunning(workerId, handle.generation, turn.nativeId)) return null;
    if (this.bridge?.workerAttentionRoomSafe) {
      const safe = this.bridge.workerAttentionRoomSafe({
        cwd: spec.cwd,
        harness: spec.harness,
        session_id: sessionId,
        pid: handle.pid,
        process_started_at: handle.processStartedAt
      });
      if (!safe) return null;
      if (scope?.expectedRoomId !== undefined && safe.room_id !== scope.expectedRoomId) return null;
      if (!this.stillSilent(turn)) return null;
      return { spec, turn, roomId: safe.room_id };
    }
    if (scope?.expectedRoomId !== undefined) return null;
    return { spec, turn, roomId: "" };
  }

  private checkStallAutoInterruptFence(input: {
    workerId: string;
    handle: WorkerHandle;
    expectedVersion: number;
    expectedObservation: TurnObservation;
    expectedNativeId: string;
    expectedSessionId: string;
    expectedRoomId: string;
    ownsInterrupting?: boolean;
  }): { spec: WorkerSpec; turn: TurnObservation; nativeId: string; roomId: string } | null {
    const { workerId, handle } = input;
    if (this.shuttingDown || this.handles.get(workerId) !== handle) return null;
    if (!this.bridge?.workerAttentionRoomSafe) return null;
    if (this.stopping.has(workerId) || (!input.ownsInterrupting && this.interrupting.has(workerId)) ||
        this.controlInFlight.has(workerId) || this.modelSwitching.has(workerId) ||
        this.promptWriting.has(workerId) || this.blockedControlHandles.has(handle) ||
        this.probeUnknown.has(workerId) || handle.pendingControlWrite?.()) {
      return null;
    }
    if (this.store.hasActiveControlRequest(workerId)) return null;
    const worker = this.store.worker(workerId);
    if (!worker || worker.desired !== "running" || worker.desired_version !== input.expectedVersion ||
        worker.hold_reason || worker.restart_next) return null;
    const modelChange = parseWorkerModelChange(worker.model_change_json);
    if (modelChange && (modelChange.status === "queued" || modelChange.status === "applying")) return null;
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    if (spec.keeper || spec.auto_interrupt_stalled !== true) return null;
    if (!this.adapters[spec.harness]?.capabilities().interrupt) return null;
    if (this.reportedState.get(workerId) !== "busy") return null;
    const sessionId = handle.sessionId();
    if (!sessionId || sessionId !== input.expectedSessionId) return null;
    const turn = this.turnObservation.get(workerId);
    if (!turn || turn !== input.expectedObservation || turn.phase !== "model") return null;
    const nativeId = turn.nativeId ?? this.activeTurn.get(workerId) ?? null;
    if (!nativeId || nativeId !== input.expectedNativeId) return null;
    if (!this.stillSilent(turn)) return null;
    if (this.isBootstrapTurnRunning(workerId, handle.generation, nativeId)) return null;
    const safe = this.bridge.workerAttentionRoomSafe({
      cwd: spec.cwd,
      harness: spec.harness,
      session_id: sessionId,
      pid: handle.pid,
      process_started_at: handle.processStartedAt
    });
    if (!safe || safe.room_id !== input.expectedRoomId) return null;
    // Last, with nothing between it and the cancel: the computer can sleep during any check above.
    if (!this.stillSilent(turn)) return null;
    return { spec, turn, nativeId, roomId: safe.room_id };
  }

  /** Report overdue work and model silence (with opt-in bounded interrupt only). Delivery keys dedupe per exact turn or contiguous queue episode. */
  async noticeWorkerAttention(): Promise<void> {
    const bridge = this.bridge;
    if (this.shuttingDown || !bridge?.noticeAttention) return;
    let foundAttention = false;
    // Read afresh each time: the loop awaits, and the computer can sleep meanwhile.
    const now = () => this.awakeNow();
    for (const [workerId, handle] of this.handles) {
      const worker = this.store.worker(workerId);
      if (!worker || worker.desired !== "running" || worker.hold_reason || worker.restart_next ||
          this.stopping.has(workerId) || this.probeUnknown.has(workerId)) continue;
      const reported = this.reportedState.get(workerId);
      const busy = reported === "busy" || reported === "awaiting_approval";
      const generation = handle.generation;
      const spec = JSON.parse(worker.spec_json) as WorkerSpec;
      const { cwd, harness } = spec;
      const deliver = (notice: Omit<WorkerAttentionNotice, "worker_id" | "generation" | "cwd" | "harness" | "session_id" | "pid" | "process_started_at">): boolean => {
        // What the server itself already did is still told; a worker's silence is not judged while it recovers.
        if (!notice.auto_interrupt_outcome && this.settlingAfterSleep()) return false;
        const accepted = bridge.noticeAttention!({ worker_id: workerId, generation, cwd,
          harness, session_id: handle.sessionId(), pid: handle.pid, process_started_at: handle.processStartedAt, ...notice }) !== false;
        if (accepted) foundAttention = true;
        return accepted;
      };
      const turn = this.turnObservation.get(workerId);
      if (busy && turn) {
        const oldest = turn.oldestTool;
        if (oldest && longToolOverdue(oldest.startedAt, turn.lastProgressAt, this.toolNoticeMs, now(), this.awake)) {
          deliver({
            kind: "long_tool",
            key: hashToken(JSON.stringify([turn.startedAt, turn.nativeId])),
            started_at: oldest.startedAt,
            age_ms: ageMs(oldest.startedAt, now(), this.awake),
            title: oldest.label
          });
        }
      }
      const existingStall = this.stallEpisodes.get(workerId);
      const sameTurnEpisode = Boolean(
        turn && existingStall && existingStall.generation === generation && existingStall.observation === turn
      );
      if (existingStall && !sameTurnEpisode) {
        this.stallEpisodes.delete(workerId);
      }
      const currentlyModelSilent = Boolean(
        reported === "busy" && turn && !spec.keeper &&
        !this.isBootstrapTurnRunning(workerId, generation, turn.nativeId) &&
        modelSilenceOverdue(turn.startedAt, turn.lastProgressAt, turn.phase, DEFAULT_MODEL_SILENCE_NOTICE_MS, now(), this.awake)
      );
      let emittedStallNotice = false;
      if (currentlyModelSilent && turn) {
        const episode = sameTurnEpisode ? existingStall! : {
          generation,
          observation: turn,
          startedAt: turn.startedAt,
          key: hashToken(JSON.stringify([generation, turn.startedAt])),
          attemptedCancel: false,
          noticeSent: false
        };
        if (!sameTurnEpisode) this.stallEpisodes.set(workerId, episode);

        const emitNoticeOnly = (
          outcomeOverride?: "interrupted" | "unconfirmed" | "unsupported",
          options?: { expectedSessionId?: string | null; expectedRoomId?: string; skipAudit?: boolean }
        ): boolean => {
          if (episode.noticeSent) return false;
          const expectedSessionId = options?.expectedSessionId !== undefined
            ? options.expectedSessionId
            : episode.cancelSessionId;
          const expectedRoomId = options?.expectedRoomId !== undefined
            ? options.expectedRoomId
            : episode.cancelRoomId;
          const eligible = this.checkStallNoticeEligible(workerId, handle, turn, {
            ...(expectedSessionId !== undefined ? { expectedSessionId } : {}),
            ...(expectedRoomId !== undefined ? { expectedRoomId } : {})
          });
          if (!eligible) return false;
          const queueNow = this.waitingInputsForNotice(workerId, generation, handle, bridge);
          const silentMs = ageMs(eligible.turn.lastProgressAt, this.awakeNow(), this.awake);
          const outcome = outcomeOverride ?? episode.cancelOutcome;
          const accepted = deliver({
            kind: "model_silence",
            key: episode.key,
            started_at: eligible.turn.lastProgressAt,
            age_ms: silentMs,
            ...(queueNow.count ? { count: queueNow.count } : {}),
            ...(outcome ? { auto_interrupt_outcome: outcome } : {})
          });
          if (accepted) {
            episode.noticeSent = true;
            emittedStallNotice = true;
            if (!options?.skipAudit) {
              this.store.audit(this.at(), "server", "worker_stall_notice", workerId, {
                generation,
                stall_key: episode.key,
                silent_ms: silentMs,
                queued_inputs: queueNow.count,
                auto_interrupt: false,
                ...(outcome ? { outcome } : {})
              });
            }
          }
          return accepted;
        };

        if (!episode.noticeSent) {
          const interruptSupported = Boolean(this.adapters[harness]?.capabilities().interrupt);
          const sessionId = handle.sessionId();
          const nativeId = turn.nativeId ?? this.activeTurn.get(workerId) ?? null;
          const safeRoom = bridge.workerAttentionRoomSafe
            ? bridge.workerAttentionRoomSafe({ cwd, harness, session_id: sessionId, pid: handle.pid, process_started_at: handle.processStartedAt })
            : null;
          const canAttemptCancel = Boolean(
            spec.auto_interrupt_stalled === true &&
            !episode.attemptedCancel &&
            interruptSupported &&
            sessionId &&
            nativeId &&
            safeRoom &&
            !this.blockedControlHandles.has(handle)
          );
          if (canAttemptCancel) {
            const expectedVersion = worker.desired_version;
            const fenceInput = {
              workerId,
              handle,
              expectedVersion,
              expectedObservation: turn,
              expectedNativeId: nativeId!,
              expectedSessionId: sessionId!,
              expectedRoomId: safeRoom!.room_id
            };
            const beforeProbe = this.checkStallAutoInterruptFence(fenceInput);
            if (!beforeProbe) {
              emitNoticeOnly();
            } else {
              const liveness = await bounded(handle.probe(), PROBE_TIMEOUT_MS).catch(() => "unknown" as const) ?? "unknown";
              const afterProbe = liveness === "alive"
                ? this.checkStallAutoInterruptFence(fenceInput)
                : null;
              if (!afterProbe) {
                if (liveness !== "gone") emitNoticeOnly();
              } else {
                this.interrupting.add(workerId);
                let dispatchLastProgressAt = afterProbe.turn.lastProgressAt;
                let dispatchSilentMs = ageMs(dispatchLastProgressAt, this.awakeNow(), this.awake);
                let result: { outcome: InterruptOutcome; error: string | null; fenced?: boolean };
                try {
                  result = await this.performInterrupt(
                    workerId,
                    handle,
                    afterProbe.nativeId,
                    () => {
                      const verified = this.checkStallAutoInterruptFence({ ...fenceInput, ownsInterrupting: true });
                      if (!verified) return false;
                      // This reading can itself be the first to notice a sleep.
                      const dispatchAt = this.awakeNow();
                      if (this.awake?.settling(dispatchAt)) return false;
                      dispatchLastProgressAt = verified.turn.lastProgressAt;
                      dispatchSilentMs = ageMs(dispatchLastProgressAt, dispatchAt, this.awake);
                      return true;
                    }
                  );
                } finally {
                  this.interrupting.delete(workerId);
                }
                if (result.fenced) {
                  emitNoticeOnly();
                } else {
                  episode.attemptedCancel = true;
                  if (result.outcome !== "not_busy") {
                    episode.cancelOutcome = result.outcome;
                    episode.cancelSessionId = sessionId!;
                    episode.cancelRoomId = safeRoom!.room_id;
                  }
                  const queueNow = this.waitingInputsForNotice(workerId, generation, handle, bridge);
                  this.store.audit(this.at(), "server", "worker_stall_interrupt", workerId, {
                    generation,
                    stall_key: episode.key,
                    silent_ms: dispatchSilentMs,
                    queued_inputs: queueNow.count,
                    outcome: result.outcome
                  });
                  if (result.outcome === "interrupted") {
                    for (const approval of this.store.pendingApprovals()) {
                      if (approval.worker_id === workerId && approval.generation === generation) {
                        this.store.settleApproval(approval.approval_id, "denied", "server", this.at());
                      }
                    }
                    if (!this.shuttingDown && this.handles.get(workerId) === handle) this.drain(workerId);
                    const sameOriginalSafeScope = !this.shuttingDown &&
                      this.handles.get(workerId) === handle &&
                      handle.sessionId() === sessionId &&
                      bridge.workerAttentionRoomSafe?.({
                        cwd,
                        harness,
                        session_id: sessionId,
                        pid: handle.pid,
                        process_started_at: handle.processStartedAt
                      })?.room_id === safeRoom!.room_id;
                    if (!episode.noticeSent && sameOriginalSafeScope) {
                      const accepted = deliver({
                        kind: "model_silence",
                        key: episode.key,
                        started_at: dispatchLastProgressAt,
                        age_ms: dispatchSilentMs,
                        ...(queueNow.count ? { count: queueNow.count } : {}),
                        auto_interrupt_outcome: "interrupted"
                      });
                      if (accepted) {
                        episode.noticeSent = true;
                        emittedStallNotice = true;
                      }
                    }
                  } else if (result.outcome === "unconfirmed" || result.outcome === "unsupported") {
                    emitNoticeOnly(result.outcome, {
                      expectedSessionId: sessionId,
                      expectedRoomId: safeRoom!.room_id,
                      skipAudit: true
                    });
                  }
                }
              }
            }
          } else {
            emitNoticeOnly(spec.auto_interrupt_stalled === true && !interruptSupported ? "unsupported" : undefined);
          }
        }
      }
      if (!busy && !this.queueEpisodes.has(workerId)) continue;
      if (emittedStallNotice || (currentlyModelSilent && this.stallEpisodes.get(workerId)?.noticeSent)) continue;
      const queue = this.store.waitingWorkerInputs(workerId, generation);
      // Consult receipts only when a raw queue would actually generate a notice.
      if (turn && queue.count && queue.count <= 128 && bridge.outstandingWork &&
          queuedInputOverdue(queue.oldest_at, turn.lastProgressAt, this.queueNoticeMs, now(), this.awake)) {
        const token = this.deliveryTokens.get(workerId);
        if (token?.generation === generation) {
          const rows = this.store.db.prepare<[string, number], { waiting: string }>(`SELECT
            ${WAITING_JOURNAL} waiting
            FROM inputs WHERE worker_id=? AND generation=? AND (${WAITING_INPUT_FILTER})`).get(workerId, generation);
          const work = bridge.outstandingWork({ worker_id: workerId, generation, session_id: handle.sessionId(),
            delivery_token_hash: hashToken(token.token), queued_inputs: queue.count, oldest_queued_at: queue.oldest_at,
            waiting: rows?.waiting ?? null });
          queue.count = work.outstanding_inputs;
          queue.oldest_at = work.oldest_outstanding_at;
        }
      }
      const age = ageMs(queue.oldest_at, now(), this.awake);
      if (!queue.oldest_at) {
        this.queueEpisodes.delete(workerId);
      } else if (busy && turn && queuedInputOverdue(queue.oldest_at, turn.lastProgressAt, this.queueNoticeMs, now(), this.awake)) {
        const previous = this.queueEpisodes.get(workerId);
        const key = previous?.generation === generation ? previous.key : hashToken(queue.oldest_at);
        this.queueEpisodes.set(workerId, { generation, key });
        deliver({ kind: "queued_input", key, started_at: queue.oldest_at, age_ms: age, count: queue.count });
      }
    }
    if (foundAttention) await bridge.flushHoldNotices?.();
  }

  /**
   * Dedicated server-side sweep for overdue open blockers and expired explicit
   * keeper waits. Independent of room_idle_watch: never emits room events,
   * never auto-wakes pre-upgrade blockers, never steers or starts sessions.
   */
  async checkOverdueKeeperBlockers(options?: { now?: Date; check_interval_ms?: number }) {
    const bridge = this.bridge;
    if (this.shuttingDown || !bridge?.checkOverdueKeeperBlockers || this.settlingAfterSleep()) {
      return {
        checked_rooms: 0,
        reserved_checks: 0,
        dispatched_batches: 0,
        delivered_batches: 0,
        failed_batches: 0,
        ambiguous_batches: 0,
        skipped_muted: 0,
        skipped_legacy: 0
      };
    }
    return bridge.checkOverdueKeeperBlockers({
      now: options?.now ?? this.now(),
      ...(options?.check_interval_ms !== undefined ? { check_interval_ms: options.check_interval_ms } : {})
    });
  }

  /**
   * G53: Periodic server-side sweep for open rooms with open goals that have
   * been continuously idle room-wide (default 15 minutes). Evaluates actual
   * worker/turn/input/ownership activity, wakes one verified current liaison
   * atomically on the first stall or new actionable state, rechecks silently
   * every 15 minutes for explained unchanged waits, and escalates once to the
   * designated keeper on missing lead, failed wake, or expired grace without
   * progress. Never starts, resumes, steers, or wakes stopped or held workers.
   */
  async checkIdleRooms(): Promise<{ woke: number; escalated: number; silent: number }> {
    const bridge = this.bridge;
    if (this.shuttingDown || !bridge?.listIdleWatchRooms || !bridge.evaluateIdleRoom || this.settlingAfterSleep()) {
      return { woke: 0, escalated: 0, silent: 0 };
    }
    const candidates = bridge.listIdleWatchRooms();
    if (candidates.length === 0) return { woke: 0, escalated: 0, silent: 0 };

    const collectRoomWorkerState = (targetRoomId: string): {
      hasBusyWorker: boolean;
      hasQueuedInput: boolean;
      idleEndpoints: IdleRoomEndpointRef[];
    } => {
      let hasBusyWorker = false;
      let hasQueuedInput = false;
      const idleEndpoints: IdleRoomEndpointRef[] = [];

      for (const worker of this.store.workers()) {
        const workerId = worker.worker_id;
        let spec: WorkerSpec;
        try {
          spec = JSON.parse(worker.spec_json) as WorkerSpec;
        } catch {
          continue;
        }
        const handle = this.handles.get(workerId);
        const token = this.deliveryTokens.get(workerId);
        const enrolled = token && handle && token.generation === handle.generation && bridge.endpointMembers
          ? bridge.endpointMembers(token.address)
          : [];
        const fallbackRoomId = bridge.workerRoomId ? bridge.workerRoomId(spec.cwd) : null;
        const inTargetRoom = enrolled.some((e) => e.room_id === targetRoomId) || fallbackRoomId === targetRoomId;
        if (!inTargetRoom) continue;

        const reported = this.reportedState.get(workerId);
        const waitingInputs = handle ? this.store.waitingWorkerInputs(workerId, handle.generation).count : 0;
        const isBusy = Boolean(
          this.starting.has(workerId) ||
          this.stopping.has(workerId) ||
          this.interrupting.has(workerId) ||
          this.promptWriting.has(workerId) ||
          this.probeUnknown.has(workerId) ||
          this.activeTurn.has(workerId) ||
          this.modelSwitching.has(workerId) ||
          (handle && (this.blockedControlHandles.has(handle) || handle.pendingControlWrite?.())) ||
          reported === "busy" ||
          reported === "starting" ||
          reported === "awaiting_approval"
        );
        if (isBusy) {
          hasBusyWorker = true;
          continue;
        }
        if (waitingInputs > 0) {
          hasQueuedInput = true;
          continue;
        }

        // Only live, running, non-held, idle workers with a verified current-generation endpoint are eligible.
        if (!handle || !token || token.generation !== handle.generation ||
            worker.desired !== "running" || worker.hold_reason || worker.restart_next ||
            reported !== "idle") {
          continue;
        }
        if (!this.adapters[spec.harness]?.capabilities().prompt) continue;
        for (const entry of enrolled) {
          if (entry.room_id !== targetRoomId) continue;
          idleEndpoints.push({
            agent_id: entry.agent_id,
            endpoint_address: token.address,
            delivery_secret: token.token
          });
        }
      }

      return { hasBusyWorker, hasQueuedInput, idleEndpoints };
    };

    let woke = 0;
    let escalated = 0;
    let silent = 0;
    let needKeeperFlush = false;

    for (const room of candidates) {
      if (this.shuttingDown) break;
      // Refresh worker observations and current clock for each room after any prior awaits.
      const now = this.now();
      const state = collectRoomWorkerState(room.room_id);
      const outcome = bridge.evaluateIdleRoom({
        room_id: room.room_id,
        now,
        check_interval_ms: this.roomIdleCheckIntervalMs,
        grace_ms: this.roomIdleGraceMs,
        has_busy_worker: state.hasBusyWorker,
        has_queued_input: state.hasQueuedInput,
        idle_server_endpoints: state.idleEndpoints
      });
      if (outcome.action === "silent_recheck") {
        silent += 1;
      } else if (outcome.action === "escalated") {
        escalated += 1;
        if (outcome.keeper_notified) needKeeperFlush = true;
      } else if (outcome.action === "woke_lead") {
        woke += 1;
        let definiteFailure = false;
        try {
          if (bridge.flushIdleCheckWake) {
            const flushOutcome = await bridge.flushIdleCheckWake({
              room_id: outcome.room_id,
              agent_id: outcome.lead_agent_id,
              event_seq: outcome.event_seq,
              endpoint: outcome.endpoint
                ? {
                    endpoint_address: outcome.endpoint.endpoint_address,
                    delivery_secret: outcome.endpoint.delivery_secret
                  }
                : null
            });
            if (flushOutcome === "definite_failure") definiteFailure = true;
          } else if (outcome.endpoint && bridge.flushServerEndpointWake) {
            await bridge.flushServerEndpointWake({
              endpoint_address: outcome.endpoint.endpoint_address,
              delivery_secret: outcome.endpoint.delivery_secret
            });
          }
        } catch {
          // Unknown/thrown transport error is not treated as definite failure; rely on grace.
        }
        if (definiteFailure && bridge.recordFailedIdleWake) {
          const esc = bridge.recordFailedIdleWake({
            room_id: outcome.room_id,
            episode_key: outcome.episode_key,
            event_seq: outcome.event_seq,
            lead_agent_id: outcome.lead_agent_id,
            now: this.now()
          });
          if (esc) {
            escalated += 1;
            if (esc.keeper_notified) needKeeperFlush = true;
          }
        }
      }
    }

    if (needKeeperFlush) {
      await bridge.flushHoldNotices?.();
    }
    return { woke, escalated, silent };
  }

  private recordStartup(): void {
    if (!this.startupPending) return;
    try {
      this.bridge?.beginHoldDigestStartup?.(this.bootId);
      this.startupPending = false;
    } catch { /* a busy room database: the next notice pass retries */ }
  }

  /** The summary entry for each held worker, with what its room line and the summary say about it. */
  private digestEntries(): HeldWorkerDigestEntry[] {
    return this.heldNotices().map(({ notice, worker }) => ({ ...notice, folder_missing: this.folderMissing(worker),
      hold_boot_count: worker.hold_boot_count, desired: worker.desired }));
  }

  /** Every held worker that needs someone, as the notice the room gets for it. */
  private heldNotices(): Array<{ notice: HeldWorkerNotice; worker: WorkerRow }> {
    const notices: Array<{ notice: HeldWorkerNotice; worker: WorkerRow }> = [];
    for (const worker of this.store.heldWorkers()) {
      let spec: WorkerSpec;
      try {
        spec = JSON.parse(worker.spec_json) as WorkerSpec;
      } catch {
        continue;
      }
      const latest = this.store.latestGeneration(worker.worker_id);
      const rpc = latest && latest.generation === worker.generation ? parseExitRpc(latest.exit_json) : undefined;
      notices.push({ worker, notice: { worker_id: worker.worker_id, generation: worker.generation,
        hold_reason: worker.hold_reason, cwd: spec.cwd, harness: spec.harness, ...(rpc ? { rpc } : {}) } });
    }
    return notices;
  }

  /**
   * Boot has settled once the first tick checked every folder and each worker
   * that should run is running or held, or once the digest has waited long
   * enough. Slice-one pacing starts one worker at a time, a few seconds apart,
   * so a worker that is merely waiting its turn is not yet a hold to report.
   */
  private bootSettled(): boolean {
    if (this.ticksSinceStartup < 1) return false;
    if (this.now().getTime() >= this.bootDigestDeadline) return true;
    if (this.starting.size || this.pendingStarts.size || this.startRetries.size) return false;
    return this.store.workers().every((worker) => worker.desired !== "running" || worker.hold_reason !== null ||
      this.handles.has(worker.worker_id));
  }

  /**
   * Ensures a spawned child's process identity is either persisted on its generation row
   * or retained in memory for retry on subsequent ticks. Returns true when the row still
   * lacks a persisted PID so callers keep the fence as prior_generation_alive (never unknown).
   */
  private preserveUnrecordedChild(workerId: string, generation: number, child: SpawnedProcess): boolean {
    const existing = this.store.generation(workerId, generation);
    if (!existing || existing.ended_at !== null || existing.pid !== null) {
      this.unrecordedChildren.delete(workerId);
      return false;
    }
    try {
      this.store.updateGeneration(workerId, generation, {
        pid: child.pid,
        process_started_at: child.processStartedAt,
        pgid: child.pgid
      });
      this.unrecordedChildren.delete(workerId);
      return false;
    } catch {
      this.unrecordedChildren.set(workerId, { generation, child });
      return true;
    }
  }

  /** Close unowned generations only after proving their exact process has exited. */
  private refreshPriorGenerations(reason: "gone_at_startup" | "prior_generation_gone"): void {
    const holds = new Map<string, PriorGenerationHold>();
    const seenOpen = new Set<string>();
    const pidlessOpenWorkers = new Set<string>();
    for (const row of this.store.liveGenerations()) {
      seenOpen.add(`${row.worker_id}:${row.generation}`);
      if (this.starting.has(row.worker_id) || this.pendingStarts.has(row.worker_id) ||
          this.handles.get(row.worker_id)?.generation === row.generation ||
          this.startRetries.get(row.worker_id)?.generation === row.generation) continue;
      const unrecorded = this.unrecordedChildren.get(row.worker_id);
      const trackedChild = unrecorded && unrecorded.generation === row.generation ? unrecorded.child : null;
      if (row.pid !== null && trackedChild !== null) {
        this.unrecordedChildren.delete(row.worker_id);
      }
      // A generation left in `retrying` with pid === null already proved its prior
      // child was gone before sleeping; close it cleanly instead of holding unknown.
      // This runs again on every tick, so one unreadable process table never holds a worker for good.
      const rebooted = isFromEarlierBoot(row.host_boot_id, this.hostBootId);
      const liveness = rebooted ? "gone" : trackedChild !== null
        ? this.processLiveness(trackedChild.pid, trackedChild.processStartedAt)
        : row.state === "retrying" && row.pid === null
          ? "gone"
          : row.pid === null || !row.process_started_at?.trim()
            ? "unknown" : this.processLiveness(row.pid, row.process_started_at);
      if (liveness !== "gone") {
        let stillUnrecorded = false;
        if (trackedChild !== null && row.pid === null) {
          stillUnrecorded = this.preserveUnrecordedChild(row.worker_id, row.generation, trackedChild);
        }
        if (row.pid === null && (trackedChild === null || stillUnrecorded)) {
          pidlessOpenWorkers.add(row.worker_id);
        }
        const hold: PriorGenerationHold = (stillUnrecorded || liveness === "alive")
          ? "prior_generation_alive"
          : "prior_generation_unknown";
        if (holds.get(row.worker_id) !== "prior_generation_alive") {
          holds.set(row.worker_id, hold);
        }
        continue;
      }
      this.store.endGeneration(row.worker_id, row.generation, this.at(), { reason: rebooted ? "host_rebooted" : reason });
      if (trackedChild !== null) this.unrecordedChildren.delete(row.worker_id);
      if (row.delivery_token_hash) {
        for (const sock of this.allSocketPaths()) {
          this.forgetRoomGeneration(`${sock}#${row.worker_id}@${row.generation}`, row.delivery_token_hash, row.worker_id);
        }
      }
    }
    for (const [workerId, entry] of this.unrecordedChildren) {
      if (!seenOpen.has(`${workerId}:${entry.generation}`)) {
        this.unrecordedChildren.delete(workerId);
      }
    }
    this.priorWorkers = holds;
    this.store.transaction(() => {
      for (const worker of this.store.workers()) {
        const previous = worker.hold_reason;
        const priorHold = previous === "prior_generation_alive" || previous === "prior_generation_unknown";
        const hold = holds.get(worker.worker_id);
        if (hold && (!previous || priorHold) && previous !== hold) {
          if (previous === "prior_generation_alive" && hold === "prior_generation_unknown" && pidlessOpenWorkers.has(worker.worker_id)) {
            this.priorWorkers.set(worker.worker_id, "prior_generation_alive");
            continue;
          }
          this.store.hold(worker.worker_id, hold, this.at());
        } else if (!hold && priorHold) {
          this.store.releaseHold(worker.worker_id, previous, this.at());
        }
      }
    });
  }

  /** A missing folder holds the worker. A returned folder clears only that hold. */
  private refreshFolderHolds(): void {
    for (const worker of this.store.workers()) {
      if (worker.desired !== "running") continue;
      if (this.folderMissing(worker)) {
        if (!worker.hold_reason) this.store.hold(worker.worker_id, "folder_missing", this.at());
      } else if (worker.hold_reason === "folder_missing") {
        this.store.releaseHold(worker.worker_id, "folder_missing", this.at());
      }
    }
  }

  /** Starts a bounded number of due workers. The rest are spread a few seconds apart. */
  private waitingToStart(worker: WorkerRow): boolean {
    const id = worker.worker_id;
    return worker.desired === "running" && !worker.hold_reason && !this.priorWorkers.has(id) &&
      !this.handles.has(id) && !this.pendingStarts.has(id) && !this.starting.has(id) &&
      !this.stopping.has(id) && !this.unrecordedChildren.has(id);
  }

  private scheduleStarts(): Set<string> {
    const now = this.now().getTime();
    // A worker sits in both sets while its start is awaited. Count it once.
    const inflight = new Set([...this.pendingStarts.keys(), ...this.starting]).size;
    // Serialize starts (at most BOOT_START_CAP = 1 inflight, including auth probes)
    // so reboots and recovery bursts never stampede harnesses at once.
    const limit = BOOT_START_CAP;
    const waiting = this.store.workers().filter(worker => this.waitingToStart(worker));
    if (waiting.length > 1) {
      const unread = this.bridge?.sessionsWithUnread?.() ?? new Set<string>();
      const ranks = new Map(waiting.map(worker => [worker.worker_id, startRank({
        keeper: Boolean((JSON.parse(worker.spec_json) as WorkerSpec).keeper),
        session_id: worker.fresh_next ? null : this.store.latestGeneration(worker.worker_id)?.session_id ?? null
      }, unread)]));
      waiting.sort((a, b) => compareStartOrder({ worker_id: a.worker_id, rank: ranks.get(a.worker_id)! },
        { worker_id: b.worker_id, rank: ranks.get(b.worker_id)! }));
    }
    const due = waiting.filter(worker => !worker.next_start_at || Date.parse(worker.next_start_at) <= now);
    if (due.length === 0) return new Set();
    const room = Math.max(0, limit - inflight);
    const startingNow = new Set(due.slice(0, room).map(worker => worker.worker_id));
    // Push deadlines past the next gap even if every slot is occupied.
    // Reconciliation reads these deadlines again before it starts a worker.
    waiting.filter(worker => !startingNow.has(worker.worker_id)).forEach((worker, index) => {
      const earliest = now + BOOT_STAGGER_MS * (index + 1);
      const current = worker.next_start_at ? Date.parse(worker.next_start_at) : 0;
      if (current < earliest) this.store.setNextStart(worker.worker_id, new Date(earliest).toISOString());
    });
    return startingNow;
  }

  private nextStartDelay(failed: ReadonlySet<string>): number | null {
    const now = this.now().getTime();
    let soonest: number | null = null;
    for (const worker of this.store.workers()) {
      if (!worker.next_start_at || !this.waitingToStart(worker)) continue;
      let delay = Date.parse(worker.next_start_at) - now;
      if (delay <= 0) {
        // An unchanged deadline after a rejected reconciliation must not spin.
        if (failed.has(worker.worker_id)) continue;
        // A slow handshake can outlive the tick. Keep polling at the stagger
        // while occupied, otherwise service a missed deadline immediately.
        delay = this.pendingStarts.size || this.starting.size ? BOOT_STAGGER_MS : 0;
      }
      soonest = soonest === null ? delay : Math.min(soonest, delay);
    }
    return soonest;
  }

  /** A missing folder must not signal a process group another live checkout still needs. */
  private sharedFolderStopBlocked(workerId: string, handle: WorkerHandle): boolean {
    const live = this.store.liveGenerations();
    const current = live.find(row => row.worker_id === workerId && row.generation === handle.generation);
    if (!current) return false;
    return sharedHostBlocks(live, current, (other) => {
      if (other.worker_id === workerId) return true;
      const sibling = this.store.worker(other.worker_id);
      return !sibling || sibling.desired !== "running" || this.folderMissing(sibling);
    });
  }

  private folderMissing(worker: WorkerRow): boolean {
    try {
      const spec = JSON.parse(worker.spec_json) as WorkerSpec;
      return !spec.cwd || !fs.existsSync(spec.cwd);
    } catch {
      return true;
    }
  }

  hasPriorGenerations(): boolean {
    return this.priorWorkers.size > 0;
  }

  private allSocketPaths(): string[] {
    return this.socketPath ? [this.socketPath, ...this.priorSocketPaths] : [...this.priorSocketPaths];
  }

  private reapGuards(): void {
    const sockets = this.allSocketPaths();
    if (!this.bridge?.releasedGuards || !sockets.length || !this.guardInspector) return;
    const seen = new Set<string>();
    for (const sock of sockets) {
      for (const guard of this.bridge.releasedGuards(sock)) {
        const key = `${guard.pid}\u0000${guard.process_started_at}\u0000${guard.room_id}\u0000${guard.agent_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const current = this.guardInspector.inspect(guard.pid);
        if (current === null || (current?.startTime && current.startTime.trim() !== guard.process_started_at)) {
          this.bridge.forgetGuard?.(guard);
        } else if (current?.ppid === 1 && terminateKnownProcess(guard, {
          inspector: this.guardSignalInspector ?? this.guardInspector,
          signaler: this.guardSignaler
        })) {
          this.store.audit(this.at(), "server", "orphan_guard_term_sent", null, guard);
        }
      }
    }
  }

  private computeRetryDelay(attempt: number): number {
    if (this.startRetryBaseMs <= 0) return 0;
    const base = Math.min(this.startRetryBaseMs * 2 ** (attempt - 1), this.startRetryMaxMs);
    const raw = this.retryJitter();
    const jitter = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999, raw)) : 0.5;
    return Math.max(0, Math.round(base * (0.75 + 0.5 * jitter)));
  }

  /**
   * Ends any in-generation retry waiting on backoff when control state changes or shuts down.
   * Never closes an in-flight start or a generation that has recorded a live child PID.
   */
  private cancelPendingRetry(workerId: string, reason: string): void {
    const pending = this.startRetries.get(workerId);
    if (!pending) return;
    if (this.starting.has(workerId) || this.pendingStarts.has(workerId)) return;
    this.startRetries.delete(workerId);
    const row = this.store.generation(workerId, pending.generation);
    if (!row || row.ended_at || row.state !== "retrying" || row.pid !== null) return;
    this.store.endGeneration(workerId, pending.generation, this.at(), { reason, during: "retry" });
  }

  /**
   * A stopped keeper leaves nothing behind: once no process of it remains, its
   * own inbox is unregistered and its record removed. A paused keeper is kept.
   */
  private keeperSpec(workerId: string): WorkerSpec["keeper"] | undefined {
    const worker = this.store.worker(workerId);
    return worker ? (JSON.parse(worker.spec_json) as WorkerSpec).keeper : undefined;
  }

  /**
   * The keeper under the name its own registration carries. A rename commits in the rooms database
   * alone; the server's record is brought up to it here, before anything is done in the keeper's name.
   */
  private keeperOf(workerId: string): WorkerSpec["keeper"] | undefined {
    const keeper = this.keeperSpec(workerId);
    if (!keeper || !this.bridge?.serverKeeperAlias) return keeper;
    let registered: string | null;
    try {
      registered = this.bridge.serverKeeperAlias(this.store.generationProcesses(workerId));
    } catch {
      return keeper;
    }
    if (!registered || registered === keeper.alias) return keeper;
    this.store.renameKeeper(workerId, keeper.alias, registered, "server", this.at());
    return { ...keeper, alias: registered };
  }

  /**
   * Checks durable keeper-alias ownership in `rooms.sqlite` before spawning,
   * toggling remote control, or dispatching registration/bootstrap prompts.
   * Resolves own renames via `keeperOf` first. Never overwrites an existing hold.
   */
  private checkKeeperAliasOwnership(
    workerId: string,
    spec: WorkerSpec,
    liveHandle?: WorkerHandle,
    options: { hold?: boolean } = {}
  ): { status: "ok"; alias: string } | { status: "superseded" } | { status: "unavailable" } {
    const rawKeeper = this.keeperSpec(workerId);
    if (!rawKeeper) return { status: "ok", alias: "" };
    if (!this.bridge?.keeperAliasOwner) return { status: "ok", alias: rawKeeper.alias };
    const processes = [...this.store.generationProcesses(workerId)];
    if (liveHandle) {
      const sid = liveHandle.sessionId();
      if (sid && liveHandle.processStartedAt) {
        processes.push({ session_id: sid, pid: liveHandle.pid, process_started_at: liveHandle.processStartedAt });
      }
    }
    // Resolve own rename strictly first: if the rename lookup fails, treat
    // ownership as unavailable rather than checking against a stale alias.
    let alias = rawKeeper.alias;
    if (this.bridge.serverKeeperAlias) {
      let registered: string | null;
      try {
        registered = this.bridge.serverKeeperAlias(processes);
      } catch {
        return { status: "unavailable" };
      }
      if (registered && registered !== alias) {
        this.store.renameKeeper(workerId, alias, registered, "server", this.at());
        alias = registered;
      }
    }
    const expectedTransport: "claude_inbox" | "server_codex" =
      spec.harness === "codex" ? "server_codex" : "claude_inbox";
    let owner: "mine" | "absent" | "other" | "unavailable";
    try {
      owner = this.bridge.keeperAliasOwner({
        alias,
        expected_transport: expectedTransport,
        processes
      });
    } catch {
      return { status: "unavailable" };
    }
    if (owner === "unavailable") return { status: "unavailable" };
    if (owner === "other") {
      if (options.hold !== false) {
        const current = this.store.worker(workerId);
        if (current && !current.hold_reason) {
          const at = this.at();
          this.store.hold(workerId, "keeper_superseded", at);
          this.store.audit(at, "server", "keeper_superseded", workerId, {
            alias,
            ...(liveHandle ? { generation: liveHandle.generation } : {})
          });
        }
      }
      return { status: "superseded" };
    }
    return { status: "ok", alias };
  }

  private retireStoppedKeeper(workerId: string): void {
    const worker = this.store.worker(workerId);
    if (!worker || worker.desired !== "stopped" || this.handles.has(workerId) || this.starting.has(workerId) ||
        this.pendingStarts.has(workerId) || this.stopping.has(workerId) ||
        this.unrecordedChildren.has(workerId)) return;
    const keeper = this.keeperOf(workerId);
    if (!keeper) return;
    let retired = false;
    try {
      // One server write holds from the check to the removal, with the room write inside it, so a
      // start or restart accepted meanwhile is either seen here or finds the record already gone.
      retired = this.store.transaction(() => {
        const current = this.store.worker(workerId);
        const liveForWorker = this.store.liveGenerations().filter(row => row.worker_id === workerId);
        if (!current || current.desired !== "stopped" || current.desired_version !== worker.desired_version ||
            !isRemovableUnverifiedStartingGenerations(current, liveForWorker, true)) return false;
        const processes = this.store.generationProcesses(workerId);
        if (processes.length) this.bridge?.unregisterKeeper?.({ alias: keeper.alias, processes });
        this.store.removeWorker(workerId);
        this.store.audit(this.at(), "server", "keeper_retired", null, {
          worker_id: workerId,
          alias: keeper.alias,
          ...(liveForWorker.length ? { unverified_starting_generations: liveForWorker.map(row => row.generation) } : {})
        });
        return true;
      });
    } catch (error) {
      // The record stays so the next tick tries again; the inbox is never left registered without it.
      this.store.audit(this.at(), "server", "keeper_unregister_error", workerId, { error: String(error) });
      return;
    }
    if (!retired) return;
    this.turnLogs.delete(workerId);
    if (this.stateDir) removeWorkerTurnLog(this.stateDir, workerId);
  }

  private async reconcileWorker(worker: WorkerRow, selected: boolean): Promise<void> {
    const handle = this.handles.get(worker.worker_id);
    if (worker.desired === "running" && this.folderMissing(worker)) {
      this.cancelPendingRetry(worker.worker_id, "folder_missing");
      const current = this.store.worker(worker.worker_id);
      if (current && !current.hold_reason) this.store.hold(worker.worker_id, "folder_missing", this.at());
      if (handle && !this.stopping.has(worker.worker_id) && !this.sharedFolderStopBlocked(worker.worker_id, handle)) {
        await this.stopHandle(worker.worker_id, handle);
      }
      return;
    }
    if (worker.desired !== "running") {
      this.cancelPendingRetry(worker.worker_id, "stopped");
      const pendingStart = this.pendingStarts.get(worker.worker_id);
      if (pendingStart) {
        if (!pendingStart.controller.signal.aborted) pendingStart.controller.abort();
        await pendingStart.done.catch(() => {});
      }
      if (handle && !this.stopping.has(worker.worker_id)) {
        this.noteOperatorDeparture(worker, handle);
        await this.stopHandle(worker.worker_id, handle);
      }
      this.retireStoppedKeeper(worker.worker_id);
      return;
    }
    if (handle) {
      // A requested restart stops this generation. The start goes through a tick of
      // its own, so it keeps its place in the start stagger; that tick is asked for
      // as soon as the old process is gone, even when the stop outlasted this one.
      if (worker.restart_next) {
        if (!this.stopping.has(worker.worker_id)) {
          await this.stopHandle(worker.worker_id, handle);
          if (!this.handles.has(worker.worker_id) && !this.shuttingDown) this.requestTick?.();
        }
        return;
      }
      if (worker.hold_reason === "provider_exhausted") {
        if (!this.stopping.has(worker.worker_id)) {
          await this.stopHandle(worker.worker_id, handle);
        }
        return;
      }
      if (this.processSnapshotOk && !this.processSnapshotOk()) {
        // The tick's process-table snapshot failed/timed out: keep each live worker's
        // last known state instead of flipping every worker to unknown and pausing deliveries.
        this.bootstrapWorker(handle, worker.worker_id);
        this.drain(worker.worker_id);
        return;
      }
      if (this.probingHandles.has(handle)) return;
      this.probingHandles.add(handle);
      const rawProbe = Promise.resolve()
        .then(() => handle.probe())
        .catch(() => "unknown" as const)
        .finally(() => { this.probingHandles.delete(handle); });
      const liveness = await bounded(rawProbe, this.probeTimeoutMs) ?? "unknown";
      if (liveness === "gone") {
        this.ended(worker.worker_id, handle, { reason: "probe_gone" });
        return;
      }
      if (this.store.worker(worker.worker_id)?.hold_reason === "provider_exhausted") return;
      const reported = this.reportedState.get(worker.worker_id) ?? "idle";
      this.store.updateGeneration(worker.worker_id, handle.generation, { state: liveness === "unknown" ? "unknown" : reported });
      if (liveness === "unknown") this.probeUnknown.add(worker.worker_id);
      else this.probeUnknown.delete(worker.worker_id);
      if (liveness === "alive") {
        void this.syncKeeperRemoteControl(worker, handle).catch(() => undefined);
        void this.syncKeeperRemoteTitle(worker.worker_id, handle).catch(() => undefined);
      }
      if (liveness === "alive") {
        if (reported === "idle" && handle.refreshModelCatalog && worker.model_catalog_json &&
            !this.activeTurn.has(worker.worker_id) && !this.modelSwitching.has(worker.worker_id)) {
          const current = parseWorkerModelCatalog(worker.model_catalog_json);
          const nowMs = this.now().getTime();
          const baseFetchedMs = Date.parse(current?.fetched_at ?? "");
          const refreshSpread = catalogJitterMs(worker.worker_id, CATALOG_REFRESH_JITTER_MS);
          const due = this.catalogRetry.get(handle) ??
            (Number.isFinite(baseFetchedMs) ? baseFetchedMs + CATALOG_REFRESH_INTERVAL_MS + refreshSpread : 0);
          // Explicit requests clear refresh_error. Sign-in waits recover via the adapter probe.
          const explicitRefresh = Boolean(current && current.refresh_status === "pending" && !current.refresh_error);
          const scheduledDue = Boolean(current && current.refresh_status !== "pending" && nowMs >= due);
          const canStartRefresh = Boolean(
            current &&
            !this.catalogLoading.has(handle) &&
            this.catalogLoading.size < MAX_CONCURRENT_CATALOG_REFRESHES &&
            (explicitRefresh || (scheduledDue && this.scheduledCatalogLoading < MAX_CONCURRENT_SCHEDULED_CATALOG_REFRESHES))
          );
          if (current && canStartRefresh) {
            this.catalogLoading.add(handle);
            if (!explicitRefresh) this.scheduledCatalogLoading++;
            const attemptEpoch = (this.catalogEpoch.get(handle) ?? 0) + 1;
            this.catalogEpoch.set(handle, attemptEpoch);
            const ownsAttempt = () =>
              this.handles.get(worker.worker_id) === handle &&
              this.catalogEpoch.get(handle) === attemptEpoch &&
              this.store.worker(worker.worker_id)?.model_catalog_json === worker.model_catalog_json;
            this.catalogRetry.set(handle, nowMs + CATALOG_REFRESH_INTERVAL_MS + refreshSpread);
            void handle.refreshModelCatalog().then(() => {
              if (!ownsAttempt()) return;
              this.catalogFailureStreak.delete(handle);
              this.catalogRetry.set(handle, this.now().getTime() + CATALOG_REFRESH_INTERVAL_MS + refreshSpread);
            }).catch(error => {
              if (error instanceof CatalogFailure && error.stage === "superseded") return;
              if (!ownsAttempt()) return;
              const stage = error instanceof CatalogFailure ? error.diagnostic : "internal";
              if (stage === "account/read:auth") {
                this.catalogRetry.set(handle, this.now().getTime() + CATALOG_REFRESH_INTERVAL_MS + refreshSpread);
              } else {
                const streak = (this.catalogFailureStreak.get(handle) ?? 0) + 1;
                this.catalogFailureStreak.set(handle, streak);
                const backoff = Math.min(CATALOG_RETRY_MAX_MS, CATALOG_RETRY_BASE_MS * Math.pow(2, streak - 1));
                const retrySpread = catalogJitterMs(worker.worker_id, CATALOG_RETRY_JITTER_MS);
                this.catalogRetry.set(handle, this.now().getTime() + backoff + retrySpread);
              }
              this.saveCatalog(worker.worker_id, handle, { ...current, refresh_status: "failed",
                refresh_error: "Reload failed [" + stage + "]. " +
                  (current.models.length ? "Showing last known catalog." : "No cached catalog available.") });
            }).finally(() => {
              this.catalogLoading.delete(handle);
              if (!explicitRefresh) this.scheduledCatalogLoading = Math.max(0, this.scheduledCatalogLoading - 1);
            });
          }
        }
        this.recoverMembership(worker, handle);
        this.retractOperatorDeparture(worker, handle);
        if (this.requestMembershipStop(worker, handle) || this.requestJoinTimeout(worker, handle)) {
          await this.stopHandle(worker.worker_id, handle);
          return;
        }
        await this.applyLiveModelChange(worker.worker_id, handle);
      }
      this.bootstrapWorker(handle, worker.worker_id);
      this.drain(worker.worker_id);
      return;
    }
    // The tick's snapshot can be stale: another worker's reconcile may have held or stopped this one.
    const current = this.store.worker(worker.worker_id);
    if (!current || current.desired !== "running" || current.hold_reason || this.starting.has(worker.worker_id) ||
        this.stopping.has(worker.worker_id) || this.priorWorkers.has(worker.worker_id) ||
        this.unrecordedChildren.has(worker.worker_id)) {
      if (!current || current.desired !== "running" || current.hold_reason) {
        this.cancelPendingRetry(worker.worker_id, current?.hold_reason ?? "stopped");
      }
      return;
    }
    const pendingRetry = this.startRetries.get(worker.worker_id);
    if (pendingRetry && (current.restart_next || current.desired_version !== pendingRetry.desiredVersion)) {
      this.cancelPendingRetry(worker.worker_id, "restarted");
    }
    // Time can advance during an earlier synchronous start. Only this tick's selection owns a slot.
    if (!selected) return;
    if (current.next_start_at && Date.parse(current.next_start_at) > this.now().getTime()) return;
    if (this.shuttingDown) return;
    // The restart is pending until its replacement is actually started, so a start the
    // stagger put off still shows as a restart and not as a worker that just died.
    if (current.restart_next) this.store.clearRestart(worker.worker_id);
    const controller = new AbortController();
    const done = this.start(current, controller.signal).finally(() => this.pendingStarts.delete(worker.worker_id));
    this.pendingStarts.set(worker.worker_id, { controller, done });
    await done;
  }

  private requestMembershipStop(worker: WorkerRow, handle: WorkerHandle): boolean {
    if (!this.socketPath || !this.bridge?.withGcTarget || this.shuttingDown || this.stopping.has(worker.worker_id) ||
        this.handles.get(worker.worker_id) !== handle || worker.desired !== "running" || worker.restart_next) return false;
    const generation = this.store.generation(worker.worker_id, handle.generation);
    if (!generation || generation.pid !== handle.pid ||
        generation.process_started_at?.trim() !== handle.processStartedAt.trim()) return false;
    try {
      const live = this.store.liveGenerations();
      const census = this.sharedCensus(generation, live);
      const versionOf = (row: GenerationRow) => row.worker_id === worker.worker_id
        ? worker.desired_version : census.find(peer => peer.worker_id === row.worker_id && peer.generation === row.generation)?.desired_version;
      return this.bridge.withGcTarget(this.socketPath, generation, live, this.now(), versionOf, (target) =>
        this.store.requestGenerationStop({ ...target, desired_version: worker.desired_version }, "server", this.at(), target, census));
    } catch (error) {
      this.store.audit(this.at(), "server", "membership_cleanup_error", worker.worker_id, { error: String(error) });
      return false;
    }
  }

  /** Sibling identity captured for the server transaction that commits the stop. */
  private sharedCensus(generation: GenerationRow, live: GenerationRow[]): SharedHostCensus[] {
    return sharingGenerations(live, generation).map(peer => ({
      worker_id: peer.worker_id, generation: peer.generation, pid: peer.pid,
      process_started_at: peer.process_started_at,
      desired_version: this.store.worker(peer.worker_id)?.desired_version ?? -1
    }));
  }

  /**
   * Whether this process's own enrolment prompt is still in flight: written
   * or being written, not rejected, uncertain or finished. A harness may take
   * the prompt without naming a turn yet; once it has named one, that turn
   * must be the one running.
   */
  private enrolmentRunning(workerId: string, handle: WorkerHandle): boolean {
    const pending = this.enrolmentInput.get(workerId);
    if (!pending || pending.handle !== handle) return false;
    const input = this.store.input(pending.inputId);
    if (!input || input.generation !== handle.generation ||
        !["dispatching", "written", "queued", "accepted"].includes(input.state)) return false;
    return !input.native_turn_id || this.activeTurn.get(workerId) === input.native_turn_id;
  }

  /** A managed worker that never joins is stopped after the recovery window. This is not a room departure. */
  private requestJoinTimeout(stale: WorkerRow, handle: WorkerHandle): boolean {
    if (!this.bridge || this.shuttingDown || !this.deliveryTokens.has(stale.worker_id) ||
        this.stopping.has(stale.worker_id) || this.handles.get(stale.worker_id) !== handle) return false;
    const worker = this.store.worker(stale.worker_id);
    if (!worker || worker.desired !== "running" || worker.restart_next || worker.hold_reason ||
        worker.desired_version !== stale.desired_version || !this.bridge.withUnenrolled) return false;
    const session = handle.sessionId();
    const token = this.deliveryTokens.get(worker.worker_id);
    if (!token) return false;
    const generation = this.store.generation(worker.worker_id, handle.generation);
    const started = generation ? Date.parse(generation.started_at) : NaN;
    if (!generation || generation.ended_at || generation.pid !== handle.pid ||
        generation.process_started_at?.trim() !== handle.processStartedAt.trim() ||
        !Number.isFinite(started)) return false;
    // A harness may do slow work of its own, such as compacting a resumed
    // conversation, before it runs the join. A running enrolment turn gets longer.
    const window = this.enrolmentRunning(worker.worker_id, handle) ? ENROLMENT_TURN_MS : MEMBERSHIP_RECOVERY_MS;
    if (started + window > this.now().getTime()) return false;
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    try {
      return this.bridge.withUnenrolled({
        harness: spec.harness, session_id: session, pid: handle.pid,
        process_started_at: handle.processStartedAt, endpoint_address: token.address
      }, () => this.store.stopForJoinTimeout({
        worker_id: worker.worker_id, desired_version: worker.desired_version, generation: handle.generation,
        pid: handle.pid, process_started_at: handle.processStartedAt
      }, this.at()));
    } catch (error) {
      this.store.audit(this.at(), "server", "membership_cleanup_error", worker.worker_id, { error: String(error) });
      return false;
    }
  }

  /** A resume of this generation drops the operator marker. A real leave or kick stays. */
  private retractOperatorDeparture(worker: WorkerRow, handle: WorkerHandle): void {
    if (worker.desired !== "running" || worker.restart_next || !this.socketPath || !this.bridge?.retractOperatorDeparture) return;
    const generation = this.store.generation(worker.worker_id, handle.generation);
    if (!generation?.delivery_token_hash) return;
    try {
      this.bridge.retractOperatorDeparture(`${this.socketPath}#${worker.worker_id}@${handle.generation}`,
        generation.delivery_token_hash, worker.desired_version);
    } catch (error) {
      this.store.audit(this.at(), "server", "membership_cleanup_error", worker.worker_id, { error: String(error) });
    }
  }

  /** Operator stop marks the membership departed. A restart leaves it for the next generation. */
  private noteOperatorDeparture(worker: WorkerRow, handle: WorkerHandle): void {
    if (worker.desired !== "stopped" || worker.restart_next || !this.socketPath || !this.bridge?.recordStoppedDeparture) return;
    const generation = this.store.generation(worker.worker_id, handle.generation);
    if (!generation?.delivery_token_hash) return;
    try {
      this.bridge.recordStoppedDeparture(`${this.socketPath}#${worker.worker_id}@${handle.generation}`,
        generation.delivery_token_hash, this.at(), worker.desired_version);
    } catch (error) {
      this.store.audit(this.at(), "server", "membership_cleanup_error", worker.worker_id, { error: String(error) });
    }
  }

  private async start(worker: WorkerRow, signal: AbortSignal): Promise<void> {
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    const adapter = this.adapters[spec.harness];
    if (!adapter) {
      this.store.hold(worker.worker_id, "start_failed", this.at());
      return;
    }
    if (spec.keeper) {
      const ownership = this.checkKeeperAliasOwnership(worker.worker_id, spec);
      if (ownership.status === "superseded") return;
      if (ownership.status === "unavailable") {
        this.store.setNextStart(worker.worker_id, new Date(this.now().getTime() + 5_000).toISOString());
        return;
      }
    }
    if (spec.harness === "codex" && spec.keeper && (!this.bootstrap || !this.bridge?.codexKeeper ||
        !this.ownsKeeperServer() || !spec.keeper.profile_id || spec.keeper.remote_control || worker.fresh_next ||
        spec.resume_session_id !== undefined)) {
      this.store.hold(worker.worker_id, "bootstrap_failed", this.at());
      return;
    }
    const pendingRetry = this.startRetries.get(worker.worker_id);
    // Claim and remove pending retry before launching so an in-flight start is never
    // treated as a sleeping backoff row by pause, folder_missing, or shutdown.
    if (pendingRetry) this.startRetries.delete(worker.worker_id);
    const retryingRow = pendingRetry && worker.desired_version === pendingRetry.desiredVersion
      ? this.store.generation(worker.worker_id, pendingRetry.generation)
      : null;
    const reuseGeneration = Boolean(retryingRow && !retryingRow.ended_at && retryingRow.state === "retrying" && retryingRow.pid === null);
    if (pendingRetry && !reuseGeneration) {
      const stale = this.store.generation(worker.worker_id, pendingRetry.generation);
      if (stale && !stale.ended_at && stale.state === "retrying" && stale.pid === null) {
        this.store.endGeneration(worker.worker_id, pendingRetry.generation, this.at(), { reason: "restarted", during: "retry" });
      }
    }
    let generation: number;
    let resume: string | undefined;
    let supervised: { token: string; address: string } | null;
    let pendingModelChange: ReturnType<typeof parseWorkerModelChange>;
    if (reuseGeneration && pendingRetry) {
      generation = pendingRetry.generation;
      resume = pendingRetry.resume;
      supervised = pendingRetry.supervised;
      pendingModelChange = this.store.transaction(() => {
        this.store.updateGeneration(worker.worker_id, generation, {
          state: "starting", pid: null, process_started_at: null, pgid: null
        });
        const claimedStartupModel = this.claimModel(worker.worker_id, generation, "startup", null);
        // A new generation must publish its own catalog, including on discovery failure.
        this.store.db.prepare("UPDATE workers SET model_catalog_json = NULL WHERE worker_id = ?").run(worker.worker_id);
        return claimedStartupModel ?? parseWorkerModelChange(this.store.worker(worker.worker_id)?.model_change_json);
      });
    } else {
      // The configured session seeds only the first start. After that the latest
      // generation decides, including a fresh start that recorded no session.
      const latest = this.store.latestGeneration(worker.worker_id);
      if (latest && !worker.fresh_next && this.store.refuseDepartedResume(worker, this.at())) return;
      resume = worker.fresh_next ? undefined
        : latest ? latest.session_id ?? undefined : spec.resume_session_id;
      // Continuing a conversation the adapter cannot resume would quietly start a new one.
      if (resume && !adapter.capabilities().resume) {
        this.store.hold(worker.worker_id, "resume_failed", this.at());
        return;
      }
      // The intent is durable before the spawn, and the child the moment it
      // exists, so a crash at any point leaves evidence and never a duplicate.
      // Keep the generation row, startup model claim, and catalog clear in one
      // transaction so a SQLite failure (e.g. disk full) rolls back the intent
      // instead of stranding a pid-less starting generation before spawn.
      generation = this.store.nextGenerationNumber(worker.worker_id);
      // Only a worker that can take a prompt gets a server endpoint.
      // A keeper is not a room worker: it registers its own harness inbox instead.
      supervised = this.bridge && this.socketPath && adapter.capabilities().prompt && !spec.keeper
        ? { token: randomBytes(24).toString("base64url"), address: `${this.socketPath}#${worker.worker_id}@${generation}` }
        : null;
      pendingModelChange = this.store.transaction(() => {
        this.store.recordGeneration({ worker_id: worker.worker_id, generation, pid: null, process_started_at: null,
          pgid: null, session_id: resume ?? null, state: "starting", started_at: this.at(),
          host_boot_id: this.hostBootId,
          delivery_token_hash: supervised ? hashToken(supervised.token) : null });
        const claimedStartupModel = this.claimModel(worker.worker_id, generation, "startup", null);
        // A new generation must publish its own catalog, including on discovery failure.
        this.store.db.prepare("UPDATE workers SET model_catalog_json = NULL WHERE worker_id = ?").run(worker.worker_id);
        return claimedStartupModel ?? parseWorkerModelChange(this.store.worker(worker.worker_id)?.model_change_json);
      });
    }
    this.starting.add(worker.worker_id);
    let spawned: SpawnedProcess | null = null;
    let handle: WorkerHandle;
    const isStartupModelChange = Boolean(
      pendingModelChange &&
      pendingModelChange.status === "applying" &&
      pendingModelChange.applying_phase !== "turn" &&
      pendingModelChange.applying_phase !== "control"
    );
    const modelOverride = isStartupModelChange && pendingModelChange!.target_model
      ? pendingModelChange!.target_model
      : undefined;
    const modelOverrideReset = isStartupModelChange && pendingModelChange!.requested_model === null
      ? true
      : undefined;
    const expectedResolvedModel = isStartupModelChange
      ? (pendingModelChange!.expected_resolved_model ?? pendingModelChange!.target_model ?? null)
      : undefined;
    try {
      try {
        handle = await adapter.start({ ...spec, ...(resume ? { resume_session_id: resume } : { resume_session_id: undefined }),
          ...(modelOverride ? { model_override: modelOverride } : {}),
          ...(modelOverrideReset ? { model_override_reset: true } : {}),
          ...(expectedResolvedModel !== undefined ? { expected_resolved_model: expectedResolvedModel } : {}),
          ...(this.stateDir ? { state_dir: this.stateDir } : {}),
          ...(supervised || this.dataDir ? { server_env: {
            ...(this.dataDir ? { TALKING_STICK_DATA_DIR: this.dataDir } : {}),
            // A keeper runs rooms commands on its own, so it needs a relocated server state root too.
            ...(spec.keeper && process.env.TT_SERVER_STATE_DIR ? { TT_SERVER_STATE_DIR: process.env.TT_SERVER_STATE_DIR } : {}),
            ...(supervised ? { TT_SERVER_ENDPOINT: supervised.address, TT_SERVER_TOKEN: supervised.token } : {}) } } : {}) },
          generation, (child) => {
            spawned = child;
            this.store.updateGeneration(worker.worker_id, generation,
              { pid: child.pid, process_started_at: child.processStartedAt, pgid: child.pgid });
          }, signal);
      } finally {
        this.starting.delete(worker.worker_id);
      }
    } catch (error) {
      const deadChild = spawned as SpawnedProcess | null;
      const childLiveness = deadChild !== null ? this.childProcessLiveness(deadChild.pid, deadChild.processStartedAt) : "gone";
      const keepChildFence = childLiveness !== "gone";
      const pidUnrecorded = keepChildFence && deadChild !== null
        ? this.preserveUnrecordedChild(worker.worker_id, generation, deadChild)
        : false;
      const childHold: PriorGenerationHold = (pidUnrecorded || childLiveness === "alive")
        ? "prior_generation_alive"
        : "prior_generation_unknown";
      if (keepChildFence) {
        this.priorWorkers.set(worker.worker_id, childHold);
      }
      if (this.shuttingDown || signal.aborted) {
        if (keepChildFence) {
          try {
            const current = this.store.worker(worker.worker_id);
            if (current && (!current.hold_reason || current.hold_reason === "prior_generation_unknown")) {
              this.store.hold(worker.worker_id, childHold, this.at());
            }
          } catch {
            // Retried by refreshPriorGenerations while unrecordedChildren/priorWorkers stay armed.
          }
          return;
        }
        this.store.endGeneration(worker.worker_id, generation, this.at(), { reason: "stopped", during: "start" });
        return;
      }
      const isCurrentControl = (row: WorkerRow | null): boolean =>
        Boolean(row && row.desired === "running" && !row.hold_reason &&
          row.desired_version === worker.desired_version && !row.restart_next);
      // Transient startup timeout or auth-probe failure: retry boundedly inside this
      // same generation after confirming any spawned child is definitively gone.
      if (error instanceof TransientStartError) {
        const rpc = sanitizeRpcFailure(error.rpc);
        if (keepChildFence && deadChild !== null) {
          this.store.hold(worker.worker_id, childHold, this.at());
          this.store.audit(this.at(), "server", "start_retry_blocked", worker.worker_id, {
            generation, pid: deadChild.pid, liveness: childLiveness, kind: error.kind, ...(rpc ? { rpc } : {})
          });
          return;
        }
        const liveWorker = this.store.worker(worker.worker_id);
        if (!isCurrentControl(liveWorker)) {
          this.store.endGeneration(worker.worker_id, generation, this.at(), { reason: "stopped", during: "start" });
          return;
        }
        const nextAttempt = (reuseGeneration && pendingRetry ? pendingRetry.attempts : 0) + 1;
        if (nextAttempt <= this.startRetryLimit) {
          const delay = this.computeRetryDelay(nextAttempt);
          this.store.updateGeneration(worker.worker_id, generation, {
            state: "retrying", pid: null, process_started_at: null, pgid: null
          });
          this.startRetries.set(worker.worker_id, {
            generation, attempts: nextAttempt, kind: error.kind, resume,
            desiredVersion: worker.desired_version, supervised
          });
          this.store.setNextStart(worker.worker_id, new Date(this.now().getTime() + delay).toISOString());
          this.store.audit(this.at(), "server", "start_retry", worker.worker_id, {
            generation, attempt: nextAttempt, max_attempts: this.startRetryLimit, kind: error.kind, delay_ms: delay,
            ...(rpc ? { rpc } : {})
          });
          return;
        }
        const holdReason: HoldReason = error.kind === "auth_probe_failed" ? "auth_check_failed" : "start_timeout";
        const detail = { reason: holdReason, error: error.message, attempts: nextAttempt, ...(rpc ? { rpc } : {}) };
        this.store.transaction(() => {
          this.store.endGeneration(worker.worker_id, generation, this.at(), detail);
          if (isCurrentControl(this.store.worker(worker.worker_id))) {
            this.store.hold(worker.worker_id, holdReason, this.at());
          }
          this.failApplyingModelChange(worker.worker_id, error.message);
          this.store.audit(this.at(), "server", holdReason, worker.worker_id, { generation, ...detail });
        });
        return;
      }
      // Definite failure: preserve the live/unverified-child fence if a spawned child
      // was not confirmed gone, and never overwrite worker state for a newer control version.
      // Not on a subscription login: held for the operator, never retried as a crash.
      if (error instanceof AuthModeError) {
        this.store.transaction(() => {
          if (!keepChildFence) {
            this.store.endGeneration(worker.worker_id, generation, this.at(), { reason: error.reason, error: error.message });
          }
          if (isCurrentControl(this.store.worker(worker.worker_id))) {
            this.store.hold(worker.worker_id, error.reason, this.at());
          }
          this.failApplyingModelChange(worker.worker_id, error.message);
          this.store.audit(this.at(), "server", error.reason, worker.worker_id, { generation, error: error.message });
        });
        return;
      }
      if (error instanceof WorkerExecutableError) {
        this.store.transaction(() => {
          if (!keepChildFence) {
            this.store.endGeneration(worker.worker_id, generation, this.at(), {
              reason: "start_failed", error: error.message, executable_env: error.envName
            });
          }
          if (isCurrentControl(this.store.worker(worker.worker_id))) {
            this.store.hold(worker.worker_id, "start_failed", this.at());
          }
          this.failApplyingModelChange(worker.worker_id, error.message);
        });
        return;
      }
      if (error instanceof StartProtocolError) {
        const rpc = sanitizeRpcFailure(error.rpc);
        const detail = { reason: "start_failed", error: error.message, ...(rpc ? { rpc } : {}) };
        this.store.transaction(() => {
          if (!keepChildFence) this.store.endGeneration(worker.worker_id, generation, this.at(), detail);
          this.store.audit(this.at(), "server", "start_protocol_error", worker.worker_id, { generation, ...detail });
          if (isCurrentControl(this.store.worker(worker.worker_id))) {
            if (resume && isResumeRpcMethod(rpc?.method)) {
              this.store.hold(worker.worker_id, "resume_failed", this.at());
            } else {
              this.store.hold(worker.worker_id, "protocol_error", this.at());
            }
          }
          this.failApplyingModelChange(worker.worker_id, error.message);
        });
        return;
      }
      if (keepChildFence && pidUnrecorded) {
        try {
          this.store.transaction(() => {
            const current = this.store.worker(worker.worker_id);
            if (current && (!current.hold_reason || current.hold_reason === "prior_generation_unknown")) {
              this.store.hold(worker.worker_id, childHold, this.at());
            }
            this.failApplyingModelChange(worker.worker_id, error instanceof Error ? error.message : String(error));
          });
        } catch {
          // Database is still unable to write; unrecordedChildren and priorWorkers keep the fence
          // armed in memory while refreshPriorGenerations retries persistence on subsequent ticks.
        }
        return;
      }
      this.store.transaction(() => {
        if (!keepChildFence) this.store.endGeneration(worker.worker_id, generation, this.at(), { reason: "start_failed", error: String(error) });
        if (isCurrentControl(this.store.worker(worker.worker_id))) {
          if (resume) this.store.hold(worker.worker_id, "resume_failed", this.at());
          else this.crashed(worker.worker_id, { reason: "start_failed", error: String(error) });
        }
        this.failApplyingModelChange(worker.worker_id, error instanceof Error ? error.message : String(error));
      });
      return;
    }
    const superseded = this.store.transaction(() => {
      this.store.updateGeneration(worker.worker_id, generation, { pid: handle.pid, process_started_at: handle.processStartedAt,
        pgid: handle.pgid, session_id: handle.sessionId() ?? resume ?? null, state: resume ? "starting" : "idle" });
      const latestWorker = this.store.worker(worker.worker_id);
      const stillCurrent = Boolean(latestWorker && latestWorker.desired === "running" &&
        latestWorker.desired_version === worker.desired_version && !latestWorker.restart_next);
      if (stillCurrent) {
        this.store.setNextStart(worker.worker_id, null);
        if (worker.fresh_next) this.store.clearFresh(worker.worker_id);
      }
      this.store.audit(this.at(), "server", "start", worker.worker_id, { generation, pid: handle.pid, resumed: Boolean(resume) });
      return !stillCurrent;
    });
    this.handles.set(worker.worker_id, handle);
    // A start that finished as the daemon stopped is stopped straight away.
    if (this.shuttingDown || signal.aborted) {
      await this.stopHandle(worker.worker_id, handle);
      return;
    }
    this.reportedState.set(worker.worker_id, "idle");
    this.activeTurn.delete(worker.worker_id);
    this.turnObservation.delete(worker.worker_id);
    this.turnLogs.delete(worker.worker_id);
    this.probeUnknown.delete(worker.worker_id);
    this.pendingRearmFlush.delete(worker.worker_id);
    if (supervised) this.deliveryTokens.set(worker.worker_id, { generation, ...supervised });
    handle.onEvent((event) => this.onEvent(worker.worker_id, generation, event));
    // A control change while it started wins: the start was for an older version.
    const current = this.store.worker(worker.worker_id);
    if (superseded || !current || current.desired !== "running" || current.desired_version !== worker.desired_version || current.restart_next) {
      await this.stopHandle(worker.worker_id, handle);
      return;
    }
    if (resume) {
      this.recoverMembership(current, handle);
      this.store.updateGeneration(worker.worker_id, generation, { state: this.reportedState.get(worker.worker_id) ?? "idle" });
    }
    if (spec.keeper) {
      const ownership = this.checkKeeperAliasOwnership(worker.worker_id, spec, handle);
      if (ownership.status === "superseded") {
        await this.stopHandle(worker.worker_id, handle);
        return;
      }
      if (ownership.status === "unavailable") {
        // Stop this half-initialized generation and back off so the next start
        // runs the full sequence (remote control + bootstrap) once lookup recovers.
        await this.stopHandle(worker.worker_id, handle);
        this.store.setNextStart(worker.worker_id, new Date(this.now().getTime() + 5_000).toISOString());
        return;
      }
      await this.enableKeeperRemote(worker.worker_id, { ...spec.keeper, alias: ownership.alias || spec.keeper.alias }, handle, current.desired_version);
    }
    // An ACP fresh-session reset clears spec.model with no wire write and must not
    // fabricate a thread model if the harness did not report one during session/new.
    this.settleFreshResetWithoutThreadModel(worker.worker_id, generation, this.at());
    this.bootstrapWorker(handle, worker.worker_id);
  }

  /**
   * Turns on the harness's remote access for a keeper before its first prompt,
   * reattaching the entry an earlier generation had. A keeper without it still
   * runs: the reason is recorded for status.
   */
  private async enableKeeperRemote(workerId: string, keeper: NonNullable<WorkerSpec["keeper"]>, handle: WorkerHandle,
    startVersion: number): Promise<void> {
    await this.applyKeeperRemoteControl(workerId, handle, keeper.remote_control, keeper.alias, startVersion, true);
  }

  /**
   * Reconciles a live desired remote-control toggle (`spec.keeper.remote_control`)
   * for a running server-run keeper. Late responses are fenced against exact
   * worker handle, generation, session, and `desired_version`.
   */
  private async syncKeeperRemoteControl(worker: WorkerRow, handle: WorkerHandle): Promise<void> {
    const keeper = this.keeperOf(worker.worker_id);
    if (!keeper || this.stopping.has(worker.worker_id) || this.keeperRemoteBusy.has(worker.worker_id) ||
        worker.desired !== "running" || worker.restart_next || worker.hold_reason) return;
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    const ownership = this.checkKeeperAliasOwnership(worker.worker_id, spec, handle, { hold: false });
    if (ownership.status !== "ok") return;
    const session = this.store.keeperSession(worker.worker_id);
    // Serialize with startup: wait until initial enableKeeperRemote recorded this generation.
    if (!session || session.generation !== handle.generation) return;
    if (session.remote_version === worker.desired_version) return;
    if (session.remote_version === null) {
      const matches = keeper.remote_control
        ? Boolean(session.remote_url && !session.remote_error)
        : Boolean(!session.remote_url && !session.remote_error);
      if (matches) return;
    }
    await this.applyKeeperRemoteControl(worker.worker_id, handle, keeper.remote_control, keeper.alias, worker.desired_version, false);
  }

  private async applyKeeperRemoteControl(
    workerId: string,
    handle: WorkerHandle,
    desired: boolean,
    expectedAlias: string,
    expectedVersion: number,
    isStartup: boolean
  ): Promise<void> {
    if (this.keeperRemoteBusy.has(workerId)) return;
    this.keeperRemoteBusy.add(workerId);
    const expectedGen = handle.generation;
    const expectedSessionId = handle.sessionId();
    const commitFenced = (
      record: KeeperRemoteRecord,
      options: { newTitleUrl?: string; auditAction?: string; requested?: boolean } = {}
    ): boolean => {
      if (!this.store.db.open) return false;
      return this.store.transaction(() => {
        const liveWorker = this.store.worker(workerId);
        const liveGen = this.store.latestGeneration(workerId);
        if (this.handles.get(workerId) !== handle ||
            !liveWorker || liveWorker.desired !== "running" || liveWorker.restart_next ||
            liveWorker.desired_version !== expectedVersion ||
            !liveGen || liveGen.ended_at !== null || liveGen.generation !== expectedGen ||
            liveGen.session_id !== expectedSessionId) {
          return false;
        }
        const liveAlias = this.keeperOf(workerId)?.alias ?? expectedAlias;
        this.store.recordKeeperRemote(workerId, liveAlias, expectedGen, this.at(), record);
        if (options.newTitleUrl) {
          this.store.recordKeeperRemoteTitle(workerId, options.newTitleUrl, keeperRemoteTitle(liveAlias), "taken");
        }
        if (options.auditAction) {
          // Never write URLs or remote session secrets into audit logs.
          this.store.audit(this.at(), "server", options.auditAction, workerId, {
            generation: expectedGen,
            desired_version: expectedVersion,
            ...(options.requested !== undefined ? { requested: options.requested } : {})
          });
        }
        return true;
      });
    };
    try {
      if (isStartup && !desired) {
        commitFenced({ state: "off", clear_session: true, version: expectedVersion });
        return;
      }
      if (!handle.remoteControl) {
        commitFenced({ state: "unsupported", remote_error: "unsupported", version: expectedVersion },
          { auditAction: isStartup ? undefined : "keeper_remote_unsupported" });
        return;
      }
      const priorSession = this.store.keeperSession(workerId);
      if (desired) {
        // Never issue a second bridge on the same generation after an unanswered request.
        if (!isStartup && priorSession?.generation === expectedGen && priorSession.remote_state === "uncertain") {
          commitFenced({ state: "uncertain", remote_error: "uncertain", version: expectedVersion },
            { auditAction: "keeper_remote_uncertain", requested: true });
          return;
        }
        const prior = priorSession?.remote_session_id ?? undefined;
        const ask = (reattach?: string) => boundedControl(handle.remoteControl!({
          enabled: true,
          name: keeperRemoteTitle(expectedAlias),
          ...(reattach ? { reattach_session_id: reattach } : {})
        }), KEEPER_REMOTE_TIMEOUT_MS);
        let entry: RemoteControlEntry | null | typeof CONTROL_TIMEOUT | undefined;
        let outcome: "on" | "refused" | "uncertain" = "uncertain";
        try {
          entry = await ask(prior);
          if (entry && entry !== CONTROL_TIMEOUT) outcome = "on";
          else outcome = "uncertain";
        } catch (error) {
          if (error instanceof RemoteControlRefused) {
            if (prior) {
              try {
                entry = await ask();
                if (entry && entry !== CONTROL_TIMEOUT) outcome = "on";
                else outcome = "uncertain";
              } catch (retryError) {
                outcome = retryError instanceof RemoteControlRefused ? "refused" : "uncertain";
              }
            } else {
              outcome = "refused";
            }
          } else {
            // Lost, late, or transport error: do not issue a second bridge.
            outcome = "uncertain";
          }
        }
        if (outcome === "on" && entry && entry !== CONTROL_TIMEOUT) {
          commitFenced(
            { state: "on", remote_session_id: entry.remote_session_id, remote_url: entry.url, version: expectedVersion },
            { newTitleUrl: entry.remote_session_id !== prior ? entry.url : undefined, auditAction: "keeper_remote_on" }
          );
        } else if (outcome === "refused") {
          commitFenced(
            { state: "refused", remote_error: "unavailable", version: expectedVersion },
            { auditAction: isStartup ? "keeper_remote_failed" : "keeper_remote_refused", requested: true }
          );
        } else {
          commitFenced(
            { state: "uncertain", remote_error: "uncertain", version: expectedVersion },
            { auditAction: isStartup ? "keeper_remote_failed" : "keeper_remote_uncertain", requested: true }
          );
        }
        return;
      }

      // Live disable: Claude returns null on confirmed success; timeout or error is uncertain.
      let result: RemoteControlEntry | null | typeof CONTROL_TIMEOUT;
      let outcome: "off" | "refused" | "uncertain" = "uncertain";
      try {
        result = await boundedControl(handle.remoteControl({ enabled: false }), KEEPER_REMOTE_TIMEOUT_MS);
        if (result === null) outcome = "off";
        else outcome = "uncertain";
      } catch (error) {
        outcome = error instanceof RemoteControlRefused ? "refused" : "uncertain";
      }
      if (outcome === "off") {
        commitFenced({ state: "off", version: expectedVersion }, { auditAction: "keeper_remote_off" });
      } else if (outcome === "refused") {
        commitFenced({ state: "refused", remote_error: "unavailable", version: expectedVersion },
          { auditAction: "keeper_remote_refused", requested: false });
      } else {
        commitFenced({ state: "uncertain", remote_error: "uncertain", version: expectedVersion },
          { auditAction: "keeper_remote_uncertain", requested: false });
      }
    } finally {
      this.keeperRemoteBusy.delete(workerId);
    }
  }

  /**
   * Brings a keeper's entry in the harness's session list to the title its current name asks for.
   * Each answer is recorded against the entry it was about, so an answer to an older name is kept as
   * what the list now shows and the newer name is asked for next. A refusal is asked once per process;
   * no answer leaves the shown title unknown and is asked again later.
   */
  private async syncKeeperRemoteTitle(workerId: string, handle: WorkerHandle): Promise<void> {
    const keeper = this.keeperOf(workerId);
    const session = this.store.keeperSession(workerId);
    // A null title is a keeper from before titles were recorded that has never been renamed.
    if (!keeper?.remote_control || !session?.remote_url || session.remote_error || session.generation !== handle.generation ||
        (session.remote_state !== null && session.remote_state !== "on") ||
        session.remote_title === null || this.keeperTitling.has(workerId) || this.keeperRemoteBusy.has(workerId)) return;
    const wanted = keeperRemoteTitle(keeper.alias);
    if (session.remote_title === wanted || session.remote_title_tried === wanted) return;
    if ((this.keeperTitleRetry.get(workerId) ?? 0) > Date.parse(this.at())) return;
    const url = session.remote_url;
    const entryId = url.split("/").pop() ?? "";
    if (!handle.renameRemoteControl || !/^[A-Za-z0-9_-]{1,128}$/.test(entryId)) {
      this.store.recordKeeperRemoteTitle(workerId, url, wanted, "refused");
      return;
    }
    this.keeperTitling.add(workerId);
    try {
      let outcome: "taken" | "refused" | "unknown";
      try {
        outcome = await bounded(handle.renameRemoteControl(entryId, wanted), KEEPER_REMOTE_TIMEOUT_MS) ? "taken" : "refused";
      } catch {
        // Lost, late or broken: the request may have taken effect.
        outcome = "unknown";
      }
      if (!this.store.db.open || !this.store.worker(workerId)) return;
      this.store.recordKeeperRemoteTitle(workerId, url, wanted, outcome);
      if (outcome === "unknown") this.keeperTitleRetry.set(workerId, Date.parse(this.at()) + KEEPER_TITLE_RETRY_MS);
      else this.keeperTitleRetry.delete(workerId);
      this.store.audit(this.at(), "server", outcome === "taken" ? "keeper_remote_renamed"
        : outcome === "refused" ? "keeper_remote_rename_refused" : "keeper_remote_rename_unanswered", workerId,
      { generation: handle.generation, title: wanted });
    } finally {
      this.keeperTitling.delete(workerId);
    }
  }

  private holdBootstrapFailed(
    workerId: string,
    generation: number | null,
    step: string,
    detail: Record<string, unknown> = {},
    at = this.at()
  ): void {
    this.store.hold(workerId, "bootstrap_failed", at);
    this.store.audit(at, "server", "bootstrap_failed_detail", workerId, {
      ...(generation !== null ? { generation } : {}),
      step,
      ...detail
    });
    process.emitWarning(`Bootstrap failed for ${workerId}${generation !== null ? ` gen ${generation}` : ""} [${step}].`);
  }

  private isCurrentBootstrapOwner(workerId: string, handle: WorkerHandle, expectedDesiredVersion: number): boolean {
    if (!this.store.db.open || this.shuttingDown || this.stopping.has(workerId)) return false;
    if (this.handles.get(workerId) !== handle) return false;
    const current = this.store.worker(workerId);
    return Boolean(current && current.desired === "running" && current.desired_version === expectedDesiredVersion && !current.restart_next);
  }

  /**
   * Holds a worker whose bootstrap failed, but only for the live generation the operator still
   * wants. A late result from a generation that is stopping, or one an operator restart has
   * superseded, must not hold the restart that replaces it.
   */
  private holdFailedBootstrap(
    workerId: string,
    handle: WorkerHandle,
    desiredVersion: number,
    step: string,
    detail: Record<string, unknown> = {},
    at = this.at()
  ): void {
    if (!this.store.db.open) return;
    const worker = this.store.worker(workerId);
    if (!worker || this.shuttingDown || worker.desired !== "running" || worker.restart_next ||
        worker.desired_version !== desiredVersion || this.handles.get(workerId) !== handle || this.stopping.has(workerId)) {
      this.store.audit(at, "server", "bootstrap_hold_skipped", workerId, { generation: handle.generation,
        reason: worker?.restart_next ? "restart_pending" : "superseded" });
      return;
    }
    this.holdBootstrapFailed(workerId, handle.generation, step, detail, at);
  }

  private bootstrapWorker(handle: WorkerHandle, workerId: string): void {
    const session = handle.sessionId();
    const worker = this.store.worker(workerId);
    const keeper = worker ? this.keeperOf(workerId) : undefined;
    if (keeper) {
      const spec = worker ? (JSON.parse(worker.spec_json) as WorkerSpec) : undefined;
      if (worker && spec?.harness === "codex") {
        if (!this.bootstrap || this.shuttingDown || this.keeperPumps.has(handle) || this.stopping.has(workerId) ||
            this.probeUnknown.has(workerId) || worker.desired !== "running" || worker.hold_reason ||
            this.reportedState.get(workerId) !== "idle") return;
        const ownership = this.checkKeeperAliasOwnership(workerId, spec, handle);
        if (ownership.status === "superseded") {
          void this.stopHandle(workerId, handle);
          return;
        }
        if (ownership.status === "unavailable") return;
        const current = () => this.store.db.open && !this.shuttingDown && this.handles.get(workerId) === handle &&
          !this.stopping.has(workerId) && !this.probeUnknown.has(workerId) && this.ownsKeeperServer();
        if (!this.bridge?.codexKeeper || !keeper.profile_id || !current()) {
          this.store.hold(workerId, "bootstrap_failed", this.at());
          return;
        }
        this.keeperPumps.add(handle);
        void pumpCodexKeeper({ workerId, handle, alias: ownership.alias || keeper.alias, profile: keeper.profile_id, store: this.store,
          bridge: this.bridge, now: () => this.at(), current }).catch(() => {
          if (current() && this.store.worker(workerId)?.desired === "running")
            this.store.hold(workerId, "bootstrap_failed", this.at());
        }).finally(() => this.keeperPumps.delete(handle));
        return;
      }
      if (!this.bootstrap || !this.bridge?.keeperRegistered || !session || !worker || this.shuttingDown ||
          this.stopping.has(workerId) || this.probeUnknown.has(workerId) || worker.desired !== "running" ||
          worker.hold_reason || this.reportedState.get(workerId) !== "idle") return;
      let targetAlias = keeper.alias;
      if (spec) {
        const ownership = this.checkKeeperAliasOwnership(workerId, spec, handle);
        if (ownership.status === "superseded") {
          void this.stopHandle(workerId, handle);
          return;
        }
        if (ownership.status === "unavailable") return;
        if (ownership.alias) targetAlias = ownership.alias;
      }
      if (this.bridge.keeperRegistered({ alias: targetAlias, session_id: session, pid: handle.pid,
            process_started_at: handle.processStartedAt })) return;
      const inputId = this.newId();
      // Each new process has a new inbox, so every generation registers again.
      // Registering twice from one session is harmless, so a failed attempt may be repeated by the next generation.
      if (!this.store.claimBootstrap(workerId, session, inputId, handle.generation, this.at(), { replaceAny: true })) return;
      const keeperVersion = worker.desired_version;
      let abortBeforeSubmit = false;
      void this.dispatchInput(handle, workerId, inputId, keeperServerLine(targetAlias), "start_turn", () => {
        if (!spec) return true;
        const checked = this.checkKeeperAliasOwnership(workerId, spec, handle);
        if (checked.status === "superseded") {
          abortBeforeSubmit = true;
          void this.stopHandle(workerId, handle);
          return false;
        }
        if (checked.status === "unavailable" || (checked.alias && checked.alias !== targetAlias)) {
          abortBeforeSubmit = true;
          this.store.releaseUnsentBootstrapClaim(workerId, inputId);
          return false;
        }
        return true;
      }).then((result) => {
        if (abortBeforeSubmit) return;
        if (result.outcome === "uncertain" && this.isCurrentBootstrapOwner(workerId, handle, keeperVersion) &&
            this.completeEnrollment(workerId, handle) &&
            this.store.completeEnrolledBootstrap(inputId, workerId, handle.generation, this.at())) {
          this.store.audit(this.at(), "server", "bootstrap_enrolled_after_timeout", workerId, {
            generation: handle.generation, input_id: inputId, outcome: result.outcome
          });
          return;
        }
        if (result.outcome === "uncertain" || result.outcome === "rejected") {
          this.holdFailedBootstrap(workerId, handle, keeperVersion, `dispatch_${result.outcome}`, { input_id: inputId, outcome: result.outcome });
        }
      }).catch(() => {
        this.holdFailedBootstrap(workerId, handle, keeperVersion, "dispatch_error", { input_id: inputId, outcome: "error" });
      });
      return;
    }
    if (!this.bootstrap || !this.bridge || !this.deliveryTokens.has(workerId) || !session || !worker ||
        this.shuttingDown || this.stopping.has(workerId) || this.probeUnknown.has(workerId) ||
        worker.desired !== "running" || worker.hold_reason || this.reportedState.get(workerId) !== "idle") return;
    const inputId = this.newId();
    // A resumed session that is already in the room keeps its one prompt.
    // One that is not gets that prompt again; an uncertain attempt still does not.
    const replaceCompleted = !this.hasEnrolled(workerId, handle);
    if (!this.store.claimBootstrap(workerId, session, inputId, handle.generation, this.at(), { replaceCompleted })) return;
    this.enrolmentInput.set(workerId, { handle, inputId });
    const text = `Use the rooms skill (${resolveBundledSkillPath()}/SKILL.md). ` +
      "Run these as separate commands: `tt join --json`, then `tt instructions show --json`. " +
      "You have no task yet: use `tt standby --json`, or one `tt wait --park --json` if it cannot self-wake. " +
      "Do not claim the stick or start work; wait for instructions from the operator in tt chat or from this room's designated keeper.";
    const bootstrapVersion = worker.desired_version;
    void this.dispatchInput(handle, workerId, inputId, text, "start_turn").then((result) => {
      if (result.outcome === "uncertain" && this.isCurrentBootstrapOwner(workerId, handle, bootstrapVersion) &&
          this.completeEnrollment(workerId, handle) &&
          this.store.completeEnrolledBootstrap(inputId, workerId, handle.generation, this.at())) {
        // The harness already joined the room on this exact live generation before the turn/start RPC timed out.
        this.store.audit(this.at(), "server", "bootstrap_enrolled_after_timeout", workerId, {
          generation: handle.generation, input_id: inputId, outcome: result.outcome
        });
        return;
      }
      if (result.outcome === "uncertain" || result.outcome === "rejected") {
        this.holdFailedBootstrap(workerId, handle, bootstrapVersion, `dispatch_${result.outcome}`, { input_id: inputId, outcome: result.outcome });
      }
    }).catch(() => {
      // Never turn a failed bootstrap into an unjournalled retry.
      this.holdFailedBootstrap(workerId, handle, bootstrapVersion, "dispatch_error", { input_id: inputId, outcome: "error" });
    });
  }

  private completeEnrollment(workerId: string, handle: WorkerHandle): boolean {
    if (this.hasEnrolled(workerId, handle)) return true;
    const worker = this.store.worker(workerId);
    if (!worker) return false;
    const keeper = this.keeperOf(workerId);
    if (keeper) {
      const session = handle.sessionId();
      return Boolean(session && this.bridge?.keeperRegistered?.({ alias: keeper.alias, session_id: session, pid: handle.pid,
        process_started_at: handle.processStartedAt }));
    }
    // A native tool can join before its endpoint is available. Try the same
    // authenticated rebind used for restarts before deciding it has no room.
    this.recoverMembership(worker, handle);
    return this.hasEnrolled(workerId, handle);
  }

  private hasEnrolled(workerId: string, handle: WorkerHandle): boolean {
    const session = handle.sessionId();
    const token = this.deliveryTokens.get(workerId);
    const worker = this.store.worker(workerId);
    if (!this.bridge || !session || !token || !worker) return false;
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    return this.bridge.isEnrolled({ harness: spec.harness, session_id: session, pid: handle.pid,
      process_started_at: handle.processStartedAt, endpoint_address: token.address });
  }

  /** Stops a generation; a failed stop is audited and the handle kept, never a daemon crash. */
  private async stopHandle(workerId: string, handle: WorkerHandle): Promise<void> {
    this.stopping.add(workerId);
    try {
      await handle.stop(STOP_GRACE_MS);
    } catch (error) {
      this.store.audit(this.at(), "server", "stop_failed", workerId, { generation: handle.generation, error: String(error) });
      return;
    } finally {
      this.stopping.delete(workerId);
    }
    if (this.handles.get(workerId) === handle) this.ended(workerId, handle, { reason: "stopped" });
  }

  private observeTurn(workerId: string, generation: number, at: string, observation = new TurnObservation(at),
    state?: "busy"): void {
    this.turnObservation.set(workerId, observation);
    this.store.updateGeneration(workerId, generation, {
      ...(state ? { state, tool_notice_ms: this.toolNoticeMs, queue_notice_ms: this.queueNoticeMs } : {}),
      turn_started_at: observation.startedAt, turn_phase: observation.phase, last_model_activity_at: at,
      last_progress_at: observation.lastProgressAt, tool_started_at: observation.toolStartedAt
    });
  }

  private startTurnLog(workerId: string, handle: WorkerHandle, at: string): void {
    if (!this.stateDir) return;
    this.turnLogs.delete(workerId);
    try {
      const spec = JSON.parse(this.store.worker(workerId)?.spec_json ?? "{}") as Partial<WorkerSpec>;
      let roomId: string | null = null;
      try {
        if (spec.cwd && spec.harness) roomId = this.bridge?.workerTurnRoom?.({ cwd: spec.cwd, harness: spec.harness,
          session_id: handle.sessionId(), pid: handle.pid, process_started_at: handle.processStartedAt }) ?? null;
      } catch { /* unknown room: operator-only */ }
      this.turnLogs.set(workerId, new TurnLog(workerTurnLogPath(this.stateDir, workerId), at, roomId));
    } catch {
      // Observation failure must not stop a worker or put frame content in a shared log.
    }
  }

  private logTurn(workerId: string, kind: TurnLogEvent["kind"], at: string, detail?: { tool?: string; text?: string }): void {
    try {
      this.turnLogs.get(workerId)?.append(kind, at, detail);
    } catch {
      this.turnLogs.delete(workerId);
    }
  }

  private saveCatalog(workerId: string, handle: WorkerHandle, catalog: WorkerModelCatalog): void {
    try {
      this.store.updateWorkerModelCatalog(workerId, catalog);
    } catch (error) {
      const sqlite = error as { code?: string; errcode?: number } | null;
      const busy = sqlite?.code === "SQLITE_BUSY" || sqlite?.errcode === 5;
      if (!busy) {
        process.emitWarning("Model catalog save failed [persist].");
        return;
      }
      // Defer just the idempotent UPDATE, never the harness request or other listeners.
      process.emitWarning("Model catalog save deferred [persist:busy].");
      const generation = handle.generation;
      const revision = handle.catalogRevision?.();
      if (revision === undefined || revision < 0) return;
      setTimeout(() => {
        if (this.shuttingDown || this.handles.get(workerId) !== handle ||
            handle.generation !== generation || handle.catalogRevision?.() !== revision) return;
        try {
          const latest = this.store.latestGeneration(workerId);
          if (latest?.generation !== generation || latest.ended_at) return;
          this.store.updateWorkerModelCatalog(workerId, catalog);
        } catch {
          process.emitWarning("Model catalog save failed [persist:retry].");
        }
      }, 100).unref();
    }
  }

  private onEvent(workerId: string, generation: number, event: WorkerEvent): void {
    const handle = this.handles.get(workerId);
    // Events from an older generation never touch the current one.
    if (!handle || handle.generation !== generation) return;
    const at = this.at();
    const report = (state: GenerationState, fields: Partial<Pick<GenerationRow, "last_model_activity_at" | "last_progress_at" | "turn_started_at" | "turn_phase" | "tool_started_at">> = {}) => {
      this.reportedState.set(workerId, state);
      this.stateVersion.set(workerId, (this.stateVersion.get(workerId) ?? 0) + 1);
      this.store.updateGeneration(workerId, generation, { state, ...fields });
    };
    switch (event.type) {
      case "session":
        this.store.updateGeneration(workerId, generation, { session_id: event.session_id });
        break;
      case "model": {
        const fields: Partial<Pick<GenerationRow, "thread_effort" | "thread_model" | "thread_model_source" | "last_turn_model" | "last_turn_model_source">> = {};
        if (event.thread_effort !== undefined) fields.thread_effort = event.thread_effort;
        if (event.thread_model !== undefined) {
          fields.thread_model = event.thread_model;
          fields.thread_model_source = event.thread_model_source ?? (event.thread_model ? "observed" : "unknown");
        }
        if (event.last_turn_model !== undefined) {
          fields.last_turn_model = event.last_turn_model;
          fields.last_turn_model_source = event.last_turn_model ? (event.last_turn_model_source ?? "observed") : null;
        }
        if (Object.keys(fields).length) this.store.updateGeneration(workerId, generation, fields);
        if (event.catalog) {
          if (!event.catalog.refresh_status || event.catalog.refresh_status === "fresh") {
            this.catalogEpoch.set(handle, (this.catalogEpoch.get(handle) ?? 0) + 1);
            this.catalogFailureStreak.delete(handle);
            this.catalogRetry.delete(handle);
          }
          if (handle.catalogRevision) this.saveCatalog(workerId, handle, event.catalog);
          else this.store.updateWorkerModelCatalog(workerId, event.catalog);
        }
        const turnEv = this.turnModelEvidence.get(workerId);
        if (turnEv && turnEv.generation === generation) {
          if (event.thread_effort !== undefined) turnEv.threadEffort = event.thread_effort;
          if (event.thread_model !== undefined) turnEv.threadModel = event.thread_model;
          if (event.last_turn_model !== undefined) {
            turnEv.lastTurnModel = event.last_turn_model;
            turnEv.lastTurnSource = event.last_turn_model ? (event.last_turn_model_source ?? "observed") : null;
          }
        }
        if (event.thread_model !== undefined) {
          this.settleModelChangeOnStartupThread(workerId, generation, event.thread_model, at);
        }
        break;
      }
      case "input":
        this.store.updateInput(event.input_id, workerId, generation, event.outcome, at, event.native_turn_id);
        this.observeSteerInput(workerId, generation, event.input_id);
        if (event.outcome === "accepted" && event.native_turn_id) {
          this.bindTurnModelCorrelation(workerId, generation, event.native_turn_id);
        }
        break;
      case "turn_started": {
        const completedKey = `${workerId}\u0000${generation}`;
        if (this.completedTurns.get(completedKey)?.has(event.native_turn_id)) break;
        const workerRow = this.store.worker(workerId);
        const workerHarness = workerRow ? (JSON.parse(workerRow.spec_json) as WorkerSpec).harness : null;
        const isAcp = workerHarness === "grok" || workerHarness === "antigravity";
        const prompts = this.inFlightPrompts.get(workerId);
        let matchedStartPrompt: { handle: WorkerHandle; generation: number; inputId: string; nativeTurnId: string | null } | null = null;
        if (prompts) {
          for (const entry of prompts.values()) {
            if (entry.handle === handle && entry.generation === generation &&
                (entry.inputId === event.input_id || entry.inputId === event.native_turn_id)) {
              matchedStartPrompt = entry;
              break;
            }
          }
        }
        if (isAcp) {
          const terminatedRow = this.store.db.prepare<[string, number, string, string], { state: string }>(
            `SELECT state FROM inputs
             WHERE worker_id = ? AND generation = ? AND (native_turn_id = ? OR input_id = ?)
             ORDER BY rowid DESC LIMIT 1`
          ).get(workerId, generation, event.native_turn_id, event.input_id ?? event.native_turn_id);
          if (terminatedRow && (terminatedRow.state === "completed" || terminatedRow.state === "uncertain" || terminatedRow.state === "rejected")) {
            break;
          }
        }
        if (event.input_id) this.store.updateInput(event.input_id, workerId, generation, "accepted", at, event.native_turn_id);
        this.observeSteerInput(workerId, generation, event.input_id);
        this.bindTurnModelCorrelation(workerId, generation, event.native_turn_id);
        const observed = this.turnObservation.get(workerId);
        if (observed?.nativeId === event.native_turn_id) break;
        const turn = observed?.nativeId === null ? observed : new TurnObservation(at);
        turn.nativeId = event.native_turn_id;
        turn.markProgress(at);
        if (turn !== observed) this.startTurnLog(workerId, handle, turn.startedAt);
        this.activeTurn.set(workerId, event.native_turn_id);
        if (matchedStartPrompt) {
          matchedStartPrompt.nativeTurnId = event.native_turn_id;
        }
        this.reportedState.set(workerId, "busy");
        this.stateVersion.set(workerId, (this.stateVersion.get(workerId) ?? 0) + 1);
        this.observeTurn(workerId, generation, at, turn, "busy");
        this.drain(workerId);
        break;
      }
      case "activity": {
        const turn = this.turnObservation.get(workerId);
        if (!turn) break;
        if (turn.nativeId === null) {
          // Pre-content session metadata refreshes activity time without binding
          // a native turn id or polluting the private turn log.
          if (event.kind !== "session_update") break;
        } else if (turn.nativeId !== event.native_turn_id) {
          break;
        }
        if (event.read && event.kind === "tool_ended" && this.activeTurn.get(workerId) === event.native_turn_id) {
          const token = this.deliveryTokens.get(workerId);
          const session = handle.sessionId();
          if (session && token?.generation === generation && !this.shuttingDown) {
            try {
              const context = { endpoint: token.address, secret: token.token,
                session: "harness:" + session, turn: turnDigest(event.native_turn_id) };
              const proof = verifyWorkerView(event.read, context);
              // A crash after reservation can only leave the original queued.
              if (proof && this.store.claimWorkerRead(workerId, generation, session, proof.nonceHash)) {
                this.bridge?.acceptWorkerView?.(event.read, context);
              }
            } catch { /* Unproved reads leave the journal authoritative. */ }
          }
        }
        turn.activity(event.kind, event.activity_id, at, event.detail?.tool?.slice(0, 160), Boolean(event.detail?.text?.trim()));
        if (event.kind !== "session_update") this.logTurn(workerId, event.kind, at, event.detail);
        this.observeTurn(workerId, generation, at, turn);
        if (event.kind === "permission_resolved") this.drain(workerId);
        break;
      }
      case "turn_completed": {
        const completedKey = `${workerId}\u0000${generation}`;
        let seen = this.completedTurns.get(completedKey);
        if (!seen) {
          seen = new Set<string>();
          this.completedTurns.set(completedKey, seen);
        }
        const alreadyCompleted = seen.has(event.native_turn_id);
        const active = this.activeTurn.get(workerId);
        const prompts = this.inFlightPrompts.get(workerId);
        let matchedPrompt: { handle: WorkerHandle; generation: number; inputId: string; nativeTurnId: string | null } | null = null;
        if (prompts) {
          for (const entry of prompts.values()) {
            if (entry.handle !== handle || entry.generation !== generation) continue;
            if (active) {
              if (entry.nativeTurnId === event.native_turn_id || (entry.nativeTurnId === null && entry.inputId === event.native_turn_id)) {
                matchedPrompt = entry;
                break;
              }
            } else if (entry.inputId === event.native_turn_id || entry.nativeTurnId === event.native_turn_id) {
              matchedPrompt = entry;
              break;
            }
          }
        }
        // Take pre-completion journal proof BEFORE completeTurn mutates inputs.state.
        const matchedJournalRow = matchedPrompt
          ? this.store.db.prepare<[string, number, string, string], { input_id: string }>(
            `SELECT input_id FROM inputs
             WHERE worker_id = ? AND generation = ? AND input_id = ?
               AND (native_turn_id IS NULL OR native_turn_id = ?)
               AND state NOT IN ('completed', 'rejected')
             LIMIT 1`
          ).get(workerId, generation, matchedPrompt.inputId, event.native_turn_id)
          : null;
        const hasPromptProof = Boolean(
          !alreadyCompleted && (!active || active === event.native_turn_id) && matchedPrompt && matchedJournalRow
        );
        // Structured ACP prompt errors must strictly match BOTH a live dispatched prompt identity
        // (kept across turn_started until completion) AND its consistent non-completed journal row.
        // Reject uncorrelated errors before any side effect; if an unproven error arrives for an
        // already-active unjournalled turn (e.g. direct-handle test start), discard the error
        // evidence while still clearing activeTurn so the worker never wedges busy.
        if (event.error && !hasPromptProof && (!active || active !== event.native_turn_id || alreadyCompleted)) break;

        // Preserve baseline journal completion and duplicate bootstrap handling for ordinary
        // and correlated completions across every harness.
        this.store.completeTurn(workerId, generation, event.native_turn_id, event.outcome, at);
        seen.add(event.native_turn_id);
        if (seen.size > 128) seen.delete(seen.values().next().value!);
        const checkBootstrap = () => {
          if (this.store.db.prepare(`SELECT 1 FROM inputs
            WHERE worker_id = ? AND generation = ? AND (native_turn_id = ? OR input_id = ?) AND source = 'bootstrap'`)
            .get(workerId, generation, event.native_turn_id, event.native_turn_id) &&
            (event.outcome !== "success" || !this.completeEnrollment(workerId, handle))) {
            const live = this.store.worker(workerId);
            if (live) {
              const liveSpec = JSON.parse(live.spec_json) as WorkerSpec;
              if (liveSpec.keeper && this.checkKeeperAliasOwnership(workerId, liveSpec, handle).status === "superseded") {
                void this.stopHandle(workerId, handle);
                return;
              }
              this.holdFailedBootstrap(
                workerId,
                handle,
                live.desired_version,
                event.outcome !== "success" ? `turn_outcome:${event.outcome}` : "not_enrolled",
                { native_turn_id: event.native_turn_id },
                at
              );
            }
          }
        };
        if (alreadyCompleted) {
          checkBootstrap();
          break;
        }
        if (active && active !== event.native_turn_id) break;
        if (matchedPrompt && prompts) {
          prompts.delete(matchedPrompt.inputId);
          if (prompts.size === 0) this.inFlightPrompts.delete(workerId);
        }
        const sanitizedError = event.outcome === "error" && event.error && hasPromptProof
          ? parseTurnErrorInfo({ ...event.error, at })
          : null;
        this.activeTurn.delete(workerId);
        this.logTurn(workerId, "turn_completed", at, {
          text: sanitizedError ? `${event.outcome}:${sanitizedError.kind}` : event.outcome
        });
        this.turnLogs.delete(workerId);
        this.turnObservation.delete(workerId);
        this.stallEpisodes.delete(workerId);
        this.onFreshTurnCompletedForModel(workerId, generation, event.native_turn_id, event.outcome, at);
        if (hasPromptProof || !event.error) {
          this.store.recordTurnOutcome(workerId, generation, event.outcome, sanitizedError);
        }
        if (sanitizedError) {
          this.store.audit(at, "server", "turn_error", workerId, { generation, ...sanitizedError });
        }
        checkBootstrap();
        if (sanitizedError?.kind === "provider_exhausted") {
          const currentWorker = this.store.worker(workerId);
          if (currentWorker && !currentWorker.hold_reason) {
            this.store.hold(workerId, "provider_exhausted", at);
          }
          this.store.updateGeneration(workerId, generation, {
            last_model_activity_at: at, last_progress_at: null, turn_started_at: null, turn_phase: null, tool_started_at: null
          });
          this.stopHandle(workerId, handle).catch(() => {});
          break;
        }
        if (sanitizedError?.kind === "auth_required" || this.reportedState.get(workerId) === "auth_required") {
          report("auth_required", {
            last_model_activity_at: at, last_progress_at: null, turn_started_at: null, turn_phase: null, tool_started_at: null
          });
          break;
        }
        report("idle", { last_model_activity_at: at, last_progress_at: null, turn_started_at: null, turn_phase: null, tool_started_at: null });
        void this.applyLiveModelChange(workerId, handle);
        this.drain(workerId);
        break;
      }
      case "approval_requested": {
        const key = `${workerId}\u0000${generation}`;
        const inFlight = this.denying.get(key) ?? new Set<string>();
        const approvalId = this.newId();
        // A second request under an id whose denial is still on its way, or
        // still pending, is ambiguous: no answer could name it safely.
        if (inFlight.has(event.native_request_id) || !this.store.recordApproval({ approval_id: approvalId, worker_id: workerId, generation,
          native_request_id: event.native_request_id, tool: displayText(event.tool, 80), summary: displayText(event.summary, 500), detail: safeDetail(event.detail), requested_at: at })) {
          this.store.hold(workerId, "protocol_error", at);
          this.stopHandle(workerId, handle).catch(() => {});
          break;
        }
        // The harness's own settings already allowed what they allow; whatever
        // still asks is denied at once, so a headless worker never waits on a prompt.
        this.store.settleApproval(approvalId, "denied", "server", at);
        this.store.audit(at, "server", "approval_denied", workerId, { generation, approval_id: approvalId, tool: displayText(event.tool, 80) });
        inFlight.add(event.native_request_id);
        this.denying.set(key, inFlight);
        const turn = this.turnObservation.get(workerId);
        if (turn) {
          turn.activity("permission_requested", event.native_request_id, at);
          this.logTurn(workerId, "permission_requested", at);
          this.observeTurn(workerId, generation, at, turn);
        }
        void this.deliverAnswer(handle, approvalId, event.native_request_id, "deny", DENY_NOTE).then((answer) => {
          inFlight.delete(event.native_request_id);
          if (turn && this.handles.get(workerId) === handle && this.turnObservation.get(workerId) === turn &&
              turn.hasPermission(event.native_request_id)) {
            const resolvedAt = this.at();
            turn.activity("permission_resolved", event.native_request_id, resolvedAt);
            this.logTurn(workerId, "permission_resolved", resolvedAt);
            this.observeTurn(workerId, generation, resolvedAt, turn);
          }
          // Undelivered, the worker may still be waiting on the prompt: it is
          // held and stopped, its turn left uncertain, and nothing is resent.
          if (answer.status === "delivered") {
            const delivery = this.deliveryTokens.get(workerId);
            const sessionId = handle.sessionId();
            if (answer.refusal && delivery?.generation === generation && sessionId) {
              // Codex accepts no explanatory text in its reply. Never include
              // the native request (command, arguments, paths) in the room.
              const tool = event.tool === "shell" || event.tool === "file change" ? event.tool : "tool";
              const cancellation = answer.refusal === "cancel" ? " (turn cancellation requested)" : "";
              try {
                this.bridge?.recordWorkerApprovalDenied?.({ session_id: sessionId, pid: handle.pid,
                  process_started_at: handle.processStartedAt, endpoint_address: delivery.address, approval_id: approvalId,
                  body: `${displayText(workerId, 80)}: ${tool} request refused in headless restricted mode${cancellation}.` +
                    ` Approval ${displayText(approvalId, 80)}. Use allowed tools or ask the operator.` });
              } catch {
                // A room write failure cannot undo a delivered native answer.
                this.store.audit(this.at(), "server", "approval_notice_failed", workerId, { approval_id: approvalId });
              }
            }
            this.drain(workerId);
            return;
          }
          if (this.handles.get(workerId) !== handle) return;
          this.store.hold(workerId, "deny_undelivered", this.at());
          this.stopHandle(workerId, handle).catch(() => {});
        });
        break;
      }
      case "approval_refused": {
        const approvalId = this.newId();
        const tool = displayText(event.tool, 80);
        this.store.recordRefusedApproval({
          approval_id: approvalId,
          worker_id: workerId,
          generation,
          native_request_id: event.native_request_id,
          tool,
          summary: displayText(event.summary, 500),
          detail: safeDetail(event.detail),
          requested_at: at
        });
        this.store.audit(at, "server", "approval_denied", workerId, { generation, approval_id: approvalId, tool });
        break;
      }
      case "approval_resolved": {
        // Settled natively: a decision made afterwards can no longer reach it.
        const pending = this.store.pendingApproval(workerId, generation, event.native_request_id);
        if (pending && this.store.settleApproval(pending.approval_id, "expired", "harness", at)) {
          this.store.recordAnswer(pending.approval_id, "failed");
          if (this.reportedState.get(workerId) === "awaiting_approval") report(this.activeTurn.has(workerId) ? "busy" : "idle");
        }
        const turn = this.turnObservation.get(workerId);
        if (turn) {
          if (turn.hasPermission(event.native_request_id)) {
            turn.activity("permission_resolved", event.native_request_id, at);
            this.logTurn(workerId, "permission_resolved", at);
          }
          this.observeTurn(workerId, generation, at, turn);
        }
        this.drain(workerId);
        break;
      }
      case "state":
        if (event.state === "idle" && this.store.worker(workerId)?.hold_reason === "provider_exhausted") break;
        report(event.state);
        // Signed in with an API key: it would spend API funds, so it stops and waits for the operator.
        if (event.state === "wrong_auth_mode") {
          this.store.hold(workerId, "wrong_auth_mode", at);
          this.stopHandle(workerId, handle).catch(() => {});
        } else if (event.state === "idle") {
          void this.applyLiveModelChange(workerId, handle);
          this.drain(workerId);
        }
        break;
      case "resume_failed":
        report("disconnected");
        this.store.hold(workerId, "resume_failed", at);
        break;
      case "request_refused":
        this.store.audit(at, "server", "native_request_refused", workerId, { generation,
          method: event.method.replace(/[^A-Za-z0-9/_-]/g, "?").slice(0, 160) });
        break;
      case "protocol_error":
        this.store.hold(workerId, "protocol_error", at);
        this.stopHandle(workerId, handle).catch(() => {});
        break;
      case "overflow":
        this.store.hold(workerId, "overflow", at);
        this.stopHandle(workerId, handle).catch(() => {});
        break;
      case "exited":
        this.ended(workerId, handle, { code: event.code, signal: event.signal });
        break;
    }
  }

  /** A generation is over; restart policy applies unless a human asked for it. */
  private ended(workerId: string, handle: WorkerHandle, exit: Record<string, unknown>): void {
    if (this.handles.get(workerId) !== handle) return;
    const beforeExit = this.store.worker(workerId);
    if (beforeExit && exit.reason !== "stopped") this.requestMembershipStop(beforeExit, handle);
    this.handles.delete(workerId);
    this.activeTurn.delete(workerId);
    this.inFlightPrompts.delete(workerId);
    this.enrolmentInput.delete(workerId);
    this.turnObservation.delete(workerId);
    this.turnModelEvidence.delete(workerId);
    this.completedTurns.delete(`${workerId}\u0000${handle.generation}`);
    this.queueEpisodes.delete(workerId);
    this.stallEpisodes.delete(workerId);
    this.turnLogs.delete(workerId);
    this.denying.delete(`${workerId}\u0000${handle.generation}`);
    this.failInFlightModelChange(workerId, handle.generation, "Worker exited before confirming the requested model change.");
    const delivery = this.deliveryTokens.get(workerId);
    if (delivery?.generation === handle.generation) {
      this.deliveryTokens.delete(workerId);
      this.pendingRearmFlush.delete(workerId);
      this.forgetRoomGeneration(delivery.address, hashToken(delivery.token), workerId);
    }
    for (const request of this.store.workerSteers(workerId, handle.generation)) {
      this.finishInterruptedSteer(request, "worker_restarted");
    }
    const { uncertain } = this.store.endGeneration(workerId, handle.generation, this.at(), exit);
    this.store.audit(this.at(), "server", "exit", workerId, { generation: handle.generation, ...exit, uncertain });
    const worker = this.store.worker(workerId);
    // An operator restart already replaces this generation. Its next start resumes the session
    // without replaying an uncertain bootstrap (claimBootstrap only replaces a completed one), so
    // holding here would only strand the restart with restart_next still set.
    const incompleteBootstrap = !worker?.fresh_next && !this.keeperSpec(workerId) && this.store.db.prepare(`SELECT 1 FROM inputs
      WHERE worker_id = ? AND generation = ? AND source = 'bootstrap' AND (state != 'completed' OR turn_outcome != 'success')`)
      .get(workerId, handle.generation);
    if (incompleteBootstrap && worker?.restart_next) {
      this.store.audit(this.at(), "server", "bootstrap_hold_skipped", workerId, { generation: handle.generation, reason: "restart_pending" });
    } else if (incompleteBootstrap) {
      this.holdBootstrapFailed(workerId, handle.generation, "exited_before_completion", { exit_reason: exit.reason ?? null });
    }
    const requested = this.shuttingDown || exit.reason === "stopped" || this.stopping.has(workerId);
    if (worker?.desired === "running" && !requested) this.crashed(workerId, exit);
  }

  private forgetRoomGeneration(address: string, tokenHash: string, workerId: string): void {
    try {
      this.bridge?.forgetGeneration?.(address, tokenHash);
    } catch (error) {
      this.store.audit(this.at(), "server", "membership_cleanup_error", workerId, { error: String(error) });
    }
  }

  private crashed(workerId: string, detail: Record<string, unknown>): void {
    const now = this.now();
    this.store.recordCrash(workerId, now.toISOString());
    const count = this.store.crashesSince(workerId, new Date(now.getTime() - CRASH_WINDOW_MS).toISOString());
    if (count >= CRASH_LIMIT) {
      this.store.hold(workerId, "crash_loop", now.toISOString());
      return;
    }
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (count - 1), BACKOFF_MAX_MS);
    this.store.setNextStart(workerId, new Date(now.getTime() + delay).toISOString());
    this.store.audit(now.toISOString(), "server", "backoff", workerId, { ...detail, crashes: count, delay_ms: delay });
  }

  /**
   * tt hands this daemon an envelope for a worker it owns. It is journalled
   * under its batch token before the answer, so queued means durably
   * received, never that a turn started. A batch already journalled answers
   * queued again without a second copy.
   */
  acceptIntake(message: IntakeMessage): IntakeAnswer {
    if (message.type === "poke") {
      this.requestTick?.();
      return { outcome: "ok" };
    }
    const handle = this.handles.get(message.worker_id);
    const worker = this.store.worker(message.worker_id);
    const row = handle ? this.store.generation(message.worker_id, handle.generation) : null;
    if (!handle || !worker || !row || handle.generation !== message.generation) return { outcome: "failed", error: "stale_generation" };
    if (!row.delivery_token_hash || row.delivery_token_hash !== hashToken(message.token)) return { outcome: "failed", error: "bad_token" };
    if (worker.desired !== "running" || worker.hold_reason || this.stopping.has(message.worker_id)) {
      return { outcome: "failed", error: "not_running" };
    }
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    if (!this.adapters[spec.harness]?.capabilities().prompt) return { outcome: "failed", error: "unsupported" };
    if (this.store.inputForBatch(message.batch_token)) return { outcome: "queued" };
    const inputId = this.newId();
    this.store.journalInput({ input_id: inputId, worker_id: message.worker_id, generation: handle.generation, mode: "start_turn",
      source: "tt_envelope", batch_token: message.batch_token, created_at: this.at() });
    this.intakeText.set(inputId, message.text);
    this.drain(message.worker_id);
    void this.draining.get(message.worker_id)?.then(() => this.offerDuringTurn(message.worker_id));
    // A late intake may already read as uncertain; the tick settles one whose sender gives up after this.
    setImmediate(() => this.confirmIntake());
    return { outcome: "queued" };
  }

  /**
   * A sender that gave up waiting recorded its delivery as uncertain, though
   * this server may hold it. The journal settles that: the same batch, for the
   * same live generation, under the token that generation was given. Without
   * such a row the delivery stays uncertain, and nothing is ever sent again.
   */
  confirmIntake(): number {
    if (this.shuttingDown || !this.socketPath || !this.bridge?.unconfirmedBatches || !this.bridge.confirmBatch) return 0;
    let settled = 0;
    try {
      for (const batch of this.bridge.unconfirmedBatches(this.socketPath)) {
        const target = parseServerAddress(batch.address);
        const input = this.store.inputForBatch(batch.batch_id);
        if (!target || !input || input.worker_id !== target.worker_id || input.generation !== target.generation ||
            input.source !== "tt_envelope" || !RECEIVED_INPUT_STATES.has(input.state)) continue;
        // Only a worker this server holds can still be sent what is journalled.
        if (this.handles.get(target.worker_id)?.generation !== target.generation) continue;
        const generation = this.store.generation(target.worker_id, target.generation);
        if (!generation || generation.ended_at !== null || generation.delivery_token_hash !== hashToken(batch.secret)) continue;
        if (this.bridge.confirmBatch(batch)) settled += 1;
      }
    } catch { /* a busy room database: the next tick looks again */ }
    return settled;
  }

  /**
   * A restart or crash leaves the turns it cut short uncertain. A message its
   * worker acknowledged did arrive, so note that; the turn's outcome stays unknown.
   */
  private noteReceipts(): void {
    if (!this.bridge?.acknowledgedBatches) return;
    try {
      const tokens = this.store.uncertainBatchTokens();
      if (!tokens.length) return;
      for (const batch of this.bridge.acknowledgedBatches(tokens)) this.store.noteReceived(batch.token, batch.acknowledged_at);
    } catch { /* a busy room database: the next tick looks again */ }
  }

  /**
   * Claude takes no message into a running turn. What is still queued after a
   * drain is flagged for the worker's own tool hook, which shows it at the next
   * tool call. The message stays queued here until it is read.
   */
  private offerDuringTurn(workerId: string): void {
    try {
      const handle = this.handles.get(workerId);
      const worker = handle && this.store.worker(workerId);
      if (!worker || !this.dataDir || !this.bridge?.hasBatchToShow || this.reportedState.get(workerId) !== "busy" ||
          (JSON.parse(worker.spec_json) as WorkerSpec).harness !== "claude") return;
      const tokens = this.store.waitingBatchTokens(workerId, handle.generation);
      if (!tokens.length || !this.bridge.hasBatchToShow(tokens)) return;
      const session = this.store.generation(workerId, handle.generation)?.session_id;
      if (session) raiseMessageFlag("claude", session, this.dataDir);
    } catch { /* the message is still sent when the turn ends */ }
  }

  /** Writes journalled envelopes in order, one at a time per worker. */
  private drain(workerId: string): void {
    const previous = this.draining.get(workerId) ?? Promise.resolve();
    const next = previous.then(() => this.drainOnce(workerId)).catch(() => {});
    this.draining.set(workerId, next);
  }

  private async drainOnce(workerId: string): Promise<void> {
    for (;;) {
      if (this.startControlRequests(workerId)) return;
      const handle = this.handles.get(workerId);
      const worker = this.store.worker(workerId);
      const token = this.deliveryTokens.get(workerId);
      if (!handle || !worker || !token || token.generation !== handle.generation || !this.bridge) return;
      if (this.shuttingDown || worker.desired !== "running" || worker.hold_reason || worker.restart_next ||
          this.stopping.has(workerId) || this.probeUnknown.has(workerId) ||
          this.interrupting.has(workerId) || this.promptWriting.has(workerId) || this.modelSwitching.has(workerId) ||
          this.blockedControlHandles.has(handle) || handle.pendingControlWrite?.()) return;
      const input = this.store.nextIntake(workerId, handle.generation);
      if (!input) {
        const pending = this.pendingRearmFlush.get(workerId);
        if (pending) {
          if (pending.generation !== handle.generation || pending.address !== token.address || pending.token !== token.token) {
            this.pendingRearmFlush.delete(workerId);
          } else if ((this.reportedState.get(workerId) ?? "idle") === "idle" && !this.rearmFlushing.has(workerId)) {
            this.pendingRearmFlush.delete(workerId);
            void this.flushRefusedEndpoint(workerId, handle, pending);
          }
        }
        return;
      }
      let text = this.intakeText.get(input.input_id);
      const spec = JSON.parse(worker.spec_json) as WorkerSpec;
      const state = this.reportedState.get(workerId) ?? "idle";
      // An idle worker starts a turn, and only a Codex turn known to be running
      // is steered. An approval or input wait, or an unknown, disconnected or
      // unauthenticated worker, gets nothing until its state changes.
      const busy = state === "busy";
      if (!(state === "idle" || (busy && spec.harness === "codex" && this.activeTurn.has(workerId)))) return;
      if (!busy && handle.setModel && parseWorkerModelChange(worker.model_change_json)?.status === "queued") {
        // Attempt live control switch once; settlement schedules drain() on progress,
        // and returning on no-progress avoids spinning while restart/shutdown is pending.
        await this.applyLiveModelChange(workerId, handle);
        return;
      }
      const fence = (transition: "writing" | "written" | "unsent") => this.bridge!.fence({ endpoint_address: token.address,
        delivery_secret: token.token, batch_token: input.batch_token!, transition,
        rebuild: spec.harness === "antigravity" || spec.harness === "grok" ? true : spec.harness === "claude" ? "shown" : false });
      // Fenced before any byte is written; a refused fence means nothing was.
      try {
        if (!text) throw new ServerError("The envelope's text is gone.");
        text = fence("writing")?.text ?? text;
      } catch (error) {
        const code = (error as { code?: string })?.code;
        this.store.updateInput(input.input_id, workerId, handle.generation, "rejected", this.at());
        this.store.audit(this.at(), "server", "intake_refused", workerId, {
          generation: handle.generation,
          batch_token: input.batch_token,
          ...(code ? { code } : {}),
          error: String(error)
        });
        this.intakeText.delete(input.input_id);
        if (code === "stale_batch") {
          this.pendingRearmFlush.set(workerId, {
            address: token.address,
            token: token.token,
            generation: handle.generation
          });
        }
        continue;
      }
      this.store.setInputMode(input.input_id, busy ? "steer" : "start_turn");
      this.store.updateInput(input.input_id, workerId, handle.generation, "dispatching", this.at());
      const version = this.stateVersion.get(workerId) ?? 0;
      let outcome: InputOutcome;
      const claimedModelChange = !busy ? this.prepareNextTurnModel(workerId, handle) : null;
      if (!busy) {
        this.trackInFlightPrompt(workerId, handle, handle.generation, input.input_id);
      }
      this.promptWriting.add(workerId);
      try {
        outcome = await handle.submit({ input_id: input.input_id, text, mode: busy ? "steer" : "start_turn" });
      } catch {
        outcome = "uncertain";
      } finally {
        handle.setNextTurnModel?.(null);
        this.promptWriting.delete(workerId);
      }
      if (!busy) {
        this.settleInFlightPrompt(workerId, handle, handle.generation, input.input_id, outcome);
      }
      if (claimedModelChange) {
        this.reconcileSubmittedModelChange(workerId, handle.generation, claimedModelChange.request_id, outcome);
      }
      this.intakeText.delete(input.input_id);
      this.store.updateInput(input.input_id, workerId, handle.generation, outcome, this.at());
      // Written or not, the room keeps the fence until the model's tt ack or an
      // operator's reconcile: a write cannot be proven unwritten afterwards.
      if (outcome !== "uncertain" && outcome !== "rejected") {
        try { fence("written"); } catch (error) {
          this.store.audit(this.at(), "server", "fence_written_failed", workerId, { batch_token: input.batch_token, error: String(error) });
        }
      }
      // Until the worker reports its turn, assume one started; a state it
      // already reported while the write was in flight is newer and stands.
      if ((outcome === "accepted" || outcome === "written") && !busy &&
          this.handles.get(workerId) === handle && (this.stateVersion.get(workerId) ?? 0) === version) {
        this.reportedState.set(workerId, "busy");
        const at = this.at();
        this.startTurnLog(workerId, handle, at);
        this.observeTurn(workerId, handle.generation, at, undefined, "busy");
      }
    }
  }

  /**
   * Flushes eligible rearmed wakes for one exact verified worker endpoint after
   * its stale intake has finished draining, only while still idle on the same
   * generation/address/secret with no queued intake or live control in flight.
   */
  private async flushRefusedEndpoint(
    workerId: string,
    expectedHandle: WorkerHandle,
    expected: { address: string; token: string; generation: number }
  ): Promise<void> {
    if (this.rearmFlushing.has(workerId)) return;
    const canFlush = (): boolean => {
      if (this.shuttingDown || !this.bridge?.flushServerEndpointWake) return false;
      const handle = this.handles.get(workerId);
      const worker = this.store.worker(workerId);
      const token = this.deliveryTokens.get(workerId);
      if (!handle || handle !== expectedHandle || !worker || !token) return false;
      if (handle.generation !== expected.generation || token.generation !== expected.generation ||
          token.address !== expected.address || token.token !== expected.token) return false;
      if (worker.desired !== "running" || worker.hold_reason || worker.restart_next ||
          this.stopping.has(workerId) || this.probeUnknown.has(workerId) ||
          this.interrupting.has(workerId) || this.promptWriting.has(workerId) || this.modelSwitching.has(workerId) ||
          this.blockedControlHandles.has(handle) || handle.pendingControlWrite?.()) return false;
      if ((this.reportedState.get(workerId) ?? "idle") !== "idle") return false;
      if (this.store.nextIntake(workerId, handle.generation)) return false;
      return true;
    };
    if (!canFlush()) return;
    this.rearmFlushing.add(workerId);
    try {
      await Promise.resolve();
      if (!canFlush()) return;
      const flushed = await this.bridge!.flushServerEndpointWake!({
        endpoint_address: expected.address,
        delivery_secret: expected.token
      });
      if (flushed > 0) {
        this.store.audit(this.at(), "server", "intake_rearm_flushed", workerId, {
          generation: expected.generation,
          flushed
        });
      }
    } catch {
      // Rearmed wake stays durable in SQLite; never crash on transient flush error.
    } finally {
      this.rearmFlushing.delete(workerId);
      if (this.pendingRearmFlush.has(workerId) && !this.shuttingDown) {
        this.drain(workerId);
      }
    }
  }

  /**
   * An owned worker whose harness reported its session ended, though its
   * process runs on, is rejoined through the room's authorized recovery, with
   * its own credential and exact process. It writes no presence beyond that
   * join, sends no prompt, and stops at member_revoked.
   */
  private recoverMembership(worker: WorkerRow, handle: WorkerHandle): void {
    const token = this.deliveryTokens.get(worker.worker_id);
    const session = handle.sessionId();
    if (!this.bridge || !token || token.generation !== handle.generation || !session) return;
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    // A resumed generation of a session that has memberships to recover has
    // started it, as observed through the protocol: record that once.
    const startKey = `${worker.worker_id}\u0000${handle.generation}`;
    if (!this.sessionsStarted.has(startKey) && this.bridge.lostSessions({ harness: spec.harness, session_id: session }).length) {
      this.sessionsStarted.add(startKey);
      this.bridge.sessionStarted({ harness: spec.harness, session_id: session, pid: handle.pid, process_started_at: handle.processStartedAt });
    }
    const result = this.bridge.recover({ harness: spec.harness, session_id: session, pid: handle.pid,
      process_started_at: handle.processStartedAt, endpoint_address: token.address, delivery_secret: token.token });
    for (const agentId of result.recovered) this.store.audit(this.at(), "server", "recovered_membership", worker.worker_id, { agent_id: agentId });
    for (const refused of result.refused) {
      const key = `${worker.worker_id}\u0000${handle.generation}\u0000${refused.agent_id}\u0000${refused.error}`;
      if (this.recoveryRefused.has(key)) continue;
      this.recoveryRefused.add(key);
      this.store.audit(this.at(), "server", "recovery_refused", worker.worker_id, refused);
    }
  }

  /**
   * The daemon is stopping: each worker's process group is stopped. Their
   * generations end as stopped, not crashed, and nothing is restarted.
   */
  async shutdown(waitMs = STOP_GRACE_MS): Promise<void> {
    this.shuttingDown = true;
    // Pending starts are cancelled and waited for, so no child outlives the daemon.
    for (const pending of this.pendingStarts.values()) pending.controller.abort();
    await bounded(Promise.allSettled([...this.pendingStarts.values()].map((pending) => pending.done)), waitMs);
    for (const workerId of [...this.startRetries.keys()]) this.cancelPendingRetry(workerId, "stopped");
    await Promise.allSettled([...this.handles.entries()].map(([workerId, handle]) => this.stopHandle(workerId, handle)));
    for (const request of this.store.runningSteers()) this.finishInterruptedSteer(request, "daemon_stopping");
    for (const request of this.store.pendingControlRequests()) {
      if (isSteerRequest(request)) this.finishSteer(request, "not_delivered", { error: "daemon_stopping", showText: false });
    }
    this.store.failRunningControlRequests(this.at(), "daemon_stopping");
  }

  /** Journals the input before writing it, so a crash never loses track of what was sent. */
  async submit(workerId: string, text: string, mode: InputMode, source: string): Promise<{ input_id: string; outcome: InputOutcome }> {
    const handle = this.handles.get(workerId);
    const worker = this.store.worker(workerId);
    // A pause, stop or hold takes effect for input at once, before the next tick.
    if (!handle || !worker || worker.desired !== "running" || worker.hold_reason || this.stopping.has(workerId)) {
      throw new ServerError(`Worker ${workerId} is not running.`);
    }
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    if (!this.adapters[spec.harness]?.capabilities().prompt) {
      throw new ServerError(`The ${spec.harness} adapter cannot take a prompt.`);
    }
    const inputId = this.newId();
    const generation = handle.generation;
    this.store.journalInput({ input_id: inputId, worker_id: workerId, generation, mode, source, created_at: this.at() });
    return this.dispatchInput(handle, workerId, inputId, text, mode);
  }

  private trackInFlightPrompt(workerId: string, handle: WorkerHandle, generation: number, inputId: string): void {
    let prompts = this.inFlightPrompts.get(workerId);
    if (!prompts) {
      prompts = new Map();
      this.inFlightPrompts.set(workerId, prompts);
    }
    prompts.set(inputId, { handle, generation, inputId, nativeTurnId: null });
  }

  private settleInFlightPrompt(
    workerId: string,
    handle: WorkerHandle,
    generation: number,
    inputId: string,
    outcome: InputOutcome
  ): void {
    const prompts = this.inFlightPrompts.get(workerId);
    if (!prompts) return;
    const target = prompts.get(inputId);
    if (!target || target.handle !== handle || target.generation !== generation) return;
    if (outcome === "rejected") {
      prompts.delete(inputId);
      if (prompts.size === 0) this.inFlightPrompts.delete(workerId);
      return;
    }
    // Retire ONLY older entries inserted strictly before inputId for this handle/generation,
    // never newer siblings inserted while this submit awaited.
    for (const [id, entry] of prompts) {
      if (id === inputId) break;
      if (entry.handle === handle && entry.generation === generation) {
        prompts.delete(id);
      }
    }
    if (prompts.size === 0) this.inFlightPrompts.delete(workerId);
  }

  private async dispatchInput(
    handle: WorkerHandle,
    workerId: string,
    inputId: string,
    text: string,
    mode: InputMode,
    beforeSend?: () => boolean
  ): Promise<{ input_id: string; outcome: InputOutcome }> {
    const generation = handle.generation;
    // Serialize with any in-flight live control write (e.g. Claude set_model) so
    // prompt submission and model control never race on stdin.
    const pendingControl = handle.pendingControlWrite?.();
    if (pendingControl) {
      await pendingControl.catch(() => {});
      const currentWorker = this.store.worker(workerId);
      if (
        this.handles.get(workerId) !== handle || !currentWorker ||
        currentWorker.desired !== "running" || currentWorker.hold_reason ||
        this.stopping.has(workerId) || this.modelSwitching.has(workerId)
      ) {
        this.store.updateInput(inputId, workerId, generation, "rejected", this.at());
        return { input_id: inputId, outcome: "rejected" };
      }
    }
    if (
      mode === "start_turn" &&
      handle.setModel &&
      parseWorkerModelChange(this.store.worker(workerId)?.model_change_json)?.status === "queued"
    ) {
      await this.applyLiveModelChange(workerId, handle);
      const afterModelWorker = this.store.worker(workerId);
      if (
        this.handles.get(workerId) !== handle || !afterModelWorker ||
        afterModelWorker.desired !== "running" || afterModelWorker.hold_reason ||
        this.stopping.has(workerId) || this.modelSwitching.has(workerId)
      ) {
        this.store.updateInput(inputId, workerId, generation, "rejected", this.at());
        return { input_id: inputId, outcome: "rejected" };
      }
    }
    if (beforeSend && !beforeSend()) {
      this.store.updateInput(inputId, workerId, generation, "rejected", this.at());
      return { input_id: inputId, outcome: "rejected" };
    }
    const version = this.stateVersion.get(workerId) ?? 0;
    const busy = (this.reportedState.get(workerId) ?? "idle") === "busy";
    // Recorded before the write, so a crash while writing leaves it uncertain.
    this.store.updateInput(inputId, workerId, generation, "dispatching", this.at());
    let outcome: InputOutcome;
    const claimedModelChange = mode === "start_turn" ? this.prepareNextTurnModel(workerId, handle) : null;
    if (mode === "start_turn") {
      this.trackInFlightPrompt(workerId, handle, generation, inputId);
    }
    this.promptWriting.add(workerId);
    try {
      outcome = await handle.submit({ input_id: inputId, text, mode });
    } catch {
      outcome = "uncertain";
    } finally {
      handle.setNextTurnModel?.(null);
      this.promptWriting.delete(workerId);
    }
    if (mode === "start_turn") {
      this.settleInFlightPrompt(workerId, handle, generation, inputId, outcome);
    }
    if (claimedModelChange) {
      this.reconcileSubmittedModelChange(workerId, generation, claimedModelChange.request_id, outcome);
    }
    this.store.updateInput(inputId, workerId, generation, outcome, this.at());
    if ((outcome === "accepted" || outcome === "written") && mode === "start_turn" && !busy &&
        this.handles.get(workerId) === handle && (this.stateVersion.get(workerId) ?? 0) === version) {
      this.reportedState.set(workerId, "busy");
      const at = this.at();
      this.startTurnLog(workerId, handle, at);
      this.observeTurn(workerId, generation, at, undefined, "busy");
    }
    if (!this.shuttingDown && this.handles.get(workerId) === handle) this.drain(workerId);
    return { input_id: inputId, outcome };
  }

  private async deliverAnswer(handle: WorkerHandle, approvalId: string, nativeRequestId: string,
    decision: "allow" | "deny", note?: string): Promise<{ status: "delivered"; refusal: ApprovalRefusal | void } | { status: "failed" }> {
    try {
      const refusal = await within(handle.answerApproval(nativeRequestId, decision, note), this.answerTimeoutMs);
      this.store.recordAnswer(approvalId, "delivered");
      return { status: "delivered", refusal };
    } catch (error) {
      this.store.recordAnswer(approvalId, "failed");
      this.store.audit(this.at(), "server", "approval_answer_failed", null, { approval_id: approvalId, error: String(error) });
      return { status: "failed" };
    }
  }
  /** A plan is scoped to one live incarnation. It never follows a worker to its next startup. */
  private claimModel(id: string, generation: number, phase: "startup" | "turn" | "control", session: string | null) {
    return this.store.transaction(() => {
      const row = this.store.worker(id);
      const change = parseWorkerModelChange(row?.model_change_json);
      if (!row || change?.status !== "queued") return null;
      const plan = change.plan;
      if (plan) {
        const gen = this.store.latestGeneration(id);
        let roomsMatch = false;
        try {
          const env = this.dataDir ? modelEnvironment(this.dataDir, true) : { members: [], available: true, blocked: () => null };
          roomsMatch = roomBinding(env, JSON.parse(row.spec_json) as WorkerSpec, plan.session) === plan.rooms_hash;
        } catch { /* No authority to dispatch when membership is unavailable. */ }
        if (!roomsMatch || phase === "startup" || plan.generation !== generation || plan.session !== session ||
            !gen || gen.ended_at || gen.generation !== generation || gen.session_id !== session ||
            row.desired !== "running" || row.hold_reason || row.restart_next || row.fresh_next ||
            row.desired_version !== plan.desired_version || row.model_revision !== change.revision ||
            modelDigest(row.spec_json) !== plan.spec_hash || gen.thread_model !== plan.observed ||
            (gen.thread_effort ?? null) !== plan.effort ||
            catalogBindingDigest(parseWorkerModelCatalog(row.model_catalog_json)) !== plan.catalog) {
          this.store.updateWorkerModelChange(id, { ...change, status: "failed", updated_at: this.at(),
            error: "Model plan expired before dispatch. Preview again." });
          return null;
        }
      }
      return this.store.claimQueuedNextTurnModel(id, generation, phase, this.at());
    });
  }

  /** Commit configuration only after evidence. Pending plans cannot leak into another startup. */
  private confirmedSpec(row: WorkerRow, change: WorkerModelChangeState): WorkerSpec | undefined {
    if (!change.plan) return undefined;
    const spec = JSON.parse(row.spec_json) as WorkerSpec;
    const effort = capabilitiesFor(spec.harness, parseWorkerModelCatalog(row.model_catalog_json)).effort;
    if (!change.plan.model_omitted || effort === "compound") {
      if (change.requested_model === null) delete spec.model;
      else spec.model = change.target_model!;
    }
    if (effort === "turn" && change.requested_effort !== undefined) {
      if (change.requested_effort === null) delete spec.effort;
      else spec.effort = change.requested_effort;
    }
    return spec;
  }

  private async applyLiveModelChange(workerId: string, handle: WorkerHandle): Promise<void> {
    if (!handle.setModel) return;
    if (
      this.shuttingDown || this.stopping.has(workerId) || this.promptWriting.has(workerId) ||
      this.modelSwitching.has(workerId) || this.interrupting.has(workerId) ||
      this.probeUnknown.has(workerId) || this.blockedControlHandles.has(handle) ||
      handle.pendingControlWrite?.()
    ) {
      return;
    }
    if ((this.reportedState.get(workerId) ?? "idle") !== "idle" || this.activeTurn.has(workerId)) return;
    const preWorker = this.store.worker(workerId);
    if (!preWorker || preWorker.desired !== "running" || preWorker.hold_reason || preWorker.restart_next) return;
    const preChange = parseWorkerModelChange(preWorker.model_change_json);
    if (!preChange || preChange.mode !== "next_turn" || preChange.status !== "queued") return;

    if (preChange.plan && this.modelSwitching.size >= 3) return;
    const claimed = this.claimModel(workerId, handle.generation, "control", handle.sessionId());
    if (!claimed) return;

    const expectedGen = handle.generation;
    const expectedSession = handle.sessionId();
    const expectedRev = claimed.revision;
    const expectedConcrete = claimed.expected_resolved_model ?? claimed.target_model ?? null;

    // Revalidate live catalog option/default binding at atomic claim BEFORE writing set_model
    // so catalog drift or removal between queueing and dispatch fails closed with zero wire write.
    const claimedWorker = this.store.worker(workerId);
    const liveCatalog = parseWorkerModelCatalog(claimedWorker?.model_catalog_json);
    let driftError: string | null = null;
    if (claimed.requested_model === null) {
      const freshDefault = liveCatalog?.default_model ?? null;
      const specHarness = (JSON.parse(claimedWorker?.spec_json ?? "{}") as Partial<WorkerSpec>).harness;
      const isAcp = specHarness && capabilitiesFor(specHarness, liveCatalog).reset === "pinned";
      if (!freshDefault) {
        driftError = "Cannot reset to default: the worker's live model catalog no longer verifies a default model.";
      } else if (expectedConcrete && freshDefault !== expectedConcrete) {
        driftError = `Harness default model changed from ${expectedConcrete} to ${freshDefault} before applying; retry to confirm.`;
      } else {
        const defEntry = liveCatalog?.models.find((entry) => entry.id === freshDefault) ?? null;
        const badDefVariant = unsupportedModelVariant(liveCatalog?.default_variant) ?? unsupportedModelVariant(defEntry?.variant);
        if (isAcp && !defEntry) {
          driftError = `Harness default model "${freshDefault}" is no longer in the worker's live model list.`;
        } else if (badDefVariant !== null) {
          driftError = `Resetting to default (${freshDefault}) specifies unsupported variant "${badDefVariant}"; only the default variant is supported.`;
        } else if (defEntry?.applies_live === false) {
          driftError = `Resetting to default (${freshDefault}) requires a restart under this worker's current provider policy.`;
        } else if (liveCatalog?.allowed_providers) {
          const provider = modelProviderPrefix(freshDefault);
          if (!provider || !liveCatalog.allowed_providers.includes(provider)) {
            driftError = `Resetting to default (${freshDefault}) requires a restart under this worker's current provider policy.`;
          }
        }
      }
    } else {
      const liveEntry = liveCatalog?.models.find((entry) => entry.id === claimed.requested_model) ?? null;
      const badVariant = liveEntry ? unsupportedModelVariant(liveEntry.variant) : null;
      if (!liveEntry) {
        driftError = `Model "${claimed.requested_model}" is no longer in the worker's live model list.`;
      } else if (badVariant !== null) {
        driftError = `Model "${claimed.requested_model}" specifies unsupported variant "${badVariant}"; only the default variant is supported.`;
      } else if (liveEntry.applies_live === false) {
        driftError = `Model "${claimed.requested_model}" requires a restart under this worker's current provider policy.`;
      } else if (liveCatalog?.allowed_providers) {
        const provider = modelProviderPrefix(liveEntry.id);
        if (!provider || !liveCatalog.allowed_providers.includes(provider)) {
          driftError = `Model "${claimed.requested_model}" requires a restart under this worker's current provider policy.`;
        } else {
          const freshResolved = liveEntry.resolved_model ?? liveEntry.id;
          if (expectedConcrete && freshResolved !== expectedConcrete) {
            driftError = `Model "${claimed.requested_model}" now resolves to ${freshResolved} instead of expected ${expectedConcrete}; retry to confirm.`;
          }
        }
      } else {
        const freshResolved = liveEntry.resolved_model ?? liveEntry.id;
        if (expectedConcrete && freshResolved !== expectedConcrete) {
          driftError = `Model "${claimed.requested_model}" now resolves to ${freshResolved} instead of expected ${expectedConcrete}; retry to confirm.`;
        }
      }
    }
    if (driftError && claimedWorker) {
      const at = this.at();
      const reverted = this.revertedSpecForChange(claimedWorker, claimed);
      this.store.updateWorkerModelChange(workerId, {
        ...claimed, status: "failed", error: driftError, updated_at: at, applying_phase: null
      }, reverted);
      this.store.audit(at, "server", "worker_model_failed", workerId, {
        request_id: claimed.request_id, generation: expectedGen,
        target: claimed.target_model, expected: expectedConcrete, error: driftError
      });
      if (!this.shuttingDown && this.handles.get(workerId) === handle) this.drain(workerId);
      return;
    }

    this.modelSwitching.add(workerId);
    let result:
      | { status: "applied"; model: string }
      | { status: "busy"; error?: string }
      | { status: "rejected"; error: string; quarantine?: "protocol_error" | "wrong_auth_mode" }
      | { status: "uncertain"; error: string; quarantine?: "protocol_error" | "wrong_auth_mode" };
    try {
      result = await handle.setModel({ model: claimed.requested_model, expectedResolved: expectedConcrete });
    } catch (error) {
      result = { status: "uncertain", error: error instanceof Error ? error.message : "Model control failed." };
    } finally {
      this.modelSwitching.delete(workerId);
    }

    const at = this.at();
    const worker = this.store.worker(workerId);
    const current = parseWorkerModelChange(worker?.model_change_json);
    // Fence response strictly by handle, generation, session, request_id, and revision.
    if (
      !worker || !current ||
      this.handles.get(workerId) !== handle ||
      handle.generation !== expectedGen ||
      handle.sessionId() !== expectedSession ||
      current.request_id !== claimed.request_id ||
      current.revision !== expectedRev ||
      current.status !== "applying" ||
      current.applying_phase !== "control"
    ) {
      return;
    }

    const fail = (message: string, invalidateObservedThread: boolean, observed: string | null = null) => {
      const reverted = this.revertedSpecForChange(worker, current);
      if (invalidateObservedThread) {
        this.store.updateGeneration(workerId, expectedGen, { thread_model: null, thread_model_source: "unknown" });
      }
      this.store.updateWorkerModelChange(workerId, {
        ...current, status: "failed", error: message, updated_at: at, applying_phase: null
      }, reverted);
      this.store.audit(at, "server", "worker_model_failed", workerId, {
        request_id: current.request_id, generation: expectedGen, observed,
        target: current.target_model, expected: expectedConcrete, error: message
      });
    };

    if (result.status === "applied") {
      this.store.updateGeneration(workerId, expectedGen, { thread_model: result.model, thread_model_source: "observed" });
      const matches = expectedConcrete !== null
        ? result.model === expectedConcrete || (current.target_model !== null && result.model === current.target_model)
        : Boolean(result.model);
      if (matches) {
        this.store.updateWorkerModelChange(workerId, {
          ...current, status: "applied", error: null, updated_at: at, applied_generation: expectedGen,
          applying_phase: null, applied_evidence: "thread_settings"
        }, this.confirmedSpec(worker, current));
        this.store.audit(at, "server", "worker_model_applied", workerId, {
          request_id: current.request_id, generation: expectedGen, model: result.model,
          mode: current.mode, evidence: "thread_settings"
        });
      } else {
        fail(`Harness switched to ${result.model} instead of expected ${expectedConcrete}.`, false, result.model);
      }
    } else if (result.status === "busy") {
      fail(result.error || "Worker became busy before the model change could be applied.", false);
    } else if (result.status === "rejected") {
      fail(result.error || "Harness rejected the requested model change.", Boolean(result.quarantine));
      if (result.quarantine) {
        this.store.hold(workerId, result.quarantine, at);
        void this.stopHandle(workerId, handle).catch(() => {});
        return;
      }
    } else {
      // Unconfirmed timeout/error/mismatch: restore desired spec AND invalidate stale observed
      // thread model until fresh observed evidence arrives, with no replay.
      fail(result.error || "Model change timed out unconfirmed.", true);
      if (result.quarantine) {
        this.store.hold(workerId, result.quarantine, at);
        void this.stopHandle(workerId, handle).catch(() => {});
        return;
      }
    }

    if (!this.shuttingDown && this.handles.get(workerId) === handle) this.drain(workerId);
  }

  private prepareNextTurnModel(workerId: string, handle: WorkerHandle): WorkerModelChangeState | null {
    // Handles with live setModel apply via applyLiveModelChange, not per-turn turn/start params.
    if (handle.setModel) return null;
    const claimed = this.claimModel(workerId, handle.generation, "turn", handle.sessionId());
    if (claimed) {
      this.turnModelEvidence.set(workerId, {
        generation: handle.generation,
        turnId: null,
        threadEffort: null,
        threadModel: null,
        lastTurnModel: null,
        lastTurnSource: null,
        earlyCompletions: new Map()
      });
      handle.setNextTurnModel?.(claimed.plan?.model_omitted ? null : claimed.target_model, claimed.target_effort);
    } else {
      this.turnModelEvidence.delete(workerId);
      handle.setNextTurnModel?.(null);
    }
    return claimed;
  }

  private bindTurnModelCorrelation(workerId: string, generation: number, nativeTurnId: string): void {
    const turnEv = this.turnModelEvidence.get(workerId);
    if (!turnEv || turnEv.generation !== generation || turnEv.turnId !== null) return;
    turnEv.turnId = nativeTurnId;
    this.store.bindApplyingModelTurn(workerId, generation, nativeTurnId);
    const early = turnEv.earlyCompletions.get(nativeTurnId);
    if (early) {
      turnEv.earlyCompletions.delete(nativeTurnId);
      this.settleModelChangeOnTurnCompleted(
        workerId,
        generation,
        nativeTurnId,
        early.outcome,
        early.at,
        {
          threadEffort: early.threadEffort,
          threadModel: early.threadModel,
          lastTurnModel: early.lastTurnModel,
          lastTurnSource: early.lastTurnSource
        }
      );
    }
  }

  private onFreshTurnCompletedForModel(
    workerId: string,
    generation: number,
    nativeTurnId: string,
    outcome: "success" | "error" | "interrupted",
    at: string
  ): void {
    const ev = this.turnModelEvidence.get(workerId);
    if (!ev || ev.generation !== generation) return;
    if (ev.turnId === null) {
      // Never treat an unbound turnId as a wildcard: stash until positive
      // correlation arrives via input(accepted, native_turn_id).
      ev.earlyCompletions.set(nativeTurnId, {
        outcome,
        at,
        threadEffort: ev.threadEffort,
        threadModel: ev.threadModel,
        lastTurnModel: ev.lastTurnModel,
        lastTurnSource: ev.lastTurnSource
      });
      return;
    }
    if (ev.turnId !== nativeTurnId) return;
    this.settleModelChangeOnTurnCompleted(workerId, generation, nativeTurnId, outcome, at, {
      threadEffort: ev.threadEffort,
      threadModel: ev.threadModel,
      lastTurnModel: ev.lastTurnModel,
      lastTurnSource: ev.lastTurnSource
    });
  }

  private reconcileSubmittedModelChange(
    workerId: string,
    generation: number,
    requestId: string,
    outcome: InputOutcome
  ): void {
    if (outcome === "rejected") {
      if (this.store.unclaimQueuedNextTurnModel(workerId, requestId, this.at())) {
        this.turnModelEvidence.delete(workerId);
      }
      return;
    }
    if (outcome !== "uncertain") return;
    const worker = this.store.worker(workerId);
    const change = parseWorkerModelChange(worker?.model_change_json);
    if (
      !worker || !change ||
      change.request_id !== requestId ||
      change.status !== "applying" ||
      change.applying_phase !== "turn" ||
      change.applying_generation !== generation ||
      change.applying_turn_id
    ) {
      return;
    }
    const ev = this.turnModelEvidence.get(workerId);
    if (ev && ev.generation === generation && ev.turnId !== null) return;
    this.turnModelEvidence.delete(workerId);
    const at = this.at();
    const message = "Could not confirm the next-turn model change (turn start failed or timed out without starting a turn).";
    const reverted = this.revertedSpecForChange(worker, change);
    this.store.updateWorkerModelChange(workerId, {
      ...change, status: "failed", error: message, updated_at: at, applying_phase: null
    }, reverted);
    this.store.audit(at, "server", "worker_model_failed", workerId, {
      request_id: change.request_id, generation, mode: change.mode, target: change.target_model, error: message
    });
  }

  private revertedSpecForChange(worker: WorkerRow, change: WorkerModelChangeState): WorkerSpec {
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    // A plan never mutates spec before confirmation. Do not roll back concurrent unrelated edits.
    if (change.plan) return spec;
    if (change.previous_model) spec.model = change.previous_model;
    else delete spec.model;
    return spec;
  }

  private settleFreshResetWithoutThreadModel(workerId: string, generation: number, at: string): void {
    const worker = this.store.worker(workerId);
    const change = parseWorkerModelChange(worker?.model_change_json);
    if (
      !worker || !change ||
      change.status !== "applying" ||
      change.applying_phase === "turn" ||
      change.applying_phase === "control" ||
      change.mode !== "restart_fresh" ||
      change.requested_model !== null ||
      change.target_model !== null ||
      change.expected_resolved_model !== null
    ) {
      return;
    }
    const spec = JSON.parse(worker.spec_json) as WorkerSpec;
    if (capabilitiesFor(spec.harness, parseWorkerModelCatalog(worker.model_catalog_json)).reset !== "pinned") return;
    this.store.updateWorkerModelChange(workerId, {
      ...change, status: "applied", error: null, updated_at: at, applied_generation: generation,
      applying_phase: null, applied_evidence: "config_cleared"
    });
    this.store.audit(at, "server", "worker_model_applied", workerId, {
      request_id: change.request_id, generation, model: null, mode: change.mode, evidence: "config_cleared"
    });
  }

  private settleModelChangeOnStartupThread(workerId: string, generation: number, observed: string | null, at: string): void {
    const worker = this.store.worker(workerId);
    const change = parseWorkerModelChange(worker?.model_change_json);
    if (!worker || !change || change.status !== "applying" || change.applying_phase === "turn" || change.applying_phase === "control") return;
    const expectedConcrete = change.expected_resolved_model ?? change.target_model ?? null;
    const matches = Boolean(
      observed && (
        expectedConcrete === null ||
        observed === expectedConcrete ||
        (change.target_model !== null && observed === change.target_model)
      )
    );
    if (matches) {
      this.store.updateWorkerModelChange(workerId, {
        ...change, status: "applied", error: null, updated_at: at, applied_generation: generation,
        applying_phase: null, applied_evidence: "startup"
      });
      this.store.audit(at, "server", "worker_model_applied", workerId, {
        request_id: change.request_id, generation, model: observed, mode: change.mode, evidence: "startup"
      });
    } else {
      const expectedLabel = expectedConcrete ?? change.target_model ?? "requested model";
      const message = observed
        ? `Harness started on ${observed} instead of requested ${expectedLabel}.`
        : "Harness did not confirm the requested model after restart.";
      this.store.updateWorkerModelChange(workerId, {
        ...change, status: "failed", error: message, updated_at: at, applying_phase: null
      });
      this.store.audit(at, "server", "worker_model_failed", workerId, {
        request_id: change.request_id, generation, observed, target: change.target_model, expected: expectedConcrete, error: message
      });
    }
  }

  private settleModelChangeOnTurnCompleted(
    workerId: string,
    generation: number,
    nativeTurnId: string,
    outcome: "success" | "error" | "interrupted",
    at: string,
    evidence: {
      threadEffort: string | null;
      threadModel: string | null;
      lastTurnModel: string | null;
      lastTurnSource: "observed" | "rerouted" | null;
    }
  ): void {
    this.turnModelEvidence.delete(workerId);

    const worker = this.store.worker(workerId);
    const change = parseWorkerModelChange(worker?.model_change_json);
    if (
      !worker || !change ||
      change.status !== "applying" ||
      change.applying_phase !== "turn" ||
      change.applying_generation !== generation
    ) {
      return;
    }
    if (change.applying_turn_id !== nativeTurnId) return;

    const fail = (message: string, observed: string | null) => {
      const reverted = this.revertedSpecForChange(worker, change);
      this.store.updateWorkerModelChange(workerId, {
        ...change, status: "failed", error: message, updated_at: at, applying_phase: null, applying_turn_id: nativeTurnId
      }, reverted);
      this.store.audit(at, "server", "worker_model_failed", workerId, {
        request_id: change.request_id, generation, native_turn_id: nativeTurnId, observed, target: change.target_model, error: message
      });
    };

    if (outcome !== "success") {
      fail(`Turn ended with ${outcome} before model switch to ${change.target_model} was confirmed.`, evidence.lastTurnModel ?? evidence.threadModel ?? null);
      return;
    }
    if (change.target_effort && evidence.threadEffort !== change.target_effort) {
      fail("Harness did not confirm the requested effort on this turn.", evidence.threadModel);
      return;
    }
    // Fail on conflicting evidence in EITHER direction: an observed or rerouted
    // turn model that disagrees with target must never be trumped by thread settings,
    // and conflicting thread settings must never be trumped by turn evidence.
    if (evidence.lastTurnModel && evidence.lastTurnModel !== change.target_model) {
      const verb = evidence.lastTurnSource === "rerouted" ? "rerouted the turn to" : "executed the turn on";
      fail(`Harness ${verb} ${evidence.lastTurnModel} instead of requested ${change.target_model}.`, evidence.lastTurnModel);
      return;
    }
    if (evidence.threadModel && evidence.threadModel !== change.target_model) {
      fail(`Harness reported thread model ${evidence.threadModel} instead of requested ${change.target_model}.`, evidence.threadModel);
      return;
    }
    if (change.target_model !== null && (evidence.lastTurnModel === change.target_model || evidence.threadModel === change.target_model)) {
      const appliedEvidence = evidence.lastTurnModel === change.target_model ? "turn" : "thread_settings";
      this.store.updateWorkerModelChange(workerId, {
        ...change, status: "applied", error: null, updated_at: at, applied_generation: generation,
        applying_phase: null, applying_turn_id: nativeTurnId, applied_evidence: appliedEvidence
      }, this.confirmedSpec(worker, change));
      this.store.audit(at, "server", "worker_model_applied", workerId, {
        request_id: change.request_id, generation, native_turn_id: nativeTurnId,
        model: change.target_model, mode: change.mode, evidence: appliedEvidence
      });
      return;
    }
    fail(
      `Turn completed without confirming requested model ${change.target_model} (override ignored or unconfirmed by harness).`,
      evidence.lastTurnModel ?? evidence.threadModel ?? null
    );
  }

  private failInFlightModelChange(workerId: string, generation: number, reason: string): void {
    const worker = this.store.worker(workerId);
    const change = parseWorkerModelChange(worker?.model_change_json);
    if (
      !worker || !change ||
      change.status !== "applying" ||
      (change.applying_phase !== "turn" && change.applying_phase !== "control") ||
      change.applying_generation !== generation
    ) {
      return;
    }
    const at = this.at();
    const reverted = this.revertedSpecForChange(worker, change);
    this.store.updateWorkerModelChange(workerId, {
      ...change, status: "failed", error: reason, updated_at: at, applying_phase: null
    }, reverted);
    this.store.audit(at, "server", "worker_model_failed", workerId, {
      request_id: change.request_id, generation, mode: change.mode, target: change.target_model, error: reason
    });
  }

  private failApplyingModelChange(workerId: string, reason: string): void {
    const worker = this.store.worker(workerId);
    const change = parseWorkerModelChange(worker?.model_change_json);
    if (!worker || !change || change.status !== "applying" || change.applying_phase === "turn" || change.applying_phase === "control") return;
    const at = this.at();
    const message = displayText(reason, 240) || "Worker failed to start with the requested model.";
    const reverted = this.revertedSpecForChange(worker, change);
    this.store.updateWorkerModelChange(workerId, {
      ...change, status: "failed", error: message, updated_at: at, applying_phase: null
    }, reverted);
    this.store.audit(at, "server", "worker_model_failed", workerId, {
      request_id: change.request_id, mode: change.mode, target: change.target_model, error: message
    });
  }
}

export const SERVER_CONTROL_CAPABILITIES = [
  "ack_reminder",
  "worker_model",
  "worker_model_claude",
  "worker_model_opencode",
  "worker_model_grok",
  "worker_model_antigravity",
  "model_catalog_v1",
  "model_plans"
] as const;
export type ServerControlCapability = (typeof SERVER_CONTROL_CAPABILITIES)[number];

function isSteerRequest(request: Pick<ControlRequestRow, "kind">): boolean {
  return request.kind === "steer" || request.kind === "ack_reminder";
}

function isHeldReminderRequest(request: Pick<ControlRequestRow, "kind" | "held_delivery_token">): boolean {
  return request.kind === "ack_reminder" || request.held_delivery_token !== null;
}

export interface ServerOwner {
  pid: number;
  process_started_at: string;
  /**
   * - string: bound 0.45+ socket path
   * - null: 0.45+ daemon still starting/binding (not a legacy daemon)
   * - omitted/undefined: legacy pre-0.45 daemon listening on legacySocket
   */
  socket_path?: string | null;
  /** Optional control capabilities advertised by this exact live daemon process. */
  capabilities?: readonly string[];
  /** The host boot this daemon runs in, where the host names one. */
  boot_id?: string;
}

function validSocketPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("\\\\.\\pipe\\") || path.isAbsolute(trimmed)) return trimmed;
  return undefined;
}

function validCapabilities(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    list.push(trimmed);
  }
  return list;
}

export function readServerOwnerLock(lockPath: string): ServerOwner | "missing" | "unknown" {
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<ServerOwner> | null;
    if (typeof owner?.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
        typeof owner.process_started_at === "string" && owner.process_started_at.trim()) {
      const capabilities = validCapabilities(owner.capabilities);
      const bootId = parseHostBootId(owner.boot_id) ?? undefined;
      const hasSocketField = Object.prototype.hasOwnProperty.call(owner, "socket_path");
      if (!hasSocketField) {
        return {
          pid: owner.pid,
          process_started_at: owner.process_started_at,
          ...(capabilities ? { capabilities } : {}),
          ...(bootId ? { boot_id: bootId } : {})
        };
      }
      const socketPath = validSocketPath(owner.socket_path);
      return {
        pid: owner.pid,
        process_started_at: owner.process_started_at,
        socket_path: socketPath ?? null,
        ...(capabilities ? { capabilities } : {}),
        ...(bootId ? { boot_id: bootId } : {})
      };
    }
    return "unknown";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown";
  }
}

/** Control capabilities advertised by the proven live daemon holding `lockPath`, or empty. */
export function readLiveServerCapabilities(
  lockPath: string,
  liveness: ProcessLivenessReader
): readonly string[] {
  const owner = readServerOwnerLock(lockPath);
  if (typeof owner === "string") return [];
  try {
    if (liveness(owner.pid, owner.process_started_at) !== "alive") return [];
  } catch {
    return [];
  }
  return owner.capabilities ?? [];
}

/**
 * The single source of truth for a running daemon's live socket path:
 * - Proven live owner with string socket_path -> that socket_path.
 * - Proven live owner with socket_path: null -> starting/binding 0.45+ daemon (null).
 * - Proven live owner with omitted socket_path -> legacy 0.44.1 daemon (legacySocket).
 * - No live owner -> null.
 */
export function resolveLiveServerSocket(
  paths: { lock: string; legacySocket: string },
  liveness: ProcessLivenessReader
): string | null {
  const owner = readServerOwnerLock(paths.lock);
  if (typeof owner === "string") return null;
  if (liveness(owner.pid, owner.process_started_at) !== "alive") return null;
  if (owner.socket_path === null) return null;
  return owner.socket_path ?? paths.legacySocket;
}

export interface OwnerLockHandle {
  release(): void;
  update(next: ServerOwner): void;
}

/**
 * One server per data directory. The lock file names the owner's exact
 * process. A lock whose owner is gone is taken over, never one that may live,
 * and reapers are serialized so two of them never both take it.
 */
/**
 * Whether a file that names no owner was last written before this host booted.
 * Used only where nothing recorded says which boot it came from: a running
 * server's lock is readable, and a takeover in progress is moments old. The
 * minute allows for the clock being set while the host starts.
 */
function predatesBoot(file: string): boolean {
  try {
    return fs.statSync(file).mtimeMs < Date.now() - os.uptime() * 1000 - 60_000;
  } catch {
    return false;
  }
}

/** A takeover guard whose holder cannot still run: its boot is over. */
function takeoverAbandoned(reaper: string, bootId: string): boolean {
  let recorded: string | null = null;
  try { recorded = parseHostBootId(fs.readFileSync(path.join(reaper, "boot"), "utf8")); } catch { /* recorded none */ }
  return recorded ? isFromEarlierBoot(recorded, bootId) : predatesBoot(reaper);
}

/**
 * Removes a takeover guard that a power loss left behind. Every contender uses
 * the one shared guard, so ownership never depends on what each could read
 * about the boot. This second guard only decides who may clear the first, and
 * looks at it again once held.
 */
function clearAbandonedTakeover(reaper: string, bootId: string | null): boolean {
  if (!bootId || !takeoverAbandoned(reaper, bootId)) return false;
  const guard = `${reaper}-${bootId}`;
  try { fs.mkdirSync(guard); } catch { return false; }
  try {
    if (!takeoverAbandoned(reaper, bootId)) return false;
    fs.rmSync(reaper, { recursive: true, force: true });
    return true;
  } finally {
    fs.rmSync(guard, { recursive: true, force: true });
  }
}

export function acquireServerOwnerLock(
  lockPath: string,
  self: ServerOwner,
  liveness: ProcessLivenessReader
): OwnerLockHandle {
  let content = JSON.stringify(self);
  const bootId = parseHostBootId(self.boot_id);
  let cleared = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        update(next: ServerOwner) {
          const updated = JSON.stringify(next);
          if (fs.readFileSync(lockPath, "utf8") !== content) {
            throw new ServerError(`Lost ownership of ${lockPath}.`);
          }
          writeFileAtomic(lockPath, updated, 0o600);
          content = updated;
        },
        release() {
          try { if (fs.readFileSync(lockPath, "utf8") === content) fs.unlinkSync(lockPath); } catch { /* already gone */ }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const reaper = `${lockPath}.reap`;
    try {
      fs.mkdirSync(reaper);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        if (!cleared && clearAbandonedTakeover(reaper, bootId)) {
          cleared = true;
          attempt--;
          continue;
        }
        throw new ServerError(`Another server is taking over ${lockPath}; recovery guard ${reaper}.`);
      }
      throw error;
    }
    try {
      if (bootId) fs.writeFileSync(path.join(reaper, "boot"), bootId, { mode: 0o600 });
      const owner = readServerOwnerLock(lockPath);
      const stale = typeof owner === "string" ? owner === "unknown" && predatesBoot(lockPath)
        : isFromEarlierBoot(owner.boot_id, self.boot_id) || liveness(owner.pid, owner.process_started_at) === "gone";
      if (!stale) {
        throw new ServerError(`Another server owns ${lockPath}${typeof owner === "string" ? "" : ` (pid ${owner.pid})`}.`);
      }
      // Only a reaper removes a lock, and only one reaper runs, so this is the dead owner's.
      fs.unlinkSync(lockPath);
    } finally {
      fs.rmSync(reaper, { recursive: true, force: true });
    }
  }
  throw new ServerError(`Could not take ${lockPath}.`);
}

export function acquireOwnerLock(
  lockPath: string,
  self: ServerOwner,
  liveness: ProcessLivenessReader
): () => void {
  return acquireServerOwnerLock(lockPath, self, liveness).release;
}
