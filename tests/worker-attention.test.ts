import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, test } from "vitest";
import type { Capabilities, HarnessAdapter, InputMode, InputOutcome, InterruptOutcome, WorkerEvent, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { AcpWorkerHandle } from "../src/server/adapters/acp-worker.js";
import { ClaudeAdapter } from "../src/server/adapters/claude.js";
import { CodexAdapter } from "../src/server/adapters/codex.js";
import { startOpencodeWorker } from "../src/server/adapters/opencode-worker.js";
import { Server } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { TurnObservation } from "../src/server/turn-activity.js";
import { longToolOverdue, queuedInputOverdue } from "../src/server/worker-attention.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { TalkingStickService } from "../src/service.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

const MINUTES = 60_000;

let nextPid = 80_000;

class FakeWorkerHandle implements WorkerHandle {
  readonly pid = ++nextPid;
  readonly pgid = this.pid;
  readonly processStartedAt = "2026-12-05T10:00:00.000Z";
  private listeners: Array<(event: WorkerEvent) => void> = [];
  private exitListeners: Array<(exit: { code: number | null; signal: string | null }) => void> = [];

  constructor(readonly generation: number, readonly session = `sess-${generation}`) {}

  capabilities(): Capabilities {
    return {
      prompt: true,
      resume: true,
      interrupt: true,
      steer: false,
      approvals: true
    };
  }

  async probe(): Promise<"alive" | "gone" | "unknown"> {
    return "alive";
  }

  sessionId(): string {
    return this.session;
  }

  onEvent(cb: (event: WorkerEvent) => void): void {
    this.listeners.push(cb);
  }

  onExit(cb: (exit: { code: number | null; signal: string | null }) => void): void {
    this.exitListeners.push(cb);
  }

  emit(event: WorkerEvent): void {
    for (const cb of this.listeners) cb(event);
  }

  async submit(_input: { input_id: string; text: string; mode: InputMode }): Promise<InputOutcome> {
    return "written";
  }

  async interrupt(): Promise<InterruptOutcome> {
    return "interrupted";
  }

  async answerApproval(): Promise<void> {}

  async stop(): Promise<void> {
    for (const cb of this.exitListeners) cb({ code: 0, signal: null });
  }
}

function createHarnessSetup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-worker-attention-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = Date.parse("2026-12-05T10:00:00.000Z");
  const clock = () => new Date(now);
  const at = () => clock().toISOString();
  const advance = (ms: number) => {
    now += ms;
    return at();
  };

  const hostId = "local-fixture";
  const wakes: string[] = [];
  const dataDir = path.join(root, "room-data");
  const room = new TalkingStickService({
    dataDir,
    hostId,
    now: clock,
    processLivenessChecker: () => "alive",
    nativeWakeTransport: {
      deliver: async (request) => {
        wakes.push(request.text);
        return { outcome: "queued" };
      }
    }
  });
  cleanups.push(() => room.close());

  const store = new ServerStore(serverDatabasePath(path.join(root, "server")));
  cleanups.push(() => store.close());

  let handle!: FakeWorkerHandle;
  const adapter: HarnessAdapter = {
    harness: "claude",
    capabilities: () => ({
      prompt: true,
      resume: true,
      interrupt: true,
      steer: false,
      approvals: true
    }),
    start: async (_spec, generation) => {
      handle = new FakeWorkerHandle(generation);
      return handle;
    }
  };

  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const server = new Server({
    store,
    adapters: { claude: adapter },
    stateDir,
    now: clock,
    bridge: createRoomBridge(room, { hostId, dataDir }),
    processLiveness: () => "alive",
    toolNoticeMs: 30 * MINUTES,
    queueNoticeMs: 15 * MINUTES
  });
  cleanups.push(() => server.shutdown());

  const { room_id } = room.joinPath({ context_path: root, agent_id: "claude:worker" });
  room.registerKeeper({
    alias: "fixture",
    agent_id: "claude:keeper",
    endpoint: {
      transport: "claude_inbox",
      address: path.join(root, "fixture.sock"),
      secret: "fixture",
      host_id: hostId,
      pid: 1000,
      process_started_at: "fixture-start",
      harness_session_id: "harness:fixture-keeper"
    }
  });
  room.setRoomKeeper({ room_id, agent_id: "human:operator", alias: "fixture" });

  const worker_id = "w-claude";
  const spec: WorkerSpec = {
    worker_id,
    harness: "claude",
    cwd: root,
    permissions: { harness: "claude", mode: "default" },
    env: [],
    state_dir: stateDir
  };
  store.addWorker(spec, "human:operator", at());
  server.reconcileStartup();

  const boot = async () => {
    await server.tick();
    const live = store.latestGeneration(worker_id)!;
    room.joinPath({
      context_path: root,
      agent_id: "claude:worker",
      room_id,
      process_metadata: {
        host_id: hostId,
        session_kind: "harness_cli",
        harness_name: "claude",
        harness_host_id: hostId,
        harness_session_id: `harness:${live.session_id}`,
        harness_pid: live.pid,
        harness_process_started_at: live.process_started_at
      }
    });
    return live;
  };

  const view = () => ({ kind: "ready" as const, daemon: "running" as const, workers: readServerWorkers(store.db, now) });
  const portal = () => buildPortalSnapshot(room, view(), "human:operator", clock());

  return { root, store, room, room_id, server, worker_id, wakes, getHandle: () => handle, boot, clock, at, advance, view, portal };
}

