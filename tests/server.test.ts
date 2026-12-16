import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { Server, acquireOwnerLock, CRASH_LIMIT } from "../src/server/daemon.js";
import { AuthModeError, type WorkerSpec } from "../src/server/adapter.js";
import { ClaudeAdapter } from "../src/server/adapters/claude.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { FakeAdapter } from "./fixtures/server-fake.js";
import type { RoomBridge } from "../src/server/room-bridge.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const bootstrapBridge: RoomBridge = { fence() {}, recover: () => ({ recovered: [], refused: [] }),
  sessionStarted() {}, lostSessions: () => [], isEnrolled: () => true };

function setup(options: { liveness?: (pid: number) => "alive" | "gone" | "unknown" } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-server-"));
  let clock = new Date("2026-10-26T09:00:00.000Z");
  const open = () => {
    const store = new ServerStore(serverDatabasePath(dataDir));
    cleanup.push(() => store.close());
    return store;
  };
  const store = open();
  const adapter = new FakeAdapter("claude");
  let ids = 0;
  const make = (s = store, a = adapter, extra: { codex?: FakeAdapter; tickWaitMs?: number; answerTimeoutMs?: number } = {}) => new Server({
    store: s, adapters: { claude: a, ...(extra.codex ? { codex: extra.codex } : {}) },
    processLiveness: (pid) => options.liveness?.(pid) ?? "gone", now: () => clock, newId: () => `input-${++ids}`,
    ...(extra.tickWaitMs ? { tickWaitMs: extra.tickWaitMs } : {}),
    ...(extra.answerTimeoutMs ? { answerTimeoutMs: extra.answerTimeoutMs } : {}) });
  const server = make();
  server.reconcileStartup();
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const spec: WorkerSpec = { worker_id: "w1", harness: "claude", cwd: dataDir,
    permissions: { harness: "claude", mode: "default" }, env: [{ name: "PATH", from: "inherit" }] };
  const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };
  return { dataDir, store, adapter, server, spec, advance, open, make };
}

