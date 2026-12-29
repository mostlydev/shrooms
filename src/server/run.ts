import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../atomic-write.js";
import { readBuildInfo } from "../build-info.js";
import { TalkingStickService } from "../service.js";
import { createSystemWakeTransport } from "../wake.js";
import { createSystemNativeWakeTransport } from "../native-wake.js";
import { createAsyncProcessSnapshotInspector, createSystemProcessInspector, currentHostBootId, getCurrentProcessStartedAt, type AsyncProcessSnapshotInspector, type ProcessInspector } from "../process-utils.js";
import type { Harness, HarnessAdapter } from "./adapter.js";
import { builtinAdapters } from "./adapters/index.js";
import { Server, SERVER_CONTROL_CAPABILITIES, acquireServerOwnerLock, readServerOwnerLock, type ProcessLivenessReader } from "./daemon.js";
import { startIntakeServer } from "./intake.js";
import { createRoomBridge } from "./room-bridge.js";
import { AWAKE_HEARTBEAT_MS, AwakeClock } from "./awake-clock.js";
import { ServerStore, readAsleepSpans, serverDatabasePath } from "./state.js";
import { workerStateDirectory, prepareServerRoot, pruneKnownSocketPaths, readKnownSocketPaths, recordLastSocketPath } from "./root.js";
import { resolveBindSocketPath } from "./socket-path.js";

// The server daemon: one per data directory, in the foreground. launchd
// keeps it running when installed; tt server run starts it by hand.

import { DEFAULT_QUEUE_NOTICE_MS, DEFAULT_TOOL_NOTICE_MS, durationLabel, noticeThreshold } from "./worker-attention.js";

export const TICK_INTERVAL_MS = 30_000;
export const MAINTENANCE_STEP_TIMEOUT_MS = 10_000;

export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
export const LOG_KEEP = 3;

/** Durable server-owned paths under its state root (see root.ts). The live socket lives in owner.lock. */
export function serverPaths(stateDir: string) {
  const dir = stateDir;
  return {
    dir,
    database: serverDatabasePath(stateDir),
    /** Pre-0.45 socket path inside the state root; used for legacy cutover and mixed-version reads only. */
    legacySocket: path.join(dir, "intake.sock"),
    lock: path.join(dir, "owner.lock"),
    /** The build the running server loaded, with the process it belongs to. */
    build: path.join(dir, "build.json"),
    log: path.join(dir, "logs", "daemon.log"),
    /** Only what escapes the daemon's own log, such as a crash; launchd holds it open. */
    launchdLog: path.join(dir, "logs", "launchd.log")
  };
}

/** Exact-process liveness backed by any ProcessInspector (sync or async snapshot). */
export function processLivenessFromInspector(inspector: ProcessInspector): ProcessLivenessReader {
  return (pid, startedAt) => {
    const inspection = inspector.inspect(pid);
    if (inspection === null) return "gone";
    // Without both start times nothing proves the recorded process is gone.
    if (!inspection?.startTime || !startedAt.trim()) return "unknown";
    return inspection.startTime.trim() === startedAt.trim() ? "alive" : "gone";
  };
}

/** Exact-process liveness: the pid runs and started when recorded. */
export function systemProcessLiveness(): ProcessLivenessReader {
  return processLivenessFromInspector(createSystemProcessInspector());
}

/**
 * The daemon's own log: each line is appended by path, never through a file
 * descriptor held open, so rotation takes effect at once.
 */
export function createFileLog(file: string, maxBytes = LOG_ROTATE_BYTES): (line: string) => void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return (line) => {
    rotateLog(file, maxBytes);
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  };
}

/** Keeps a log under maxBytes, with LOG_KEEP older files. */
export function rotateLog(file: string, maxBytes = LOG_ROTATE_BYTES): void {
  try {
    if (fs.statSync(file).size < maxBytes) return;
  } catch {
    return;
  }
  for (let index = LOG_KEEP - 1; index >= 1; index--) {
    try { fs.renameSync(`${file}.${index}`, `${file}.${index + 1}`); } catch { /* absent */ }
  }
  fs.renameSync(file, `${file}.1`);
  fs.writeFileSync(file, "", { mode: 0o600 });
}

export interface RunServerOptions {
  dataDir: string;
  adapters?: Partial<Record<Harness, HarnessAdapter>>;
  signal?: AbortSignal;
  tickIntervalMs?: number;
  tickWaitMs?: number;
  maintenanceTimeoutMs?: number;
  log?: (line: string) => void;
  processLiveness?: ProcessLivenessReader;
  childProcessLiveness?: ProcessLivenessReader;
  asyncProcessInspector?: AsyncProcessSnapshotInspector;
  guardSignalInspector?: ProcessInspector;
  service?: TalkingStickService;
  env?: NodeJS.ProcessEnv;
  tmpRoot?: string;
}