describe("TurnObservation and worker-attention predicates", () => {
  test("tombstones ended tool ids so late progress heartbeats or duplicate starts cannot re-open them", () => {
    const t0 = "2026-12-05T10:00:00.000Z";
    const t1 = "2026-12-05T10:00:05.000Z";
    const t2 = "2026-12-05T10:00:10.000Z";
    const t3 = "2026-12-05T10:05:00.000Z";
    const t4 = "2026-12-05T10:06:00.000Z";
    const t5 = "2026-12-05T10:07:00.000Z";
    const turn = new TurnObservation(t0);

    turn.activity("tool_started", "tool-1", t1, "Bash");
    expect(turn.phase).toBe("tool");
    expect(turn.toolStartedAt).toBe(t1);
    expect(turn.lastProgressAt).toBe(t1);

    turn.activity("tool_ended", "tool-1", t2);
    expect(turn.phase).toBe("model");
    expect(turn.toolStartedAt).toBeNull();
    expect(turn.oldestTool).toBeNull();
    expect(turn.lastProgressAt).toBe(t2);

    // Late empty progress heartbeat, late content output, duplicate start, and duplicate end
    // for an already-ended tool must neither re-open it nor advance lastProgressAt.
    turn.activity("tool_output", "tool-1", t3, "Bash", false);
    turn.activity("tool_output", "tool-1", t4, "Bash", true);
    turn.activity("tool_started", "tool-1", t5, "Bash");
    turn.activity("tool_ended", "tool-1", t5);

    expect(turn.phase).toBe("model");
    expect(turn.toolStartedAt).toBeNull();
    expect(turn.tools.size).toBe(0);
    expect(turn.lastProgressAt).toBe(t2);
  });

  test("ignores untracked tool_output and duplicate tool_started without creating phantom tools or resetting silence", () => {
    const t0 = "2026-12-05T10:00:00.000Z";
    const t1 = "2026-12-05T10:01:00.000Z";
    const t2 = "2026-12-05T10:05:00.000Z";
    const t3 = "2026-12-05T10:35:00.000Z";
    const t4 = "2026-12-05T10:36:00.000Z";
    const t5 = "2026-12-05T10:37:00.000Z";
    const t6 = "2026-12-05T10:40:00.000Z";
    const turn = new TurnObservation(t0);

    // Session heartbeat does not advance progress.
    turn.activity("session_update", "", t1);
    expect(turn.lastProgressAt).toBe(t0);

    // Start one real tool.
    turn.activity("tool_started", "real-1", t2, "Bash", true);
    expect(turn.phase).toBe("tool");
    expect(turn.oldestTool).toEqual({ id: "real-1", startedAt: t2, label: "Bash" });
    expect(turn.lastProgressAt).toBe(t2);

    // After 30m of silence, real-1 is overdue.
    expect(longToolOverdue(turn.toolStartedAt, turn.lastProgressAt, 30 * MINUTES, Date.parse(t3))).toBe(true);

    // Untracked tool_output (e.g. Claude tool_progress for an unknown ID) neither opens a phantom
    // tool nor resets lastProgressAt, so the real overdue warning remains intact.
    turn.activity("tool_output", "unknown-id", t3, "Bash", false);
    turn.activity("tool_output", "unknown-id-2", t3, "Bash", true);
    expect(Array.from(turn.tools.keys())).toEqual(["real-1"]);
    expect(turn.lastProgressAt).toBe(t2);
    expect(longToolOverdue(turn.toolStartedAt, turn.lastProgressAt, 30 * MINUTES, Date.parse(t3))).toBe(true);

    // A duplicate tool_started carrying the same command text does not count as new progress.
    turn.activity("tool_started", "real-1", t4, "Bash", true);
    expect(turn.lastProgressAt).toBe(t2);

    // Content-free tool_output on the active tool does not advance progress; non-empty output does.
    turn.activity("tool_output", "real-1", t4, "Bash", false);
    expect(turn.lastProgressAt).toBe(t2);
    turn.activity("tool_output", "real-1", t5, "Bash", true);
    expect(turn.lastProgressAt).toBe(t5);

    // Text advances progress; older timestamps never rewind it.
    turn.activity("text", "", t6);
    expect(turn.lastProgressAt).toBe(t6);
    turn.markProgress(t1);
    expect(turn.lastProgressAt).toBe(t6);
  });

  test("bounds ended tool tombstones while keeping recent ended ids closed", () => {
    const start = Date.parse("2026-12-05T10:00:00.000Z");
    const turn = new TurnObservation(new Date(start).toISOString());
    for (let i = 0; i < 1100; i += 1) {
      const atStart = new Date(start + i * 2_000).toISOString();
      const atEnd = new Date(start + i * 2_000 + 1_000).toISOString();
      turn.activity("tool_started", `tool-${i}`, atStart, "Bash");
      turn.activity("tool_ended", `tool-${i}`, atEnd);
    }
    expect(turn.tools.size).toBe(0);
    // Most recent 1024 ids remain tombstoned.
    const lateAt = new Date(start + 5_000_000).toISOString();
    turn.activity("tool_output", "tool-1099", lateAt, "Bash", false);
    turn.activity("tool_output", "tool-76", lateAt, "Bash", false);
    expect(turn.tools.size).toBe(0);
    expect(turn.phase).toBe("model");
  });

  test("longToolOverdue and queuedInputOverdue require both age and silence thresholds", () => {
    const t0 = "2026-12-05T10:00:00.000Z";
    const t20 = "2026-12-05T10:20:00.000Z";
    const now35 = Date.parse("2026-12-05T10:35:00.000Z");

    // Tool is 35m old, but last progress was 15m ago (< 30m).
    expect(longToolOverdue(t0, t20, 30 * MINUTES, now35)).toBe(false);
    // Tool is 35m old AND silent for 35m (>= 30m).
    expect(longToolOverdue(t0, t0, 30 * MINUTES, now35)).toBe(true);
    expect(longToolOverdue(null, t0, 30 * MINUTES, now35)).toBe(false);
    expect(longToolOverdue(t0, null, 30 * MINUTES, now35)).toBe(false);

    // Queue waited 20m, progress was 5m ago (< 15m).
    const t30 = "2026-12-05T10:30:00.000Z";
    expect(queuedInputOverdue(t20, t30, 15 * MINUTES, now35)).toBe(false);
    // Queue waited 15m AND worker has been silent for 15m.
    expect(queuedInputOverdue(t20, t20, 15 * MINUTES, now35)).toBe(true);
    expect(queuedInputOverdue(t0, null, 15 * MINUTES, now35)).toBe(false);
  });
});

