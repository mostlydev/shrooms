import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../atomic-write.js";
import { readBuildInfo } from "../build-info.js";
import { TalkingStickService } from "../service.js";
import { createSystemWakeTransport } from "../wake.js";
import { createSystemNativeWakeTransport } from "../native-wake.js";
import { createSystemProcessInspector, currentHostBootId, getCurrentProcessStartedAt } from "../process-utils.js";
import type { Harness, HarnessAdapter } from "./adapter.js";
import { Server, SERVER_CONTROL_CAPABILITIES, acquireServerOwnerLock, readServerOwnerLock, type ProcessLivenessReader } from "./daemon.js";
import { startIntakeServer } from "./intake.js";
import { createRoomBridge } from "./room-bridge.js";
import { ServerStore, serverDatabasePath } from "./state.js";
import { workerStateDirectory, prepareServerRoot, pruneKnownSocketPaths, readKnownSocketPaths, recordLastSocketPath } from "./root.js";
import { resolveBindSocketPath } from "./socket-path.js";

// The server daemon: one per data directory, in the foreground. launchd
// keeps it running when installed; tt server run starts it by hand.

import { DEFAULT_QUEUE_NOTICE_MS, DEFAULT_TOOL_NOTICE_MS, noticeThreshold } from "./worker-attention.js";

export const TICK_INTERVAL_MS = 30_000;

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

/** Exact-process liveness: the pid runs and started when recorded. */
export function systemProcessLiveness(): ProcessLivenessReader {
  const inspector = createSystemProcessInspector();
  return (pid, startedAt) => {
    const inspection = inspector.inspect(pid);
    if (inspection === null) return "gone";
    // Without both start times nothing proves the recorded process is gone.
    if (!inspection?.startTime || !startedAt.trim()) return "unknown";
    return inspection.startTime.trim() === startedAt.trim() ? "alive" : "gone";
  };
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
  adapters: Partial<Record<Harness, HarnessAdapter>>;
  signal?: AbortSignal;
  tickIntervalMs?: number;
  log?: (line: string) => void;
  processLiveness?: ProcessLivenessReader;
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
  const liveness = options.processLiveness ?? systemProcessLiveness();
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
    const server = new Server({ store, adapters: options.adapters, processLiveness: liveness, hostBootId, requestTick,
      toolNoticeMs: noticeThreshold(env.TT_SERVER_LONG_TOOL_MS, DEFAULT_TOOL_NOTICE_MS),
      queueNoticeMs: noticeThreshold(env.TT_SERVER_QUEUED_INPUT_MS, DEFAULT_QUEUE_NOTICE_MS),
      bridge: createRoomBridge(service, { dataDir: options.dataDir }), socketPath: resolvedSocket.socketPath,
      priorSocketPaths, dataDir: options.dataDir, bootstrap: true, bootDigest: true,
      ownsKeeperServer: () => {
        const owner = readServerOwnerLock(paths.lock);
        return typeof owner === "object" && owner.pid === ownerSelf.pid &&
          owner.process_started_at === selfStartedAt && owner.socket_path === resolvedSocket.socketPath;
      },
      stateDir: workerStateDirectory(root), guardInspector: createSystemProcessInspector({ cacheTtlMs: 0 }), log });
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
        try {
          const announced = await server.noticeHolds();
          if (announced) log(`announced ${announced} held worker${announced === 1 ? "" : "s"} to their rooms`);
        } catch (error) {
          log(`held-worker notice failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        try {
          const reminded = server.remindHeldDeliveries();
          if (reminded) log(`reminded ${reminded} worker${reminded === 1 ? "" : "s"} of an unacknowledged delivery`);
        } catch {
          log("unacknowledged deliveries could not be checked");
        }
        try {
          await server.noticeWorkerAttention();
        } catch {
          log("worker attention notice could not be checked");
        }
        try {
          await server.checkIdleRooms();
        } catch {
          log("idle room progress check failed");
        }
        try {
          const recovered = await service.flushRecoverableKeeperDeliveries();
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
        } catch (error) {
          log(`keeper delivery sweep failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        try {
          await server.checkOverdueKeeperBlockers();
        } catch {
          log("overdue blocker check failed");
        }
      }
      if (intakeHealthy && !stopping) {
        try {
          await service.flushServerWakes(intake.socketPath);
        } catch (error) {
          log(`server wake retry failed: ${error instanceof Error ? error.message : String(error)}`);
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
