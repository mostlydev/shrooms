import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { createAsyncProcessSnapshotInspector } from "../src/process-utils.js";
import { TransientStartError } from "../src/server/adapter.js";
import { ClaudeAdapter } from "../src/server/adapters/claude.js";
import { Server } from "../src/server/daemon.js";
import { sendIntakePoke } from "../src/server/intake.js";
import { prepareServerRoot } from "../src/server/root.js";
import { processLivenessFromInspector, runServer, serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { TalkingStickService } from "../src/service.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("createAsyncProcessSnapshotInspector parses POSIX table, fails closed on timeout/newly-spawned PIDs, detects dead PIDs immediately, and coalesces concurrent refreshes", async () => {
  let execCalls = 0;
  let releaseRefresh!: (out: string) => void;
  let mode: "deferred" | "fail" = "deferred";
  const alivePids = new Set([101, 202, 303]);

  const inspector = createAsyncProcessSnapshotInspector({
    platform: "darwin",
    processExists: pid => alivePids.has(pid),
    execFileAsync: () => {
      execCalls++;
      if (mode === "fail") return Promise.reject(new Error("ps timed out"));
      return new Promise<string>(resolve => { releaseRefresh = resolve; });
    }
  });

  // Before first refresh: live PID fails closed to undefined (unknown), dead PID is null (gone).
  expect(inspector.lastRefreshOk()).toBe(false);
  expect(inspector.inspect(101)).toBeUndefined();
  expect(inspector.inspect(999)).toBeNull();

  // Concurrent refresh() calls coalesce into a single async ps invocation.
  const r1 = inspector.refresh();
  const r2 = inspector.refresh();
  expect(execCalls).toBe(1);
  releaseRefresh([
    "  101     1 Mon Dec 28 15:30:00 2026 /usr/bin/node worker-a",
    "  202   101 Mon Dec 28 15:31:00 2026 /usr/bin/node worker-b --flag"
  ].join("\n"));
  expect(await Promise.all([r1, r2])).toEqual([true, true]);
  expect(inspector.lastRefreshOk()).toBe(true);

  const liveness = processLivenessFromInspector(inspector);
  expect(inspector.inspect(101)).toEqual({
    pid: 101, ppid: 1, startTime: "Mon Dec 28 15:30:00 2026", command: "/usr/bin/node worker-a"
  });
  expect(liveness(101, "Mon Dec 28 15:30:00 2026")).toBe("alive");
  expect(liveness(101, "Mon Dec 28 14:00:00 2026")).toBe("gone");

  // Newly spawned PID (alive right now, absent from snapshot) fails closed to undefined -> "unknown", NEVER "gone".
  expect(inspector.inspect(303)).toBeUndefined();
  expect(liveness(303, "Mon Dec 28 15:32:00 2026")).toBe("unknown");

  // Process that exited after refresh is immediately detected as gone via exists(pid) === false.
  alivePids.delete(202);
  expect(inspector.inspect(202)).toBeNull();
  expect(liveness(202, "Mon Dec 28 15:31:00 2026")).toBe("gone");

  // A failed/timed-out refresh fails closed to unknown for live PIDs without throwing.
  mode = "fail";
  expect(await inspector.refresh()).toBe(false);
  expect(inspector.lastRefreshOk()).toBe(false);
  expect(inspector.inspect(101)).toBeUndefined();
  expect(liveness(101, "Mon Dec 28 15:30:00 2026")).toBe("unknown");
  expect(liveness(202, "Mon Dec 28 15:31:00 2026")).toBe("gone");
});