describe("daemon, snapshot, and portal worker-attention parity", () => {
  test("consecutive short tools with late progress heartbeats emit zero long_tool notices and never pin tool_started_at", async () => {
    const f = createHarnessSetup();
    await f.boot();

    await f.server.submit(f.worker_id, "run many short commands", "start_turn", "operator");
    f.getHandle().emit({ type: "turn_started", native_turn_id: "turn-1" });

    for (let i = 1; i <= 35; i += 1) {
      f.advance(45_000);
      f.getHandle().emit({
        type: "activity",
        native_turn_id: "turn-1",
        kind: "tool_started",
        activity_id: `cmd-${i}`,
        detail: { tool: "Bash", text: `echo ${i}` }
      });
      f.advance(15_000);
      f.getHandle().emit({
        type: "activity",
        native_turn_id: "turn-1",
        kind: "tool_ended",
        activity_id: `cmd-${i}`,
        detail: { text: `ok ${i}` }
      });
      // Simulate late async tool_progress heartbeat arriving for tool #1 and the just-ended tool.
      f.getHandle().emit({
        type: "activity",
        native_turn_id: "turn-1",
        kind: "tool_output",
        activity_id: "cmd-1",
        detail: { tool: "Bash" }
      });
      f.getHandle().emit({
        type: "activity",
        native_turn_id: "turn-1",
        kind: "tool_output",
        activity_id: `cmd-${i}`,
        detail: { tool: "Bash" }
      });
      await f.server.noticeWorkerAttention();
    }

    expect(f.wakes).toEqual([]);
    const gen = f.store.latestGeneration(f.worker_id)!;
    expect(gen.turn_phase).toBe("model");
    expect(gen.tool_started_at).toBeNull();
    expect(gen.last_progress_at).toBe(f.at());
    expect(f.view().workers[0].long_tool_at).toBeUndefined();
    expect(f.portal().needs.some(need => need.kind === "long_tool")).toBe(false);
  });

  test("a long-running tool streaming real output does not trigger long_tool attention", async () => {
    const f = createHarnessSetup();
    await f.boot();

    await f.server.submit(f.worker_id, "build project", "start_turn", "operator");
    f.getHandle().emit({ type: "turn_started", native_turn_id: "turn-stream" });
    f.getHandle().emit({
      type: "activity",
      native_turn_id: "turn-stream",
      kind: "tool_started",
      activity_id: "build-1",
      detail: { tool: "Bash", text: "npm test" }
    });

    for (let i = 1; i <= 7; i += 1) {
      f.advance(5 * MINUTES);
      f.getHandle().emit({
        type: "activity",
        native_turn_id: "turn-stream",
        kind: "tool_output",
        activity_id: "build-1",
        detail: { tool: "Bash", text: `PASS suite-${i}` }
      });
      await f.server.noticeWorkerAttention();
    }

    // 35 minutes elapsed, but real tool output kept arriving every 5 minutes.
    expect(f.wakes).toEqual([]);
    expect(f.view().workers[0].long_tool_at).toBeUndefined();
    expect(f.portal().needs.some(need => need.kind === "long_tool")).toBe(false);
  });

  test("silent tools with only empty heartbeats emit at most one long_tool notice per turn across multiple open tools", async () => {
    const f = createHarnessSetup();
    await f.boot();

    await f.server.submit(f.worker_id, "parallel work", "start_turn", "operator");
    f.getHandle().emit({ type: "turn_started", native_turn_id: "turn-stuck" });
    const firstToolAt = f.at();
    f.getHandle().emit({
      type: "activity",
      native_turn_id: "turn-stuck",
      kind: "tool_started",
      activity_id: "stuck-1",
      detail: { tool: "Bash" }
    });
    f.advance(1 * MINUTES);
    f.getHandle().emit({
      type: "activity",
      native_turn_id: "turn-stuck",
      kind: "tool_started",
      activity_id: "stuck-2",
      detail: { tool: "Bash" }
    });
    f.advance(1 * MINUTES);
    f.getHandle().emit({
      type: "activity",
      native_turn_id: "turn-stuck",
      kind: "tool_started",
      activity_id: "stuck-3",
      detail: { tool: "Bash" }
    });
    const lastProgressAt = f.at();

    // Send empty tool_output and session_update heartbeats every minute for 40 minutes.
    for (let i = 1; i <= 40; i += 1) {
      f.advance(1 * MINUTES);
      f.getHandle().emit({
        type: "activity",
        native_turn_id: "turn-stuck",
        kind: "tool_output",
        activity_id: "stuck-1",
        detail: { tool: "Bash" }
      });
      f.getHandle().emit({
        type: "activity",
        native_turn_id: "turn-stuck",
        kind: "session_update"
      });
      await f.server.noticeWorkerAttention();
    }

    // Heartbeats kept last_model_activity_at fresh while last_progress_at stayed pinned.
    const gen = f.store.latestGeneration(f.worker_id)!;
    expect(gen.last_model_activity_at).toBe(f.at());
    expect(gen.last_progress_at).toBe(lastProgressAt);
    expect(gen.tool_started_at).toBe(firstToolAt);

    // Exactly ONE long_tool notice for the entire turn, despite 3 open tools and 40 ticks.
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain("running a tool for 32m");
    expect(f.view().workers[0].long_tool_at).toBe(firstToolAt);
    expect(f.portal().needs).toContainEqual(expect.objectContaining({ kind: "long_tool", subject_id: f.worker_id }));

    // Completing the turn and getting stuck in a new turn can emit one notice for the new turn.
    f.getHandle().emit({ type: "turn_completed", native_turn_id: "turn-stuck", outcome: "success" });
    expect(f.store.latestGeneration(f.worker_id)?.last_progress_at).toBeNull();
    f.advance(1 * MINUTES);
    await f.server.submit(f.worker_id, "second turn", "start_turn", "operator");
    f.getHandle().emit({ type: "turn_started", native_turn_id: "turn-stuck-2" });
    f.getHandle().emit({
      type: "activity",
      native_turn_id: "turn-stuck-2",
      kind: "tool_started",
      activity_id: "stuck-next",
      detail: { tool: "Bash" }
    });
    f.advance(31 * MINUTES);
    await f.server.noticeWorkerAttention();
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(2);
  });

  test("queued_input waits for real inactivity, stays quiet while active, and includes steer/interrupt remedies", async () => {
    const f = createHarnessSetup();
    const live = await f.boot();

    await f.server.submit(f.worker_id, "long active turn", "start_turn", "operator");
    f.getHandle().emit({ type: "turn_started", native_turn_id: "turn-q" });
    // Keep the worker in an active tool (<30m long_tool) so 5m model_silence does not pre-empt queued_input.
    f.getHandle().emit({ type: "activity", native_turn_id: "turn-q", kind: "tool_started", activity_id: "tool-q", detail: { tool: "Bash" } });

    const queuedAt = f.at();
    f.store.journalInput({
      input_id: "waiting-1",
      worker_id: f.worker_id,
      generation: live.generation,
      mode: "start_turn",
      source: "tt_envelope",
      created_at: queuedAt
    });

    // Active progress every 5m for 20m -> queued input is 20m old, but worker is active.
    for (let i = 1; i <= 4; i += 1) {
      f.advance(5 * MINUTES);
      f.getHandle().emit({
        type: "activity",
        native_turn_id: "turn-q",
        kind: "tool_output",
        activity_id: "tool-q",
        detail: { tool: "Bash", text: `working step ${i}` }
      });
      await f.server.noticeWorkerAttention();
    }
    expect(f.wakes).toEqual([]);
    expect(f.view().workers[0].overdue_queue_at).toBeUndefined();
    expect(f.portal().needs.some(need => need.kind === "queued_input")).toBe(false);

    // Go silent (only session_update heartbeats) for 15 minutes -> now overdue.
    for (let i = 1; i <= 15; i += 1) {
      f.advance(1 * MINUTES);
      f.getHandle().emit({ type: "activity", native_turn_id: "turn-q", kind: "session_update" });
      await f.server.noticeWorkerAttention();
    }
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain("1 waiting · oldest 35m");
    expect(f.wakes[0]).toContain(`tt server steer ${f.worker_id} "<message>"`);
    expect(f.wakes[0]).toContain(`tt server interrupt ${f.worker_id}`);
    expect(f.wakes[0]).toContain(`tt server restart ${f.worker_id}`);
    expect(f.view().workers[0].overdue_queue_at).toBe(queuedAt);
    expect(f.portal().needs).toContainEqual(expect.objectContaining({ kind: "queued_input", subject_id: f.worker_id }));

    // A brief burst of progress clears overdue_queue_at in snapshots, and going silent
    // again for the same unbroken queue episode does NOT spam a second notice.
    f.advance(1 * MINUTES);
    f.getHandle().emit({ type: "activity", native_turn_id: "turn-q", kind: "tool_output", activity_id: "tool-q", detail: { tool: "Bash", text: "resumed" } });
    expect(f.view().workers[0].overdue_queue_at).toBeUndefined();
    f.advance(16 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(1);
  });

  test("readServerWorkers falls back to last_model_activity_at on a pre-migration-11 generations table", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-legacy-snap-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dbPath = serverDatabasePath(path.join(root, "server"));
    const store = new ServerStore(dbPath);
    const spec: WorkerSpec = {
      worker_id: "legacy-w",
      harness: "claude",
      cwd: root,
      permissions: { harness: "claude", mode: "default" },
      env: [],
      state_dir: root
    };
    store.addWorker(spec, "human:operator", "2026-12-05T10:00:00.000Z");
    store.recordGeneration({
      worker_id: "legacy-w",
      generation: 1,
      state: "busy",
      pid: 12345,
      pgid: 12345,
      process_started_at: "2026-12-05T10:00:00.000Z",
      session_id: "sess-1",
      started_at: "2026-12-05T10:00:00.000Z"
    });
    store.updateGeneration("legacy-w", 1, {
      last_model_activity_at: "2026-12-05T10:00:00.000Z",
      turn_started_at: "2026-12-05T10:00:00.000Z",
      turn_phase: "tool",
      tool_started_at: "2026-12-05T10:00:00.000Z",
      tool_notice_ms: 30 * MINUTES,
      queue_notice_ms: 15 * MINUTES
    });
    store.journalInput({
      input_id: "q1",
      worker_id: "legacy-w",
      generation: 1,
      mode: "start_turn",
      source: "tt_envelope",
      created_at: "2026-12-05T10:05:00.000Z"
    });
    // Simulate a database written before migration 11 added last_progress_at.
    store.db.exec("ALTER TABLE generations DROP COLUMN last_progress_at");
    store.close();

    const readonlyDb = new Database(dbPath, { readonly: true });
    cleanups.push(() => { readonlyDb.close(); });
    const now = Date.parse("2026-12-05T10:35:00.000Z");
    const [worker] = readServerWorkers(readonlyDb, now);
    expect(worker.long_tool_at).toBe("2026-12-05T10:00:00.000Z");
    expect(worker.overdue_queue_at).toBe("2026-12-05T10:05:00.000Z");
  });
});