describe("the server's store", () => {
  test("is private to the user and keeps env references, not values", () => {
    const { dataDir, store, spec } = setup();
    store.addWorker({ ...spec, env: [{ name: "EDITOR", from: "inherit" }] }, "human:op", "t");
    if (process.platform !== "win32") expect(fs.statSync(serverDatabasePath(dataDir)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(store.worker("w1")!.spec_json).env).toEqual([{ name: "EDITOR", from: "inherit" }]);
  });
});

describe("one-time room enrolment", () => {
  test("bootstraps one native session once, including across a process restart", async () => {
    const { store, adapter, spec } = setup();
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    server.reconcileStartup();
    await server.tick();
    expect(adapter.last.submitted).toHaveLength(1);
    expect(adapter.last.submitted[0].text).toContain("tt join --json");
    expect(store.db.prepare("SELECT source FROM inputs").all()).toEqual([{ source: "bootstrap" }]);
    await server.tick(); expect(adapter.last.submitted).toHaveLength(1);
    adapter.last.emit({ type: "turn_started", native_turn_id: "bootstrap-turn", input_id: adapter.last.submitted[0].input_id });
    adapter.last.emit({ type: "turn_completed", native_turn_id: "bootstrap-turn", outcome: "success" });
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    // Restart after the backoff (the server's clock is real in this test).
    store.setNextStart("w1", null);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.submitted).toHaveLength(0);
    expect(store.db.prepare("SELECT * FROM bootstrap_sessions").all()).toHaveLength(1);
  });
  test("prompts a resumed session again when it is not in the room", async () => {
    const { store, adapter, spec } = setup();
    let enrolled = true;
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: { ...bootstrapBridge, isEnrolled: () => enrolled }, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    server.reconcileStartup();
    await server.tick();
    const first = adapter.last.submitted[0];
    adapter.last.emit({ type: "turn_started", native_turn_id: "enrol", input_id: first.input_id });
    adapter.last.emit({ type: "turn_completed", native_turn_id: "enrol", outcome: "success" });
    expect(store.worker("w1")?.hold_reason).toBeNull();
    enrolled = false;
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(adapter.last.submitted).toHaveLength(1);
    store.setDesired("w1", "stopped", "human:op", "t");
    await server.tick();
    expect(store.latestGeneration("w1")?.ended_at).toBeTruthy();
    store.setDesired("w1", "running", "human:op", "t2");
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.submitted).toHaveLength(1);
    expect(adapter.last.submitted[0].text).toContain("tt join --json");
    expect(store.db.prepare("SELECT source FROM inputs WHERE generation = 2").all()).toEqual([{ source: "bootstrap" }]);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM bootstrap_sessions").get()).toEqual({ n: 1 });
    expect(store.worker("w1")?.hold_reason).toBeNull();
  });
  test("prompts a resumed session again after its enrolment turn was cut short", async () => {
    const { store, adapter, spec } = setup();
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: { ...bootstrapBridge, isEnrolled: () => false }, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    server.reconcileStartup();
    await server.tick();
    const first = adapter.last.submitted[0];
    adapter.last.emit({ type: "turn_started", native_turn_id: "enrol", input_id: first.input_id });
    adapter.last.emit({ type: "turn_completed", native_turn_id: "enrol", outcome: "interrupted" });
    expect(store.worker("w1")?.hold_reason).toBe("bootstrap_failed");
    // The same generation is not prompted twice.
    store.releaseHold("w1", "bootstrap_failed", "t");
    await server.tick();
    expect(adapter.last.submitted).toHaveLength(1);
    store.setDesired("w1", "stopped", "human:op", "t");
    await server.tick();
    expect(store.latestGeneration("w1")?.ended_at).toBeTruthy();
    store.setDesired("w1", "running", "human:op", "t2", true);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.submitted).toHaveLength(1);
    expect(adapter.last.submitted[0].text).toContain("tt join --json");
    expect(store.db.prepare("SELECT source FROM inputs WHERE generation = 2").all()).toEqual([{ source: "bootstrap" }]);
  });
  test("holds a successful bootstrap turn that left the worker outside the room", async () => {
    const { store, adapter, spec } = setup();
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: { ...bootstrapBridge, isEnrolled: () => false }, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    server.reconcileStartup();
    await server.tick();
    const input = adapter.last.submitted[0];
    adapter.last.emit({ type: "turn_started", native_turn_id: "enrol", input_id: input.input_id });
    adapter.last.emit({ type: "turn_completed", native_turn_id: "enrol", outcome: "success" });
    expect(store.worker("w1")?.hold_reason).toBe("bootstrap_failed");
  });

  test("rebinds a new membership before checking whether bootstrap completed", async () => {
    const { store, adapter, spec } = setup();
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    let joined = false;
    let enrolled = false;
    const bridge = { ...bootstrapBridge, isEnrolled: () => enrolled,
      recover: () => {
        enrolled ||= joined;
        return { recovered: [], refused: [] };
      } };
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    server.reconcileStartup();
    await server.tick();
    const input = adapter.last.submitted[0];
    adapter.last.emit({ type: "turn_started", native_turn_id: "enrol", input_id: input.input_id });
    joined = true;
    adapter.last.emit({ type: "turn_completed", native_turn_id: "enrol", outcome: "success" });
    expect(enrolled).toBe(true);
    expect(store.worker("w1")?.hold_reason).toBeNull();
  });

  test("an enrolment reserved before a daemon crash is held, never silently replayed", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    await server.tick();
    expect(store.claimBootstrap("w1", "native-first", "bootstrap-1", 1, "t")).toBe(true);
    expect(store.claimBootstrap("w1", "native-first", "bootstrap-2", 1, "t")).toBe(false);
    expect(store.claimBootstrap("w1", "native-first", "bootstrap-2", 1, "t", { replaceCompleted: true })).toBe(false);
    expect(store.input("bootstrap-2")).toBeNull();
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    const recovered = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    recovered.reconcileStartup();
    expect(store.worker("w1")?.hold_reason).toBe("bootstrap_failed");
    await recovered.tick(); expect(adapter.handles).toHaveLength(1);
  });
  test("does not bootstrap a worker blocked on authentication", async () => {
    const { store, adapter, spec } = setup();
    const start = adapter.start.bind(adapter);
    adapter.start = async (...args) => {
      const handle = await start(...args);
      const listen = handle.onEvent.bind(handle);
      handle.onEvent = listener => { listen(listener); listener({ type: "state", state: "auth_required" }); };
      return handle;
    };
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    server.reconcileStartup(); await server.tick();
    expect(adapter.last.submitted).toEqual([]);
    expect(store.db.prepare("SELECT * FROM bootstrap_sessions").all()).toEqual([]);
    adapter.last.emit({ type: "state", state: "idle" });
    await server.tick();
    expect(adapter.last.submitted).toHaveLength(1);
  });
  test.each(["error", "interrupted", "process_exit"] as const)("holds an enrolment that ends with %s instead of replaying it", async outcome => {
    const { store, adapter, spec } = setup();
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    server.reconcileStartup(); await server.tick();
    const input = adapter.last.submitted[0];
    adapter.last.emit({ type: "turn_started", native_turn_id: "enrol", input_id: input.input_id });
    if (outcome === "process_exit") adapter.last.emit({ type: "exited", code: 1, signal: null });
    else adapter.last.emit({ type: "turn_completed", native_turn_id: "enrol", outcome });
    expect(store.worker("w1")?.hold_reason).toBe("bootstrap_failed");
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(adapter.last.submitted).toHaveLength(1);
    if (outcome !== "process_exit") adapter.last.emit({ type: "exited", code: 0, signal: null });
    const restored = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone" });
    restored.reconcileStartup();
    expect(store.worker("w1")?.hold_reason).toBe("bootstrap_failed");
  });

  // #55580: an operator restart of a generation whose bootstrap never finished must not be
  // stranded by that old generation's bootstrap hold.
  function restartFixture() {
    const { store, adapter, spec } = setup();
    store.addWorker({ ...spec, resume_session_id: "native-first" }, "human:op", "t");
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    server.reconcileStartup();
    const skipped = () => store.db.prepare("SELECT json_extract(detail, '$.reason') AS reason FROM audit WHERE action = 'bootstrap_hold_skipped'")
      .all() as Array<{ reason: string }>;
    return { store, adapter, server, skipped };
  }

  test("an operator restart over an unfinished bootstrap starts the next generation instead of holding", async () => {
    const { store, adapter, server, skipped } = restartFixture();
    await server.tick();
    const first = adapter.last;
    first.emit({ type: "turn_started", native_turn_id: "enrol", input_id: first.submitted[0].input_id });
    store.requestRestart("w1", false, "human:op", "t");
    await server.tick();
    expect(first.stopped).toBe(true);
    expect(store.latestGeneration("w1")?.ended_at).toBeTruthy();
    expect(store.worker("w1")).toMatchObject({ hold_reason: null, restart_next: 1 });
    expect(skipped()).toEqual([{ reason: "restart_pending" }]);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(store.worker("w1")).toMatchObject({ hold_reason: null, restart_next: 0, restart_requested_at: null });
    // The accepted restart moves to its replacement generation, the portal's only evidence of a restart.
    expect(store.generation("w1", 1)?.restart_requested_at).toBeNull();
    expect(store.generation("w1", 2)?.restart_requested_at).toBe("t");
    // The resumed session does not get the uncertain bootstrap prompt a second time.
    expect(adapter.last.submitted).toEqual([]);
    // A daemon restart now does not read generation 1's unfinished bootstrap as the replacement's.
    const recovered = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    recovered.reconcileStartup();
    expect(store.worker("w1")?.hold_reason).toBeNull();
  });

  test("a daemon crash between clearing an accepted restart and recording its replacement does not hold the old bootstrap", async () => {
    const { store, adapter, server } = restartFixture();
    await server.tick();
    const first = adapter.last;
    first.emit({ type: "turn_started", native_turn_id: "enrol", input_id: first.submitted[0].input_id });
    store.requestRestart("w1", false, "human:op", "t");
    await server.tick();
    expect(first.stopped).toBe(true);
    // The next tick clears restart_next just before it records the replacement; the daemon dies in between.
    store.clearRestart("w1");
    expect(store.latestGeneration("w1")?.generation).toBe(1);
    const recovered = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    recovered.reconcileStartup();
    expect(store.worker("w1")).toMatchObject({ hold_reason: null, restart_next: 0, restart_requested_at: "t" });
    await recovered.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(store.generation("w1", 2)?.restart_requested_at).toBe("t");
    expect(adapter.last.submitted).toEqual([]);
  });

  test("restart evidence is set on acceptance and cleared by a stop, so a later start is not shown as a restart", () => {
    const { store, spec } = setup();
    store.addWorker(spec, "human:op", "t0");
    store.recordGeneration({ worker_id: "w1", generation: 1, pid: 1, process_started_at: "t0", pgid: 1, session_id: "s", state: "idle", started_at: "t0" });
    store.requestRestart("w1", false, "human:op", "t1");
    expect(store.worker("w1")).toMatchObject({ restart_next: 1, restart_requested_at: "t1" });
    // A generation recorded while the restart is still pending is not its replacement.
    store.endGeneration("w1", 1, "t2", { reason: "stopped" });
    store.setDesired("w1", "stopped", "human:op", "t3");
    expect(store.worker("w1")).toMatchObject({ restart_next: 0, restart_requested_at: null });
    store.setDesired("w1", "running", "human:op", "t4");
    store.recordGeneration({ worker_id: "w1", generation: 2, pid: 2, process_started_at: "t4", pgid: 2, session_id: "s", state: "idle", started_at: "t4" });
    expect(store.generation("w1", 2)?.restart_requested_at).toBeNull();
  });

  test("a daemon restart keeps a pending operator restart over an unfinished bootstrap", async () => {
    const { store, adapter, server } = restartFixture();
    await server.tick();
    adapter.last.emit({ type: "turn_started", native_turn_id: "enrol", input_id: adapter.last.submitted[0].input_id });
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    store.releaseHold("w1", "bootstrap_failed", "t");
    store.requestRestart("w1", false, "human:op", "t");
    const recovered = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    recovered.reconcileStartup();
    expect(store.worker("w1")).toMatchObject({ hold_reason: null, restart_next: 1 });
  });

  test("a late bootstrap failure from a restarted generation does not hold its replacement", async () => {
    const { store, adapter, server, skipped } = restartFixture();
    let settle: (outcome: "uncertain") => void = () => {};
    adapter.prepare = handle => {
      if (adapter.handles.length === 0) handle.submitOutcome = () => new Promise(resolve => { settle = resolve; });
    };
    await server.tick();
    expect(adapter.last.submitted).toHaveLength(1);
    store.requestRestart("w1", false, "human:op", "t");
    await server.tick();
    settle("uncertain");
    await new Promise(resolve => setImmediate(resolve));
    expect(store.worker("w1")?.hold_reason).toBeNull();
    expect(skipped().length).toBeGreaterThan(0);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(store.worker("w1")?.hold_reason).toBeNull();
  });

  test("a definitive bootstrap failure on the restarted generation still holds", async () => {
    const { store, adapter, server } = restartFixture();
    await server.tick();
    adapter.last.emit({ type: "turn_started", native_turn_id: "enrol", input_id: adapter.last.submitted[0].input_id });
    // A fresh restart starts a new session, so the new generation gets its own bootstrap.
    store.requestRestart("w1", true, "human:op", "t");
    await server.tick();
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    adapter.last.emit({ type: "session", session_id: "native-fresh" });
    await server.tick();
    const second = adapter.last;
    expect(second.submitted).toHaveLength(1);
    second.emit({ type: "turn_started", native_turn_id: "enrol-2", input_id: second.submitted[0].input_id });
    second.emit({ type: "turn_completed", native_turn_id: "enrol-2", outcome: "error" });
    expect(store.worker("w1")).toMatchObject({ hold_reason: "bootstrap_failed", restart_next: 0 });
  });

  test("a daemon crash during the restarted generation's own bootstrap still holds it at startup", async () => {
    const { store, adapter, server } = restartFixture();
    await server.tick();
    adapter.last.emit({ type: "turn_started", native_turn_id: "enrol", input_id: adapter.last.submitted[0].input_id });
    store.requestRestart("w1", true, "human:op", "t");
    await server.tick();
    await server.tick();
    adapter.last.emit({ type: "session", session_id: "native-fresh" });
    await server.tick();
    const second = adapter.last;
    expect(second.submitted).toHaveLength(1);
    second.emit({ type: "turn_started", native_turn_id: "enrol-2", input_id: second.submitted[0].input_id });
    const recovered = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
      bridge: bootstrapBridge, socketPath: "/tmp/bootstrap.sock", bootstrap: true });
    recovered.reconcileStartup();
    expect(store.worker("w1")).toMatchObject({ hold_reason: "bootstrap_failed", restart_next: 0 });
  });
});

