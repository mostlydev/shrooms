import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { openSqlite } from "../src/sqlite.js";
import { withImmediateTransaction } from "../src/db.js";
import { Server, acquireServerOwnerLock } from "../src/server/daemon.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { removeStoppedWorker, requestWorkerControl } from "../src/server/worker-control.js";
import { workerTurnLogPath } from "../src/server/turn-log.js";
import { serverPaths } from "../src/server/run.js";
import { handleServerCommand } from "../src/cli/server-commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { prepareServerRoot } from "../src/server/root.js";
import { TalkingStickService } from "../src/service.js";
import type { HarnessAdapter, SpawnedProcess, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";

const OP = "human:operator";
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function makeTempDir(prefix = "tt-issue-601-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function workerSpec(workerId: string, cwd: string, extra: Partial<WorkerSpec> = {}): WorkerSpec {
  return {
    worker_id: workerId,
    harness: "claude",
    cwd,
    permissions: { harness: "claude", mode: "default" },
    env: [],
    ...extra
  };
}

class ControlledAdapter implements HarnessAdapter {
  readonly harness = "claude" as const;
  startCalls = 0;
  onStart?: (spec: WorkerSpec, generation: number, onSpawn: (p: SpawnedProcess) => void, signal?: AbortSignal) => Promise<WorkerHandle>;
  capabilities() {
    return { prompt: true, steer: false, resume: true, interrupt: true, approvals: false };
  }
  async start(spec: WorkerSpec, generation: number, onSpawn: (p: SpawnedProcess) => void, signal?: AbortSignal): Promise<WorkerHandle> {
    this.startCalls += 1;
    if (this.onStart) return this.onStart(spec, generation, onSpawn, signal);
    const child: SpawnedProcess = { pid: 5000 + generation, processStartedAt: `start-${generation}`, pgid: 5000 + generation };
    onSpawn(child);
    return {
      ...child,
      generation,
      sessionId: () => `sess-${generation}`,
      submit: async () => "accepted",
      interrupt: async () => "not_busy",
      answerApproval: async () => {},
      stop: async () => {},
      probe: async () => "alive",
      onEvent: () => {}
    };
  }
}

describe("issue #601: rollback error preservation and safe pid-less starting removal", () => {
  test("withImmediateTransaction preserves the original SQLite failure when SQLite already rolled back or ROLLBACK fails", () => {
    const dir = makeTempDir();
    const db = openSqlite(path.join(dir, "tx.sqlite"));
    cleanup.push(() => db.close());
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL ON CONFLICT ROLLBACK)");

    // 1. Real SQLite ON CONFLICT ROLLBACK automatically ends the transaction before the JS catch runs.
    //    Previously, unconditional ROLLBACK threw "cannot rollback - no transaction is active", masking NOT NULL.
    expect(() =>
      withImmediateTransaction(db, () => {
        db.prepare("INSERT INTO items (id, val) VALUES (1, 'ok')").run();
        db.prepare("INSERT INTO items (id, val) VALUES (2, NULL)").run();
      })
    ).toThrow(/NOT NULL constraint failed: items\.val/);
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 0 });

    // 2. If ROLLBACK itself throws while inTransaction is true (e.g. disk full / I/O error), original error still wins.
    const origError = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    const fakeDb = {
      inTransaction: true,
      prepare(sql: string) {
        return {
          run() {
            if (sql === "COMMIT") throw origError;
            if (sql === "ROLLBACK") throw new Error("cannot rollback - no transaction is active");
            return { changes: 0, lastInsertRowid: 0 };
          }
        };
      }
    } as unknown as Parameters<typeof withImmediateTransaction>[0];

    expect(() => withImmediateTransaction(fakeDb, () => "ok")).toThrow("database or disk is full");
  });

  test("pre-spawn SQLite failure in Server.start() rolls back the starting generation instead of stranding a pid-less row", async () => {
    const dir = makeTempDir();
    const cwd = path.join(dir, "room");
    fs.mkdirSync(cwd);
    const store = new ServerStore(serverDatabasePath(dir));
    cleanup.push(() => store.close());

    store.addWorker(workerSpec("w-full", cwd), OP, "2026-12-24T00:00:00.000Z");

    // Simulate a disk-full failure on the pre-spawn catalog clear right after recordGeneration.
    store.db.exec(`
      CREATE TRIGGER fail_catalog_clear BEFORE UPDATE OF model_catalog_json ON workers
      WHEN NEW.worker_id = 'w-full' AND NEW.model_catalog_json IS NULL
      BEGIN
        SELECT RAISE(ROLLBACK, 'simulated SQLITE_FULL during pre-spawn');
      END;
    `);

    const adapter = new ControlledAdapter();
    const tickLogs: string[] = [];
    const server = new Server({
      store,
      adapters: { claude: adapter },
      processLiveness: () => "gone",
      now: () => new Date("2026-12-24T00:01:00.000Z"),
      log: (line) => tickLogs.push(line)
    });
    server.reconcileStartup();
    await server.tick();

    // Adapter was never invoked, generation rolled back cleanly, and original SQLite failure was logged.
    expect(adapter.startCalls).toBe(0);
    expect(store.liveGenerations()).toEqual([]);
    expect(store.latestGeneration("w-full")).toBeNull();
    expect(tickLogs.some((line) => line.includes("reconcile failed (w-full)") && line.includes("simulated SQLITE_FULL during pre-spawn"))).toBe(true);
  });

  test("previously crashed pid-less starting generation stays fail-closed for running/resume (zero double-spawn) and allows safe stop + remove", async () => {
    const dir = makeTempDir();
    const stateDir = path.join(dir, "state");
    const cwd = path.join(dir, "room");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const store = new ServerStore(serverDatabasePath(dir));
    cleanup.push(() => store.close());

    // Reproduce exact #601 state: gen 1 dead (pid 66166), gen 2 pid-less starting with ended_at IS NULL.
    store.addWorker(workerSpec("w-stuck", cwd), OP, "2026-12-15T20:32:00.000Z");
    store.recordGeneration({
      worker_id: "w-stuck", generation: 1, pid: 66166, process_started_at: "Tue Dec 15 15:32:44 2026",
      pgid: 66166, session_id: "s1", state: "idle", started_at: "2026-12-15T20:32:44.694Z"
    });
    store.endGeneration("w-stuck", 1, "2026-12-15T20:55:32.805Z", { reason: "prior_generation_gone" });
    store.recordGeneration({
      worker_id: "w-stuck", generation: 2, pid: null, process_started_at: null,
      pgid: null, session_id: "s1", state: "starting", started_at: "2026-12-15T21:00:41.595Z"
    });
    const turnLog = workerTurnLogPath(stateDir, "w-stuck");
    fs.mkdirSync(path.dirname(turnLog), { recursive: true });
    fs.writeFileSync(turnLog, "{\"event\":\"old\"}\n");

    const adapter = new ControlledAdapter();
    const server = new Server({
      store,
      adapters: { claude: adapter },
      processLiveness: () => "gone",
      now: () => new Date("2026-12-24T01:00:00.000Z")
    });
    server.reconcileStartup();
    await server.tick();

    // 1. Fail-closed while running: never infer no-process from null PID, never spawn gen 3.
    expect(store.worker("w-stuck")?.hold_reason).toBe("prior_generation_unknown");
    expect(store.generation("w-stuck", 2)?.ended_at).toBeNull();
    expect(adapter.startCalls).toBe(0);

    // 2. Remove is refused while desired === 'running'.
    expect(() => removeStoppedWorker(store, stateDir, "w-stuck", OP, "2026-12-24T01:01:00.000Z"))
      .toThrow(/Stop w-stuck first/);

    // 3. Stop then resume MUST NOT bypass prior_generation_unknown or double-spawn!
    requestWorkerControl(store, "stop", "w-stuck", OP, "2026-12-24T01:02:00.000Z");
    await server.tick();
    expect(store.worker("w-stuck")).toMatchObject({ desired: "stopped", hold_reason: "prior_generation_unknown" });
    expect(store.generation("w-stuck", 2)?.ended_at).toBeNull();

    requestWorkerControl(store, "resume", "w-stuck", OP, "2026-12-24T01:03:00.000Z");
    await server.tick();
    expect(store.worker("w-stuck")).toMatchObject({ desired: "running", hold_reason: "prior_generation_unknown" });
    expect(adapter.startCalls).toBe(0);

    // 4. Stop and remove succeeds cleanly, deleting the worker and turn log and auditing the unverified generation.
    requestWorkerControl(store, "stop", "w-stuck", OP, "2026-12-24T01:04:00.000Z");
    await server.tick();
    removeStoppedWorker(store, stateDir, "w-stuck", OP, "2026-12-24T01:05:00.000Z");
    expect(store.worker("w-stuck")).toBeNull();
    expect(store.liveGenerations()).toEqual([]);
    expect(fs.existsSync(turnLog)).toBe(false);
    const audit = store.db.prepare<[], { detail: string }>(
      "SELECT detail FROM audit WHERE action = 'remove' ORDER BY id DESC LIMIT 1"
    ).get()!;
    expect(JSON.parse(audit.detail)).toEqual({ worker_id: "w-stuck", unverified_starting_generations: [2] });
  });

  test("startup race refuses removal while start is in flight, aborts cleanly on stop, and preserves fence if a child survived", async () => {
    const dir = makeTempDir();
    const stateDir = path.join(dir, "state");
    const cwd = path.join(dir, "room");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const store = new ServerStore(serverDatabasePath(dir));
    cleanup.push(() => store.close());

    // Case A: stop during pre-spawn startup race (no child spawned yet).
    let releasePreSpawnAbort!: () => void;
    let enteredPreSpawn!: () => void;
    const preSpawnEntered = new Promise<void>((r) => { enteredPreSpawn = r; });
    const adapterA = new ControlledAdapter();
    adapterA.onStart = async (_spec, _gen, _onSpawn, signal) => {
      enteredPreSpawn();
      await new Promise<void>((resolve) => {
        releasePreSpawnAbort = resolve;
        signal?.addEventListener("abort", () => {}, { once: true });
      });
      throw new Error("aborted before spawn");
    };

    store.addWorker(workerSpec("w-race-clean", cwd), OP, "2026-12-24T02:00:00.000Z");
    const serverA = new Server({
      store,
      adapters: { claude: adapterA },
      processLiveness: () => "gone",
      tickWaitMs: 30,
      now: () => new Date("2026-12-24T02:00:00.000Z")
    });
    serverA.reconcileStartup();
    const tick1 = serverA.tick();
    await preSpawnEntered;

    // While startup is in flight (pid === null, state === 'starting', hold_reason === null):
    // Stopping and immediately attempting remove MUST be refused!
    requestWorkerControl(store, "stop", "w-race-clean", OP, "2026-12-24T02:00:05.000Z");
    expect(store.worker("w-race-clean")).toMatchObject({ desired: "stopped", hold_reason: null });
    expect(store.latestGeneration("w-race-clean")).toMatchObject({ state: "starting", pid: null, ended_at: null });
    expect(() => removeStoppedWorker(store, stateDir, "w-race-clean", OP, "2026-12-24T02:00:06.000Z"))
      .toThrow(/Stop w-race-clean first/);

    // Daemon tick aborts the in-flight start; once the aborted start settles, generation ends and remove succeeds.
    await tick1;
    const tick2 = serverA.tick();
    releasePreSpawnAbort();
    await tick2;
    expect(store.latestGeneration("w-race-clean")?.ended_at).not.toBeNull();
    removeStoppedWorker(store, stateDir, "w-race-clean", OP, "2026-12-24T02:00:10.000Z");
    expect(store.worker("w-race-clean")).toBeNull();

    // Case B: stop during startup after a child WAS spawned and remains alive -> fence stays and remove stays refused!
    let enteredPostSpawn!: () => void;
    const postSpawnEntered = new Promise<void>((r) => { enteredPostSpawn = r; });
    const adapterB = new ControlledAdapter();
    adapterB.onStart = async (_spec, generation, onSpawn, signal) => {
      onSpawn({ pid: 7777, processStartedAt: "live-child-start", pgid: 7777 });
      enteredPostSpawn();
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted with live child")), { once: true });
      });
      throw new Error("unreachable");
    };

    store.addWorker(workerSpec("w-race-alive", cwd), OP, "2026-12-24T02:01:00.000Z");
    const serverB = new Server({
      store,
      adapters: { claude: adapterB },
      processLiveness: (pid) => (pid === 7777 ? "alive" : "gone"),
      tickWaitMs: 30,
      now: () => new Date("2026-12-24T02:01:00.000Z")
    });
    serverB.reconcileStartup();
    const tickB1 = serverB.tick();
    await postSpawnEntered;
    await tickB1;

    requestWorkerControl(store, "stop", "w-race-alive", OP, "2026-12-24T02:01:05.000Z");
    await serverB.tick();
    await serverB.tick();
    // Child 7777 is still alive, so generation stays open with pid=7777 and removal stays refused.
    expect(store.latestGeneration("w-race-alive")).toMatchObject({ pid: 7777, ended_at: null });
    expect(store.worker("w-race-alive")?.hold_reason).toBe("prior_generation_alive");
    expect(() => removeStoppedWorker(store, stateDir, "w-race-alive", OP, "2026-12-24T02:01:10.000Z", undefined, { daemonRunning: false }))
      .toThrow(/Stop w-race-alive first/);
  });

  test("remove refuses recorded-PID unknown generations, allows stopped CLI removal when daemon is gone, and portal enables Remove only for held prior starts", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const cwd = fs.realpathSync(fs.mkdirSync(path.join(dir, "room"), { recursive: true }) ?? path.join(dir, "room"));
    fs.mkdirSync(dataDir, { recursive: true });

    const service = new TalkingStickService({ dataDir, hostId: "fixture-host" });
    cleanup.push(() => service.close());
    const room = service.openRoom({ context_path: cwd });

    const serverRoot = prepareServerRoot(dataDir);
    const serverDir = serverRoot.dir;
    const paths = serverPaths(serverDir);
    const store = new ServerStore(paths.database);
    cleanup.push(() => store.close());

    // 1. Worker with a real recorded PID held as prior_generation_unknown -> MUST NEVER be removed!
    store.addWorker(workerSpec("w-has-pid", cwd), OP, "2026-12-24T03:00:00.000Z");
    store.recordGeneration({
      worker_id: "w-has-pid", generation: 1, pid: 8888, process_started_at: "pid-start",
      pgid: 8888, session_id: "s-pid", state: "starting", started_at: "2026-12-24T03:00:01.000Z"
    });
    store.hold("w-has-pid", "prior_generation_unknown", "2026-12-24T03:00:02.000Z");
    store.setDesired("w-has-pid", "stopped", OP, "2026-12-24T03:00:03.000Z");

    expect(() => removeStoppedWorker(store, path.join(serverDir, "state"), "w-has-pid", OP, "2026-12-24T03:00:04.000Z", undefined, { daemonRunning: false }))
      .toThrow(/Stop w-has-pid first/);

    // 2. Worker with pid-less starting generation, unheld (as if daemon crashed before reconcileStartup):
    //    - Refused when lock shows daemon alive (or unknown),
    //    - Allowed via CLI `tt server remove` when lock shows daemon gone!
    store.addWorker(workerSpec("w-dead-daemon", cwd), OP, "2026-12-24T03:01:00.000Z");
    store.recordGeneration({
      worker_id: "w-dead-daemon", generation: 1, pid: null, process_started_at: null,
      pgid: null, session_id: null, state: "starting", started_at: "2026-12-24T03:01:01.000Z"
    });
    store.setDesired("w-dead-daemon", "stopped", OP, "2026-12-24T03:01:02.000Z");

    const lock = acquireServerOwnerLock(
      paths.lock,
      { pid: 99999, process_started_at: "daemon-start", socket_path: null },
      () => "gone"
    );
    cleanup.push(() => lock.release());

    // Portal menu: w-dead-daemon (unheld, pid-less starting) stays disabled ("Still stopping");
    // w-portal-held (held prior_generation_unknown, pid-less starting) enables Remove and hides Start.
    store.addWorker(workerSpec("w-portal-held", cwd), OP, "2026-12-24T03:02:00.000Z");
    store.recordGeneration({
      worker_id: "w-portal-held", generation: 1, pid: null, process_started_at: null,
      pgid: null, session_id: null, state: "starting", started_at: "2026-12-24T03:02:01.000Z"
    });
    store.hold("w-portal-held", "prior_generation_unknown", "2026-12-24T03:02:02.000Z");
    store.setDesired("w-portal-held", "stopped", OP, "2026-12-24T03:02:03.000Z");

    const model = buildPortalSnapshot(
      service,
      { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) },
      OP,
      new Date("2026-12-24T03:03:00.000Z")
    );
    const portalRoom = model.rooms.find((r) => r.id === room.room_id)!;
    const unheldEntry = portalRoom.management_workers.find((w) => w.id === "w-dead-daemon")!;
    const heldEntry = portalRoom.management_workers.find((w) => w.id === "w-portal-held")!;
    expect(unheldEntry.menu.find((m) => m.action === "worker.remove")).toMatchObject({ enabled: false, reason: "Still stopping" });
    expect(heldEntry.menu.find((m) => m.action === "worker.remove")).toMatchObject({ enabled: true, reason: null });
    expect(heldEntry.menu.some((m) => m.action === "worker.resume" || m.action === "worker.restart")).toBe(false);

    // CLI `server remove` refuses w-dead-daemon while daemon lock reads alive or unknown.
    const prevDataDir = process.env.TALKING_STICK_DATA_DIR;
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      process.env.TALKING_STICK_DATA_DIR = dataDir;
      await expect(
        handleServerCommand(parseCommand(["server", "remove", "w-dead-daemon", "--json"]), {
          liveness: () => "alive"
        })
      ).rejects.toThrow(/Stop w-dead-daemon first/);
      await expect(
        handleServerCommand(parseCommand(["server", "remove", "w-dead-daemon", "--json"]), {
          liveness: () => "unknown"
        })
      ).rejects.toThrow(/Stop w-dead-daemon first/);

      // Once the daemon PID is definitely gone, CLI `server remove` removes w-dead-daemon cleanly
      // and prints a note warning that the removed generation never recorded a process ID.
      let cliText = "";
      process.stdout.write = ((chunk: string | Uint8Array) => {
        cliText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      await handleServerCommand(parseCommand(["server", "remove", "w-dead-daemon", "--text"]), {
        liveness: () => "gone"
      });
      expect(store.worker("w-dead-daemon")).toBeNull();
      expect(cliText).toContain("Removed w-dead-daemon.");
      expect(cliText).toContain("never recorded a process ID; check for any leftover process.");
    } finally {
      process.stdout.write = origWrite;
      if (prevDataDir === undefined) delete process.env.TALKING_STICK_DATA_DIR;
      else process.env.TALKING_STICK_DATA_DIR = prevDataDir;
    }
  });

  test("retireStoppedKeeper retires a stopped keeper with a previously crashed pid-less starting generation but keeps recorded-PID unknowns", async () => {
    const dir = makeTempDir();
    const cwd = path.join(dir, "room");
    fs.mkdirSync(cwd, { recursive: true });
    const store = new ServerStore(serverDatabasePath(dir));
    cleanup.push(() => store.close());

    store.addWorker(workerSpec("keeper-stuck", cwd, { keeper: { alias: "stuck-k", remote_control: false } }), OP, "2026-12-24T04:00:00.000Z");
    store.recordGeneration({
      worker_id: "keeper-stuck", generation: 1, pid: null, process_started_at: null,
      pgid: null, session_id: null, state: "starting", started_at: "2026-12-24T04:00:01.000Z"
    });
    store.addWorker(workerSpec("keeper-pid", cwd, { keeper: { alias: "pid-k", remote_control: false } }), OP, "2026-12-24T04:00:00.000Z");
    store.recordGeneration({
      worker_id: "keeper-pid", generation: 1, pid: 7654, process_started_at: "k-start",
      pgid: 7654, session_id: "ks1", state: "starting", started_at: "2026-12-24T04:00:01.000Z"
    });

    const server = new Server({
      store,
      adapters: { claude: new ControlledAdapter() },
      processLiveness: () => "unknown",
      now: () => new Date("2026-12-24T04:01:00.000Z")
    });
    server.reconcileStartup();
    expect(store.worker("keeper-stuck")?.hold_reason).toBe("prior_generation_unknown");
    expect(store.worker("keeper-pid")?.hold_reason).toBe("prior_generation_unknown");

    requestWorkerControl(store, "stop", "keeper-stuck", OP, "2026-12-24T04:01:05.000Z");
    requestWorkerControl(store, "stop", "keeper-pid", OP, "2026-12-24T04:01:05.000Z");
    await server.tick();

    expect(store.worker("keeper-stuck")).toBeNull();
    expect(store.worker("keeper-pid")).not.toBeNull();
  });

  test("failed PID write with surviving child stays held prior_generation_alive, blocks remove and keeper retirement, retries PID persistence, and ends once child exits", async () => {
    const dir = makeTempDir();
    const stateDir = path.join(dir, "state");
    const cwd = path.join(dir, "room");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const store = new ServerStore(serverDatabasePath(dir));
    cleanup.push(() => store.close());

    // Simulate disk-full rejecting the PID write on generations (while allowing generation insert).
    store.db.exec(`
      CREATE TRIGGER fail_pid_write BEFORE UPDATE OF pid ON generations
      WHEN NEW.pid IS NOT NULL
      BEGIN
        SELECT RAISE(ROLLBACK, 'simulated SQLITE_FULL on PID write');
      END;
    `);

    const alivePids = new Set<number>([6101, 6102]);
    const pidByWorker: Record<string, number> = {
      "w-live-unrec": 6101,
      "keeper-live-unrec": 6102
    };
    const adapter = new ControlledAdapter();
    adapter.onStart = async (spec, _gen, onSpawn) => {
      const pid = pidByWorker[spec.worker_id]!;
      onSpawn({ pid, processStartedAt: `start-${pid}`, pgid: pid });
      throw new Error("unreachable");
    };

    let nowMs = Date.parse("2026-12-24T05:00:00.000Z");
    const server = new Server({
      store,
      adapters: { claude: adapter },
      processLiveness: (pid) => (alivePids.has(pid) ? "alive" : "gone"),
      now: () => new Date(nowMs)
    });
    server.reconcileStartup();

    // 1. Ordinary worker: spawn succeeds, PID write throws, child 6101 survives.
    store.addWorker(workerSpec("w-live-unrec", cwd), OP, "2026-12-24T05:00:00.000Z");
    await server.tick();
    await server.tick();

    // Must be held as prior_generation_alive (NOT prior_generation_unknown!), blocking external removeStoppedWorker!
    expect(store.worker("w-live-unrec")?.hold_reason).toBe("prior_generation_alive");
    expect(store.latestGeneration("w-live-unrec")).toMatchObject({ state: "starting", pid: null, ended_at: null });
    requestWorkerControl(store, "stop", "w-live-unrec", OP, "2026-12-24T05:00:05.000Z");
    await server.tick();
    expect(store.worker("w-live-unrec")?.hold_reason).toBe("prior_generation_alive");
    expect(() => removeStoppedWorker(store, stateDir, "w-live-unrec", OP, "2026-12-24T05:00:06.000Z"))
      .toThrow(/Stop w-live-unrec first/);

    // 2. Keeper worker: spawn succeeds, PID write throws, child 6102 survives -> retireStoppedKeeper MUST NOT delete it!
    nowMs = Date.parse("2026-12-24T05:01:00.000Z");
    store.addWorker(workerSpec("keeper-live-unrec", cwd, { keeper: { alias: "live-k", remote_control: false } }), OP, "2026-12-24T05:01:00.000Z");
    await server.tick();
    await server.tick();
    expect(store.worker("keeper-live-unrec")?.hold_reason).toBe("prior_generation_alive");
    requestWorkerControl(store, "stop", "keeper-live-unrec", OP, "2026-12-24T05:01:05.000Z");
    await server.tick();
    expect(store.worker("keeper-live-unrec")).not.toBeNull();
    expect(store.worker("keeper-live-unrec")?.hold_reason).toBe("prior_generation_alive");

    // 2b. Even if a fresh Server instance restarts before disk space returns, it MUST NOT downgrade
    //     prior_generation_alive to prior_generation_unknown or auto-retire the stopped keeper!
    const restartedServer = new Server({
      store,
      adapters: { claude: new ControlledAdapter() },
      processLiveness: () => "unknown",
      now: () => new Date("2026-12-24T05:01:30.000Z")
    });
    restartedServer.reconcileStartup();
    await restartedServer.tick();
    expect(store.worker("w-live-unrec")?.hold_reason).toBe("prior_generation_alive");
    expect(store.worker("keeper-live-unrec")).not.toBeNull();
    expect(store.worker("keeper-live-unrec")?.hold_reason).toBe("prior_generation_alive");

    // 3. Disk space returns (drop trigger): original daemon retries and persists real PIDs 6101 and 6102 into server.sqlite!
    store.db.exec("DROP TRIGGER fail_pid_write;");
    nowMs = Date.parse("2026-12-24T05:02:00.000Z");
    await server.tick();
    expect(store.latestGeneration("w-live-unrec")).toMatchObject({ pid: 6101, pgid: 6101, process_started_at: "start-6101", ended_at: null });
    expect(store.latestGeneration("keeper-live-unrec")).toMatchObject({ pid: 6102, pgid: 6102, process_started_at: "start-6102", ended_at: null });
    // Still alive -> removal and keeper retirement still refuse.
    expect(() => removeStoppedWorker(store, stateDir, "w-live-unrec", OP, "2026-12-24T05:02:00.000Z"))
      .toThrow(/Stop w-live-unrec first/);
    expect(store.worker("keeper-live-unrec")).not.toBeNull();

    // 4. Once both children exit, generations close cleanly, ordinary worker removes, and keeper retires!
    alivePids.clear();
    nowMs = Date.parse("2026-12-24T05:03:00.000Z");
    await server.tick();
    expect(store.latestGeneration("w-live-unrec")?.ended_at).not.toBeNull();
    removeStoppedWorker(store, stateDir, "w-live-unrec", OP, "2026-12-24T05:03:00.000Z");
    expect(store.worker("w-live-unrec")).toBeNull();
    expect(store.worker("keeper-live-unrec")).toBeNull();
  });
});
