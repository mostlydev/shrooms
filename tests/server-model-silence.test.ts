import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runChatSession } from "../src/cli/chat.js";
import { parseCommand } from "../src/cli/parser.js";
import { headlessWhoLines, routeHeadlessWorkers } from "../src/cli/chat-server.js";
import { handleServerCommand, setWorkerStallInterrupt } from "../src/cli/server-commands.js";
import { TalkingStickCommands } from "../src/commands.js";
import type { DerivedIdentity } from "../src/identity.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import type { Capabilities, Harness, HarnessAdapter, InputMode, InputOutcome, InterruptOutcome, WorkerEvent, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { AWAKE_HEARTBEAT_MS, AwakeClock, WAKE_SETTLE_MS } from "../src/server/awake-clock.js";
import { Server } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { prepareServerRoot } from "../src/server/root.js";
import { runServer, serverPaths } from "../src/server/run.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, readAsleepSpans, serverDatabasePath } from "../src/server/state.js";
import { DEFAULT_MODEL_SILENCE_NOTICE_MS, modelSilenceOverdue } from "../src/server/worker-attention.js";
import { TalkingStickService } from "../src/service.js";

const cliIdentity = vi.hoisted(() => ({
  current: undefined as { identity: DerivedIdentity; source: "harness_cli_env_detection" | "harness_cli_exported_agent_id" | "human_cli_default" } | undefined
}));
vi.mock("../src/cli/identity.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/cli/identity.js")>();
  return {
    ...original,
    resolveCliIdentity: () => ({
      identity: cliIdentity.current?.identity ?? { agent_id: "human:operator", process_metadata: {} },
      source: cliIdentity.current?.source ?? "human_cli_default",
      detail: "fixture"
    })
  };
});

const MINUTES = 60_000;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  cliIdentity.current = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

let nextPid = 91_000;

interface FakeHandleBehavior {
  interruptCap?: boolean;
  interruptOutcome?: InterruptOutcome;
  onInterrupt?: (handle: StallFakeHandle, expectedTurnId?: string) => Promise<InterruptOutcome | void> | InterruptOutcome | void;
  onProbe?: (handle: StallFakeHandle) => Promise<"alive" | "gone" | "unknown"> | "alive" | "gone" | "unknown";
  sessionId?: string | null;
}

class StallFakeHandle implements WorkerHandle {
  readonly pid = ++nextPid;
  readonly pgid = this.pid;
  readonly processStartedAt = "2026-12-10T10:00:00.000Z";
  readonly prompts: Array<{ input_id: string; text: string; mode: InputMode }> = [];
  readonly interruptArgs: Array<string | undefined> = [];
  private listeners: Array<(event: WorkerEvent) => void> = [];
  private exitListeners: Array<(exit: { code: number | null; signal: string | null }) => void> = [];
  private pendingWrite: Promise<void> | null = null;
  activeTurn: string | null = null;
  stopped = false;
  probeCalls = 0;

  constructor(
    readonly generation: number,
    readonly session: string | null,
    private readonly behavior: FakeHandleBehavior = {}
  ) {}

  sessionId(): string | null {
    return this.session;
  }

  pendingControlWrite(): Promise<void> | null {
    return this.pendingWrite;
  }

  setPendingControlWrite(pending: Promise<void> | null): void {
    this.pendingWrite = pending;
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

  async probe(): Promise<"alive" | "gone" | "unknown"> {
    this.probeCalls += 1;
    if (this.behavior.onProbe) return await this.behavior.onProbe(this);
    return this.stopped ? "gone" : "alive";
  }

  async submit(input: { input_id: string; text: string; mode: InputMode }): Promise<InputOutcome> {
    if (this.activeTurn && input.mode === "start_turn") return "rejected";
    this.prompts.push(input);
    this.activeTurn = input.input_id;
    this.emit({ type: "turn_started", native_turn_id: input.input_id, input_id: input.input_id });
    return "accepted";
  }

  async interrupt(expectedTurnId?: string): Promise<InterruptOutcome> {
    this.interruptArgs.push(expectedTurnId);
    if (this.behavior.onInterrupt) {
      const override = await this.behavior.onInterrupt(this, expectedTurnId);
      if (override !== undefined) return override;
    }
    const outcome = this.behavior.interruptOutcome ?? "interrupted";
    if (outcome === "interrupted" && this.activeTurn) {
      const turnId = this.activeTurn;
      this.activeTurn = null;
      this.emit({ type: "turn_completed", native_turn_id: turnId, outcome: "interrupted" });
    }
    return outcome;
  }

  async answerApproval(): Promise<void> {}

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.emit({ type: "exited", code: 0, signal: null });
    for (const cb of this.exitListeners) cb({ code: 0, signal: null });
  }
}