describe("starting and restarting workers", () => {
  test("holds a deterministic executable failure on the first generation and clears its retry time", async () => {
    const { dataDir, store, spec } = setup();
    const server = new Server({ store, adapters: { claude: new ClaudeAdapter() }, processLiveness: () => "gone" });
    store.addWorker({ ...spec, env: [{ name: "CLAUDE_EXECUTABLE", from: "literal", value: path.join(dataDir, "missing") }] }, "human:op", "t");
    store.setNextStart("w1", "2026-10-26T08:59:00.000Z");
    server.reconcileStartup();
    await server.tick();
    await server.tick();
    expect(store.latestGeneration("w1")?.generation).toBe(1);
    expect(store.worker("w1")).toMatchObject({ hold_reason: "start_failed", next_start_at: null });
    expect(readServerWorkers(store.db)[0]).toMatchObject({ start_error: expect.stringContaining("CLAUDE_EXECUTABLE") });
  });

  test("rechecks legacy missing executables at startup and waits for explicit resume", async () => {
    const { dataDir, store, adapter, spec, make } = setup();
    const executable = path.join(dataDir, "claude");
    store.addWorker({ ...spec, env: [{ name: "CLAUDE_EXECUTABLE", from: "literal", value: executable }] }, "human:op", "t");
    store.recordGeneration({ worker_id: "w1", generation: 1, pid: null, process_started_at: null,
      pgid: null, session_id: null, state: "starting", started_at: "t" });
    const exit = { reason: "start_failed", error: "Error: Cannot find the Claude Code executable." };
    store.endGeneration("w1", 1, "ended", exit);
    store.hold("w1", "crash_loop", "ended");
    store.setNextStart("w1", "2026-10-26T08:59:00.000Z");
    const first = make();
    first.reconcileStartup();
    expect(store.worker("w1")).toMatchObject({ hold_reason: "start_failed", next_start_at: null });

    fs.symlinkSync(process.execPath, executable);
    const repaired = make();
    repaired.reconcileStartup();
    const status = readServerWorkers(store.db)[0];
    expect(status).toMatchObject({ hold_reason: "executable_ready", next_start_at: null,
      start_remedy: expect.stringContaining("tt server resume w1") });
    expect(status).not.toHaveProperty("start_error");
    expect(JSON.parse(store.latestGeneration("w1")!.exit_json!)).toEqual(exit);
    await repaired.tick();
    expect(adapter.handles).toHaveLength(0);

    store.setDesired("w1", "running", "human:op", "t", true);
    await repaired.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(readServerWorkers(store.db)[0]).not.toHaveProperty("start_remedy");
  });

  test("starts a running worker once and records its exact process before any input", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(store.latestGeneration("w1")).toMatchObject({ generation: 1, pid: 1000, process_started_at: "start-1000", pgid: 1000, state: "idle" });
    expect(adapter.last.submitted).toEqual([]);
  });

  test("a crash restarts with backoff, resumes the session, and five in the window hold it", async () => {
    const { store, adapter, server, spec, advance } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "session", session_id: "native-1" });
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    advance(5_001);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.spec.resume_session_id).toBe("native-1");
    for (let crash = 2; crash <= CRASH_LIMIT; crash++) {
      adapter.last.liveness = "gone";
      await server.tick();
      advance(60_000);
      await server.tick();
    }
    expect(store.worker("w1")).toMatchObject({ hold_reason: "crash_loop", next_start_at: null });
    const started = adapter.handles.length;
    advance(60 * 60_000);
    await server.tick();
    expect(adapter.handles).toHaveLength(started);
  });

  test("a session the adapter cannot resume is held instead of quietly restarted fresh", async () => {
    const { store, adapter, server, spec, advance } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "session", session_id: "native-1" });
    adapter.caps = { ...adapter.caps, resume: false };
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    await server.tick();
    expect(store.worker("w1")!.hold_reason).toBe("resume_failed");
    expect(adapter.handles).toHaveLength(1);
    store.requestRestart("w1", true, "human:op", "t2");
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.spec.resume_session_id).toBeUndefined();
  });

  test("a restart asks for a tick as soon as the old generation is gone, and shows as pending until the new one starts", async () => {
    const { store, adapter, spec } = setup();
    let requested = 0;
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone", requestTick: () => { requested++; } });
    server.reconcileStartup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    expect(requested).toBe(0);
    store.requestRestart("w1", true, "human:op", "t2");
    expect(readServerWorkers(store.db)[0]).toMatchObject({ restart_pending: true });
    await server.tick();
    expect(adapter.handles[0]!.stopped).toBe(true);
    expect(adapter.handles).toHaveLength(1);
    expect(requested).toBe(1);
    // The gap the operator used to see as a dead generation with no word about what comes next.
    expect(readServerWorkers(store.db)[0]).toMatchObject({ restart_pending: true, generation: { generation: 1 } });
    expect(readServerWorkers(store.db)[0]!.generation!.ended_at).not.toBeNull();
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(requested).toBe(1);
    expect(readServerWorkers(store.db)[0]).not.toHaveProperty("restart_pending");
  });

  test("a stop that outlasts the tick still asks for the next tick when it finishes", async () => {
    const { store, adapter, spec } = setup();
    let requested = 0;
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone", tickWaitMs: 10,
      requestTick: () => { requested++; } });
    server.reconcileStartup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    const handle = adapter.last;
    const stop = handle.stop.bind(handle);
    let release = () => {};
    handle.stop = () => new Promise<void>((resolve) => { release = () => { void stop().then(resolve); }; });
    store.requestRestart("w1", false, "human:op", "t2");
    await server.tick();
    expect(requested).toBe(0);
    release();
    await vi.waitFor(() => expect(requested).toBe(1));
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
  });

  test("a stop during a pending restart keeps the next generation from starting", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    store.requestRestart("w1", true, "human:op", "t2");
    await server.tick();
    store.setDesired("w1", "stopped", "human:op", "t3");
    expect(readServerWorkers(store.db)[0]).not.toHaveProperty("restart_pending");
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
  });

  test("a restart whose start the stagger puts off stays pending until the replacement starts", async () => {
    const { store, adapter, server, spec, advance } = setup();
    store.addWorker(spec, "human:op", "t");
    store.addWorker({ ...spec, worker_id: "w2" }, "human:op", "t");
    await server.tick();
    advance(10_000);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    store.requestRestart("w1", true, "human:op", "t2");
    await server.tick();
    // A live w2 leaves one start slot, and a0 sorts ahead of w1 for it.
    store.addWorker({ ...spec, worker_id: "a0" }, "human:op", "t3");
    await server.tick();
    const w1 = () => readServerWorkers(store.db).find((worker) => worker.worker_id === "w1")!;
    expect(adapter.handles.map((handle) => handle.spec.worker_id)).toEqual(["w1", "w2", "a0"]);
    expect(w1()).toMatchObject({ restart_pending: true, generation: { generation: 1 } });
    expect(store.worker("w1")!.next_start_at).not.toBeNull();
    advance(10_000);
    await server.tick();
    expect(adapter.handles.map((handle) => handle.spec.worker_id)).toEqual(["w1", "w2", "a0", "w1"]);
    expect(w1()).not.toHaveProperty("restart_pending");
    expect(adapter.last.spec.resume_session_id).toBeUndefined();
  });

  test.each(["paused", "stopped"] as const)("%s then resumed before the server acts cancels the restart and keeps the worker", async (desired) => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "session", session_id: "native-1" });
    store.requestRestart("w1", true, "human:op", "t2");
    expect(store.setDesired("w1", desired, "human:op", "t3")).toMatchObject({ cancelled_restart: true });
    expect(store.worker("w1")).toMatchObject({ restart_next: 0, fresh_next: 0 });
    expect(store.auditRows("w1").at(-1)).toMatchObject({ action: desired === "paused" ? "pause" : "stop" });
    expect(store.setDesired("w1", "running", "human:op", "t4")).not.toHaveProperty("cancelled_restart");
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(adapter.handles[0]!.stopped).toBe(false);
  });

  test("a stop after the old process is gone cancels the restart but keeps its request for a new conversation", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "session", session_id: "native-1" });
    store.requestRestart("w1", true, "human:op", "t2");
    await server.tick();
    expect(adapter.handles[0]!.stopped).toBe(true);
    expect(store.setDesired("w1", "stopped", "human:op", "t3")).toMatchObject({ cancelled_restart: true });
    expect(store.worker("w1")).toMatchObject({ restart_next: 0, fresh_next: 1 });
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    store.setDesired("w1", "running", "human:op", "t4", true);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.spec.resume_session_id).toBeUndefined();
  });

  test("a restart of a held worker with nothing running starts it on the next tick", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    store.hold("w1", "overflow", "t1");
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    store.requestRestart("w1", false, "human:op", "t2");
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(store.worker("w1")).toMatchObject({ hold_reason: null, restart_next: 0 });
  });

  test("a failed resume is held, not retried as a new conversation", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker({ ...spec, resume_session_id: "native-9" }, "human:op", "t");
    adapter.failStart = (started) => started.resume_session_id === "native-9";
    await server.tick();
    expect(store.worker("w1")!.hold_reason).toBe("resume_failed");
  });
});