function replayActivities(events: readonly WorkerEvent[], startMs: number, stepMs = 1_000): {
  turn: TurnObservation;
  activities: Array<Extract<WorkerEvent, { type: "activity" }>>;
  times: string[];
} {
  const activities = events.filter((event): event is Extract<WorkerEvent, { type: "activity" }> => event.type === "activity");
  const turn = new TurnObservation(new Date(startMs).toISOString());
  const times: string[] = [];
  for (let i = 0; i < activities.length; i += 1) {
    const at = new Date(startMs + (i + 1) * stepMs).toISOString();
    times.push(at);
    const event = activities[i];
    turn.activity(event.kind, event.activity_id, at, event.detail?.tool?.slice(0, 160), Boolean(event.detail?.text?.trim()));
  }
  return { turn, activities, times };
}

describe("adapter progress-after-end and discovery mapping", () => {
  test("ACP normalizes first non-terminal tool_call_update to tool_started and keeps ended tools closed", async () => {
    const handle = new AcpWorkerHandle(1, { name: "Antigravity", resumeEchoesSession: true, journalPermissions: false });
    const events: WorkerEvent[] = [];
    handle.onEvent(event => events.push(event));
    const writes: Array<Record<string, unknown>> = [];
    handle.attach({
      pid: 999,
      pgid: 999,
      processStartedAt: "2026-12-05T10:00:00.000Z",
      alive: () => true,
      write: async (line) => {
        const msg = JSON.parse(line) as Record<string, unknown>;
        writes.push(msg);
        if (msg.method === "initialize") {
          handle.receive(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
        } else if (msg.method === "session/new") {
          handle.receive(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess" } }));
        }
      },
      stop: async () => {}
    });
    await handle.initialize("/tmp", undefined, 1_000);
    await handle.submit({ input_id: "turn-acp", text: "run", mode: "start_turn" });

    const sendUpdate = (update: Record<string, unknown>) => {
      handle.receive(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-sess", update }
      }));
    };

    // First sighting arrives as tool_call_update without a preceding tool_call.
    sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "acp-1", status: "in_progress", title: "Run tests" });
    // Second empty update for the same tool is a heartbeat, not a second start.
    sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "acp-1", status: "in_progress" });
    // Terminal update closes the tool.
    sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "acp-1", status: "completed" });
    // Late non-terminal update after completion must not re-open it.
    sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "acp-1", status: "in_progress" });

    const startMs = Date.parse("2026-12-05T10:00:00.000Z");
    const { turn, activities, times } = replayActivities(events, startMs, 10 * MINUTES);
    expect(activities.map(e => [e.kind, e.activity_id])).toEqual([
      ["tool_started", "acp-1"],
      ["tool_output", "acp-1"],
      ["tool_ended", "acp-1"],
      ["tool_output", "acp-1"]
    ]);
    expect(turn.phase).toBe("model");
    expect(turn.tools.size).toBe(0);
    // Progress advanced on tool_started (times[0]) and tool_ended (times[2]), NOT on the empty
    // heartbeat (times[1]) or the late post-end update (times[3]).
    expect(turn.lastProgressAt).toBe(times[2]);
  });

  test("Claude late and unknown tool_progress heartbeats carry no text and never re-open or reset overdue tools", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-claude-attn-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const spec: WorkerSpec = {
      worker_id: "w-claude",
      harness: "claude",
      cwd: root,
      permissions: { harness: "claude", mode: "default" },
      env: [{ name: "FIXTURE_MODE", from: "literal", value: "late-tool-progress" }],
      state_dir: path.join(root, "state")
    };
    const adapter = new ClaudeAdapter({
      command: process.execPath,
      argsPrefix: [fileURLToPath(new URL("./fixtures/claude-stream.cjs", import.meta.url))],
      requestTimeoutMs: 300,
      startTimeoutMs: 2_000
    });
    const events: WorkerEvent[] = [];
    const handle = await adapter.start(spec, 1, () => {});
    cleanups.push(() => handle.stop(100));
    handle.onEvent(event => events.push(event));
    await handle.submit({ input_id: "c1", text: "go", mode: "start_turn" });
    await expect.poll(() => events.some(e => e.type === "turn_completed")).toBe(true);

    const activities = events.filter((e): e is Extract<WorkerEvent, { type: "activity" }> => e.type === "activity");
    expect(activities.map(e => [e.kind, e.activity_id, e.detail?.text !== undefined])).toEqual([
      ["tool_started", "tool-1", true],
      ["tool_ended", "tool-1", true],
      ["tool_output", "tool-1", false],
      ["tool_started", "tool-2", true],
      ["tool_output", "tool-unknown", false]
    ]);

    const t0 = Date.parse("2026-12-05T10:00:00.000Z");
    const turn = new TurnObservation(new Date(t0).toISOString());
    const stepTimes = [
      new Date(t0 + 1 * MINUTES).toISOString(),
      new Date(t0 + 2 * MINUTES).toISOString(),
      new Date(t0 + 3 * MINUTES).toISOString(),
      new Date(t0 + 4 * MINUTES).toISOString(),
      new Date(t0 + 39 * MINUTES).toISOString()
    ];
    for (let i = 0; i < activities.length; i += 1) {
      const event = activities[i];
      turn.activity(event.kind, event.activity_id, stepTimes[i], event.detail?.tool?.slice(0, 160), Boolean(event.detail?.text?.trim()));
    }
    // tool-1 stayed closed, tool-unknown did not create a phantom tool or advance progress,
    // and tool-2 (silent 35m from t+4m to t+39m) remains overdue.
    expect(Array.from(turn.tools.keys())).toEqual(["tool-2"]);
    expect(turn.toolStartedAt).toBe(stepTimes[3]);
    expect(turn.lastProgressAt).toBe(stepTimes[3]);
    expect(longToolOverdue(turn.toolStartedAt, turn.lastProgressAt, 30 * MINUTES, Date.parse(stepTimes[4]))).toBe(true);
  });

  test("Codex late and unknown outputDelta events never re-open ended tools or advance progress", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-codex-attn-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const spec: WorkerSpec = {
      worker_id: "w-codex",
      harness: "codex",
      cwd: root,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      env: [],
      state_dir: path.join(root, "state")
    };
    const adapter = new CodexAdapter({
      command: process.execPath,
      argsPrefix: [fileURLToPath(new URL("./fixtures/codex-app-server.cjs", import.meta.url))],
      requestTimeoutMs: 500,
      startTimeoutMs: 2_000,
      home: path.join(root, "codex-home")
    });
    const events: WorkerEvent[] = [];
    const handle = await adapter.start(spec, 1, () => {});
    cleanups.push(() => handle.stop(100));
    handle.onEvent(event => events.push(event));
    await handle.submit({ input_id: "x1", text: "late-tool-output", mode: "start_turn" });
    await expect.poll(() => events.some(e => e.type === "turn_completed")).toBe(true);

    const { turn, activities, times } = replayActivities(events, Date.parse("2026-12-05T10:00:00.000Z"), 1 * MINUTES);
    expect(activities.map(e => [e.kind, e.activity_id])).toEqual([
      ["tool_started", "tool-1"],
      ["tool_ended", "tool-1"],
      ["tool_output", "tool-1"],
      ["tool_output", "tool-unknown"]
    ]);
    expect(turn.phase).toBe("model");
    expect(turn.tools.size).toBe(0);
    expect(turn.lastProgressAt).toBe(times[1]);
  });

  test("OpenCode late and unknown session.tool.progress events never re-open ended tools or advance progress", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-opencode-attn-")));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const events: WorkerEvent[] = [];
    const handle = await startOpencodeWorker({
      command: process.execPath,
      argsPrefix: [fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url))],
      cwd: root,
      generation: 1,
      env: { PATH: process.env.PATH, FAKE_OPENCODE_LOG: path.join(root, "req.jsonl") },
      onSpawn: () => {},
      startTimeoutMs: 5_000,
      model: { providerID: "anthropic", id: "claude-sonnet" }
    });
    cleanups.push(() => handle.stop(500));
    handle.onEvent(event => events.push(event));
    await handle.submit({ input_id: "o1", text: "late-tool-progress", mode: "start_turn" });
    await expect.poll(() => events.some(e => e.type === "turn_completed")).toBe(true);

    const { turn, activities, times } = replayActivities(events, Date.parse("2026-12-05T10:00:00.000Z"), 1 * MINUTES);
    expect(activities.map(e => [e.kind, e.activity_id])).toEqual([
      ["tool_started", "tool-1"],
      ["tool_ended", "tool-1"],
      ["tool_output", "tool-1"],
      ["tool_output", "tool-unknown"]
    ]);
    expect(turn.phase).toBe("model");
    expect(turn.tools.size).toBe(0);
    expect(turn.lastProgressAt).toBe(times[1]);
  });
});