function createSetup(options: {
  harness?: Harness;
  autoInterrupt?: boolean;
  keeper?: { alias: string; remote_control: boolean };
  handleBehavior?: FakeHandleBehavior;
  controlTimeoutMs?: number;
  fixedSessionId?: string | null;
  assignKeeper?: boolean;
  sleepAware?: boolean;
  omitRoomSafeCheck?: boolean;
  wrapRoomSafe?: (orig: NonNullable<ReturnType<typeof createRoomBridge>["workerAttentionRoomSafe"]>) => NonNullable<ReturnType<typeof createRoomBridge>["workerAttentionRoomSafe"]>;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-model-silence-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = Date.parse("2026-12-10T10:00:00.000Z");
  const clock = () => new Date(now);
  const at = () => clock().toISOString();
  const advance = (ms: number) => {
    now += ms;
    return at();
  };

  const hostId = "local-fixture";
  const wakes: string[] = [];
  const dataDir = path.join(root, "room-data");
  let serverRef: Server | null = null;
  const harness = options.harness ?? "claude";
  const worker_id = `w-${harness}`;
  const socketPath = path.join(root, "intake.sock");
  const room = new TalkingStickService({
    dataDir,
    hostId,
    now: clock,
    processLivenessChecker: () => "alive",
    nativeWakeTransport: {
      deliver: async (request) => {
        if (request.transport === "server" && serverRef && request.delivery_token) {
          const delivery = (serverRef as unknown as {
            deliveryTokens: Map<string, { generation: number; token: string; address: string }>;
          }).deliveryTokens.get(worker_id);
          if (delivery && delivery.address === request.address && delivery.token === request.secret) {
            const ans = serverRef.acceptIntake({
              type: "deliver",
              worker_id,
              generation: delivery.generation,
              token: delivery.token,
              batch_token: request.delivery_token,
              text: request.text
            });
            return { outcome: ans.outcome === "queued" ? "queued" : "failed" };
          }
        }
        wakes.push(request.text);
        return { outcome: "queued" };
      }
    }
  });
  cleanups.push(() => room.close());

  const serverDir = path.join(root, "server");
  const store = new ServerStore(serverDatabasePath(serverDir));
  cleanups.push(() => store.close());

  const handles: StallFakeHandle[] = [];
  const startCalls: Array<{ generation: number; resumeSession: string | undefined }> = [];
  const behavior = options.handleBehavior ?? {};
  const caps: Capabilities = {
    prompt: true,
    resume: true,
    interrupt: behavior.interruptCap ?? true,
    steer: false,
    approvals: true
  };
  const adapter: HarnessAdapter = {
    harness,
    capabilities: () => caps,
    start: async (workerSpec, generation) => {
      startCalls.push({ generation, resumeSession: workerSpec.resume_session_id });
      const session = options.fixedSessionId !== undefined
        ? options.fixedSessionId
        : (workerSpec.resume_session_id ?? `sess-gen-${generation}`);
      const h = new StallFakeHandle(generation, session, behavior);
      handles.push(h);
      return h;
    }
  };

  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const baseBridge = createRoomBridge(room, { hostId, dataDir });
  const bridge = options.omitRoomSafeCheck
    ? { ...baseBridge, workerAttentionRoomSafe: undefined }
    : options.wrapRoomSafe && baseBridge.workerAttentionRoomSafe
      ? { ...baseBridge, workerAttentionRoomSafe: options.wrapRoomSafe(baseBridge.workerAttentionRoomSafe) }
      : baseBridge;
  const awake = new AwakeClock([], spans => store.saveAsleepSpans(spans));
  awake.observe(now);
  room.useAwakeTime(awake);
  /** Time passes with the server running and marking it. */
  const run = (ms: number) => {
    for (let left = ms; left > 0; left -= AWAKE_HEARTBEAT_MS) {
      now += Math.min(left, AWAKE_HEARTBEAT_MS);
      awake.observe(now);
    }
  };
  const server = new Server({
    ...(options.sleepAware ? { awake } : {}),
    store,
    adapters: { [harness]: adapter },
    stateDir,
    socketPath,
    now: clock,
    bridge,
    processLiveness: () => "alive",
    toolNoticeMs: 30 * MINUTES,
    queueNoticeMs: 15 * MINUTES,
    controlTimeoutMs: options.controlTimeoutMs ?? 100
  });
  serverRef = server;
  cleanups.push(() => server.shutdown());

  const { room_id } = room.joinPath({ context_path: root, agent_id: `${harness}:worker` });
  room.joinPath({ context_path: root, agent_id: "human:operator" });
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
  if (options.assignKeeper !== false) {
    room.setRoomKeeper({ room_id, agent_id: "human:operator", alias: "fixture" });
  }

  const spec: WorkerSpec = {
    worker_id,
    harness,
    cwd: root,
    permissions: harness === "codex"
      ? { harness: "codex", sandbox: "read-only", approval: "on-request" }
      : { harness, mode: "default" },
    ...(options.autoInterrupt ? { auto_interrupt_stalled: true } : {}),
    ...(options.keeper ? { keeper: options.keeper } : {}),
    env: [],
    state_dir: stateDir
  };
  store.addWorker(spec, "human:operator", at());
  server.reconcileStartup();

  const registerMemberForLive = (live: NonNullable<ReturnType<ServerStore["latestGeneration"]>>) => {
    const delivery = (server as unknown as {
      deliveryTokens: Map<string, { generation: number; token: string; address: string }>;
    }).deliveryTokens.get(worker_id);
    room.joinPath({
      context_path: root,
      agent_id: `${harness}:worker`,
      room_id,
      process_metadata: {
        host_id: hostId,
        session_kind: "harness_cli",
        harness_name: harness,
        harness_host_id: hostId,
        harness_session_id: live.session_id ? `harness:${live.session_id}` : undefined,
        harness_pid: live.pid ?? undefined,
        harness_process_started_at: live.process_started_at ?? undefined
      }
    });
    if (delivery && live.session_id) {
      room.registerNativeWakeEndpoint({
        room_id,
        agent_id: `${harness}:worker`,
        transport: "server",
        address: delivery.address,
        secret: delivery.token,
        host_id: hostId,
        harness_session_id: `harness:${live.session_id}`
      });
    }
  };

  const boot = async () => {
    await server.tick();
    const live = store.latestGeneration(worker_id)!;
    registerMemberForLive(live);
    return live;
  };

  const view = () => ({ kind: "ready" as const, daemon: "running" as const, workers: readServerWorkers(store.db, now) });
  const portal = () => buildPortalSnapshot(room, view(), "human:operator", clock());
  const queueIntake = (text: string, batchToken: string) => {
    const delivery = (server as unknown as {
      deliveryTokens: Map<string, { generation: number; endpoint: string; token: string }>;
    }).deliveryTokens.get(worker_id)!;
    return server.acceptIntake({
      type: "deliver",
      worker_id,
      generation: delivery.generation,
      token: delivery.token,
      batch_token: batchToken,
      text
    });
  };

  const sendRoomMessage = async (body: string) => {
    const res = room.sendMessage({
      room_id,
      agent_id: "human:operator",
      to_agent_id: `${harness}:worker`,
      body
    });
    await room.flushWakes(room_id);
    return res;
  };

  return {
    root,
    dataDir,
    serverDir,
    store,
    room,
    room_id,
    hostId,
    server,
    worker_id,
    wakes,
    handles,
    startCalls,
    getHandle: () => handles[handles.length - 1]!,
    boot,
    registerMemberForLive,
    sendRoomMessage,
    queueIntake,
    clock,
    at,
    advance,
    run,
    view,
    portal
  };
}

describe("G10 model-silence notices and opt-in bounded auto-interrupt", () => {
  test("default notify at exact 5m threshold even with 0 queued inputs, resets on genuine progress, ignores heartbeats, never auto-interrupts", async () => {
    const f = createSetup();
    const live = await f.boot();
    const h = f.getHandle();

    // Start a busy turn without binding native_turn_id yet; later bind native_turn_id.
    h.emit({ type: "turn_started", native_turn_id: "" });
    expect(modelSilenceOverdue(f.at(), f.at(), "model", DEFAULT_MODEL_SILENCE_NOTICE_MS, f.clock().getTime() + 299_999)).toBe(false);
    expect(modelSilenceOverdue(f.at(), f.at(), "model", DEFAULT_MODEL_SILENCE_NOTICE_MS, f.clock().getTime() + 300_000)).toBe(true);

    // Text, thought, and plan all reset silence.
    f.advance(4 * MINUTES);
    h.emit({ type: "activity", native_turn_id: "", kind: "text", detail: { text: "thinking step" } });
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);

    f.advance(4 * MINUTES);
    h.emit({ type: "activity", native_turn_id: "", kind: "thought", detail: { text: "reasoning" } });
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);

    f.advance(4 * MINUTES);
    h.emit({ type: "activity", native_turn_id: "", kind: "plan", detail: { text: "next step" } });
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);

    // 4m59.999s with session_update and empty tool_output heartbeats -> still below threshold.
    f.advance(299_999);
    h.emit({ type: "activity", native_turn_id: "", kind: "session_update" });
    h.emit({ type: "activity", native_turn_id: "", kind: "tool_output", activity_id: "unknown", detail: { text: "" } });
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);
    expect(f.view().workers[0].model_silence_at).toBeUndefined();

    // +1ms reaches exact 300,000ms -> ONE model_silence notice even with 0 queued inputs, zero interrupt/restart.
    f.advance(1);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain(`Worker ${f.worker_id} has had no model activity for 5m.`);
    expect(f.wakes[0]).toContain(`tt server interrupt ${f.worker_id} --or-restart`);
    expect(h.interruptArgs).toEqual([]);
    expect(f.store.worker(f.worker_id)?.restart_next).toBe(0);
    expect(f.store.worker(f.worker_id)?.hold_reason).toBeNull();
    expect(f.view().workers[0].model_silence_at).toBeTruthy();

    // Portal surfaces model_silence need and worker field.
    const snap = f.portal();
    expect(snap.needs).toContainEqual(expect.objectContaining({ kind: "model_silence", subject_id: f.worker_id }));
    expect(snap.workers[0].model_silence_at).toBeTruthy();

    // Binding native_turn_id and queuing input on the same stalled turn does NOT send a second model_silence or duplicate queued_input notice.
    h.emit({ type: "activity", native_turn_id: "turn-bound", kind: "session_update" });
    f.store.journalInput({
      input_id: "q-1",
      worker_id: f.worker_id,
      generation: live.generation,
      mode: "start_turn",
      source: "tt_envelope",
      created_at: f.at()
    });
    f.advance(16 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(1);
    expect(f.portal().needs.filter(n => n.subject_id === f.worker_id && n.kind === "queued_input")).toEqual([]);
    expect(h.interruptArgs).toEqual([]);

    // Completing the turn clears the stall episode; a new stalled turn notifies once.
    h.emit({ type: "turn_completed", native_turn_id: "turn-bound", outcome: "success" });
    h.emit({ type: "turn_started", native_turn_id: "turn-2" });
    f.advance(5 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(2);
    expect(h.interruptArgs).toEqual([]);
  });

  test("never notifies or auto-interrupts during active tools or permission waits", async () => {
    const f = createSetup({ autoInterrupt: true });
    await f.boot();
    const h = f.getHandle();

    // Active tool (silent for 10m < 30m long_tool) -> no model_silence, no auto-interrupt.
    await f.server.submit(f.worker_id, "run tool", "start_turn", "operator");
    h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "tool_started", activity_id: "t1", detail: { tool: "Bash" } });
    f.advance(10 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);
    expect(h.interruptArgs).toEqual([]);
    expect(f.view().workers[0].model_silence_at).toBeUndefined();

    // Return to model, then enter permission wait -> no model_silence, no auto-interrupt.
    h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "tool_ended", activity_id: "t1" });
    h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "permission_requested", activity_id: "perm-1" });
    f.advance(10 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);
    expect(h.interruptArgs).toEqual([]);
    expect(f.view().workers[0].model_silence_at).toBeUndefined();
  });

  test("excludes keepers, bootstrap turns, and archived/closing/moving/shared rooms", async () => {
    // 1. Keeper excluded even when silent >= 5m.
    const fk = createSetup({ keeper: { alias: "lead", remote_control: false }, autoInterrupt: true });
    await fk.boot();
    fk.getHandle().emit({ type: "turn_started", native_turn_id: "keeper-turn" });
    fk.advance(10 * MINUTES);
    await fk.server.noticeWorkerAttention();
    expect(fk.wakes).toEqual([]);
    expect(fk.getHandle().interruptArgs).toEqual([]);
    expect(fk.view().workers[0].model_silence_at).toBeUndefined();

    // 2. Bootstrap turn excluded.
    const fb = createSetup({ autoInterrupt: true });
    const liveB = await fb.boot();
    fb.store.journalInput({
      input_id: "boot-1",
      worker_id: fb.worker_id,
      generation: liveB.generation,
      mode: "start_turn",
      source: "bootstrap",
      created_at: fb.at()
    });
    fb.store.updateInput("boot-1", fb.worker_id, liveB.generation, "accepted", fb.at(), "boot-1");
    fb.getHandle().emit({ type: "turn_started", native_turn_id: "boot-1", input_id: "boot-1" });
    fb.advance(10 * MINUTES);
    await fb.server.noticeWorkerAttention();
    expect(fb.wakes).toEqual([]);
    expect(fb.getHandle().interruptArgs).toEqual([]);

    // 3. Closing room excluded.
    const fc = createSetup({ autoInterrupt: true });
    await fc.boot();
    await fc.server.submit(fc.worker_id, "work", "start_turn", "operator");
    fc.room.db.prepare(
      `INSERT INTO room_down_attempts (attempt_id, room_id, actor, phase, started_at, deadline_at)
       VALUES ('down-1', ?, 'human:operator', 'closing', ?, ?)`
    ).run(fc.room_id, fc.at(), fc.at());
    fc.advance(10 * MINUTES);
    await fc.server.noticeWorkerAttention();
    expect(fc.wakes).toEqual([]);
    expect(fc.getHandle().interruptArgs).toEqual([]);

    // 4. Mid-move room excluded.
    const fm = createSetup({ autoInterrupt: true });
    await fm.boot();
    await fm.server.submit(fm.worker_id, "work", "start_turn", "operator");
    fm.room.db.prepare(
      `INSERT INTO room_moves (source_room_id, destination_path, plan_json, started_at)
       VALUES (?, '/tmp/dest-room', '{}', ?)`
    ).run(fm.room_id, fm.at());
    fm.advance(10 * MINUTES);
    await fm.server.noticeWorkerAttention();
    expect(fm.wakes).toEqual([]);
    expect(fm.getHandle().interruptArgs).toEqual([]);
    expect(fm.portal().needs.some(n => n.kind === "model_silence")).toBe(false);

    // 5. Shared/foreign room membership for same live process excluded.
    const fsSetup = createSetup({ autoInterrupt: true });
    const liveS = await fsSetup.boot();
    const foreignDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-foreign-room-"));
    cleanups.push(() => fs.rmSync(foreignDir, { recursive: true, force: true }));
    fsSetup.room.joinPath({
      context_path: foreignDir,
      agent_id: "claude:foreign",
      process_metadata: {
        host_id: fsSetup.hostId,
        session_kind: "harness_cli",
        harness_name: "claude",
        harness_host_id: fsSetup.hostId,
        harness_session_id: `harness:${liveS.session_id}`,
        harness_pid: liveS.pid!,
        harness_process_started_at: liveS.process_started_at!
      }
    });
    await fsSetup.server.submit(fsSetup.worker_id, "work", "start_turn", "operator");
    fsSetup.advance(10 * MINUTES);
    await fsSetup.server.noticeWorkerAttention();
    expect(fsSetup.wakes).toEqual([]);
    expect(fsSetup.getHandle().interruptArgs).toEqual([]);
    expect(fsSetup.portal().needs.some(n => n.kind === "model_silence")).toBe(false);

    // 6. Archived room excluded.
    const fa = createSetup({ autoInterrupt: true });
    await fa.boot();
    await fa.server.submit(fa.worker_id, "work", "start_turn", "operator");
    fa.room.db.prepare("UPDATE path_rooms SET archived_at = ? WHERE room_id = ?").run(fa.at(), fa.room_id);
    fa.advance(10 * MINUTES);
    await fa.server.noticeWorkerAttention();
    expect(fa.wakes).toEqual([]);
    expect(fa.getHandle().interruptArgs).toEqual([]);
  });

  test("opt-in missing native turn/session or unsupported interrupt emits notice only with zero controls", async () => {
    // Missing native turn id.
    const fNoNative = createSetup({ autoInterrupt: true });
    await fNoNative.boot();
    fNoNative.getHandle().emit({ type: "turn_started", native_turn_id: "" });
    fNoNative.advance(5 * MINUTES);
    await fNoNative.server.noticeWorkerAttention();
    expect(fNoNative.wakes).toHaveLength(1);
    expect(fNoNative.getHandle().interruptArgs).toEqual([]);

    // Missing session id.
    const fNoSession = createSetup({ autoInterrupt: true, fixedSessionId: null });
    await fNoSession.boot();
    await fNoSession.server.submit(fNoSession.worker_id, "stuck", "start_turn", "operator");
    fNoSession.advance(5 * MINUTES);
    await fNoSession.server.noticeWorkerAttention();
    expect(fNoSession.wakes).toHaveLength(1);
    expect(fNoSession.getHandle().interruptArgs).toEqual([]);

    // Unsupported interrupt capability.
    const fUnsup = createSetup({ autoInterrupt: true, handleBehavior: { interruptCap: false } });
    await fUnsup.boot();
    await fUnsup.server.submit(fUnsup.worker_id, "stuck", "start_turn", "operator");
    fUnsup.advance(5 * MINUTES);
    await fUnsup.server.noticeWorkerAttention();
    expect(fUnsup.wakes).toHaveLength(1);
    expect(fUnsup.wakes[0]).toContain("auto-interrupt was unsupported");
    expect(fUnsup.wakes[0]).toContain(`tt server interrupt ${fUnsup.worker_id} --or-restart`);
    expect(fUnsup.getHandle().interruptArgs).toEqual([]);
  });

  test("opt-in confirmed interrupt cancels once, preserves session, drains queued room input once, never replays hung turn", async () => {
    const f = createSetup({ autoInterrupt: true, handleBehavior: { interruptOutcome: "interrupted" } });
    const live = await f.boot();
    const h = f.getHandle();

    // Start hung turn.
    const hung = await f.server.submit(f.worker_id, "hung turn prompt", "start_turn", "operator");
    expect(hung.outcome).toBe("accepted");
    const hungTurnId = h.activeTurn!;

    // Queue a real room message behind the hung turn through the real room delivery pipeline.
    await f.sendRoomMessage("queued room follow-up");

    // Portal surfaces opt-in auto_interrupt_stalled on both worker and paired room agent.
    const snapBefore = f.portal();
    expect(snapBefore.workers[0].auto_interrupt_stalled).toBe(true);
    expect(snapBefore.rooms[0].agents.find(a => a.worker_id === f.worker_id)?.auto_interrupt_stalled).toBe(true);

    f.advance(5 * MINUTES);
    await f.server.noticeWorkerAttention();
    await new Promise(resolve => setTimeout(resolve, 40));

    // Exactly one bounded interrupt on exact native turn ID; same generation & session; zero restart.
    expect(h.interruptArgs).toEqual([hungTurnId]);
    expect(f.startCalls).toHaveLength(1);
    expect(f.store.latestGeneration(f.worker_id)?.generation).toBe(live.generation);
    expect(f.store.latestGeneration(f.worker_id)?.session_id).toBe(live.session_id);
    expect(f.store.worker(f.worker_id)?.restart_next).toBe(0);
    expect(f.store.worker(f.worker_id)?.hold_reason).toBeNull();

    // Queued follow-up delivered ONCE; hung turn never replayed.
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[0]!.text).toBe("hung turn prompt");
    expect(h.prompts[1]!.text).toContain("queued room follow-up");

    // One sanitized notice confirming interrupt + sanitized audit record (digest + queued count, no native_turn_id or raw error).
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain("auto-interrupt confirmed (same session preserved)");
    const audits = f.store.db.prepare<[string], { action: string; detail: string }>(
      "SELECT action, detail FROM audit WHERE worker_id = ? AND action = 'worker_stall_interrupt'"
    ).all(f.worker_id);
    expect(audits).toHaveLength(1);
    const parsedAudit = JSON.parse(audits[0]!.detail);
    expect(parsedAudit).toMatchObject({ outcome: "interrupted", queued_inputs: 1 });
    expect(parsedAudit.stall_key).toMatch(/^[a-f0-9]{64}$/);
    expect(parsedAudit.native_turn_id).toBeUndefined();
    expect(parsedAudit.error).toBeUndefined();
  });

  test("opt-in unconfirmed/timed-out interrupt fences pending write, never auto-restarts or holds, and directs to --or-restart", async () => {
    let releaseLateCancel!: (outcome: InterruptOutcome) => void;
    const f = createSetup({
      autoInterrupt: true,
      controlTimeoutMs: 30,
      handleBehavior: {
        onInterrupt: () => new Promise<InterruptOutcome>((resolve) => {
          releaseLateCancel = resolve;
        })
      }
    });
    const live = await f.boot();
    const h = f.getHandle();

    await f.server.submit(f.worker_id, "wedged turn", "start_turn", "operator");
    const hungTurnId = h.activeTurn!;
    f.advance(5 * MINUTES);
    await f.server.noticeWorkerAttention();

    expect(h.interruptArgs).toEqual([hungTurnId]);
    expect(f.store.worker(f.worker_id)?.restart_next).toBe(0);
    expect(f.store.worker(f.worker_id)?.hold_reason).toBeNull();
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain("auto-interrupt was unconfirmed");
    expect(f.wakes[0]).toContain(`tt server interrupt ${f.worker_id} --or-restart`);

    // Repeated ticks on same turn do NOT issue a second interrupt or second notice.
    f.advance(5 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(h.interruptArgs).toEqual([hungTurnId]);
    expect(f.wakes).toHaveLength(1);

    // Even if a new turn starts while the timed-out cancel write is still unsettled (blockedControlHandles),
    // no overlapping interrupt is sent — falls back to notice-only.
    h.activeTurn = null;
    h.emit({ type: "turn_completed", native_turn_id: hungTurnId, outcome: "error" });
    h.emit({ type: "turn_started", native_turn_id: "turn-after-timeout" });
    f.advance(5 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(h.interruptArgs).toEqual([hungTurnId]);
    expect(f.wakes).toHaveLength(2);
    expect(f.store.latestGeneration(f.worker_id)?.generation).toBe(live.generation);

    // Settle the late cancel cleanly for teardown.
    releaseLateCancel("unconfirmed");
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  test("probe and operator races win over opt-in auto-interrupt (progress, version bump, pending control, pending model change, non-alive probe, closing room)", async () => {
    // 1. Progress during probe -> progress wins, zero interrupt.
    {
      const f = createSetup({
        autoInterrupt: true,
        handleBehavior: {
          onProbe: async (h): Promise<"alive"> => {
            h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "text", detail: { text: "finally streaming" } });
            return "alive";
          }
        }
      });
      await f.boot();
      await f.server.submit(f.worker_id, "work", "start_turn", "operator");
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(f.getHandle().probeCalls).toBe(1);
      expect(f.getHandle().interruptArgs).toEqual([]);
      expect(f.wakes).toEqual([]);
    }

    // 2. desired_version bump during probe -> operator wins, zero interrupt.
    {
      let bump!: () => void;
      const f = createSetup({
        autoInterrupt: true,
        handleBehavior: {
          onProbe: async (): Promise<"alive"> => {
            bump();
            return "alive";
          }
        }
      });
      bump = () => f.store.setWorkerAutoInterruptStalled(f.worker_id, true, "human:operator", f.at());
      await f.boot();
      await f.server.submit(f.worker_id, "work", "start_turn", "operator");
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(f.getHandle().probeCalls).toBe(1);
      expect(f.getHandle().interruptArgs).toEqual([]);
    }

    // 3. Pending operator control request -> operator wins (0 interrupts), STILL emits one sanitized notice.
    {
      const f = createSetup({ autoInterrupt: true });
      await f.boot();
      await f.server.submit(f.worker_id, "work", "start_turn", "operator");
      f.store.createControlRequest({
        request_id: "op-ctrl-1",
        worker_id: f.worker_id,
        kind: "interrupt",
        actor: "human:operator",
        created_at: f.at()
      });
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(f.getHandle().probeCalls).toBe(0);
      expect(f.getHandle().interruptArgs).toEqual([]);
      expect(f.wakes).toHaveLength(1);
      expect(f.wakes[0]).toContain("has had no model activity for 5m");
      // Second tick does not spam a second notice.
      f.advance(1 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(f.wakes).toHaveLength(1);
    }

    // 4. Pending queued model change -> operator wins (0 interrupts), STILL emits one sanitized notice.
    {
      const f = createSetup({ autoInterrupt: true });
      await f.boot();
      await f.server.submit(f.worker_id, "work", "start_turn", "operator");
      f.store.updateWorkerModelChange(f.worker_id, {
        request_id: "mc-1",
        revision: 1,
        previous_model: null,
        requested_model: "claude-sonnet-4-6",
        target_model: "claude-sonnet-4-6",
        expected_resolved_model: "claude-sonnet-4-6",
        mode: "next_turn",
        status: "queued",
        actor: "human:operator",
        error: null,
        applied_generation: null,
        requested_at: f.at(),
        updated_at: f.at()
      });
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(f.getHandle().probeCalls).toBe(0);
      expect(f.getHandle().interruptArgs).toEqual([]);
      expect(f.wakes).toHaveLength(1);
    }

    // 5. Probe returns unknown -> 0 interrupts, STILL emits one sanitized notice; probe returns gone -> 0 interrupts, 0 notices.
    {
      const fUnknown = createSetup({ autoInterrupt: true, handleBehavior: { onProbe: async (): Promise<"unknown"> => "unknown" } });
      await fUnknown.boot();
      await fUnknown.server.submit(fUnknown.worker_id, "work", "start_turn", "operator");
      fUnknown.advance(5 * MINUTES);
      await fUnknown.server.noticeWorkerAttention();
      expect(fUnknown.getHandle().probeCalls).toBe(1);
      expect(fUnknown.getHandle().interruptArgs).toEqual([]);
      expect(fUnknown.wakes).toHaveLength(1);
      // Repeated tick does not spam.
      fUnknown.advance(1 * MINUTES);
      await fUnknown.server.noticeWorkerAttention();
      expect(fUnknown.wakes).toHaveLength(1);

      const fGone = createSetup({ autoInterrupt: true, handleBehavior: { onProbe: async (): Promise<"gone"> => "gone" } });
      await fGone.boot();
      await fGone.server.submit(fGone.worker_id, "work", "start_turn", "operator");
      fGone.advance(5 * MINUTES);
      await fGone.server.noticeWorkerAttention();
      expect(fGone.getHandle().probeCalls).toBe(1);
      expect(fGone.getHandle().interruptArgs).toEqual([]);
      expect(fGone.wakes).toEqual([]);
    }

    // 6. Room begins closing during probe -> 0 interrupts AND 0 stale notices (and portal hides model_silence).
    {
      let closeRoom!: () => void;
      const f = createSetup({
        autoInterrupt: true,
        handleBehavior: {
          onProbe: async (): Promise<"alive"> => {
            closeRoom();
            return "alive";
          }
        }
      });
      closeRoom = () => {
        f.room.db.prepare(
          `INSERT INTO room_down_attempts (attempt_id, room_id, actor, phase, started_at, deadline_at)
           VALUES ('down-race', ?, 'human:operator', 'closing', ?, ?)`
        ).run(f.room_id, f.at(), f.at());
      };
      await f.boot();
      await f.server.submit(f.worker_id, "work", "start_turn", "operator");
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(f.getHandle().probeCalls).toBe(1);
      expect(f.getHandle().interruptArgs).toEqual([]);
      expect(f.wakes).toEqual([]);
      expect(f.portal().needs.some(n => n.kind === "model_silence")).toBe(false);
    }
  });

  test("microtask transitions right before handle.interrupt are fenced synchronously and missing workerAttentionRoomSafe fails closed", async () => {
    for (const kind of ["tool", "permission", "progress", "operator_off"] as const) {
      let safeCalls = 0;
      let firedMicrotask = false;
      let trigger!: () => void;
      const f = createSetup({
        autoInterrupt: true,
        wrapRoomSafe: (orig) => (input) => {
          safeCalls += 1;
          const result = orig(input);
          // 1st call: initial safeRoom, 2nd: beforeProbe, 3rd: afterProbe (right before performInterrupt).
          if (safeCalls === 3 && !firedMicrotask) {
            firedMicrotask = true;
            queueMicrotask(() => trigger());
          }
          return result;
        }
      });
      await f.boot();
      const h = f.getHandle();
      trigger = () => {
        if (kind === "tool") {
          h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "tool_started", activity_id: "late-t1", detail: { tool: "Bash" } });
        } else if (kind === "permission") {
          h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "permission_requested", activity_id: "late-p1" });
        } else if (kind === "progress") {
          h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "text", detail: { text: "late model token" } });
        } else {
          f.store.setWorkerAutoInterruptStalled(f.worker_id, false, "human:operator", f.at());
        }
      };
      await f.server.submit(f.worker_id, "work", "start_turn", "operator");
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(firedMicrotask).toBe(true);
      expect(h.interruptArgs).toEqual([]);
      if (kind === "operator_off") {
        // Still model-silent, so opt-out falls back to ONE default notice.
        expect(f.wakes).toHaveLength(1);
        expect(f.wakes[0]).toContain("has had no model activity for 5m");
      } else {
        // No longer model-silent -> zero stale notices.
        expect(f.wakes).toEqual([]);
      }
    }

    // Missing workerAttentionRoomSafe fails closed for automatic cancel.
    const fNoSafe = createSetup({ autoInterrupt: true, omitRoomSafeCheck: true });
    await fNoSafe.boot();
    await fNoSafe.server.submit(fNoSafe.worker_id, "work", "start_turn", "operator");
    fNoSafe.advance(5 * MINUTES);
    await fNoSafe.server.noticeWorkerAttention();
    expect(fNoSafe.getHandle().interruptArgs).toEqual([]);
  });

  test("failed/no-keeper notice is not marked sent and tracks attemptedCancel independently so a later keeper gets notice without a second cancel", async () => {
    const f = createSetup({
      autoInterrupt: true,
      assignKeeper: false,
      handleBehavior: { interruptOutcome: "unconfirmed" }
    });
    await f.boot();
    const h = f.getHandle();
    await f.server.submit(f.worker_id, "hung", "start_turn", "operator");
    const hungTurnId = h.activeTurn!;

    // At 5m with no keeper assigned: bounded cancel runs ONCE, notice is not accepted (0 wakes).
    f.advance(5 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(h.interruptArgs).toEqual([hungTurnId]);
    expect(f.wakes).toEqual([]);

    // Assign keeper and tick again: notice IS delivered once preserving outcome, ZERO second cancel!
    f.room.setRoomKeeper({ room_id: f.room_id, agent_id: "human:operator", alias: "fixture" });
    f.advance(1 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(h.interruptArgs).toEqual([hungTurnId]);
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain("auto-interrupt was unconfirmed");
    expect(f.wakes[0]).toContain("to cancel or, if unconfirmed or unsupported, restart on the same session");

    // Subsequent tick does not repeat the notice.
    f.advance(1 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(1);
    expect(h.interruptArgs).toEqual([hungTurnId]);
  });

  test("post-await performInterrupt revalidates same turn/session/safe room before unconfirmed advice, preserves dispatch silence in audit, and never double-cancels", async () => {
    for (const duringAwait of ["progress", "permission", "success", "restart"] as const) {
      let onDuring!: (h: StallFakeHandle) => void;
      const f = createSetup({
        autoInterrupt: true,
        handleBehavior: {
          onInterrupt: async (h): Promise<"unconfirmed"> => {
            onDuring(h);
            return "unconfirmed";
          }
        }
      });
      await f.boot();
      onDuring = (h) => {
        if (duringAwait === "progress") {
          h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "text", detail: { text: "resumed during cancel" } });
        } else if (duringAwait === "permission") {
          h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "permission_requested", activity_id: "perm-await" });
        } else if (duringAwait === "success") {
          const id = h.activeTurn!;
          h.activeTurn = null;
          h.emit({ type: "turn_completed", native_turn_id: id, outcome: "success" });
        } else {
          f.store.requestRestart(f.worker_id, false, "human:operator", f.at());
        }
      };

      await f.server.submit(f.worker_id, "slow turn", "start_turn", "operator");
      const turnId = f.getHandle().activeTurn!;
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();

      // Cancel ran once; audit captured the original >=5m dispatch silence (never 0s); ZERO stale --or-restart advice sent.
      expect(f.getHandle().interruptArgs).toEqual([turnId]);
      expect(f.wakes).toEqual([]);
      const audits = f.store.db.prepare<[string], { detail: string }>(
        "SELECT detail FROM audit WHERE worker_id = ? AND action = 'worker_stall_interrupt'"
      ).all(f.worker_id);
      expect(audits).toHaveLength(1);
      expect(JSON.parse(audits[0]!.detail).silent_ms).toBeGreaterThanOrEqual(5 * MINUTES);

      if (duringAwait === "progress") {
        // If the same turn later goes silent for another 5m, attemptedCancel stays true -> NO second cancel, one notice only.
        f.advance(5 * MINUTES);
        await f.server.noticeWorkerAttention();
        expect(f.getHandle().interruptArgs).toEqual([turnId]);
        expect(f.wakes).toHaveLength(1);
      }
    }

    // Scope drift across ticks (both session drift and room_id drift):
    // zero notices while drifted for two ticks, then restoring original scope delivers ONE notice with ONE total interrupt.
    for (const driftKind of ["session", "room"] as const) {
      let drifted = false;
      let originalSession!: string;
      const f = createSetup({
        autoInterrupt: true,
        wrapRoomSafe: (orig) => (input) => {
          const res = orig(input);
          if (!res) return null;
          return driftKind === "room" && drifted ? { room_id: "other-room-id" } : res;
        },
        handleBehavior: {
          onInterrupt: async (h): Promise<"unconfirmed"> => {
            drifted = true;
            if (driftKind === "session") {
              h.sessionId = () => (drifted ? "session-other" : originalSession);
            }
            return "unconfirmed";
          }
        }
      });
      await f.boot();
      const h = f.getHandle();
      originalSession = h.sessionId()!;

      await f.server.submit(f.worker_id, "drifting turn", "start_turn", "operator");
      const turnId = h.activeTurn!;
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(h.interruptArgs).toEqual([turnId]);
      expect(f.wakes).toEqual([]);

      // Two subsequent ticks while drifted -> still ZERO wakes, ZERO second interrupt.
      f.advance(1_000);
      await f.server.noticeWorkerAttention();
      f.advance(1_000);
      await f.server.noticeWorkerAttention();
      expect(h.interruptArgs).toEqual([turnId]);
      expect(f.wakes).toEqual([]);

      // Restoring original session/room scope delivers ONE notice preserving unconfirmed outcome with ONE total interrupt.
      drifted = false;
      f.advance(1_000);
      await f.server.noticeWorkerAttention();
      expect(h.interruptArgs).toEqual([turnId]);
      expect(f.wakes).toHaveLength(1);
      expect(f.wakes[0]).toContain("auto-interrupt was unconfirmed");
    }
  });

  test("separate explicit --or-restart restarts on the exact same session, delivers queued room envelope once, and never replays uncertain work", async () => {
    const f = createSetup({
      autoInterrupt: true,
      handleBehavior: { interruptOutcome: "unconfirmed" }
    });
    const gen1 = await f.boot();
    const h1 = f.getHandle();

    // First input starts and goes silent; second real room envelope queues behind it.
    const first = await f.server.submit(f.worker_id, "uncertain hung prompt", "start_turn", "operator");
    expect(first.outcome).toBe("accepted");
    await f.sendRoomMessage("real room envelope after restart");

    // Opt-in stall auto-interrupt fails as unconfirmed -> does NOT restart.
    f.advance(5 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.store.worker(f.worker_id)?.restart_next).toBe(0);
    expect(f.handles).toHaveLength(1);

    // Operator explicitly runs interrupt --or-restart -> restarts on SAME session (fresh=false).
    const wBefore = f.store.worker(f.worker_id)!;
    f.store.createControlRequest({
      request_id: "op-or-restart",
      worker_id: f.worker_id,
      kind: "interrupt",
      actor: "human:operator",
      or_restart: true,
      authorized_generation: gen1.generation,
      authorized_desired_version: wBefore.desired_version,
      authorized_room_id: f.room_id,
      authorized_is_operator: true,
      created_at: f.at()
    });
    f.server.startControlRequests(f.worker_id);
    await new Promise(resolve => setTimeout(resolve, 40));
    const ctrl = f.store.controlRequest("op-or-restart")!;
    expect(ctrl.state).toBe("completed");
    expect(ctrl.outcome).toBe("unconfirmed");
    expect(ctrl.restarted).toBe(1);
    expect(f.store.worker(f.worker_id)?.restart_next).toBe(1);
    expect(f.store.worker(f.worker_id)?.fresh_next).toBe(0);

    // Tick 1 stops gen1; tick 2 starts gen2 resuming gen1.session_id.
    await f.server.tick();
    await new Promise(resolve => setTimeout(resolve, 30));
    await f.server.tick();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(f.handles).toHaveLength(2);
    expect(f.startCalls[1]).toEqual({ generation: 2, resumeSession: gen1.session_id });
    const gen2 = f.store.latestGeneration(f.worker_id)!;
    const h2 = f.getHandle();
    expect(h2.sessionId()).toBe(gen1.session_id);
    expect(h2.prompts).toEqual([]);
    expect(f.store.input(first.input_id)?.state).toBe("uncertain");

    // Register gen2's server endpoint and send the follow-up room envelope; gen2 runs it ONCE and never replays uncertain work.
    f.registerMemberForLive(gen2);
    await f.sendRoomMessage("rearmed gen2 room envelope");
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(h2.prompts).toHaveLength(1);
    expect(h2.prompts[0]!.text).toContain("rearmed gen2 room envelope");
    expect(h2.prompts.some(p => p.text.includes("uncertain hung prompt"))).toBe(false);
    expect(h1.prompts.map(p => p.text)).toEqual(["uncertain hung prompt"]);
  });

  test("operator CLI, chat /who, and turn visibility: default off, opt-in toggle, refuses non-operator and keepers", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-stall-cli-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, "data");
    const stateBase = path.join(root, "state-base");
    const cwd = path.join(root, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
    vi.stubEnv("TT_SERVER_STATE_DIR", stateBase);

    const serverRoot = prepareServerRoot(dataDir);
    const paths = serverPaths(serverRoot.dir);
    const store = new ServerStore(paths.database);
    cleanups.push(() => store.close());
    const nowIso = "2026-12-10T10:00:00.000Z";

    store.addWorker({
      worker_id: "w-room",
      harness: "claude",
      cwd,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, "human:operator", nowIso);
    store.addWorker({
      worker_id: "k-lead",
      harness: "claude",
      cwd,
      keeper: { alias: "lead", remote_control: false },
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, "human:operator", nowIso);

    // Non-operator is refused on BOTH stall-interrupt and add --auto-interrupt-stalled (zero writes).
    cliIdentity.current = {
      identity: { agent_id: "claude:member", process_metadata: {} },
      source: "harness_cli_env_detection"
    };
    await expect(handleServerCommand(parseCommand(["server", "stall-interrupt", "w-room", "on"])))
      .rejects.toThrow(/Only the operator/);
    await expect(handleServerCommand(parseCommand(["server", "add", "w-denied", "--harness", "claude", "--cwd", cwd, "--auto-interrupt-stalled"])))
      .rejects.toThrow(/Only the operator/);
    expect(store.worker("w-denied")).toBeNull();

    // Operator is refused on trailing value `--auto-interrupt-stalled false` and `--auto-interrupt-stalled=false` (zero writes).
    cliIdentity.current = {
      identity: { agent_id: "human:operator", process_metadata: {} },
      source: "human_cli_default"
    };
    await expect(handleServerCommand(parseCommand(["server", "add", "w-badval", "--harness", "claude", "--cwd", cwd, "--auto-interrupt-stalled", "false"])))
      .rejects.toThrow(/Usage: tt server add/);
    await expect(handleServerCommand(parseCommand(["server", "add", "w-badval", "--harness", "claude", "--cwd", cwd, "--auto-interrupt-stalled=false"])))
      .rejects.toThrow(/Unknown option/);
    expect(store.worker("w-badval")).toBeNull();
    await expect(handleServerCommand(parseCommand(["server", "stall-interrupt", "k-lead", "on"])))
      .rejects.toThrow(/Keeper worker k-lead does not support stall auto-interrupt/);

    let stdoutBuf = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdoutBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    });
    const takeStdout = () => {
      const out = stdoutBuf;
      stdoutBuf = "";
      return out;
    };

    await handleServerCommand(parseCommand(["server", "stall-interrupt", "w-room", "on", "--json"]));
    expect(JSON.parse(takeStdout())).toMatchObject({ worker: "w-room", auto_interrupt_stalled: true });

    // Record a busy model-silent generation and verify status, turn, and /who visibility.
    // Silent for 6 waking minutes, with a long sleep in between.
    const asleepMs = 190 * MINUTES;
    const wokeAt = Date.now() - 5 * MINUTES;
    store.saveAsleepSpans([{ from: wokeAt - asleepMs, to: wokeAt }]);
    const silentAt = new Date(wokeAt - asleepMs - MINUTES).toISOString();
    store.recordGeneration({
      worker_id: "w-room",
      generation: 1,
      pid: process.pid,
      process_started_at: "2026-12-10T10:00:00.000Z",
      pgid: process.pid,
      session_id: "sess-1",
      state: "busy",
      started_at: silentAt
    });
    store.updateGeneration("w-room", 1, {
      state: "busy",
      turn_phase: "model",
      turn_started_at: silentAt,
      last_model_activity_at: silentAt,
      last_progress_at: silentAt
    });
    // Write a live lock so status/turn see daemon running with fake liveness.
    fs.writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, process_started_at: "2026-12-10T10:00:00.000Z", started_at: silentAt }));
    const alwaysAlive = () => "alive" as const;

    await handleServerCommand(parseCommand(["server", "status"]), { liveness: alwaysAlive });
    const statusText = takeStdout();
    expect(statusText).toContain("model silent 6m");
    expect(statusText).toContain("auto-interrupt");

    await handleServerCommand(parseCommand(["server", "turn", "w-room", "--json"]), { liveness: alwaysAlive });
    const turnJson = JSON.parse(takeStdout());
    expect(turnJson.auto_interrupt_stalled).toBe(true);
    expect(turnJson).toMatchObject({ model_silence_at: silentAt, model_silence_asleep_ms: asleepMs });
    await handleServerCommand(parseCommand(["server", "turn", "w-room", "--text"]), { liveness: alwaysAlive });
    expect(takeStdout()).toContain("model silent 6m");

    // When the daemon is stopped, neither status nor turn claims live model silence.
    const alwaysGone = () => "gone" as const;
    await handleServerCommand(parseCommand(["server", "status", "--json"]), { liveness: alwaysGone });
    const stoppedStatus = JSON.parse(takeStdout());
    const stoppedWorker = stoppedStatus.workers.find((w: { worker_id: string }) => w.worker_id === "w-room");
    expect(stoppedWorker.model_silence_at).toBeUndefined();
    expect(stoppedWorker.model_silence_asleep_ms).toBeUndefined();
    await handleServerCommand(parseCommand(["server", "turn", "w-room", "--json"]), { liveness: alwaysGone });
    const stoppedTurn = JSON.parse(takeStdout());
    expect(stoppedTurn.model_silence_at).toBeNull();
    expect(stoppedTurn.auto_interrupt_stalled).toBe(true);

    // Boolean flag registry keeps --auto-interrupt-stalled from consuming positional args.
    const parsedAdd = parseCommand(["server", "add", "--auto-interrupt-stalled", "w-flag", "--harness", "claude", "--cwd", cwd]);
    expect(parsedAdd.options.get("auto-interrupt-stalled")).toBe(true);
    expect(parsedAdd.positionals).toEqual(["add", "w-flag"]);

    // Chat /who surfaces model silent + auto-interrupt.
    const routed = routeHeadlessWorkers(
      { kind: "ready", daemon: "running", workers: readServerWorkers(store.db, Date.now()) },
      {
        membersForSession: () => [],
        memberAlive: () => false,
        roomForPath: (p) => ({ room_path: p, room_id: null })
      }
    );
    const who = headlessWhoLines(routed.workers.filter(w => !w.keeper), id => id, new Date());
    expect(who[0]).toContain("model silent 6m");
    expect(who[0]).toContain("auto-interrupt");

    // Toggle off via shared chat helper.
    const off = setWorkerStallInterrupt({
      dataDir,
      workerId: "w-room",
      enabled: false,
      actor: "human:operator",
      isOperator: true
    });
    expect(off.auto_interrupt_stalled).toBe(false);
    expect(readServerWorkers(store.db, Date.now()).find(w => w.worker_id === "w-room")?.auto_interrupt_stalled).toBeUndefined();

    // Chat /worker stall-interrupt enforces genuine operator provenance (not human: prefix alone) with zero writes when inside a harness.
    const chatService = new TalkingStickService({ dataDir, hostId: "local-chat-fixture", processLivenessChecker: () => "alive" });
    cleanups.push(() => chatService.close());
    chatService.openRoom({ context_path: cwd });
    const runChatToggle = async (insideHarness: boolean) => {
      const input = new PassThrough();
      const output = Object.assign(new PassThrough(), { columns: 100, rows: 24 });
      let text = "";
      output.on("data", (chunk: Buffer | string) => { text += chunk.toString(); });
      const session = runChatSession({
        runtime: { commands: new TalkingStickCommands(chatService), close() {} },
        identity: { agent_id: "human:operator", process_metadata: { host_id: "local-chat-fixture", session_kind: "human_chat" } },
        context_path: cwd,
        input,
        output,
        terminal: false,
        color: false,
        history: 0,
        show_turn_events: false,
        poll_ms: 5,
        room_management: !insideHarness,
        inside_harness: () => insideHarness
      });
      await new Promise(resolve => setTimeout(resolve, 40));
      input.write("/worker stall-interrupt w-room on\n");
      await new Promise(resolve => setTimeout(resolve, 60));
      input.write("/quit\n");
      input.end();
      await session;
      return text;
    };

    const harnessOut = await runChatToggle(true);
    expect(harnessOut).toContain("Only the operator");
    expect(readServerWorkers(store.db, Date.now()).find(w => w.worker_id === "w-room")?.auto_interrupt_stalled).toBeUndefined();

    const operatorOut = await runChatToggle(false);
    expect(operatorOut).toContain("opt-in bounded stall auto-interrupt enabled");
    expect(readServerWorkers(store.db, Date.now()).find(w => w.worker_id === "w-room")?.auto_interrupt_stalled).toBe(true);
  });
});