function removeStaleSocket(filePath: string): void {
  try {
    if (fs.lstatSync(filePath).isSocket()) fs.unlinkSync(filePath);
  } catch { /* absent or not a socket */ }
}

export async function runServer(options: RunServerOptions): Promise<void> {
  // Refuses while older state in the data directory still waits to move.
  const root = prepareServerRoot(options.dataDir, options.env);
  const paths = serverPaths(root.dir);
  fs.mkdirSync(path.dirname(paths.log), { recursive: true, mode: 0o700 });
  const log = options.log ?? ((line: string) => process.stderr.write(`${new Date().toISOString()} ${line}\n`));
  const asyncInspector = options.asyncProcessInspector ??
    (process.platform !== "win32" ? createAsyncProcessSnapshotInspector() : null);
  if (asyncInspector) {
    const refreshed = await asyncInspector.refresh();
    if (!refreshed) {
      log("initial process snapshot failed; retrying once before startup reconciliation");
      await asyncInspector.refresh();
    }
  }
  const liveness = options.processLiveness ??
    (asyncInspector ? processLivenessFromInspector(asyncInspector) : systemProcessLiveness());
  // Failed-start children are spawned after the tick's snapshot, so judge them live instead of against the snapshot.
  const childLiveness = options.childProcessLiveness ??
    (options.processLiveness ? liveness : processLivenessFromInspector(createSystemProcessInspector({ cacheTtlMs: 0 })));
  const adapters = options.adapters ?? builtinAdapters({ processInspector: asyncInspector ?? undefined });
  // Ownership names this exact process; without its start time it can't be proven later.
  const selfStartedAt = getCurrentProcessStartedAt();
  if (!selfStartedAt?.trim()) throw new Error("The server can't read its own process start time, so it won't take ownership.");
  const hostBootId = currentHostBootId();
  const ownerSelf = { pid: process.pid, process_started_at: selfStartedAt };
  const boot = hostBootId ? { boot_id: hostBootId } : {};
  // Explicit socket_path: null distinguishes a starting 0.45+ daemon from a legacy 0.44.1 lock.
  const capabilities = [...SERVER_CONTROL_CAPABILITIES];
  const lock = acquireServerOwnerLock(paths.lock, { ...ownerSelf, ...boot, socket_path: null, capabilities }, liveness);
  // Everything opened after the lock registers its cleanup, so any failure,
  // at startup or later, closes it all and releases ownership, newest first.
  const cleanups: Array<() => unknown> = [() => lock.release()];
  // Says which build this process loaded, so an update can tell that the restarted server runs the new one.
  try {
    const build = readBuildInfo();
    writeFileAtomic(paths.build, `${JSON.stringify({ ...ownerSelf, build: { id: build.id, label: build.label,
      version: build.version, commit: build.commit } })}\n`, 0o600);
    cleanups.push(() => fs.rmSync(paths.build, { force: true }));
  } catch { /* the server runs without saying what it is */ }
  let stopping = false;
  let timer: NodeJS.Timeout | null = null;
  try {
    const store = new ServerStore(paths.database);
    cleanups.push(() => store.close());
    const service = options.service ?? new TalkingStickService({ dataDir: options.dataDir,
      wakeTransport: createSystemWakeTransport(), nativeWakeTransport: createSystemNativeWakeTransport() });
    if (!options.service) cleanups.push(() => service.close());
    // An earlier version's control token is never left behind.
    fs.rmSync(path.join(root.dir, "control.token"), { force: true });
    let stopRequested: () => void = () => {};
    const stopped = new Promise<void>((resolve) => { stopRequested = resolve; });
    const onSignal = () => stopRequested();
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    options.signal?.addEventListener("abort", onSignal, { once: true });
    cleanups.push(() => {
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
      options.signal?.removeEventListener("abort", onSignal);
    });
    if (options.signal?.aborted) stopRequested();
    const knownSocketPaths = readKnownSocketPaths(root.dir);
    const resolvedSocket = resolveBindSocketPath(root.dir, { env: options.env, tmpRoot: options.tmpRoot });
    const priorSocketPaths = [...new Set([paths.legacySocket, ...knownSocketPaths])]
      .filter((candidate) => candidate !== resolvedSocket.socketPath);
    // A tick asked for while one runs follows it at once; otherwise the pending wait is cut short.
    let ticking = false;
    let tickRequested = false;
    let runTick: () => Promise<void> = async () => {};
    const requestTick = () => {
      if (stopping) return;
      if (ticking || !timer) { tickRequested = true; return; }
      clearTimeout(timer);
      timer = setTimeout(() => { void runTick(); }, 0);
    };
    const env = options.env ?? process.env;
    const awake = new AwakeClock(readAsleepSpans(store.db), (spans, slept) => {
      if (slept) log(`asleep or not running for ${durationLabel(slept.to - slept.from)}; not counted as worker silence`);
      try { store.saveAsleepSpans(spans); } catch { log("sleep could not be recorded for status readers"); }
    });
    const mark = () => { awake.observe(Date.now()); };
    mark();
    const heartbeat = setInterval(mark, AWAKE_HEARTBEAT_MS);
    cleanups.push(() => clearInterval(heartbeat));
    service.useAwakeTime(awake);
    const server = new Server({ awake, store, adapters, processLiveness: liveness, childProcessLiveness: childLiveness,
      ...(asyncInspector ? { processSnapshotOk: () => asyncInspector.lastRefreshOk() } : {}),
      hostBootId, requestTick,
      toolNoticeMs: noticeThreshold(env.TT_SERVER_LONG_TOOL_MS, DEFAULT_TOOL_NOTICE_MS),
      queueNoticeMs: noticeThreshold(env.TT_SERVER_QUEUED_INPUT_MS, DEFAULT_QUEUE_NOTICE_MS),
      bridge: createRoomBridge(service, { dataDir: options.dataDir }), socketPath: resolvedSocket.socketPath,
      priorSocketPaths, dataDir: options.dataDir, bootstrap: true, bootDigest: true,
      ownsKeeperServer: () => {
        const owner = readServerOwnerLock(paths.lock);
        return typeof owner === "object" && owner.pid === ownerSelf.pid &&
          owner.process_started_at === selfStartedAt && owner.socket_path === resolvedSocket.socketPath;
      },
      stateDir: workerStateDirectory(root),
      guardInspector: asyncInspector ?? createSystemProcessInspector({ cacheTtlMs: 0 }),
      guardSignalInspector: options.guardSignalInspector ?? createSystemProcessInspector({ cacheTtlMs: 0 }),
      ...(options.tickWaitMs !== undefined ? { tickWaitMs: options.tickWaitMs } : {}),
      log });
    cleanups.push(() => server.shutdown());
    const intake = await startIntakeServer(resolvedSocket.socketPath, (message) => server.acceptIntake(message));
    cleanups.push(() => intake.close());
    lock.update({ ...ownerSelf, ...boot, socket_path: intake.socketPath, capabilities });
    recordLastSocketPath(root, intake.socketPath);
    if (paths.legacySocket !== intake.socketPath) removeStaleSocket(paths.legacySocket);
    server.reconcileStartup();
    log(`server running (pid ${process.pid}, ${intake.socketPath})`);
    // launchd reopens its file at each spawn, so rotating it here applies from the next one.
    rotateLog(paths.launchdLog);
    const interval = options.tickIntervalMs ?? TICK_INTERVAL_MS;
    const maintenanceTimeoutMs = options.maintenanceTimeoutMs ?? MAINTENANCE_STEP_TIMEOUT_MS;
    const inFlightMaintenance = new Set<string>();
    const runBoundedMaintenance = async <T>(
      name: string,
      fn: () => Promise<T>
    ): Promise<{ ok: true; value: T } | { ok: false; skipped?: true; timedOut?: true; error?: unknown }> => {
      if (inFlightMaintenance.has(name)) {
        return { ok: false, skipped: true };
      }
      inFlightMaintenance.add(name);
      let timeoutId: NodeJS.Timeout | null = null;
      let timedOut = false;
      const work = Promise.resolve()
        .then(fn)
        .finally(() => { inFlightMaintenance.delete(name); });
      const timeout = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          reject(new Error(`timed out after ${maintenanceTimeoutMs}ms`));
        }, maintenanceTimeoutMs);
      });
      try {
        const value = await Promise.race([work, timeout]);
        return { ok: true, value };
      } catch (error) {
        if (timedOut) {
          // Attach catch to the still-settling promise so a late rejection is never unhandled.
          void work.catch(() => {});
          return { ok: false, timedOut: true, error };
        }
        return { ok: false, error };
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    };
    let lastMismatchKey = "";
    const tick = async () => {
      if (stopping) return;
      ticking = true;
      tickRequested = false;
      let startDeadline: number | null = null;
      let intakeHealthy = false;
      try {
        const rebound = await intake.ensureListening();
        intakeHealthy = true;
        if (rebound) log(`intake socket missing; rebound ${intake.socketPath}`);
      } catch (error) {
        log(`intake socket check failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (asyncInspector && !stopping) {
        await asyncInspector.refresh();
      }
      if (stopping) return;
      try {
        const sooner = await server.tick();
        if (sooner != null) startDeadline = performance.now() + sooner;
      } catch (error) {
        log(`tick failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!stopping) {
        const confirmed = server.confirmIntake();
        if (confirmed) log(`confirmed ${confirmed} late deliver${confirmed === 1 ? "y" : "ies"} from the journal`);
        try {
          const pruned = server.pruneHistory();
          if (pruned) log(`pruned ${pruned} old server history row${pruned === 1 ? "" : "s"}`);
        } catch (error) {
          log(`server history prune failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const holdsRes = await runBoundedMaintenance("noticeHolds", () => server.noticeHolds());
        if (holdsRes.ok) {
          if (holdsRes.value) log(`announced ${holdsRes.value} held worker${holdsRes.value === 1 ? "" : "s"} to their rooms`);
        } else if (!holdsRes.skipped) {
          log(`held-worker notice failed: ${holdsRes.error instanceof Error ? holdsRes.error.message : String(holdsRes.error)}`);
        }
        try {
          const reminded = server.remindHeldDeliveries();
          if (reminded) log(`reminded ${reminded} worker${reminded === 1 ? "" : "s"} of an unacknowledged delivery`);
        } catch {
          log("unacknowledged deliveries could not be checked");
        }
        const attnRes = await runBoundedMaintenance("noticeWorkerAttention", () => server.noticeWorkerAttention());
        if (!attnRes.ok && !attnRes.skipped) {
          log(attnRes.timedOut ? "worker attention notice timed out" : "worker attention notice could not be checked");
        }
        const idleRes = await runBoundedMaintenance("checkIdleRooms", () => server.checkIdleRooms());
        if (!idleRes.ok && !idleRes.skipped) {
          log(idleRes.timedOut ? "idle room progress check timed out" : "idle room progress check failed");
        }
        const keeperRes = await runBoundedMaintenance("flushRecoverableKeeperDeliveries", () => service.flushRecoverableKeeperDeliveries());
        if (keeperRes.ok) {
          const recovered = keeperRes.value;
          const mismatchKey = recovered.mismatch_keepers.join(",");
          if (mismatchKey !== lastMismatchKey) {
            if (mismatchKey) {
              log(`keeper process mismatch needs attention: ${recovered.mismatch_keepers.join(", ")}`);
            } else {
              log("keeper process mismatch cleared");
            }
            lastMismatchKey = mismatchKey;
          }
          if (recovered.failed_dispatches.length) {
            const preview = recovered.failed_dispatches
              .slice(0, 5)
              .map((failure) => `${failure.kind}#${failure.event_seq}${failure.request_id ? `(${failure.request_id})` : ""}: ${failure.error}`)
              .join("; ");
            const extra = recovered.failed_dispatches.length > 5
              ? ` (+${recovered.failed_dispatches.length - 5} more)`
              : "";
            log(`keeper delivery sweep hit ${recovered.failed_dispatches.length} dispatch failure${recovered.failed_dispatches.length === 1 ? "" : "s"}: ${preview}${extra}`);
          }
        } else if (!keeperRes.skipped) {
          log(`keeper delivery sweep failed: ${keeperRes.error instanceof Error ? keeperRes.error.message : String(keeperRes.error)}`);
        }
        const blockerRes = await runBoundedMaintenance("checkOverdueKeeperBlockers", () => server.checkOverdueKeeperBlockers());
        if (!blockerRes.ok && !blockerRes.skipped) {
          log(blockerRes.timedOut ? "overdue blocker check timed out" : "overdue blocker check failed");
        }
      }
      if (intakeHealthy && !stopping) {
        const wakeRes = await runBoundedMaintenance("flushServerWakes", () => service.flushServerWakes(intake.socketPath));
        if (!wakeRes.ok && !wakeRes.skipped) {
          log(`server wake retry failed: ${wakeRes.error instanceof Error ? wakeRes.error.message : String(wakeRes.error)}`);
        }
      }
      if (priorSocketPaths.length && !stopping && !server.hasPriorGenerations()) {
        try {
          const retained = service.referencedServerSocketPaths(priorSocketPaths);
          pruneKnownSocketPaths(root, intake.socketPath, retained);
        } catch (error) {
          log(`socket path prune failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      ticking = false;
      // Maintenance after reconciliation consumes part (or all) of the stagger.
      const delay = tickRequested ? 0 : startDeadline === null ? interval :
        Math.min(interval, Math.max(0, startDeadline - performance.now()));
      if (!stopping) timer = setTimeout(() => { void tick(); }, delay);
    };
    runTick = tick;
    void tick();
    await stopped;
  } finally {
    stopping = true;
    if (timer) clearTimeout(timer);
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { await cleanup(); } catch (error) { log(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
  log("server stopped");
}