test("hung async ps probe does not stall intake admission (<250 ms p99) during real runServer tick", async () => {
  const dir = makeTempDir("tt-g69-intake-");
  const dataDir = path.join(dir, "data");
  const serverDir = path.join(dir, "server");
  const prevServerDir = process.env.TT_SERVER_STATE_DIR;
  process.env.TT_SERVER_STATE_DIR = serverDir;
  cleanup.push(() => {
    if (prevServerDir === undefined) delete process.env.TT_SERVER_STATE_DIR;
    else process.env.TT_SERVER_STATE_DIR = prevServerDir;
  });

  let refreshCount = 0;
  let releaseSecondRefresh!: () => void;
  let secondRefreshStarted!: () => void;
  const secondRefreshReady = new Promise<void>(resolve => { secondRefreshStarted = resolve; });

  const asyncInspector = createAsyncProcessSnapshotInspector({
    platform: "darwin",
    processExists: pid => pid === process.pid,
    execFileAsync: async () => {
      refreshCount++;
      // Refresh #1 is startup before lock; Refresh #2 is inside tick() after intake is listening!
      if (refreshCount === 2) {
        secondRefreshStarted();
        await new Promise<void>(resolve => { releaseSecondRefresh = resolve; });
      }
      return `${process.pid} 1 Mon Dec 28 15:30:00 2026 node daemon\n`;
    }
  });

  const abort = new AbortController();
  const logs: string[] = [];
  const serverPromise = runServer({
    dataDir,
    adapters: { claude: new FakeAdapter() },
    signal: abort.signal,
    tickIntervalMs: 60_000,
    asyncProcessInspector: asyncInspector,
    env: { ...process.env, TT_SERVER_STATE_DIR: serverDir },
    tmpRoot: path.join(dir, "tmp"),
    log: line => logs.push(line)
  });

  try {
    await secondRefreshReady;
    const lock = JSON.parse(fs.readFileSync(serverPaths(prepareServerRoot(dataDir, { ...process.env, TT_SERVER_STATE_DIR: serverDir }).dir).lock, "utf8")) as { socket_path: string };
    expect(lock.socket_path).toBeTruthy();

    // While tick()'s async ps probe is completely hung, send 10 concurrent intake pokes over the real Unix socket.
    const latencies: number[] = [];
    await Promise.all(Array.from({ length: 10 }, async () => {
      const start = performance.now();
      const ok = await sendIntakePoke(lock.socket_path, 1_500);
      latencies.push(performance.now() - start);
      expect(ok).toBe(true);
    }));
    expect(Math.max(...latencies)).toBeLessThan(250);
  } finally {
    releaseSecondRefresh?.();
    abort.abort();
    await serverPromise;
  }
});

