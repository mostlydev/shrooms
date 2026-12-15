import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parseCommand } from "../src/cli/parser.js";
import { headlessWhoLines, routeHeadlessWorkers } from "../src/cli/chat-server.js";
import { handleServerCommand, setWorkerStallInterrupt } from "../src/cli/server-commands.js";
import type { DerivedIdentity } from "../src/identity.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import type { Capabilities, Harness, HarnessAdapter, InputMode, InputOutcome, InterruptOutcome, WorkerEvent, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { Server } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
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
  modelSilenceNoticeMs?: number;
  controlTimeoutMs?: number;
  fixedSessionId?: string | null;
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
  const server = new Server({
    store,
    adapters: { [harness]: adapter },
    stateDir,
    socketPath,
    now: clock,
    bridge: createRoomBridge(room, { hostId, dataDir }),
    processLiveness: () => "alive",
    toolNoticeMs: 30 * MINUTES,
    queueNoticeMs: 15 * MINUTES,
    modelSilenceNoticeMs: options.modelSilenceNoticeMs ?? DEFAULT_MODEL_SILENCE_NOTICE_MS,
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
  room.setRoomKeeper({ room_id, agent_id: "human:operator", alias: "fixture" });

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

    // One sanitized notice confirming interrupt + audit record.
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]).toContain("auto-interrupt confirmed (same session preserved)");
    const audits = f.store.db.prepare<[string], { action: string; detail: string }>(
      "SELECT action, detail FROM audit WHERE worker_id = ? AND action = 'worker_stall_interrupt'"
    ).all(f.worker_id);
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]!.detail)).toMatchObject({ outcome: "interrupted", native_turn_id: hungTurnId });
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

    // 3. Pending operator control request -> operator wins, zero interrupt.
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
    }

    // 4. Pending queued model change -> operator wins, zero interrupt.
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
    }

    // 5. Probe returns gone -> zero interrupt.
    {
      const f = createSetup({ autoInterrupt: true, handleBehavior: { onProbe: async (): Promise<"gone"> => "gone" } });
      await f.boot();
      await f.server.submit(f.worker_id, "work", "start_turn", "operator");
      f.advance(5 * MINUTES);
      await f.server.noticeWorkerAttention();
      expect(f.getHandle().probeCalls).toBe(1);
      expect(f.getHandle().interruptArgs).toEqual([]);
    }

    // 6. Room begins closing during probe -> zero interrupt.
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

    // Non-operator is refused.
    cliIdentity.current = {
      identity: { agent_id: "claude:member", process_metadata: {} },
      source: "harness_cli_env_detection"
    };
    await expect(handleServerCommand(parseCommand(["server", "stall-interrupt", "w-room", "on"])))
      .rejects.toThrow(/Only the operator/);

    // Operator can toggle on and off via CLI, and keepers are refused.
    cliIdentity.current = {
      identity: { agent_id: "human:operator", process_metadata: {} },
      source: "human_cli_default"
    };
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
    const silentAt = new Date(Date.now() - 6 * MINUTES).toISOString();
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
    expect(statusText).toContain("model silent");
    expect(statusText).toContain("auto-interrupt");

    await handleServerCommand(parseCommand(["server", "turn", "w-room", "--json"]), { liveness: alwaysAlive });
    const turnJson = JSON.parse(takeStdout());
    expect(turnJson.auto_interrupt_stalled).toBe(true);
    expect(turnJson.model_silence_at).toBe(silentAt);

    // When the daemon is stopped, neither status nor turn claims live model silence.
    const alwaysGone = () => "gone" as const;
    await handleServerCommand(parseCommand(["server", "status", "--json"]), { liveness: alwaysGone });
    const stoppedStatus = JSON.parse(takeStdout());
    expect(stoppedStatus.workers.find((w: { worker_id: string }) => w.worker_id === "w-room").model_silence_at).toBeUndefined();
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
    expect(who[0]).toContain("model silent");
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
  });
});