describe("control fencing", () => {
  test("a pause during a slow start wins: the started process is stopped, not kept", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    let release!: () => void;
    adapter.holdStart = new Promise((resolve) => { release = resolve; });
    const ticking = server.tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    store.setDesired("w1", "paused", "human:op", "t1");
    release();
    await ticking;
    expect(adapter.last.stopped).toBe(true);
    expect(server.handle("w1")).toBeUndefined();
    expect(store.crashesSince("w1", "2000-01-01")).toBe(0);
  });

  test("stop always wins and is not a crash", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    store.setDesired("w1", "stopped", "human:op", "t1");
    await server.tick();
    expect(adapter.last.stopped).toBe(true);
    expect(store.crashesSince("w1", "2000-01-01")).toBe(0);
    expect(store.auditRows("w1").map((row) => row.action)).toEqual(["add", "start", "stop", "exit"]);
  });
});

describe("daemon restart", () => {
  test("a prior generation that may still be alive holds the worker; a gone one ends", async () => {
    const alive = setup({ liveness: () => "alive" });
    alive.store.addWorker(alive.spec, "human:op", "t");
    await alive.server.tick();
    const restarted = alive.make(alive.store, new FakeAdapter("claude"));
    restarted.reconcileStartup();
    await restarted.tick();
    expect(alive.store.worker("w1")!.hold_reason).toBe("prior_generation_alive");
    expect(alive.store.liveGenerations()).toHaveLength(1);

    const unknown = setup({ liveness: () => "unknown" });
    unknown.store.addWorker(unknown.spec, "human:op", "t");
    await unknown.server.tick();
    unknown.make(unknown.store, new FakeAdapter("claude")).reconcileStartup();
    expect(unknown.store.worker("w1")!.hold_reason).toBe("prior_generation_unknown");

    const gone = setup({ liveness: () => "gone" });
    gone.store.addWorker(gone.spec, "human:op", "t");
    await gone.server.tick();
    const fresh = new FakeAdapter("claude");
    const next = gone.make(gone.store, fresh);
    next.reconcileStartup();
    await next.tick();
    expect(gone.store.liveGenerations().map((row) => row.generation)).toEqual([2]);
    expect(fresh.handles).toHaveLength(1);
  });

  test.each([false, true])("ends an exiting generation before restarting (manual resume %s)", async (resume) => {
    let liveness: "alive" | "unknown" | "gone" = "alive";
    const { spec, store, server, make } = setup({ liveness: () => liveness });
    store.addWorker(spec, "human:op", "t");
    await server.tick();

    const adapter = new FakeAdapter("claude");
    const restarted = make(store, adapter);
    restarted.reconcileStartup();
    if (resume) store.setDesired("w1", "running", "human:op", "t1", true);
    await restarted.tick();
    expect(store.worker("w1")?.hold_reason).toBe("prior_generation_alive");
    expect(adapter.handles).toHaveLength(0);

    liveness = "unknown";
    if (resume) store.requestRestart("w1", true, "human:op", "t2");
    await restarted.tick();
    expect(store.worker("w1")?.hold_reason).toBe("prior_generation_unknown");
    expect(store.generation("w1", 1)?.ended_at).toBeNull();
    expect(adapter.handles).toHaveLength(0);

    liveness = "gone";
    await restarted.tick();
    expect(store.worker("w1")?.hold_reason).toBeNull();
    expect(store.generation("w1", 1)).toMatchObject({ state: "dead", exit_json: '{"reason":"prior_generation_gone"}' });
    expect(store.generation("w1", 1)?.ended_at).toBeTruthy();
    expect(store.liveGenerations().map(row => row.generation)).toEqual([2]);
    expect(adapter.handles).toHaveLength(1);
    expect(store.crashesSince("w1", "2000-01-01")).toBe(0);
  });

  test("ends a gone generation without starting stopped or independently held workers", async () => {
    let liveness: "alive" | "gone" = "alive";
    const { spec, store, server, make } = setup({ liveness: () => liveness });
    store.addWorker(spec, "human:op", "t");
    store.addWorker({ ...spec, worker_id: "w2" }, "human:op", "t");
    await server.tick();
    store.hold("w2", "bootstrap_failed", "t");

    const adapter = new FakeAdapter("claude");
    const restarted = make(store, adapter);
    restarted.reconcileStartup();
    store.setDesired("w1", "stopped", "human:op", "t1");
    liveness = "gone";
    await restarted.tick();

    expect(store.liveGenerations()).toEqual([]);
    expect(store.worker("w1")).toMatchObject({ desired: "stopped", hold_reason: null });
    expect(store.worker("w2")).toMatchObject({ desired: "running", hold_reason: "bootstrap_failed" });
    expect(adapter.handles).toHaveLength(0);
  });

  test("only one server owns a data directory", () => {
    const { dataDir } = setup();
    const lock = path.join(dataDir, "server.lock");
    let ownerAlive: "alive" | "gone" = "alive";
    const release = acquireOwnerLock(lock, { pid: 1, process_started_at: "a" }, () => ownerAlive);
    expect(() => acquireOwnerLock(lock, { pid: 2, process_started_at: "b" }, () => ownerAlive)).toThrow("Another server");
    ownerAlive = "gone";
    const second = acquireOwnerLock(lock, { pid: 2, process_started_at: "b" }, () => ownerAlive);
    release();
    expect(fs.existsSync(lock)).toBe(true);
    second();
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe("inputs", () => {
  test("an input is journalled before it is written, and a crash leaves written inputs uncertain", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    let journalled: string | undefined;
    adapter.last.submitOutcome = async () => {
      journalled = store.input("input-1")?.state;
      return "written";
    };
    const sent = await server.submit("w1", "hello", "start_turn", "test");
    // Journalled, then marked dispatching, before the adapter writes anything.
    expect(journalled).toBe("dispatching");
    expect(sent).toEqual({ input_id: "input-1", outcome: "written" });
    adapter.last.emit({ type: "exited", code: null, signal: "SIGKILL" });
    expect(store.input("input-1")!.state).toBe("uncertain");
    // An uncertain input never moves again, and is never resubmitted.
    store.updateInput("input-1", "w1", 1, "accepted", "t9");
    expect(store.input("input-1")!.state).toBe("uncertain");
  });

  test("accepted inputs complete with their turn, and a write that throws is uncertain", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.submitOutcome = "written";
    await server.submit("w1", "go", "start_turn", "test");
    adapter.last.emit({ type: "turn_started", native_turn_id: "turn-1", input_id: "input-1" });
    expect(store.latestGeneration("w1")).toMatchObject({ state: "busy" });
    adapter.last.emit({ type: "turn_completed", native_turn_id: "turn-1", outcome: "success" });
    expect(store.input("input-1")).toMatchObject({ state: "completed", native_turn_id: "turn-1", turn_outcome: "success" });
    adapter.last.submitOutcome = async () => { throw new Error("pipe broke"); };
    expect((await server.submit("w1", "again", "start_turn", "test")).outcome).toBe("uncertain");
  });

  test("a worker whose adapter cannot take a prompt refuses input", async () => {
    const { store, adapter, server, spec } = setup();
    adapter.caps = { prompt: false, resume: false, interrupt: false, approvals: false };
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    await expect(server.submit("w1", "hi", "start_turn", "test")).rejects.toThrow("cannot take a prompt");
    expect(store.input("input-1")).toBeNull();
  });
});

describe("permission requests", () => {
  test("are denied at once and recorded, so a headless worker never waits on a prompt", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "approval_requested", native_request_id: "0", tool: "Bash", summary: "touch x", detail: "touch x" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(adapter.last.answers).toEqual([{ id: "0", decision: "deny" }]);
    expect(store.recentApprovals()).toEqual([expect.objectContaining({ worker_id: "w1", generation: 1, tool: "Bash",
      status: "denied", decided_by: "server", answer_status: "delivered" })]);
    expect(store.latestGeneration("w1")!.state).toBe("idle");
    expect(store.auditRows("w1").map((row) => row.action)).toContain("approval_denied");
  });

  test("a native id reused after its denial is a new request, and a dead generation's events are ignored", async () => {
    const { store, adapter, server, spec, advance } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    const first = adapter.last;
    first.emit({ type: "approval_requested", native_request_id: "0", tool: "read", summary: "first", detail: "first" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    first.emit({ type: "approval_requested", native_request_id: "0", tool: "write", summary: "second", detail: "second" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(first.answers).toEqual([{ id: "0", decision: "deny" }, { id: "0", decision: "deny" }]);
    expect(store.worker("w1")!.hold_reason).toBeNull();
    first.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    await server.tick();
    first.emit({ type: "approval_requested", native_request_id: "7", tool: "Bash", summary: "late", detail: "late" });
    expect(store.recentApprovals().filter((row) => row.native_request_id === "7")).toEqual([]);
    expect(adapter.last).not.toBe(first);
  });

  test.each(["rejected", "never answered"] as const)("a denial that can't be delivered (%s) holds and stops the worker, without a resend", async (how) => {
    const { store, adapter, spec, make, advance } = setup();
    store.addWorker(spec, "human:op", "t");
    const server = make(store, adapter, { answerTimeoutMs: 20 });
    server.reconcileStartup();
    await server.tick();
    const handle = adapter.last;
    let attempts = 0;
    handle.answerApproval = how === "rejected"
      ? async () => { attempts++; throw new Error("EPIPE"); }
      : () => { attempts++; return new Promise<void>(() => {}); };
    handle.emit({ type: "turn_started", native_turn_id: "t1" });
    handle.emit({ type: "approval_requested", native_request_id: "a1", tool: "Bash", summary: "x", detail: "x" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(store.recentApprovals()[0]).toMatchObject({ status: "denied", answer_status: "failed" });
    expect(store.worker("w1")!.hold_reason).toBe("deny_undelivered");
    expect(handle.stopped).toBe(true);
    advance(10 * 60_000);
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(attempts).toBe(1);
  });

  test("a second request under an id whose denial is still on its way holds the worker", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    const handle = adapter.last;
    handle.answerApproval = () => new Promise<void>(() => {});
    handle.emit({ type: "approval_requested", native_request_id: "0", tool: "read", summary: "first", detail: "first" });
    handle.emit({ type: "approval_requested", native_request_id: "0", tool: "write", summary: "second", detail: "second" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(store.worker("w1")!.hold_reason).toBe("protocol_error");
    expect(handle.stopped).toBe(true);
    expect(store.recentApprovals()).toHaveLength(1);
  });
});

test.each(["auth_required", "wrong_auth_mode"] as const)("a start refused for its login (%s) is held, not counted as a crash", async (reason) => {
  const { store, adapter, server, spec, advance } = setup();
  store.addWorker(spec, "human:op", "t");
  adapter.failStartWith = () => new AuthModeError(reason, "not a subscription login");
  await server.tick();
  expect(store.worker("w1")!.hold_reason).toBe(reason);
  expect(store.crashesSince("w1", "2000-01-01")).toBe(0);
  expect(store.auditRows("w1").map((row) => row.action)).toContain(reason);
  advance(10 * 60_000);
  await server.tick();
  expect(store.liveGenerations()).toEqual([]);
});

test("a worker signed in with an API key is stopped and held, and not restarted", async () => {
  const { store, adapter, server, spec, advance } = setup();
  store.addWorker(spec, "human:op", "t");
  await server.tick();
  const handle = adapter.last;
  handle.emit({ type: "state", state: "wrong_auth_mode" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(store.worker("w1")!.hold_reason).toBe("wrong_auth_mode");
  expect(handle.stopped).toBe(true);
  advance(10 * 60_000);
  await server.tick();
  expect(adapter.handles).toHaveLength(1);
});

test("shutdown cancels a start still in its handshake, so no child outlives the daemon", async () => {
  const { store, adapter, spec, make } = setup();
  store.addWorker(spec, "human:op", "t");
  const server = make(store, adapter, { tickWaitMs: 1 });
  server.reconcileStartup();
  let release!: () => void;
  adapter.holdStart = new Promise((resolve) => { release = resolve; });
  await server.tick();
  await server.shutdown();
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(adapter.last.stopped).toBe(true);
  expect(server.handle("w1")).toBeUndefined();
  expect(store.liveGenerations()).toEqual([]);
  expect(store.crashesSince("w1", "2000-01-01")).toBe(0);
});

test.each([false, true])("a daemon shutdown exit adds no crash or backoff (stop refused %s)", async (refused) => {
  const { store, adapter, server, spec } = setup();
  store.addWorker(spec, "human:op", "t");
  await server.tick();
  const handle = adapter.last;
  if (refused) handle.stop = async () => { throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); };
  await server.shutdown();
  if (refused) {
    expect(server.handle("w1")).toBe(handle);
    handle.emit({ type: "exited", code: 0, signal: null });
  }
  expect(store.worker("w1")).toMatchObject({ desired: "running", next_start_at: null, hold_reason: null });
  expect(store.crashesSince("w1", "2000-01-01")).toBe(0);
  expect(store.auditRows("w1").some(row => row.action === "backoff")).toBe(false);
  expect(store.auditRows("w1").filter(row => row.action === "exit")).toHaveLength(1);
});

describe("ownership through a crash", () => {
  test("a server crash during the handshake leaves an owned child that holds, not a duplicate", async () => {
    const { store, adapter, server, spec, make } = setup({ liveness: () => "alive" });
    store.addWorker(spec, "human:op", "t");
    adapter.holdStart = new Promise(() => {});
    void server.tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(store.latestGeneration("w1")).toMatchObject({ generation: 1, pid: 1000, state: "starting" });
    const fresh = new FakeAdapter("claude");
    const restarted = make(store, fresh);
    restarted.reconcileStartup();
    await restarted.tick();
    expect(store.worker("w1")!.hold_reason).toBe("prior_generation_alive");
    expect(fresh.handles).toHaveLength(0);
  });

  test("a start intent with no recorded child holds as unknown", async () => {
    const { store, spec, make } = setup();
    store.addWorker(spec, "human:op", "t");
    store.recordGeneration({ worker_id: "w1", generation: 1, pid: null, process_started_at: null, pgid: null,
      session_id: null, state: "starting", started_at: "t" });
    const fresh = new FakeAdapter("claude");
    const restarted = make(store, fresh);
    restarted.reconcileStartup();
    await restarted.tick();
    expect(store.worker("w1")!.hold_reason).toBe("prior_generation_unknown");
    expect(fresh.handles).toHaveLength(0);
  });

  test("the first tick refuses to run before startup reconciliation", async () => {
    const { make } = setup();
    await expect(make().tick()).rejects.toThrow("Reconcile recorded generations");
  });

  test("a hung handshake does not freeze other workers", async () => {
    const { store, spec, make } = setup();
    const codex = new FakeAdapter("codex");
    codex.holdStart = new Promise(() => {});
    const server = make(store, undefined, { codex, tickWaitMs: 20 });
    server.reconcileStartup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    expect(server.handle("w1")).toBeDefined();
    store.addWorker({ ...spec, worker_id: "hung", harness: "codex", permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" } }, "human:op", "t");
    await server.tick();
    store.setDesired("w1", "stopped", "human:op", "t1");
    await server.tick();
    expect(server.handle("w1")).toBeUndefined();
  });
});

describe("resuming across failed attempts", () => {
  test("a retry after a failed resume still resumes the original conversation", async () => {
    const { store, adapter, server, spec, advance } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "session", session_id: "native-original" });
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    adapter.failStart = (started) => started.resume_session_id === "native-original";
    await server.tick();
    expect(store.worker("w1")!.hold_reason).toBe("resume_failed");
    adapter.failStart = null;
    store.setDesired("w1", "running", "human:op", "t2", true);
    await server.tick();
    expect(adapter.last.spec.resume_session_id).toBe("native-original");
  });

  test("a fresh restart stays fresh across a failed attempt, then resumes what it started", async () => {
    const { store, adapter, server, spec, advance } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "session", session_id: "native-original" });
    store.requestRestart("w1", true, "human:op", "t1");
    adapter.failStart = () => true;
    await server.tick();
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    adapter.failStart = null;
    advance(10_000);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.spec.resume_session_id).toBeUndefined();
    adapter.last.emit({ type: "session", session_id: "native-new" });
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    await server.tick();
    expect(adapter.last.spec.resume_session_id).toBe("native-new");
  });
});

test("a configured seed session never overrides a later fresh conversation", async () => {
  const { store, adapter, server, spec, advance } = setup();
  store.addWorker({ ...spec, resume_session_id: "native-seed" }, "human:op", "t");
  await server.tick();
  expect(adapter.last.spec.resume_session_id).toBe("native-seed");
  store.requestRestart("w1", true, "human:op", "t2");
  await server.tick();
  await server.tick();
  expect(adapter.last.spec.resume_session_id).toBeUndefined();
  adapter.last.emit({ type: "session", session_id: "native-fresh" });
  adapter.last.emit({ type: "exited", code: 1, signal: null });
  advance(10_000);
  await server.tick();
  expect(adapter.last.spec.resume_session_id).toBe("native-fresh");
});

describe("restart and status", () => {
  test("a restart stops the running generation and resumes its session; a fresh one starts anew", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "session", session_id: "native-1" });
    store.requestRestart("w1", false, "human:op", "t1");
    await server.tick();
    expect(adapter.handles[0].stopped).toBe(true);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.spec.resume_session_id).toBe("native-1");
    store.requestRestart("w1", true, "human:op", "t2");
    await server.tick();
    await server.tick();
    expect(adapter.handles).toHaveLength(3);
    expect(adapter.last.spec.resume_session_id).toBeUndefined();
    expect(store.crashesSince("w1", "2000-01-01")).toBe(0);
  });

  test("an unknown probe is shown as unknown, and the reported state comes back once it reads alive", async () => {
    const { store, adapter, server, spec } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.emit({ type: "turn_started", native_turn_id: "t1" });
    adapter.last.liveness = "unknown";
    await server.tick();
    expect(store.latestGeneration("w1")!.state).toBe("unknown");
    adapter.last.liveness = "alive";
    await server.tick();
    expect(store.latestGeneration("w1")!.state).toBe("busy");
  });
});

test("a permission request is recorded with its tool, summary and detail escaped, whatever the adapter sent", async () => {
  const { store, adapter, server, spec } = setup();
  store.addWorker(spec, "human:op", "t");
  await server.tick();
  adapter.last.emit({ type: "approval_requested", native_request_id: "0", tool: "Bash\u001b[2J\u202e", summary: "rm\u0085\u061c",
    detail: JSON.stringify({ tool_name: "Bash\u202e" }) });
  const recorded = store.recentApprovals()[0];
  for (const text of [recorded.tool, recorded.summary, recorded.detail]) expect(text).toMatch(/^[\x20-\x7e\n]*$/);
  expect(JSON.parse(recorded.detail)).toEqual({ tool_name: "Bash\u202e" });
});

test.each(["overflow", "protocol_error"] as const)("a worker's %s holds the worker and stops it", async (type) => {
  const { store, adapter, server, spec } = setup();
  store.addWorker(spec, "human:op", "t");
  await server.tick();
  adapter.last.emit({ type });
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(store.worker("w1")!.hold_reason).toBe(type);
  expect(adapter.last.stopped).toBe(true);
});

// Codex's adversarial review of #203 (#32324).
describe("review regressions", () => {
  test("a pause fences input before the next tick stops the handle", async () => {
    const { store, server, spec, adapter } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    store.setDesired("w1", "paused", "human:op", "t1");
    await expect(server.submit("w1", "must not run", "start_turn", "review")).rejects.toThrow("is not running");
    expect(adapter.last.submitted).toEqual([]);
  });

  test("a turn that completes before submit resolves stays completed, with its outcome", async () => {
    const { store, server, spec, adapter } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    const handle = adapter.last;
    handle.submit = async (input) => {
      handle.emit({ type: "turn_started", native_turn_id: "turn-probe", input_id: input.input_id });
      handle.emit({ type: "input", input_id: input.input_id, outcome: "written" });
      handle.emit({ type: "turn_completed", native_turn_id: "turn-probe", outcome: "interrupted" });
      return "accepted";
    };
    const sent = await server.submit("w1", "tiny answer", "start_turn", "review");
    expect(store.input(sent.input_id)).toMatchObject({ state: "completed", turn_outcome: "interrupted" });
  });

  test("an exit during the write, before any written event, is uncertain, not rejected", async () => {
    const { store, server, spec, adapter } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    const handle = adapter.last;
    handle.submit = async () => {
      handle.emit({ type: "exited", code: 1, signal: null });
      return "uncertain";
    };
    const sent = await server.submit("w1", "may have run", "start_turn", "review");
    expect(store.input(sent.input_id)!.state).toBe("uncertain");
  });

  test("an input event from another generation never moves this one's input", async () => {
    const { store, server, spec, adapter } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.submitOutcome = "written";
    await server.submit("w1", "x", "start_turn", "review");
    store.updateInput("input-1", "w1", 2, "accepted", "t");
    expect(store.input("input-1")!.state).toBe("written");
  });

  test("persists busy state immediately when a start_turn write succeeds before turn_started", async () => {
    let tickMs = Date.parse("2026-04-01T10:00:00.000Z");
    const { store, spec, adapter } = setup();
    const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone", now: () => new Date(tickMs) });
    server.reconcileStartup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.submitOutcome = "written";
    tickMs = Date.parse("2026-04-01T10:01:00.000Z");
    await server.submit("w1", "work", "start_turn", "review");
    expect(store.latestGeneration("w1")).toMatchObject({
      state: "busy",
      turn_phase: "model",
      turn_started_at: "2026-04-01T10:01:00.000Z",
      last_model_activity_at: "2026-04-01T10:01:00.000Z"
    });
    // The native start confirms activity, without moving the original write time.
    tickMs = Date.parse("2026-04-01T10:03:00.000Z");
    adapter.last.emit({ type: "turn_started", native_turn_id: "turn-1", input_id: "input-1" });
    expect(store.latestGeneration("w1")).toMatchObject({
      state: "busy",
      turn_phase: "model",
      turn_started_at: "2026-04-01T10:01:00.000Z",
      last_model_activity_at: "2026-04-01T10:03:00.000Z"
    });
    tickMs = Date.parse("2026-04-01T10:04:00.000Z");
    adapter.last.emit({ type: "turn_completed", native_turn_id: "turn-1", outcome: "success" });
    expect(store.latestGeneration("w1")).toMatchObject({
      state: "idle",
      last_model_activity_at: "2026-04-01T10:04:00.000Z"
    });
  });

  test.each([1, 2])("concurrent stale-lock reapers never both take ownership (contender at read %i)", (at) => {
    const { dataDir } = setup();
    const lock = path.join(dataDir, "owner.lock");
    fs.writeFileSync(lock, JSON.stringify({ pid: 100, process_started_at: "dead" }));
    const read = fs.readFileSync.bind(fs);
    let reads = 0;
    let nested = false;
    let releaseA: (() => void) | undefined;
    let releaseB: (() => void) | undefined;
    const live = (pid: number) => pid === 100 ? "gone" as const : "alive" as const;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...args: unknown[]) => {
      const value = (read as (...a: unknown[]) => unknown)(file, ...args);
      if (file === lock && !nested && ++reads === at) {
        nested = true;
        try { releaseB = acquireOwnerLock(lock, { pid: 200, process_started_at: "b" }, live); } catch { /* loses */ }
      }
      return value;
    }) as typeof fs.readFileSync);
    try {
      try { releaseA = acquireOwnerLock(lock, { pid: 300, process_started_at: "a" }, live); } catch { /* loses */ }
      expect(Boolean(releaseA) && Boolean(releaseB)).toBe(false);
    } finally {
      spy.mockRestore();
      releaseA?.();
      releaseB?.();
    }
  });

  test("a stop that throws is audited and never crashes the loop", async () => {
    const { store, server, spec, adapter } = setup();
    store.addWorker(spec, "human:op", "t");
    await server.tick();
    adapter.last.stop = async () => { throw new Error("EPIPE"); };
    store.setDesired("w1", "stopped", "human:op", "t1");
    await server.tick();
    expect(store.auditRows("w1").map((row) => row.action)).toContain("stop_failed");
    expect(server.handle("w1")).toBeDefined();
  });
});