describe("computer sleep is not worker silence", () => {
  const SLEEP = 190 * MINUTES;
  const queue = (f: ReturnType<typeof createSetup>, generation: number) => f.store.journalInput({
    input_id: "q-sleep", worker_id: f.worker_id, generation, mode: "start_turn", source: "tt_envelope", created_at: f.at()
  });

  test("a healthy turn is not reported or interrupted after hours asleep, and a real stall afterwards still is", async () => {
    const f = createSetup({ sleepAware: true, autoInterrupt: true, handleBehavior: { interruptOutcome: "interrupted" } });
    const live = await f.boot();
    const h = f.getHandle();
    await f.server.submit(f.worker_id, "work", "start_turn", "operator");
    const turn = h.activeTurn!;
    queue(f, live.generation);
    f.run(4 * MINUTES);
    f.advance(SLEEP);
    // The first check runs before any heartbeat or worker event.
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);
    expect(h.interruptArgs).toEqual([]);
    expect(f.view().workers[0]).not.toHaveProperty("model_silence_at");
    expect(f.view().workers[0]).not.toHaveProperty("overdue_queue_at");
    expect(f.portal().needs.filter(need => need.subject_id === f.worker_id)).toEqual([]);

    // The worker carries on a minute after waking.
    f.run(MINUTES);
    h.emit({ type: "activity", native_turn_id: turn, kind: "text", detail: { text: "back" } });
    f.run(5 * MINUTES - AWAKE_HEARTBEAT_MS);
    await f.server.noticeWorkerAttention();
    expect(h.interruptArgs).toEqual([]);

    // Five waking minutes without progress is a real stall.
    f.run(AWAKE_HEARTBEAT_MS);
    await f.server.noticeWorkerAttention();
    expect(h.interruptArgs).toEqual([turn]);
    expect(f.wakes[0]).toContain("no model activity for 5m");
  });

  test("a turn that was stalling before sleep is reported once the wait after waking ends, with waking time only", async () => {
    const f = createSetup({ sleepAware: true });
    await f.boot();
    f.getHandle().emit({ type: "turn_started", native_turn_id: "t" });
    f.run(4 * MINUTES);
    f.advance(SLEEP);
    await f.server.noticeWorkerAttention();
    f.run(WAKE_SETTLE_MS - AWAKE_HEARTBEAT_MS);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);
    f.run(AWAKE_HEARTBEAT_MS);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain("no model activity for 6m");
    expect(f.view().workers[0].model_silence_at).toBeTruthy();
    expect(f.portal().needs.find(need => need.kind === "model_silence")?.summary).toContain("no model activity for 6m");
  });

  test("a tool and queued input need their full waking time", async () => {
    const f = createSetup({ sleepAware: true });
    const live = await f.boot();
    const h = f.getHandle();
    h.emit({ type: "turn_started", native_turn_id: "t" });
    h.emit({ type: "activity", native_turn_id: "t", kind: "tool_started", activity_id: "build", detail: { tool: "build" } });
    f.run(10 * MINUTES);
    f.advance(SLEEP);
    f.run(3 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toEqual([]);
    expect(f.view().workers[0]).not.toHaveProperty("long_tool_at");
    queue(f, live.generation);
    f.run(15 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain("1 waiting · oldest 15m");
    // The first mark after waking ends the sleep, so up to one interval more is needed.
    f.run(2 * MINUTES + AWAKE_HEARTBEAT_MS);
    await f.server.noticeWorkerAttention();
    expect(f.view().workers[0].long_tool_at).toBeTruthy();
    expect(f.portal().needs.find(need => need.kind === "long_tool")?.summary).toContain("has run a tool for 30m");
    const notices = f.room.db.prepare<[], { payload_json: string }>("SELECT payload_json FROM room_events ORDER BY event_seq").all();
    expect(notices.filter(row => row.payload_json?.includes("has been running a tool for 30m"))).toHaveLength(1);
  });

  test("brief wakes during a long sleep do not add up to a stall before the worker can recover", async () => {
    const f = createSetup({ sleepAware: true, autoInterrupt: true });
    await f.boot();
    await f.server.submit(f.worker_id, "work", "start_turn", "operator");
    for (let i = 0; i < 12; i++) {
      f.advance(15 * MINUTES);
      await f.server.noticeWorkerAttention();
      f.run(45_000);
      await f.server.noticeWorkerAttention();
    }
    expect(f.getHandle().interruptArgs).toEqual([]);
    expect(f.wakes).toEqual([]);
  });

  test("the record survives a server restart and ignores short delays and clock corrections", () => {
    const f = createSetup();
    const clock = new AwakeClock(readAsleepSpans(f.store.db), spans => f.store.saveAsleepSpans(spans));
    const start = f.clock().getTime();
    for (const at of [start, start + 20_000, start + 10_000, start + 15_000]) expect(clock.observe(at)).toBeNull();
    clock.observe(start + 15_000 + SLEEP);
    const reopened = new AwakeClock(readAsleepSpans(f.store.db));
    expect(reopened.asleepBetween(start, start + SLEEP + MINUTES)).toBe(SLEEP);
    expect(reopened.asleepBetween(start + 15_000 + SLEEP, start + 2 * SLEEP)).toBe(0);
    expect(reopened.settling(start + 15_000 + SLEEP)).toBe(true);
    expect(reopened.settling(start + 15_000 + SLEEP + WAKE_SETTLE_MS)).toBe(false);
  });

  // Auto-interrupt checks the room when planning, before and after the probe, and at dispatch; a notice when planning and before sending.
  test.each([[true, 4], [false, 2]])("sleep during any room check stops the cancel and the notice (auto-interrupt %s)", async (autoInterrupt, roomChecks) => {
    let checks = 0;
    let sleepOn = 0;
    const f = createSetup({ sleepAware: true, autoInterrupt, wrapRoomSafe: orig => input => {
      const safe = orig(input);
      if (++checks === sleepOn) f.advance(SLEEP);
      return safe;
    } });
    await f.boot();
    await f.server.submit(f.worker_id, "work", "start_turn", "operator");
    const h = f.getHandle();
    for (sleepOn = 1; sleepOn <= roomChecks; sleepOn++) {
      h.emit({ type: "activity", native_turn_id: h.activeTurn!, kind: "text", detail: { text: "progress" } });
      f.run(5 * MINUTES);
      checks = 0;
      await f.server.noticeWorkerAttention();
      expect(checks).toBeGreaterThanOrEqual(sleepOn);
      expect(h.interruptArgs).toEqual([]);
      expect(f.wakes).toEqual([]);
      f.run(WAKE_SETTLE_MS);
    }
  });

  test("sleep noticed only by the time read at dispatch still stops the cancel", async () => {
    const f = createSetup({ sleepAware: true, autoInterrupt: true });
    await f.boot();
    await f.server.submit(f.worker_id, "work", "start_turn", "operator");
    f.run(5 * MINUTES);
    const server = f.server as unknown as { checkStallAutoInterruptFence(input: { ownsInterrupting?: boolean }): unknown };
    const check = server.checkStallAutoInterruptFence.bind(f.server);
    let slept = 0;
    vi.spyOn(server, "checkStallAutoInterruptFence").mockImplementation(input => {
      const verified = check(input);
      if (verified && input.ownsInterrupting && !slept++) f.advance(SLEEP);
      return verified;
    });
    await f.server.noticeWorkerAttention();
    expect(slept).toBe(1);
    expect(f.getHandle().interruptArgs).toEqual([]);
    expect(f.wakes).toEqual([]);
    // The same silence is still acted on once the worker has had its chance.
    f.run(WAKE_SETTLE_MS);
    await f.server.noticeWorkerAttention();
    expect(f.getHandle().interruptArgs).toHaveLength(1);
  });

  test("a message waiting since before sleep shows its waking age everywhere", async () => {
    const f = createSetup({ sleepAware: true });
    const live = await f.boot();
    const h = f.getHandle();
    h.emit({ type: "turn_started", native_turn_id: "t" });
    h.emit({ type: "activity", native_turn_id: "t", kind: "tool_started", activity_id: "build", detail: { tool: "build" } });
    queue(f, live.generation);
    f.run(10 * MINUTES);
    f.advance(SLEEP);
    f.run(6 * MINUTES);
    await f.server.noticeWorkerAttention();
    expect(f.wakes).toHaveLength(1);
    const [, age] = /1 waiting · oldest (\d+m)/.exec(f.wakes[0]!) ?? [];
    expect(["15m", "16m"]).toContain(age);
    expect(f.portal().needs.find(need => need.kind === "queued_input")?.summary).toContain(`1 waiting · oldest ${age}`);
  });

  test("sleep during a worker's probe reports nothing about its queue", async () => {
    let sleep = false;
    const f = createSetup({ sleepAware: true, autoInterrupt: true, handleBehavior: { onProbe: () => {
      if (sleep) f.advance(SLEEP);
      sleep = false;
      return "alive";
    } } });
    const live = await f.boot();
    await f.server.submit(f.worker_id, "work", "start_turn", "operator");
    queue(f, live.generation);
    f.run(16 * MINUTES);
    sleep = true;
    await f.server.noticeWorkerAttention();
    expect(sleep).toBe(false);
    expect(f.wakes).toEqual([]);
    expect(f.getHandle().interruptArgs).toEqual([]);
  });

  test("a clock set back neither counts sleep twice nor hides the time that follows", () => {
    const f = createSetup();
    const clock = new AwakeClock([], spans => f.store.saveAsleepSpans(spans));
    const start = f.clock().getTime();
    const at = (minutes: number) => start + minutes * MINUTES;
    for (const minutes of [0, 60, 30]) clock.observe(at(minutes));
    for (const read of [clock, new AwakeClock(readAsleepSpans(f.store.db))]) {
      expect(read.asleepBetween(at(0), at(30))).toBe(30 * MINUTES);
      expect(read.asleepBetween(at(30), at(60))).toBe(0);
    }
    clock.observe(at(90));
    for (const read of [clock, new AwakeClock(readAsleepSpans(f.store.db))]) expect(read.asleepBetween(at(0), at(90))).toBe(90 * MINUTES);
  });

  test("an idle room's check and its escalation count waking time only", async () => {
    const f = createSetup({ sleepAware: true });
    await f.boot();
    f.room.addGoal({ room_id: f.room_id, agent_id: "human:operator", brief: "finish it", completion_criterion: "done" });
    await f.server.checkIdleRooms();
    f.run(5 * MINUTES);
    f.advance(SLEEP);
    expect(await f.server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    f.run(9 * MINUTES);
    expect((await f.server.checkIdleRooms()).woke).toBe(0);
    f.run(MINUTES);
    expect((await f.server.checkIdleRooms()).woke).toBe(1);
  });

  test("the running server notices a jump in time and keeps it for status readers", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-asleep-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T22:20:00.000Z") });
    cleanups.push(() => { vi.useRealTimers(); });
    const lines: string[] = [];
    const until = async (text: string) => {
      for (let i = 0; i < 1_000 && !lines.some(line => line.includes(text)); i++) await new Promise(resolve => setTimeout(resolve, 10));
      expect(lines.join("\n")).toContain(text);
    };
    const stop = new AbortController();
    const env = { TT_SERVER_STATE_DIR: path.join(root, "server"), TALKING_STICK_DISABLE_SKILL_SYNC: "1" };
    const running = runServer({ dataDir, adapters: {}, signal: stop.signal, tickIntervalMs: 20, env, log: line => lines.push(line),
      processLiveness: () => "alive" });
    try {
      await until("server running");
      vi.setSystemTime(new Date("2026-12-29T01:30:00.000Z"));
      await until("asleep or not running for 3h10m");
      const store = new ServerStore(serverPaths(prepareServerRoot(dataDir, env).dir).database);
      try {
        expect(readAsleepSpans(store.db)).toEqual([{ from: Date.parse("2026-12-28T22:20:00.000Z"), to: Date.parse("2026-12-29T01:30:00.000Z") }]);
      } finally { store.close(); }
    } finally {
      stop.abort();
      await running;
    }
  });
});