test("a wedged worker probe does not block sibling reconciliation or stack overlapping reconciles on later ticks", async () => {
  const dir = makeTempDir("tt-g69-contain-");
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const store = new ServerStore(path.join(dir, "server.sqlite"));
  cleanup.push(() => store.close());

  let probeCallsA = 0;
  let releaseProbeA!: () => void;
  const probeAGate = new Promise<void>(resolve => { releaseProbeA = resolve; });

  const adapter = new FakeAdapter();
  const origStart = adapter.start.bind(adapter);
  adapter.start = async (...args: Parameters<typeof origStart>) => {
    const handle = await origStart(...args);
    if (args[0].worker_id === "w-a-wedged") {
      handle.probe = async () => {
        probeCallsA++;
        await probeAGate;
        return "alive";
      };
    }
    return handle;
  };

  let clock = Date.parse("2026-12-28T21:00:00.000Z");
  const server = new Server({
    store,
    adapters: { claude: adapter },
    processLiveness: () => "gone",
    now: () => new Date(clock),
    tickWaitMs: 40,
    probeTimeoutMs: 25
  });
  store.addWorker({ worker_id: "w-a-wedged", harness: "claude", cwd: project, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", new Date(clock).toISOString());
  store.addWorker({ worker_id: "w-b-healthy", harness: "claude", cwd: project, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", new Date(clock).toISOString());
  server.reconcileStartup();

  // Tick 1 starts w-a-wedged.
  await server.tick();
  expect(store.latestGeneration("w-a-wedged")?.state).toBe("idle");

  // Tick 2: w-a-wedged's probe hangs past BOTH probeTimeoutMs (25 ms) and tickWaitMs (40 ms), while w-b-healthy STILL starts!
  clock += 3_500;
  await server.tick();
  expect(probeCallsA).toBe(1);
  expect(store.latestGeneration("w-b-healthy")?.state).toBe("idle");

  // Wait past probeTimeoutMs so bounded() has already timed out while underlying handle.probe() is STILL wedged!
  await new Promise(resolve => setTimeout(resolve, 60));

  // Tick 3 while w-a-wedged's first probe is STILL wedged past probeTimeoutMs: MUST NOT overlap!
  clock += 3_500;
  const t3Start = performance.now();
  await server.tick();
  expect(performance.now() - t3Start).toBeLessThan(200);
  expect(probeCallsA).toBe(1);

  // Replacement handle on restart CAN probe immediately even while the old wedged handle has not settled yet.
  let replacementProbes = 0;
  adapter.start = async (...args: Parameters<typeof origStart>) => {
    const handle = await origStart(...args);
    if (args[0].worker_id === "w-a-wedged") {
      handle.probe = async () => {
        replacementProbes++;
        return "alive";
      };
    }
    return handle;
  };
  store.requestRestart("w-a-wedged", false, "human:op", new Date(clock).toISOString());
  await server.tick(); // stops old wedged handle
  clock += 3_500;
  await server.tick(); // starts replacement handle
  clock += 3_500;
  await server.tick(); // probes replacement handle immediately!
  expect(replacementProbes).toBeGreaterThanOrEqual(1);
  expect(probeCallsA).toBe(1);

  // Clean up old wedged promise.
  releaseProbeA();
  await new Promise(resolve => setImmediate(resolve));

  await server.shutdown();
});

test("reapGuards verifies fresh uncached identity before signaling SIGTERM and refuses reused PIDs", async () => {
  const dir = makeTempDir("tt-g69-guard-");
  const store = new ServerStore(path.join(dir, "server.sqlite"));
  cleanup.push(() => store.close());

  const signals: Array<{ pid: number; signal: string }> = [];
  let freshChecks = 0;
  let freshStartTime = "Mon Dec 28 16:00:00 2026"; // PID reused with a NEW start time!
  const staleSnapshotInspector = {
    inspect: (pid: number) => pid === 4242
      ? { pid: 4242, ppid: 1, startTime: "Mon Dec 28 15:00:00 2026", command: "node guard" }
      : null
  };
  const freshSignalInspector = {
    inspect: (pid: number) => {
      freshChecks++;
      return pid === 4242
        ? { pid: 4242, ppid: 1, startTime: freshStartTime, command: "node unrelated-reused" }
        : null;
    }
  };

  const server = new Server({
    store,
    adapters: { claude: new FakeAdapter() },
    processLiveness: () => "gone",
    socketPath: path.join(dir, "intake.sock"),
    guardInspector: staleSnapshotInspector,
    guardSignalInspector: freshSignalInspector,
    guardSignaler: { kill: (pid, signal) => { signals.push({ pid, signal }); } },
    bridge: {
      releasedGuards: () => [{
        room_id: "r1", agent_id: "claude:1", pid: 4242, process_started_at: "Mon Dec 28 15:00:00 2026"
      }]
    } as unknown as ConstructorParameters<typeof Server>[0]["bridge"]
  });
  server.reconcileStartup();

  // Stale snapshot claims old startTime + ppid=1, but fresh uncached check sees reused PID -> MUST NOT signal!
  await server.tick();
  expect(freshChecks).toBe(1);
  expect(signals).toHaveLength(0);

  // When fresh uncached check confirms the exact recorded startTime, SIGTERM is authorized.
  freshStartTime = "Mon Dec 28 15:00:00 2026";
  await server.tick();
  expect(freshChecks).toBe(2);
  expect(signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);

  await server.shutdown();
});

test("a wedged maintenance sweep times out cleanly without stalling subsequent ticks or piling up overlapping runs", async () => {
  const dir = makeTempDir("tt-g69-maint-");
  const dataDir = path.join(dir, "data");
  const serverDir = path.join(dir, "server");
  const service = new TalkingStickService({ dataDir, hostId: "test-host" });
  cleanup.push(() => service.close());

  let keeperSweepCalls = 0;
  let releaseKeeperSweep!: () => void;
  const keeperSweepGate = new Promise<void>(resolve => { releaseKeeperSweep = resolve; });
  service.flushRecoverableKeeperDeliveries = async () => {
    keeperSweepCalls++;
    await keeperSweepGate;
    return {
      dispatched_notices: 0,
      dispatched_replies: 0,
      superseded_notices: 0,
      superseded_replies: 0,
      deferred_settled: 0,
      mismatch_keepers: [],
      failed_dispatches: []
    };
  };

  let wakeFlushCalls = 0;
  service.flushServerWakes = async () => {
    wakeFlushCalls++;
    return 0;
  };

  const asyncInspector = createAsyncProcessSnapshotInspector({
    platform: "darwin",
    processExists: pid => pid === process.pid,
    execFileAsync: async () => `${process.pid} 1 Mon Dec 28 15:30:00 2026 node daemon\n`
  });

  const abort = new AbortController();
  const logs: string[] = [];
  const serverPromise = runServer({
    dataDir,
    service,
    adapters: { claude: new FakeAdapter() },
    signal: abort.signal,
    tickIntervalMs: 60,
    maintenanceTimeoutMs: 40,
    asyncProcessInspector: asyncInspector,
    env: { ...process.env, TT_SERVER_STATE_DIR: serverDir },
    tmpRoot: path.join(dir, "tmp"),
    log: line => logs.push(line)
  });

  try {
    // Wait long enough for at least 3 ticks while flushRecoverableKeeperDeliveries stays wedged.
    const deadline = Date.now() + 2_000;
    while (wakeFlushCalls < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    // Sibling maintenance step (flushServerWakes) kept running on subsequent ticks!
    expect(wakeFlushCalls).toBeGreaterThanOrEqual(2);
    // The wedged sweep was NOT launched a second time while still in flight!
    expect(keeperSweepCalls).toBe(1);
    expect(logs.some(line => line.includes("keeper delivery sweep failed") && line.includes("timed out"))).toBe(true);
  } finally {
    releaseKeeperSweep?.();
    abort.abort();
    await serverPromise;
  }
});

test.skipIf(process.platform === "win32")("built-in adapter handle.probe() uses injected async processInspector with zero sync ps during server.tick()", async () => {
  const dir = makeTempDir("tt-g69-adapter-probe-");
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const store = new ServerStore(path.join(dir, "server.sqlite"));
  cleanup.push(() => store.close());

  const inspectedPids: number[] = [];
  let spawnedPid = 0;
  let spawnedStartTime = "";
  const snapshotInspector = {
    inspect(pid: number) {
      inspectedPids.push(pid);
      if (pid === spawnedPid) {
        return { pid, ppid: process.pid, startTime: spawnedStartTime, command: "node claude-stream" };
      }
      return null;
    }
  };

  const claudeAdapter = new ClaudeAdapter({
    command: process.execPath,
    argsPrefix: [fileURLToPath(new URL("./fixtures/claude-stream.cjs", import.meta.url))],
    requestTimeoutMs: 500,
    startTimeoutMs: 3_000,
    readAuthStatus: async () => ({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }),
    processInspector: snapshotInspector
  });

  let clock = Date.parse("2026-12-28T21:10:00.000Z");
  const server = new Server({
    store,
    adapters: { claude: claudeAdapter },
    processLiveness: processLivenessFromInspector(snapshotInspector),
    now: () => new Date(clock)
  });
  store.addWorker({
    worker_id: "w-claude-async",
    harness: "claude",
    cwd: project,
    permissions: { harness: "claude", mode: "default" },
    env: [{ name: "FIXTURE_MODE", from: "literal", value: "normal" }]
  }, "human:op", new Date(clock).toISOString());
  server.reconcileStartup();

  // Tick 1: starts the real child fixture (spawn reads startTime once at spawn).
  await server.tick();
  const gen1 = store.latestGeneration("w-claude-async");
  expect(gen1?.state).toBe("idle");
  expect(gen1?.pid).toBeTruthy();
  expect(gen1?.process_started_at).toBeTruthy();
  spawnedPid = gen1!.pid!;
  spawnedStartTime = gen1!.process_started_at!;

  // Tick 2 with PATH stripped so any synchronous `execFileSync("ps", ...)` would fail immediately.
  const prevPath = process.env.PATH;
  process.env.PATH = "";
  try {
    clock += 5_000;
    inspectedPids.length = 0;
    await server.tick();
    expect(inspectedPids).toContain(spawnedPid);
    expect(store.latestGeneration("w-claude-async")?.state).toBe("idle");
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    await server.shutdown();
  }
});

test("failed-start child uses fresh childProcessLiveness so a live child holds as prior_generation_alive even when absent from pre-tick snapshot", async () => {
  const dir = makeTempDir("tt-g69-child-live-");
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const store = new ServerStore(path.join(dir, "server.sqlite"));
  cleanup.push(() => store.close());

  const adapter = new FakeAdapter();
  adapter.start = async (_spec, _gen, onSpawn) => {
    onSpawn({ pid: 77777, processStartedAt: "Mon Dec 28 21:20:00 2026", pgid: 77777 });
    throw new TransientStartError("start_timeout", "handshake timed out while child survived");
  };

  let freshCalls = 0;
  const server = new Server({
    store,
    adapters: { claude: adapter },
    // Pre-tick snapshot does not contain the newly-spawned PID -> unknown.
    processLiveness: () => "unknown",
    // Fresh check confirms the newly-spawned child is actually alive.
    childProcessLiveness: (pid, startedAt) => {
      freshCalls++;
      return pid === 77777 && startedAt === "Mon Dec 28 21:20:00 2026" ? "alive" : "gone";
    }
  });
  store.addWorker({
    worker_id: "w-surviving-child",
    harness: "claude",
    cwd: project,
    permissions: { harness: "claude", mode: "default" },
    env: []
  }, "human:op", "2026-12-28T21:20:00.000Z");
  server.reconcileStartup();

  await server.tick();
  expect(freshCalls).toBe(1);
  expect(store.worker("w-surviving-child")?.hold_reason).toBe("prior_generation_alive");
  await server.shutdown();
});

test("runServer retries startup asyncInspector.refresh() once if the first refresh fails before reconcileStartup", async () => {
  const dir = makeTempDir("tt-g69-startup-retry-");
  const dataDir = path.join(dir, "data");
  const serverDir = path.join(dir, "server");
  const project = path.join(dir, "project");
  fs.mkdirSync(project);

  // Seed a recorded prior generation for a live PID (our own PID with a mismatched startTime -> proven gone only if refresh succeeds).
  const root = prepareServerRoot(dataDir, { ...process.env, TT_SERVER_STATE_DIR: serverDir });
  const paths = serverPaths(root.dir);
  const seedStore = new ServerStore(paths.database);
  seedStore.addWorker({
    worker_id: "w-prior",
    harness: "claude",
    cwd: project,
    permissions: { harness: "claude", mode: "default" },
    env: []
  }, "human:op", "2026-12-28T20:00:00.000Z");
  seedStore.recordGeneration({
    worker_id: "w-prior",
    generation: 1,
    pid: process.pid,
    process_started_at: "Mon Dec 28 10:00:00 2026",
    pgid: process.pid,
    session_id: null,
    state: "idle",
    started_at: "2026-12-28T20:00:00.000Z",
    host_boot_id: null
  });
  seedStore.close();

  let refreshAttempts = 0;
  const asyncInspector = createAsyncProcessSnapshotInspector({
    platform: "darwin",
    processExists: pid => pid === process.pid,
    execFileAsync: async () => {
      refreshAttempts++;
      if (refreshAttempts === 1) throw new Error("transient boot ps timeout");
      return `${process.pid} 1 Mon Dec 28 21:00:00 2026 node daemon\n`;
    }
  });

  const abort = new AbortController();
  const logs: string[] = [];
  const serverPromise = runServer({
    dataDir,
    adapters: { claude: new FakeAdapter() },
    signal: abort.signal,
    tickIntervalMs: 60_000,
    asyncProcessInspector: asyncInspector,
    env: { ...process.env, TT_SERVER_STATE_DIR: serverDir },
    tmpRoot: path.join(dir, "tmp"),
    log: line => logs.push(line)
  });

  try {
    const deadline = Date.now() + 5_000;
    while (!logs.some(l => l.includes("server running")) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(refreshAttempts).toBeGreaterThanOrEqual(2);
    expect(logs.some(l => l.includes("initial process snapshot failed; retrying once"))).toBe(true);
    // Because the retry succeeded before reconcileStartup, generation 1 (mismatched startTime) was proven gone instead of held as prior_generation_unknown!
    const checkStore = new ServerStore(paths.database);
    try {
      expect(checkStore.worker("w-prior")?.hold_reason).toBeNull();
    } finally {
      checkStore.close();
    }
  } finally {
    abort.abort();
    await serverPromise;
  }
});

test.skipIf(process.platform === "win32")("failed ps refresh skips live probes and keeps idle workers deliverable without waiting for a good refresh", async () => {
  const dir = makeTempDir("tt-g69-failed-refresh-");
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const store = new ServerStore(path.join(dir, "server.sqlite"));
  cleanup.push(() => store.close());

  let failRefresh = false;
  const spawned = new Map<number, string>();
  const asyncInspector = createAsyncProcessSnapshotInspector({
    platform: "darwin",
    processExists: pid => spawned.has(pid),
    execFileAsync: async () => {
      if (failRefresh) throw new Error("ps timed out");
      return [...spawned.entries()].map(([pid, started]) => `${pid} ${process.pid} ${started} node claude-stream`).join("\n");
    }
  });

  const deliveryTokens = new Map<string, string>();
  const claudeAdapter = new ClaudeAdapter({
    command: process.execPath,
    argsPrefix: [fileURLToPath(new URL("./fixtures/claude-stream.cjs", import.meta.url))],
    requestTimeoutMs: 500,
    startTimeoutMs: 3_000,
    readAuthStatus: async () => ({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }),
    processInspector: asyncInspector
  });
  const origClaudeStart = claudeAdapter.start.bind(claudeAdapter);
  claudeAdapter.start = async (spec, generation, onSpawn, signal) => {
    if (spec.server_env?.TT_SERVER_TOKEN) deliveryTokens.set(spec.worker_id, spec.server_env.TT_SERVER_TOKEN);
    return origClaudeStart(spec, generation, onSpawn, signal);
  };

  let clock = Date.parse("2026-12-28T21:30:00.000Z");
  const server = new Server({
    store,
    adapters: { claude: claudeAdapter },
    socketPath: path.join(dir, "intake.sock"),
    bridge: {
      fence: () => ({ status: "ok" }),
      recover: () => ({ recovered: [], refused: [] }),
      sessionStarted: () => {},
      lostSessions: () => [],
      isEnrolled: () => true
    } as unknown as ConstructorParameters<typeof Server>[0]["bridge"],
    processLiveness: processLivenessFromInspector(asyncInspector),
    processSnapshotOk: () => asyncInspector.lastRefreshOk(),
    now: () => new Date(clock)
  });
  for (const id of ["w-idle-1", "w-idle-2"]) {
    store.addWorker({
      worker_id: id,
      harness: "claude",
      cwd: project,
      permissions: { harness: "claude", mode: "default" },
      env: [{ name: "FIXTURE_MODE", from: "literal", value: "normal" }]
    }, "human:op", new Date(clock).toISOString());
  }
  server.reconcileStartup();

  try {
    // Start both idle workers across two staggered ticks, then run one good refresh + tick.
    await server.tick();
    clock += 3_500;
    await server.tick();
    for (const id of ["w-idle-1", "w-idle-2"]) {
      const gen = store.latestGeneration(id);
      expect(gen?.state).toBe("idle");
      spawned.set(gen!.pid!, gen!.process_started_at!);
    }
    expect(await asyncInspector.refresh()).toBe(true);
    clock += 3_500;
    await server.tick();
    expect(store.latestGeneration("w-idle-1")?.state).toBe("idle");
    expect(store.latestGeneration("w-idle-2")?.state).toBe("idle");

    // Now the next refresh fails/times out: lastRefreshOk() becomes false.
    failRefresh = true;
    expect(await asyncInspector.refresh()).toBe(false);
    expect(asyncInspector.lastRefreshOk()).toBe(false);

    // Run a tick with the failed refresh, then queue a message for each idle worker.
    clock += 3_500;
    await server.tick();
    expect(store.latestGeneration("w-idle-1")?.state).toBe("idle");
    expect(store.latestGeneration("w-idle-2")?.state).toBe("idle");

    const r1 = server.acceptIntake({
      type: "deliver",
      worker_id: "w-idle-1",
      generation: 1,
      token: deliveryTokens.get("w-idle-1")!,
      batch_token: "batch-failed-refresh-1",
      text: "hello one"
    });
    const r2 = server.acceptIntake({
      type: "deliver",
      worker_id: "w-idle-2",
      generation: 1,
      token: deliveryTokens.get("w-idle-2")!,
      batch_token: "batch-failed-refresh-2",
      text: "hello two"
    });
    expect(r1).toEqual({ outcome: "queued" });
    expect(r2).toEqual({ outcome: "queued" });

    // Both queued messages are delivered without waiting for a good refresh!
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const i1 = store.inputForBatch("batch-failed-refresh-1")?.state;
      const i2 = store.inputForBatch("batch-failed-refresh-2")?.state;
      if (i1 === "completed" && i2 === "completed") break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(store.latestGeneration("w-idle-1")?.state).not.toBe("unknown");
    expect(store.latestGeneration("w-idle-2")?.state).not.toBe("unknown");
    expect(store.inputForBatch("batch-failed-refresh-1")?.state).toBe("completed");
    expect(store.inputForBatch("batch-failed-refresh-2")?.state).toBe("completed");
  } finally {
    await server.shutdown();
  }
});
