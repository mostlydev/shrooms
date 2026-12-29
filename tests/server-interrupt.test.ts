import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { formatChatEvent } from "../src/cli/chat-format.js";
import { planChatInterrupts } from "../src/cli/chat-interrupt.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleServerCommand, requestWorkerInterrupt, requestWorkerSteer } from "../src/cli/server-commands.js";
import type { Capabilities, Harness, HarnessAdapter, InputMode, InputOutcome, InterruptOutcome, SpawnedProcess, WorkerEvent, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { AcpWorkerHandle } from "../src/server/adapters/acp-worker.js";
import type { ManagedProcess } from "../src/server/adapters/process.js";
import { sendIntakePoke, startIntakeServer } from "../src/server/intake.js";
import { prepareServerRoot } from "../src/server/root.js";
import { Server } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { runServer, serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { createSystemNativeWakeTransport } from "../src/native-wake.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { TalkingStickService } from "../src/service.js";
import type { DerivedIdentity } from "../src/identity.js";
import type { RoomMember } from "../src/types.js";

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

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  cliIdentity.current = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function until(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await sleep(15);
  }
}

let nextFakePid = 70_000;

class ControllableHandle implements WorkerHandle {
  readonly pid: number;
  readonly pgid: number;
  readonly processStartedAt = "2026-12-05T10:00:00Z";
  readonly prompts: string[] = [];
  activeTurn: string | null = null;
  private listeners: Array<(event: WorkerEvent) => void> = [];
  stopped = false;
  interruptCalls = 0;
  inFlightInterrupts = 0;
  maxConcurrentInterrupts = 0;

  constructor(
    readonly generation: number,
    readonly session: string,
    private readonly behavior: {
      interruptOutcome?: InterruptOutcome;
      steerCap?: boolean;
      steerOutcome?: InputOutcome;
      autoFinishPrompt?: (text: string) => boolean;
      onInterrupt?: (handle: ControllableHandle, expectedTurnId?: string) => Promise<InterruptOutcome | void> | InterruptOutcome | void;
      onSubmit?: (handle: ControllableHandle, input: { input_id: string; text: string; mode: InputMode }) => Promise<void> | void;
    } = {}
  ) {
    this.pid = ++nextFakePid;
    this.pgid = this.pid;
  }

  sessionId(): string | null { return this.session; }
  hasListener(): boolean { return this.listeners.length > 0; }
  onEvent(listener: (event: WorkerEvent) => void): void { this.listeners.push(listener); }
  emit(event: WorkerEvent): void { for (const listener of this.listeners) listener(event); }

  async submit(input: { input_id: string; text: string; mode: InputMode }): Promise<InputOutcome> {
    if (input.mode === "steer") {
      if (!this.activeTurn || !this.behavior.steerCap) return "rejected";
      const outcome = this.behavior.steerOutcome ?? "accepted";
      if (outcome !== "rejected") this.prompts.push(input.text);
      if (outcome === "accepted") this.emit({ type: "input", input_id: input.input_id, outcome, native_turn_id: this.activeTurn });
      return outcome;
    }
    if (this.activeTurn) return "rejected";
    this.prompts.push(input.text);
    await this.behavior.onSubmit?.(this, input);
    this.activeTurn = input.input_id;
    this.emit({ type: "turn_started", native_turn_id: input.input_id, input_id: input.input_id });
    if (this.behavior.autoFinishPrompt?.(input.text)) {
      queueMicrotask(() => {
        if (this.activeTurn === input.input_id) {
          this.activeTurn = null;
          this.emit({ type: "turn_completed", native_turn_id: input.input_id, outcome: "success" });
        }
      });
    }
    return "accepted";
  }

  async interrupt(expectedTurnId?: string): Promise<InterruptOutcome> {
    this.interruptCalls++;
    this.inFlightInterrupts++;
    if (this.inFlightInterrupts > this.maxConcurrentInterrupts) {
      this.maxConcurrentInterrupts = this.inFlightInterrupts;
    }
    try {
      const override = await this.behavior.onInterrupt?.(this, expectedTurnId);
      if (!this.activeTurn || (expectedTurnId && this.activeTurn !== expectedTurnId)) return override ?? "not_busy";
      const outcome = override ?? this.behavior.interruptOutcome ?? "interrupted";
      if (outcome === "interrupted") {
        const turnId = this.activeTurn;
        this.activeTurn = null;
        this.emit({ type: "turn_completed", native_turn_id: turnId, outcome: "interrupted" });
      }
      return outcome;
    } finally {
      this.inFlightInterrupts--;
    }
  }

  async answerApproval(): Promise<void> {}
  async probe(): Promise<"alive" | "gone" | "unknown"> { return this.stopped ? "gone" : "alive"; }
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.emit({ type: "exited", code: 0, signal: null });
  }
}

class ControllableAdapter implements HarnessAdapter {
  readonly handles: ControllableHandle[] = [];
  caps: Capabilities;

  constructor(
    readonly harness: Harness,
    private readonly behavior: {
      interruptOutcome?: InterruptOutcome;
      steerCap?: boolean;
      steerOutcome?: InputOutcome;
      interruptCap?: boolean;
      autoFinishPrompt?: (text: string) => boolean;
      onStart?: (spec: WorkerSpec, handle: ControllableHandle) => void;
      onInterrupt?: (handle: ControllableHandle, expectedTurnId?: string) => Promise<InterruptOutcome | void> | InterruptOutcome | void;
      onSubmit?: (handle: ControllableHandle, input: { input_id: string; text: string; mode: InputMode }) => Promise<void> | void;
    } = {}
  ) {
    this.caps = {
      prompt: true,
      steer: behavior.steerCap ?? false,
      resume: true,
      interrupt: behavior.interruptCap ?? true,
      approvals: true
    };
  }

  capabilities(): Capabilities { return this.caps; }

  async start(spec: WorkerSpec, generation: number, onSpawn: (child: SpawnedProcess) => void): Promise<WorkerHandle> {
    const session = spec.resume_session_id ?? `sess-${spec.worker_id}-1`;
    const handle = new ControllableHandle(generation, session, this.behavior);
    this.handles.push(handle);
    onSpawn({ pid: handle.pid, pgid: handle.pgid, processStartedAt: handle.processStartedAt });
    this.behavior.onStart?.(spec, handle);
    queueMicrotask(() => handle.emit({ type: "session", session_id: session }));
    return handle;
  }
}

function enrollHandle(service: TalkingStickService, hostId: string, spec: WorkerSpec, handle: ControllableHandle): void {
  const agentId = `${spec.harness === "antigravity" ? "agy" : spec.harness}:${spec.worker_id}`;
  const harnessSessionId = `harness:${handle.session}`;
  const joined = service.joinPath({
    context_path: spec.cwd,
    agent_id: agentId,
    process_metadata: {
      host_id: hostId,
      pid: handle.pid,
      process_started_at: handle.processStartedAt,
      session_kind: "harness_cli",
      harness_name: spec.harness,
      harness_session_id: harnessSessionId,
      harness_host_id: hostId,
      harness_pid: handle.pid,
      harness_process_started_at: handle.processStartedAt
    }
  });
  const endpoint = spec.server_env?.TT_SERVER_ENDPOINT;
  const token = spec.server_env?.TT_SERVER_TOKEN;
  if (endpoint && token) {
    service.registerNativeWakeEndpoint({
      agent_id: agentId,
      room_id: joined.room_id,
      transport: "server",
      address: endpoint,
      secret: token,
      harness_session_id: harnessSessionId,
      host_id: hostId
    });
    service.registerStandby({
      room_id: joined.room_id,
      agent_id: agentId,
      transport: "manual"
    });
  }
}

function makeFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-s3-int-")));
  const dataDir = path.join(root, "data");
  const serverDir = path.join(root, "server");
  const homeDir = path.join(root, "home");
  const roomDir = path.join(root, "room-alpha");
  const otherRoomDir = path.join(root, "room-beta");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(roomDir, { recursive: true });
  fs.mkdirSync(otherRoomDir, { recursive: true });
  fs.writeFileSync(path.join(roomDir, "package.json"), "{}");
  fs.writeFileSync(path.join(otherRoomDir, "package.json"), "{}");
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", serverDir);
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  vi.stubEnv("CODEX_HOME", "");
  vi.stubEnv("GROK_HOME", "");

  return { root, dataDir, serverDir, homeDir, roomDir, otherRoomDir };
}

function captureStdout(): () => string {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
    chunks.push(String(chunk));
    return true;
  });
  return () => chunks.join("");
}

test("intake socket accepts content-free poke and rejects poke carrying extra fields", async () => {
  const { root } = makeFixture();
  const socketPath = path.join(root, "poke.sock");
  let pokes = 0;
  const intake = await startIntakeServer(socketPath, message => {
    if (message.type === "poke") {
      pokes += 1;
      return { outcome: "ok" };
    }
    return { outcome: "failed", error: "unexpected" };
  });
  cleanups.push(() => intake.close());

  expect(await sendIntakePoke(socketPath)).toBe(true);
  expect(pokes).toBe(1);

  // A poke carrying extra fields (authority/target smuggling) is rejected as bad_request.
  const rawReply = await new Promise<string>((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    conn.setEncoding("utf8");
    let buf = "";
    conn.once("error", reject);
    conn.once("connect", () => conn.write('{"type":"poke","worker_id":"w1"}\n'));
    conn.on("data", chunk => {
      buf += chunk;
      if (buf.includes("\n")) {
        conn.destroy();
        resolve(buf.trim());
      }
    });
  });
  expect(JSON.parse(rawReply)).toEqual({ outcome: "failed", error: "bad_request" });
  expect(pokes).toBe(1);
});

test("live interrupt wakes daemon via poke, keeps process/session/generation, delivers reason before queued input, and logs one room event", async () => {
  const { root, dataDir, roomDir } = makeFixture();
  const hostId = os.hostname();
  const service = new TalkingStickService({ dataDir, hostId, nativeWakeTransport: createSystemNativeWakeTransport() });
  cleanups.push(() => service.close());
  const { room_id: roomId } = service.joinPath({ context_path: roomDir, agent_id: "human:operator", process_metadata: { session_kind: "human_chat" } });

  const serverRoot = prepareServerRoot(dataDir);
  const paths = serverPaths(serverRoot.dir);
  const setupStore = new ServerStore(paths.database);
  setupStore.addWorker({
    worker_id: "w-agy",
    harness: "antigravity",
    cwd: roomDir,
    permissions: { harness: "antigravity", mode: "default" },
    env: []
  }, "human:operator", new Date().toISOString());
  setupStore.close();

  const adapter = new ControllableAdapter("antigravity", {
    interruptOutcome: "interrupted",
    autoFinishPrompt: (text) => text.includes("Previous turn interrupted") || text.includes("tt join"),
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle)
  });
  const stopController = new AbortController();
  const liveness = () => "alive" as const;
  const serverDone = runServer({
    dataDir,
    adapters: { antigravity: adapter },
    signal: stopController.signal,
    tickIntervalMs: 60_000, // Long tick proves `{ type: "poke" }` wakes immediately!
    log: () => {},
    processLiveness: liveness,
    service,
    tmpRoot: path.join(root, "sock")
  });
  cleanups.push(async () => {
    stopController.abort();
    await serverDone;
  });

  await until(() => adapter.handles.length === 1 && adapter.handles[0]!.hasListener());
  const handle = adapter.handles[0]!;
  // Wait for any startup/bootstrap settling so handle is idle and registered on Server.
  await sleep(50);
  await until(() => handle.activeTurn === null);

  // Start a hung turn and queue a follow-up room message while busy.
  await handle.submit({ input_id: "hung-turn", text: "long work", mode: "start_turn" });
  const liveStore = new ServerStore(paths.database);
  cleanups.push(() => liveStore.close());
  // Send a room message to agy:w-agy while it is busy; the intake server queues it behind the hung turn.
  service.sendMessage({ room_id: roomId, agent_id: "human:operator", to_agent_id: "agy:w-agy", body: "queued follow-up task" });
  await service.flushWakes(roomId);
  await until(() => liveStore.nextIntake("w-agy", 1) !== null);
  // Also place a pending approval to confirm it settles as denied on interrupt.
  liveStore.recordApproval({
    approval_id: "apr-1", worker_id: "w-agy", generation: 1, native_request_id: "req-1",
    tool: "shell", summary: "echo", detail: "{}", requested_at: new Date().toISOString()
  });

  // Interrupt as operator with --reason via the CLI command path.
  const out = captureStdout();
  await handleServerCommand(
    parseCommand(["server", "interrupt", "w-agy", "--reason", "switch to PR review", "--json"]),
    { liveness, interruptTimeoutMs: 5000, interruptPollMs: 20 }
  );
  const result = JSON.parse(out());
  expect(result).toMatchObject({
    worker: "w-agy",
    outcome: "interrupted",
    restarted: false,
    generation: 1
  });
  expect(result.room_event_seq).toBeGreaterThan(0);

  // Process, generation, and session remained intact (no restart!).
  expect(adapter.handles).toHaveLength(1);
  expect(handle.stopped).toBe(false);
  expect(liveStore.latestGeneration("w-agy")).toMatchObject({ generation: 1, session_id: "sess-w-agy-1", ended_at: null });

  // Pending permission request settled as denied.
  expect(liveStore.approval("apr-1")?.status).toBe("denied");

  // Reason note was delivered FIRST, followed by the queued room message on the same generation!
  await until(() => handle.prompts.some(p => p.includes("queued follow-up task")));
  const reasonIdx = handle.prompts.findIndex(p => p.includes("switch to PR review"));
  const queuedIdx = handle.prompts.findIndex(p => p.includes("queued follow-up task"));
  expect(reasonIdx).toBeGreaterThan(0);
  expect(queuedIdx).toBeGreaterThan(reasonIdx);
  expect(handle.prompts[reasonIdx]).toContain("Previous turn interrupted by human:");

  // Complete the queued follow-up turn so the worker returns to idle.
  const followUpTurn = handle.activeTurn!;
  handle.activeTurn = null;
  handle.emit({ type: "turn_completed", native_turn_id: followUpTurn, outcome: "success" });

  // One room event recorded with who, what, and why — no turn content.
  const events = service.getRecentRoomEvents({ room_id: roomId, limit: 20, event_types: ["worker_interrupted"] });
  expect(events).toHaveLength(1);
  expect(events[0]!.payload?.body).toContain("interrupted w-agy");
  expect(events[0]!.payload?.body).toContain("switch to PR review");
  expect(events[0]!.payload?.body).not.toContain("long work");

  // Running interrupt again while idle returns not_busy with no extra room event.
  await until(() => handle.activeTurn === null);
  const second = await requestWorkerInterrupt({
    dataDir, workerId: "w-agy", actor: "human:operator", liveness, timeoutMs: 3000, pollMs: 20
  });
  expect(second).toMatchObject({ worker: "w-agy", outcome: "not_busy", restarted: false, room_event_seq: null });
  expect(service.getRecentRoomEvents({ room_id: roomId, limit: 20, event_types: ["worker_interrupted"] })).toHaveLength(1);
});

test("unconfirmed and unsupported interrupts never restart without --or-restart, and restart same session with --or-restart", async () => {
  const { root, dataDir, roomDir } = makeFixture();
  const hostId = os.hostname();
  const service = new TalkingStickService({ dataDir, hostId, processLivenessChecker: () => "alive" });
  cleanups.push(() => service.close());
  service.openRoom({ context_path: roomDir });

  const serverRoot = prepareServerRoot(dataDir);
  const paths = serverPaths(serverRoot.dir);
  const setupStore = new ServerStore(paths.database);
  setupStore.addWorker({
    worker_id: "w-stuck", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, "human:operator", new Date().toISOString());
  setupStore.addWorker({
    worker_id: "w-nosup", harness: "codex", cwd: roomDir,
    permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: []
  }, "human:operator", new Date().toISOString());
  setupStore.close();

  const stuckAdapter = new ControllableAdapter("claude", {
    interruptOutcome: "unconfirmed",
    autoFinishPrompt: (text) => text.includes("tt join"),
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle)
  });
  const unsupportedAdapter = new ControllableAdapter("codex", {
    interruptCap: false,
    autoFinishPrompt: (text) => text.includes("tt join"),
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle)
  });
  const stopController = new AbortController();
  const liveness = () => "alive" as const;
  const serverDone = runServer({
    dataDir,
    adapters: { claude: stuckAdapter, codex: unsupportedAdapter },
    signal: stopController.signal,
    tickIntervalMs: 60_000,
    log: () => {},
    processLiveness: liveness,
    service,
    tmpRoot: path.join(root, "sock")
  });
  cleanups.push(async () => {
    stopController.abort();
    await serverDone;
  });

  await until(() =>
    stuckAdapter.handles.length === 1 && stuckAdapter.handles[0]!.hasListener() &&
    unsupportedAdapter.handles.length === 1 && unsupportedAdapter.handles[0]!.hasListener(),
    10_000
  );
  const stuckHandle = stuckAdapter.handles[0]!;
  const nosupHandle = unsupportedAdapter.handles[0]!;
  await sleep(50);
  await until(() => stuckHandle.activeTurn === null && nosupHandle.activeTurn === null);
  // Make both handles busy.
  stuckHandle.activeTurn = "t-stuck";
  stuckHandle.emit({ type: "turn_started", native_turn_id: "t-stuck" });
  nosupHandle.activeTurn = "t-nosup";
  nosupHandle.emit({ type: "turn_started", native_turn_id: "t-nosup" });

  // 1. Unconfirmed WITHOUT --or-restart: does NOT restart, prints restart command.
  const out = captureStdout();
  await handleServerCommand(
    parseCommand(["server", "interrupt", "w-stuck", "--text"]),
    { liveness, interruptTimeoutMs: 3000, interruptPollMs: 20 }
  );
  expect(out()).toContain("was not confirmed");
  expect(out()).toContain("tt server restart w-stuck");
  expect(stuckAdapter.handles).toHaveLength(1);

  // 2. Unsupported WITHOUT --or-restart: does NOT restart, prints restart command.
  const beforeNosup = out().length;
  await handleServerCommand(
    parseCommand(["server", "interrupt", "w-nosup", "--text"]),
    { liveness, interruptTimeoutMs: 3000, interruptPollMs: 20 }
  );
  expect(out().slice(beforeNosup)).toContain("does not support live interrupt");
  expect(out().slice(beforeNosup)).toContain("tt server restart w-nosup");
  expect(unsupportedAdapter.handles).toHaveLength(1);

  // 3. Unconfirmed WITH --or-restart: restarts on same session (fresh_next = 0).
  const restarted = await requestWorkerInterrupt({
    dataDir, workerId: "w-stuck", actor: "human:operator", orRestart: true, liveness, timeoutMs: 3000, pollMs: 20
  });
  expect(restarted).toMatchObject({ worker: "w-stuck", outcome: "unconfirmed", restarted: true });
  // Wait for generation 2 to start cleanly on the same session.
  await until(() => stuckAdapter.handles.length === 2, 6_000);
  expect(stuckAdapter.handles[1]!.session).toBe("sess-w-stuck-1");
});

test("enforces operator or verified designated-keeper authorization and refuses room members and other-room keepers", async () => {
  const { root, dataDir, roomDir, otherRoomDir } = makeFixture();
  const hostId = os.hostname();
  const realPid = process.pid;
  const startedAt = getCurrentProcessStartedAt()!;
  const service = new TalkingStickService({
    dataDir,
    hostId
  });
  cleanups.push(() => service.close());

  const { room_id: roomA } = service.joinPath({ context_path: roomDir, agent_id: "claude:member" });
  const { room_id: roomB } = service.openRoom({ context_path: otherRoomDir });

  // Register keeper-a for roomA and keeper-b for roomB using the live test process so real liveness passes.
  service.registerKeeper({
    alias: "keeper-a",
    agent_id: "codex:keeper-a",
    endpoint: {
      transport: "codex_queue", address: "sess-keeper-a", secret: null,
      harness_session_id: "harness:sess-keeper-a", host_id: hostId, pid: realPid, process_started_at: startedAt
    }
  });
  service.setRoomKeeper({ room_id: roomA, agent_id: "human:operator", alias: "keeper-a" });

  service.registerKeeper({
    alias: "keeper-b",
    agent_id: "codex:keeper-b",
    endpoint: {
      transport: "codex_queue", address: "sess-keeper-b", secret: null,
      harness_session_id: "harness:sess-keeper-b", host_id: hostId, pid: realPid, process_started_at: startedAt
    }
  });
  service.setRoomKeeper({ room_id: roomB, agent_id: "human:operator", alias: "keeper-b" });

  const serverRoot = prepareServerRoot(dataDir);
  const paths = serverPaths(serverRoot.dir);
  const setupStore = new ServerStore(paths.database);
  setupStore.addWorker({
    worker_id: "w-a", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, "human:operator", new Date().toISOString());
  setupStore.close();

  const adapter = new ControllableAdapter("claude", {
    interruptOutcome: "interrupted",
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle)
  });
  const stopController = new AbortController();
  const liveness = () => "alive" as const;
  const serverDone = runServer({
    dataDir,
    adapters: { claude: adapter },
    signal: stopController.signal,
    tickIntervalMs: 60_000,
    log: () => {},
    processLiveness: liveness,
    service,
    tmpRoot: path.join(root, "sock")
  });
  cleanups.push(async () => {
    stopController.abort();
    await serverDone;
  });
  await until(() => adapter.handles.length === 1 && adapter.handles[0]!.hasListener());
  const handle = adapter.handles[0]!;
  await sleep(50);
  handle.activeTurn = "turn-a";
  handle.emit({ type: "turn_started", native_turn_id: "turn-a" });

  // 1. Ordinary room member is refused.
  await expect(requestWorkerInterrupt({
    dataDir, workerId: "w-a", actor: "claude:member",
    processMetadata: { host_id: hostId, harness_host_id: hostId, harness_session_id: "harness:member", pid: realPid, process_started_at: startedAt },
    liveness, timeoutMs: 2000, pollMs: 20
  })).rejects.toThrow(/verified designated keeper/i);

  // 2. Keeper designated for a DIFFERENT room (roomB) is refused.
  await expect(requestWorkerInterrupt({
    dataDir, workerId: "w-a", actor: "codex:keeper-b",
    processMetadata: { host_id: hostId, harness_host_id: hostId, harness_session_id: "harness:sess-keeper-b", pid: realPid, process_started_at: startedAt },
    liveness, timeoutMs: 2000, pollMs: 20
  })).rejects.toThrow(/verified designated keeper/i);

  // 3. Spoofed PID for keeper-a is refused.
  await expect(requestWorkerInterrupt({
    dataDir, workerId: "w-a", actor: "codex:keeper-a",
    processMetadata: { host_id: hostId, harness_host_id: hostId, harness_session_id: "harness:sess-keeper-a", pid: realPid + 999, process_started_at: startedAt },
    liveness, timeoutMs: 2000, pollMs: 20
  })).rejects.toThrow(/verified designated keeper/i);

  // 4. --agent override on CLI is refused, and an exported human:* harness id is NOT treated as operator.
  await expect(handleServerCommand(
    parseCommand(["server", "interrupt", "w-a", "--agent", "human:operator"]),
    { liveness }
  )).rejects.toThrow(/does not accept --agent/);

  cliIdentity.current = {
    identity: { agent_id: "human:spoofed", process_metadata: {} },
    source: "harness_cli_exported_agent_id"
  };
  await expect(handleServerCommand(
    parseCommand(["server", "interrupt", "w-a"]),
    { liveness }
  )).rejects.toThrow(/verified designated keeper/i);
  cliIdentity.current = undefined;

  // 5. Verified designated keeper of roomA succeeds and records keeper_alias in the room event!
  const ok = await requestWorkerInterrupt({
    dataDir, workerId: "w-a", actor: "codex:keeper-a",
    processMetadata: { host_id: hostId, harness_host_id: hostId, harness_session_id: "harness:sess-keeper-a", pid: realPid, process_started_at: startedAt },
    reason: "keeper redirect",
    liveness, timeoutMs: 3000, pollMs: 20
  });
  expect(ok).toMatchObject({ worker: "w-a", outcome: "interrupted", restarted: false });
  const events = service.getRecentRoomEvents({ room_id: roomA, limit: 10, event_types: ["worker_interrupted"] });
  expect(events).toHaveLength(1);
  expect(events[0]!.payload?.body).toContain("keeper keeper-a interrupted w-a: keeper redirect");

  // 6. Contradictory room membership: if the live worker's exact native process is joined
  // to another room (roomB) while its cwd points to roomA, roomA's keeper is refused and
  // only the operator can control it.
  service.joinPath({
    context_path: otherRoomDir,
    agent_id: "claude:w-a-other",
    process_metadata: {
      host_id: hostId,
      pid: handle.pid,
      process_started_at: handle.processStartedAt,
      session_kind: "harness_cli",
      harness_name: "claude",
      harness_host_id: hostId,
      harness_session_id: `harness:${handle.session}`,
      harness_pid: handle.pid,
      harness_process_started_at: handle.processStartedAt
    }
  });
  handle.activeTurn = "turn-a2";
  handle.emit({ type: "turn_started", native_turn_id: "turn-a2" });
  await expect(requestWorkerInterrupt({
    dataDir, workerId: "w-a", actor: "codex:keeper-a",
    processMetadata: { host_id: hostId, harness_host_id: hostId, harness_session_id: "harness:sess-keeper-a", pid: realPid, process_started_at: startedAt },
    liveness, timeoutMs: 2000, pollMs: 20
  })).rejects.toThrow(/joined to another room/i);

  const operatorOk = await requestWorkerInterrupt({
    dataDir, workerId: "w-a", actor: "human:operator", isOperator: true,
    liveness, timeoutMs: 3000, pollMs: 20
  });
  expect(operatorOk).toMatchObject({ worker: "w-a", outcome: "interrupted", restarted: false });
});

test("chat interrupt planner includes busy headless workers and formatChatEvent renders worker_interrupted", () => {
  const member = {
    agent_id: "agy:worker1",
    display_name: "agy",
    session_kind: "harness_cli",
    status: "active",
    wait_intent: "parked",
    process_liveness: "alive",
    harness_name: "antigravity",
    harness_host_id: os.hostname(),
    harness_session_id: "harness:sess-1",
    harness_pid: 1234,
    harness_process_started_at: "2026-12-05T10:00:00Z"
  } as unknown as RoomMember;

  const plan = planChatInterrupts([member], "human:operator", [{
    worker_id: "w-agy",
    harness: "antigravity",
    room_path: "/tmp/room",
    open_path: "/tmp/room",
    room_id: "r1",
    agent_id: "agy:worker1",
    state: "working",
    blocked: false,
    held: null,
    remedy: null,
    busy_since: "2026-12-05T10:00:00Z",
    queued_inputs: 0,
    denied_requests: 0,
    uncertain_inputs: 0
  }]);
  expect(plan).toEqual({
    kind: "agents",
    steps: [{ kind: "headless", agent_id: "agy:worker1", worker_id: "w-agy" }]
  });

  const line = formatChatEvent({
    event_seq: 42,
    event_id: "e-42",
    room_id: "r1",
    turn_id: 1,
    event_type: "worker_interrupted",
    from_agent_id: "human:operator",
    to_agent_id: null,
    handoff: null,
    reason: null,
    created_at: "2026-12-05T10:00:05Z",
    payload: { body: "human:operator interrupted w-agy: switching task", delivery_hint: "normal" }
  }, {
    self_agent_id: "human:operator",
    name_of: (id) => id,
    color: false,
    show_turn_events: false
  });
  expect(line).toContain("human:operator interrupted w-agy: switching task · /who");
});

test("fences durable interrupts to the authorized generation and revalidates keeper designation and native room at dispatch", async () => {
  const { dataDir, roomDir, otherRoomDir } = makeFixture();
  const hostId = os.hostname();
  const realPid = process.pid;
  const startedAt = getCurrentProcessStartedAt()!;
  const service = new TalkingStickService({ dataDir, hostId });
  cleanups.push(() => service.close());

  const { room_id: roomA } = service.openRoom({ context_path: roomDir });
  const { room_id: roomB } = service.openRoom({ context_path: otherRoomDir });
  const keeperMeta = {
    host_id: hostId, harness_host_id: hostId, harness_session_id: "harness:sess-keeper-a",
    pid: realPid, process_started_at: startedAt
  };
  service.registerKeeper({
    alias: "keeper-a",
    agent_id: "codex:keeper-a",
    endpoint: {
      transport: "codex_queue", address: "sess-keeper-a", secret: null,
      harness_session_id: "harness:sess-keeper-a", host_id: hostId, pid: realPid, process_started_at: startedAt
    }
  });
  service.setRoomKeeper({ room_id: roomA, agent_id: "human:operator", alias: "keeper-a" });

  const serverRoot = prepareServerRoot(dataDir);
  const store = new ServerStore(serverPaths(serverRoot.dir).database);
  cleanups.push(() => store.close());
  const at = new Date().toISOString();
  store.addWorker({
    worker_id: "w-fence", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, "human:operator", at);
  // Seed an ended generation #1 so the live handle boots as generation #2.
  store.recordGeneration({
    worker_id: "w-fence", generation: 1, pid: 11111, pgid: 11111, process_started_at: at,
    session_id: "sess-w-fence-1", state: "idle", started_at: at
  });
  store.endGeneration("w-fence", 1, at, { code: 0, signal: null });

  const adapter = new ControllableAdapter("claude", {
    interruptOutcome: "interrupted",
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle)
  });
  const server = new Server({
    store,
    adapters: { claude: adapter },
    bridge: createRoomBridge(service, { dataDir, hostId }),
    processLiveness: () => "alive"
  });
  server.reconcileStartup();
  await server.tick();
  await until(() => adapter.handles.length === 1 && adapter.handles[0]!.hasListener());
  const handle = adapter.handles[0]!;
  expect(handle.generation).toBe(2);
  handle.activeTurn = "turn-gen2";
  handle.emit({ type: "turn_started", native_turn_id: "turn-gen2" });
  const currentDesiredVersion = store.worker("w-fence")!.desired_version;

  // 1. Stale authorized_generation (1 vs live 2) is refused without touching the adapter.
  store.createControlRequest({
    request_id: "req-stale-gen", worker_id: "w-fence", kind: "interrupt", actor: "human:operator",
    authorized_generation: 1, authorized_desired_version: currentDesiredVersion,
    authorized_room_id: roomA, authorized_is_operator: true, created_at: at
  });
  await server.processControlRequests();
  expect(handle.interruptCalls).toBe(0);
  expect(store.controlRequest("req-stale-gen")).toMatchObject({
    state: "completed", outcome: "not_busy", error: "generation_mismatch"
  });
  expect(handle.activeTurn).toBe("turn-gen2");

  // 2. Keeper designation revoked between enqueue and dispatch: refused at dispatch.
  store.createControlRequest({
    request_id: "req-revoked-keeper", worker_id: "w-fence", kind: "interrupt",
    actor: "codex:keeper-a", keeper_alias: "keeper-a",
    authorized_generation: 2, authorized_desired_version: currentDesiredVersion,
    authorized_room_id: roomA, authorized_is_operator: false,
    authorized_process_json: JSON.stringify(keeperMeta), created_at: at
  });
  service.setRoomKeeper({ room_id: roomA, agent_id: "human:operator", alias: null });
  await server.processControlRequests();
  expect(handle.interruptCalls).toBe(0);
  expect(store.controlRequest("req-revoked-keeper")).toMatchObject({
    state: "failed", outcome: null, error: "authorization_revoked"
  });

  // 3. Re-assign keeper-a, then join the worker's exact native process to roomB before dispatch.
  service.setRoomKeeper({ room_id: roomA, agent_id: "human:operator", alias: "keeper-a" });
  store.createControlRequest({
    request_id: "req-other-room", worker_id: "w-fence", kind: "interrupt",
    actor: "codex:keeper-a", keeper_alias: "keeper-a",
    authorized_generation: 2, authorized_desired_version: currentDesiredVersion,
    authorized_room_id: roomA, authorized_is_operator: false,
    authorized_process_json: JSON.stringify(keeperMeta), created_at: at
  });
  service.joinPath({
    context_path: otherRoomDir,
    agent_id: "claude:w-fence-other",
    process_metadata: {
      host_id: hostId, pid: handle.pid, process_started_at: handle.processStartedAt,
      session_kind: "harness_cli", harness_name: "claude", harness_host_id: hostId,
      harness_session_id: `harness:${handle.session}`, harness_pid: handle.pid,
      harness_process_started_at: handle.processStartedAt
    }
  });
  await server.processControlRequests();
  expect(handle.interruptCalls).toBe(0);
  expect(store.controlRequest("req-other-room")).toMatchObject({
    state: "failed", outcome: null, error: "authorization_revoked"
  });
  expect(handle.activeTurn).toBe("turn-gen2");

  await server.shutdown();
});

test("checks desired_version before --or-restart so a stale interrupt cannot overwrite a newer operator stop", async () => {
  const { dataDir, roomDir } = makeFixture();
  const hostId = os.hostname();
  const service = new TalkingStickService({ dataDir, hostId });
  cleanups.push(() => service.close());
  service.openRoom({ context_path: roomDir });

  const serverRoot = prepareServerRoot(dataDir);
  const store = new ServerStore(serverPaths(serverRoot.dir).database);
  cleanups.push(() => store.close());
  const at = new Date().toISOString();
  store.addWorker({
    worker_id: "w-race", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, "human:operator", at);

  let releaseInterrupt!: () => void;
  let enteredInterrupt!: () => void;
  const enteredPromise = new Promise<void>(resolve => { enteredInterrupt = resolve; });
  const interruptGate = new Promise<void>(resolve => { releaseInterrupt = resolve; });

  const adapter = new ControllableAdapter("claude", {
    interruptOutcome: "unconfirmed",
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle),
    onInterrupt: async (): Promise<InterruptOutcome> => {
      enteredInterrupt();
      await interruptGate;
      return "unconfirmed";
    }
  });
  const server = new Server({
    store,
    adapters: { claude: adapter },
    bridge: createRoomBridge(service, { dataDir, hostId }),
    processLiveness: () => "alive"
  });
  server.reconcileStartup();
  await server.tick();
  await until(() => adapter.handles.length === 1 && adapter.handles[0]!.hasListener());
  const handle = adapter.handles[0]!;
  handle.activeTurn = "turn-race";
  handle.emit({ type: "turn_started", native_turn_id: "turn-race" });

  const initialVersion = store.worker("w-race")!.desired_version;
  store.createControlRequest({
    request_id: "req-or-restart", worker_id: "w-race", kind: "interrupt", actor: "human:operator",
    or_restart: true, authorized_generation: 1, authorized_desired_version: initialVersion,
    authorized_is_operator: true, created_at: at
  });

  const processing = server.processControlRequests();
  await enteredPromise;

  // Newer operator stop lands while handle.interrupt() is awaiting.
  store.setDesired("w-race", "stopped", "human:operator", new Date().toISOString());
  releaseInterrupt();
  await processing;

  // The older --or-restart request MUST NOT overwrite the operator's stop.
  expect(store.worker("w-race")).toMatchObject({ desired: "stopped", restart_next: 0 });
  expect(store.controlRequest("req-or-restart")).toMatchObject({
    state: "completed", outcome: "unconfirmed", restarted: 0
  });

  await server.shutdown();
});

test("serializes concurrent interrupts per worker and keeps the drain fence through reason delivery", async () => {
  const { dataDir, roomDir } = makeFixture();
  const hostId = os.hostname();
  const service = new TalkingStickService({ dataDir, hostId });
  cleanups.push(() => service.close());
  service.openRoom({ context_path: roomDir });

  const serverRoot = prepareServerRoot(dataDir);
  const store = new ServerStore(serverPaths(serverRoot.dir).database);
  cleanups.push(() => store.close());
  const at = new Date().toISOString();
  store.addWorker({
    worker_id: "w-ser", harness: "antigravity", cwd: roomDir,
    permissions: { harness: "antigravity", mode: "default" }, env: []
  }, "human:operator", at);

  let enteredFirstInterrupt!: () => void;
  let releaseFirstInterrupt!: () => void;
  let enteredReasonSubmit!: () => void;
  let releaseReasonSubmit!: () => void;
  const firstInterruptEntered = new Promise<void>(resolve => { enteredFirstInterrupt = resolve; });
  const firstInterruptGate = new Promise<void>(resolve => { releaseFirstInterrupt = resolve; });
  const reasonSubmitEntered = new Promise<void>(resolve => { enteredReasonSubmit = resolve; });
  const reasonSubmitGate = new Promise<void>(resolve => { releaseReasonSubmit = resolve; });

  const adapter = new ControllableAdapter("antigravity", {
    interruptOutcome: "interrupted",
    autoFinishPrompt: (text) => text.includes("first redirect") || text.includes("second redirect") || text.includes("tt join"),
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle),
    onInterrupt: async (handle): Promise<InterruptOutcome> => {
      if (handle.interruptCalls === 1) {
        enteredFirstInterrupt();
        await firstInterruptGate;
      }
      return "interrupted";
    },
    onSubmit: async (_handle, input) => {
      if (input.text.includes("first redirect")) {
        enteredReasonSubmit();
        await reasonSubmitGate;
      }
    }
  });
  const server = new Server({
    store,
    adapters: { antigravity: adapter },
    bridge: { ...createRoomBridge(service, { dataDir, hostId }), fence: () => {} },
    processLiveness: () => "alive",
    socketPath: path.join(serverRoot.dir, "intake.sock")
  });
  server.reconcileStartup();
  await server.tick();
  await until(() => adapter.handles.length === 1 && adapter.handles[0]!.hasListener());
  const handle = adapter.handles[0]!;
  await sleep(30);
  await until(() => handle.activeTurn === null);

  // Start a busy turn and queue a room message via acceptIntake while busy.
  await handle.submit({ input_id: "busy-turn", text: "original work", mode: "start_turn" });
  const spec = JSON.parse(store.worker("w-ser")!.spec_json) as WorkerSpec;
  const delivery = (server as unknown as {
    deliveryTokens: Map<string, { generation: number; endpoint: string; token: string }>;
  }).deliveryTokens.get("w-ser")!;
  const queued = server.acceptIntake({
    type: "deliver",
    worker_id: "w-ser",
    generation: 1,
    token: delivery.token,
    batch_token: "batch-queued-1",
    text: "queued room message"
  });
  expect(queued).toEqual({ outcome: "queued" });
  expect(spec.worker_id).toBe("w-ser");

  // Enqueue TWO control requests for the same worker at the same time.
  const version = store.worker("w-ser")!.desired_version;
  store.createControlRequest({
    request_id: "req-1", worker_id: "w-ser", kind: "interrupt", actor: "human:operator",
    reason: "first redirect", authorized_generation: 1, authorized_desired_version: version,
    authorized_is_operator: true, created_at: at
  });
  store.createControlRequest({
    request_id: "req-2", worker_id: "w-ser", kind: "interrupt", actor: "human:operator",
    reason: "second redirect", authorized_generation: 1, authorized_desired_version: version,
    authorized_is_operator: true, created_at: at
  });

  // Trigger two overlapping processControlRequests passes to verify strict per-worker serialization.
  const pass1 = server.processControlRequests();
  await firstInterruptEntered;
  const pass2 = server.processControlRequests();
  await sleep(40);

  // Second request MUST stay pending while req-1 is in flight; adapter never called concurrently.
  expect(handle.maxConcurrentInterrupts).toBe(1);
  expect(handle.interruptCalls).toBe(1);
  expect(store.controlRequest("req-2")?.state).toBe("pending");

  // Release req-1's interrupt (which emits turn_completed -> attempts drain!), while holding reason submit.
  releaseFirstInterrupt();
  await reasonSubmitEntered;
  await sleep(40);

  // Drain fence MUST still be held through reason delivery: queued room message has NOT jumped ahead,
  // and req-2 still has NOT run concurrently.
  expect(handle.prompts.some(p => p.includes("queued room message"))).toBe(false);
  expect(handle.prompts.some(p => p.includes("first redirect"))).toBe(true);
  expect(store.controlRequest("req-2")?.state).toBe("pending");
  expect(handle.maxConcurrentInterrupts).toBe(1);

  // Release reason submit so req-1 completes, releases the fence, drains queued room message, and req-2 runs after.
  releaseReasonSubmit();
  await Promise.all([pass1, pass2]);
  await until(() => handle.prompts.some(p => p.includes("queued room message")));

  expect(handle.maxConcurrentInterrupts).toBe(1);
  expect(store.controlRequest("req-1")).toMatchObject({ state: "completed", outcome: "interrupted" });
  expect(store.controlRequest("req-2")?.state).toBe("completed");
  const reasonIdx = handle.prompts.findIndex(p => p.includes("first redirect"));
  const queuedIdx = handle.prompts.findIndex(p => p.includes("queued room message"));
  expect(reasonIdx).toBeGreaterThan(0);
  expect(queuedIdx).toBeGreaterThan(reasonIdx);

  await server.shutdown();
});

test("skips --reason prompt and pins room event to authorized room when keeper authority changes during await", async () => {
  const { dataDir, roomDir, otherRoomDir } = makeFixture();
  const hostId = os.hostname();
  const realPid = process.pid;
  const startedAt = getCurrentProcessStartedAt()!;
  const service = new TalkingStickService({ dataDir, hostId });
  cleanups.push(() => service.close());

  const { room_id: roomA } = service.openRoom({ context_path: roomDir });
  const { room_id: roomB } = service.openRoom({ context_path: otherRoomDir });
  const keeperMeta = {
    host_id: hostId, harness_host_id: hostId, harness_session_id: "harness:sess-keeper-post",
    pid: realPid, process_started_at: startedAt
  };
  service.registerKeeper({
    alias: "keeper-post",
    agent_id: "codex:keeper-post",
    endpoint: {
      transport: "codex_queue", address: "sess-keeper-post", secret: null,
      harness_session_id: "harness:sess-keeper-post", host_id: hostId, pid: realPid, process_started_at: startedAt
    }
  });
  service.setRoomKeeper({ room_id: roomA, agent_id: "human:operator", alias: "keeper-post" });

  const serverRoot = prepareServerRoot(dataDir);
  const store = new ServerStore(serverPaths(serverRoot.dir).database);
  cleanups.push(() => store.close());
  const at = new Date().toISOString();
  store.addWorker({
    worker_id: "w-post", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, "human:operator", at);

  let enteredInterrupt!: () => void;
  let releaseInterrupt!: () => void;
  const interruptEntered = new Promise<void>(resolve => { enteredInterrupt = resolve; });
  const interruptGate = new Promise<void>(resolve => { releaseInterrupt = resolve; });

  const adapter = new ControllableAdapter("claude", {
    interruptOutcome: "interrupted",
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle),
    onInterrupt: async (): Promise<InterruptOutcome> => {
      enteredInterrupt();
      await interruptGate;
      return "interrupted";
    }
  });
  const server = new Server({
    store,
    adapters: { claude: adapter },
    bridge: createRoomBridge(service, { dataDir, hostId }),
    processLiveness: () => "alive"
  });
  server.reconcileStartup();
  await server.tick();
  await until(() => adapter.handles.length === 1 && adapter.handles[0]!.hasListener());
  const handle = adapter.handles[0]!;
  handle.activeTurn = "turn-post";
  handle.emit({ type: "turn_started", native_turn_id: "turn-post" });

  const version = store.worker("w-post")!.desired_version;
  store.createControlRequest({
    request_id: "req-post-revoke", worker_id: "w-post", kind: "interrupt",
    actor: "codex:keeper-post", keeper_alias: "keeper-post",
    reason: "secret redirect after revoke",
    authorized_generation: 1, authorized_desired_version: version,
    authorized_room_id: roomA, authorized_is_operator: false,
    authorized_process_json: JSON.stringify(keeperMeta), created_at: at
  });

  const processing = server.processControlRequests();
  await interruptEntered;

  // Revoke keeper designation, join worker's native process to roomB, and rewrite
  // cwd to roomB while handle.interrupt() is awaiting to prove neither --reason
  // prompt nor a misrouted roomB event can happen post-await.
  service.setRoomKeeper({ room_id: roomA, agent_id: "human:operator", alias: null });
  service.joinPath({
    context_path: otherRoomDir,
    agent_id: "claude:w-post-other",
    process_metadata: {
      host_id: hostId, pid: handle.pid, process_started_at: handle.processStartedAt,
      session_kind: "harness_cli", harness_name: "claude", harness_host_id: hostId,
      harness_session_id: `harness:${handle.session}`, harness_pid: handle.pid,
      harness_process_started_at: handle.processStartedAt
    }
  });
  const movedSpec = { ...JSON.parse(store.worker("w-post")!.spec_json), cwd: otherRoomDir };
  store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = ?").run(JSON.stringify(movedSpec), "w-post");

  releaseInterrupt();
  await processing;

  // Confirmed interrupt outcome is retained, but NO --reason prompt was submitted.
  expect(store.controlRequest("req-post-revoke")).toMatchObject({
    state: "completed", outcome: "interrupted", restarted: 0
  });
  expect(handle.prompts.some(p => p.includes("secret redirect after revoke"))).toBe(false);

  // RoomB must receive ZERO misrouted events; roomA keeps the interrupt event without the revoked reason.
  expect(service.getRecentRoomEvents({ room_id: roomB, limit: 20, event_types: ["worker_interrupted"] })).toHaveLength(0);
  const roomAEvents = service.getRecentRoomEvents({ room_id: roomA, limit: 20, event_types: ["worker_interrupted"] });
  expect(roomAEvents).toHaveLength(1);
  expect(roomAEvents[0]!.payload?.body).not.toContain("secret redirect after revoke");

  await server.shutdown();
});

test("does not stall other workers on a blocked interrupt write, times out as uncertain, and keeps same-worker writes fenced", async () => {
  const { dataDir, roomDir } = makeFixture();
  const hostId = os.hostname();
  const service = new TalkingStickService({ dataDir, hostId });
  cleanups.push(() => service.close());
  service.openRoom({ context_path: roomDir });

  const serverRoot = prepareServerRoot(dataDir);
  const store = new ServerStore(serverPaths(serverRoot.dir).database);
  cleanups.push(() => store.close());
  const at = new Date().toISOString();
  store.addWorker({
    worker_id: "w-blocked", harness: "antigravity", cwd: roomDir,
    permissions: { harness: "antigravity", mode: "default" }, env: []
  }, "human:operator", at);
  store.addWorker({
    worker_id: "w-other", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, "human:operator", at);

  let enteredBlockedInterrupt!: () => void;
  let releaseBlockedInterrupt!: () => void;
  const blockedEntered = new Promise<void>(resolve => { enteredBlockedInterrupt = resolve; });
  const blockedGate = new Promise<void>(resolve => { releaseBlockedInterrupt = resolve; });

  const blockedAdapter = new ControllableAdapter("antigravity", {
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle),
    onInterrupt: async (): Promise<InterruptOutcome> => {
      enteredBlockedInterrupt();
      await blockedGate;
      return "unconfirmed";
    }
  });
  const otherAdapter = new ControllableAdapter("claude", {
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle)
  });

  let clock = Date.now();
  const server = new Server({
    store,
    adapters: { antigravity: blockedAdapter, claude: otherAdapter },
    bridge: { ...createRoomBridge(service, { dataDir, hostId }), fence: () => {} },
    processLiveness: () => "alive",
    now: () => new Date(clock),
    controlTimeoutMs: 120,
    socketPath: path.join(serverRoot.dir, "intake.sock")
  });
  server.reconcileStartup();
  // Boot both workers (serialized boot starts advance past BOOT_STAGGER_MS via fake clock).
  await server.tick();
  await until(() => blockedAdapter.handles.length + otherAdapter.handles.length >= 1);
  clock += 5_000;
  await server.tick();
  await until(() => blockedAdapter.handles.length === 1 && otherAdapter.handles.length === 1);
  const blockedHandle = blockedAdapter.handles[0]!;
  blockedHandle.activeTurn = "turn-blocked";
  blockedHandle.emit({ type: "turn_started", native_turn_id: "turn-blocked" });

  // Queue an intake message on w-blocked AND two control requests on w-blocked.
  const delivery = (server as unknown as {
    deliveryTokens: Map<string, { generation: number; endpoint: string; token: string }>;
  }).deliveryTokens.get("w-blocked")!;
  expect(server.acceptIntake({
    type: "deliver", worker_id: "w-blocked", generation: 1, token: delivery.token,
    batch_token: "batch-blocked-1", text: "must stay fenced while blocked"
  })).toEqual({ outcome: "queued" });

  const blockedVersion = store.worker("w-blocked")!.desired_version;
  store.createControlRequest({
    request_id: "req-blocked-1", worker_id: "w-blocked", kind: "interrupt", actor: "human:operator",
    authorized_generation: 1, authorized_desired_version: blockedVersion,
    authorized_is_operator: true, created_at: at
  });
  store.createControlRequest({
    request_id: "req-blocked-2", worker_id: "w-blocked", kind: "interrupt", actor: "human:operator",
    authorized_generation: 1, authorized_desired_version: blockedVersion,
    authorized_is_operator: true, created_at: at
  });

  // Also queue an operator restart on the OTHER worker (w-other).
  store.requestRestart("w-other", false, "human:operator", at);

  // Global tick MUST NOT block on w-blocked's hung interrupt write; it must reconcile w-other immediately!
  const tickStart = Date.now();
  await server.tick();
  const tickElapsed = Date.now() - tickStart;
  await blockedEntered;
  expect(tickElapsed).toBeLessThan(100);
  // w-other was stopped by reconcileWorker and starts its new generation #2 while w-blocked is still hung!
  clock += 5_000;
  await server.tick();
  await until(() => otherAdapter.handles.length === 2);
  expect(otherAdapter.handles[1]!.generation).toBe(2);

  // Wait for controlTimeoutMs (120ms) to mark req-blocked-1 uncertain/unconfirmed.
  await until(() => store.controlRequest("req-blocked-1")?.state === "completed");
  expect(store.controlRequest("req-blocked-1")).toMatchObject({
    state: "completed", outcome: "unconfirmed", error: "control_timeout"
  });

  // Even after another tick and fake idle signal, the wedged handle MUST keep same-worker
  // interrupts and queued writes fenced (zero overlapping writes on blockedHandle).
  blockedHandle.activeTurn = null;
  blockedHandle.emit({ type: "turn_completed", native_turn_id: "turn-blocked", outcome: "error" });
  await server.tick();
  await sleep(30);
  expect(blockedHandle.interruptCalls).toBe(1);
  expect(store.controlRequest("req-blocked-2")?.state).toBe("pending");
  expect(blockedHandle.prompts.some(p => p.includes("must stay fenced while blocked"))).toBe(false);

  releaseBlockedInterrupt();
  await server.shutdown();
});

test("refuses interrupt at dispatch when restart_next is already set on the worker", async () => {
  const { dataDir, roomDir } = makeFixture();
  const hostId = os.hostname();
  const service = new TalkingStickService({ dataDir, hostId });
  cleanups.push(() => service.close());
  service.openRoom({ context_path: roomDir });

  const serverRoot = prepareServerRoot(dataDir);
  const store = new ServerStore(serverPaths(serverRoot.dir).database);
  cleanups.push(() => store.close());
  const at = new Date().toISOString();
  store.addWorker({
    worker_id: "w-restarting", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, "human:operator", at);

  const adapter = new ControllableAdapter("claude", {
    onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle)
  });
  const server = new Server({
    store,
    adapters: { claude: adapter },
    bridge: createRoomBridge(service, { dataDir, hostId }),
    processLiveness: () => "alive"
  });
  server.reconcileStartup();
  await server.tick();
  await until(() => adapter.handles.length === 1 && adapter.handles[0]!.hasListener());
  const handle = adapter.handles[0]!;
  handle.activeTurn = "turn-outgoing";
  handle.emit({ type: "turn_started", native_turn_id: "turn-outgoing" });

  // Operator queues a restart, bumping desired_version while generation #1 is still outgoing.
  store.requestRestart("w-restarting", false, "human:operator", at);
  const restartingVersion = store.worker("w-restarting")!.desired_version;

  // Even a request authorized at the new desired_version must not interrupt the outgoing process.
  store.createControlRequest({
    request_id: "req-outgoing", worker_id: "w-restarting", kind: "interrupt", actor: "human:operator",
    authorized_generation: 1, authorized_desired_version: restartingVersion,
    authorized_is_operator: true, created_at: at
  });
  await server.processControlRequests();
  expect(handle.interruptCalls).toBe(0);
  expect(store.controlRequest("req-outgoing")).toMatchObject({
    state: "completed", outcome: "not_busy", error: "worker_restarting"
  });

  await server.shutdown();
});

test("real ACP handle keeps queued next prompt fenced after ACP timeout until a blocked session/cancel write settles", async () => {
  const { dataDir, roomDir } = makeFixture();
  const hostId = os.hostname();
  const service = new TalkingStickService({ dataDir, hostId });
  cleanups.push(() => service.close());
  service.openRoom({ context_path: roomDir });

  const serverRoot = prepareServerRoot(dataDir);
  const store = new ServerStore(serverPaths(serverRoot.dir).database);
  cleanups.push(() => store.close());
  const at = new Date().toISOString();
  store.addWorker({
    worker_id: "w-acp-cancel", harness: "antigravity", cwd: roomDir,
    permissions: { harness: "antigravity", mode: "default" }, env: []
  }, "human:operator", at);

  let cancelWriteEntered!: () => void;
  let releaseCancelWrite!: () => void;
  const cancelEntered = new Promise<void>(resolve => { cancelWriteEntered = resolve; });
  const cancelGate = new Promise<void>(resolve => { releaseCancelWrite = resolve; });
  const promptWrites: Array<{ id: number; text: string }> = [];
  let realHandle!: AcpWorkerHandle;

  const adapter: HarnessAdapter = {
    harness: "antigravity",
    capabilities: () => ({ prompt: true, resume: true, interrupt: true, approvals: true }),
    async start(spec, generation, onSpawn) {
      const pid = process.pid;
      const startedAt = getCurrentProcessStartedAt()!;
      // Short ACP requestTimeoutMs (60ms) while daemon keeps its default 15,000ms controlTimeoutMs!
      const handle = new AcpWorkerHandle(generation, {
        name: "Antigravity", resumeEchoesSession: false, journalPermissions: false, requestTimeoutMs: 60
      });
      realHandle = handle;
      const fakeChild: ManagedProcess = {
        pid,
        pgid: pid,
        processStartedAt: startedAt,
        alive: () => true,
        async write(line: string) {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: { prompt?: Array<{ text?: string }> } };
          if (msg.method === "initialize") {
            queueMicrotask(() => handle.receive(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })));
            return;
          }
          if (msg.method === "session/new") {
            queueMicrotask(() => handle.receive(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-1" } })));
            return;
          }
          if (msg.method === "session/list") {
            queueMicrotask(() => handle.receive(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessions: [{ sessionId: "acp-sess-1" }] } })));
            return;
          }
          if (msg.method === "session/prompt") {
            const text = msg.params?.prompt?.[0]?.text ?? "";
            promptWrites.push({ id: msg.id!, text });
            queueMicrotask(() => handle.receive(JSON.stringify({
              jsonrpc: "2.0", method: "session/update",
              params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } }
            })));
            return;
          }
          if (msg.method === "session/cancel") {
            cancelWriteEntered();
            await cancelGate;
            return;
          }
        },
        async stop() {
          handle.exit(0, null);
        }
      };
      onSpawn({ pid, pgid: pid, processStartedAt: startedAt });
      handle.attach(fakeChild);
      await handle.initialize(spec.cwd, spec.resume_session_id, 2_000);
      const joined = service.joinPath({
        context_path: spec.cwd,
        agent_id: "agy:w-acp-cancel",
        process_metadata: {
          host_id: hostId, pid, process_started_at: startedAt,
          session_kind: "harness_cli", harness_name: "antigravity",
          harness_session_id: "harness:acp-sess-1", harness_host_id: hostId,
          harness_pid: pid, harness_process_started_at: startedAt
        }
      });
      if (spec.server_env?.TT_SERVER_ENDPOINT && spec.server_env?.TT_SERVER_TOKEN) {
        service.registerNativeWakeEndpoint({
          agent_id: "agy:w-acp-cancel", room_id: joined.room_id, transport: "server",
          address: spec.server_env.TT_SERVER_ENDPOINT, secret: spec.server_env.TT_SERVER_TOKEN,
          harness_session_id: "harness:acp-sess-1", host_id: hostId
        });
      }
      return handle;
    }
  };

  // Daemon uses default 15s controlTimeoutMs so ACP's 60ms timeout fires first!
  const server = new Server({
    store,
    adapters: { antigravity: adapter },
    bridge: { ...createRoomBridge(service, { dataDir, hostId }), fence: () => {} },
    processLiveness: () => "alive",
    socketPath: path.join(serverRoot.dir, "intake.sock")
  });
  server.reconcileStartup();
  await server.tick();
  await until(() => Boolean(realHandle));

  // Start turn 1 directly on the real ACP handle so it is actively running.
  await realHandle.submit({ input_id: "acp-turn-1", text: "first acp prompt", mode: "start_turn" });
  await until(() => promptWrites.length === 1);

  // Queue the next room input behind turn 1 while busy.
  const delivery = (server as unknown as {
    deliveryTokens: Map<string, { generation: number; endpoint: string; token: string }>;
  }).deliveryTokens.get("w-acp-cancel")!;
  expect(server.acceptIntake({
    type: "deliver", worker_id: "w-acp-cancel", generation: 1, token: delivery.token,
    batch_token: "batch-acp-next", text: "queued next acp input"
  })).toEqual({ outcome: "queued" });

  // Issue an interrupt; ACP's session/cancel write blocks while ACP's 60ms timer resolves unconfirmed.
  const version = store.worker("w-acp-cancel")!.desired_version;
  store.createControlRequest({
    request_id: "req-acp-blocked", worker_id: "w-acp-cancel", kind: "interrupt", actor: "human:operator",
    authorized_generation: 1, authorized_desired_version: version,
    authorized_is_operator: true, created_at: at
  });
  await server.tick();
  await cancelEntered;

  // Wait for ACP's 60ms timeout to finish the control request (long before daemon's 15s controlTimeoutMs).
  await until(() => store.controlRequest("req-acp-blocked")?.state === "completed");
  expect(store.controlRequest("req-acp-blocked")).toMatchObject({
    state: "completed", outcome: "unconfirmed"
  });
  expect(realHandle.pendingControlWrite()).not.toBeNull();

  // Now the old turn finishes while session/cancel's write is STILL unresolved on the transport!
  realHandle.receive(JSON.stringify({
    jsonrpc: "2.0", id: promptWrites[0]!.id, result: { stopReason: "end_turn" }
  }));
  await sleep(50);
  await server.tick();
  await sleep(30);

  // CRITICAL: queued next input MUST NOT start while session/cancel is still in flight,
  // and direct submit on the ACP handle must also refuse.
  expect(promptWrites).toHaveLength(1);
  expect(await realHandle.submit({ input_id: "direct-probe", text: "must refuse", mode: "start_turn" })).toBe("rejected");

  // Once the blocked session/cancel write finally settles, the fence lifts and queued next input runs!
  releaseCancelWrite();
  await until(() => promptWrites.length === 2);
  expect(realHandle.pendingControlWrite()).toBeNull();
  expect(promptWrites[1]!.text).toBe("queued next acp input");

  await server.shutdown();
});

/** For a steer that is meant to stay queued: there is nothing to wait for. */
const STAYS_QUEUED = { timeoutMs: 100 };

async function steerFixture(harness: "codex" | "claude" | "antigravity" = "antigravity", behavior:
  ConstructorParameters<typeof ControllableAdapter>[1] = {}, verifyWorkerOperator?: NonNullable<Parameters<typeof createRoomBridge>[0]["verifyWorkerOperator"]>) {
  const { root, dataDir, roomDir } = makeFixture();
  const hostId = os.hostname();
  const service = new TalkingStickService({ dataDir, hostId, nativeWakeTransport: createSystemNativeWakeTransport() });
  cleanups.push(() => service.close());
  const { room_id: roomId } = service.joinPath({ context_path: roomDir, agent_id: "human:operator",
    process_metadata: { session_kind: "human_chat" } });
  if (verifyWorkerOperator) vi.spyOn(service, "verifyWorkerOperator").mockImplementation(verifyWorkerOperator);
  const paths = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(paths.database);
  cleanups.push(() => store.close());
  const workerId = "w-steer";
  const permissions: WorkerSpec["permissions"] = harness === "codex"
    ? { harness, sandbox: "workspace-write", approval: "on-request" } : { harness, mode: "default" };
  store.addWorker({ worker_id: workerId, harness, cwd: roomDir, permissions, env: [] }, "human:operator", new Date().toISOString());
  const adapter = new ControllableAdapter(harness, { autoFinishPrompt: text => text.includes("tt join"), ...behavior, onStart: (spec, handle) => enrollHandle(service, hostId, spec, handle) });
  const controller = new AbortController();
  const liveness = () => "alive" as const;
  const done = runServer({ dataDir, adapters: { [harness]: adapter }, signal: controller.signal, tickIntervalMs: 60_000,
    log: () => {}, processLiveness: liveness, service, tmpRoot: path.join(root, "sock") });
  cleanups.push(async () => { controller.abort(); await done; });
  await until(() => adapter.handles.length === 1 && adapter.handles[0]!.hasListener());
  const handle = adapter.handles[0]!;
  await sleep(50);
  await until(() => handle.activeTurn === null);
  handle.prompts.length = 0;
  await handle.submit({ input_id: "running-turn", text: "original turn", mode: "start_turn" });
  expect(handle.activeTurn).toBe("running-turn");
  const endTurn = () => {
    const id = handle.activeTurn!;
    handle.activeTurn = null;
    handle.emit({ type: "turn_completed", native_turn_id: id, outcome: "success" });
  };
  const queue = async () => {
    service.sendMessage({ room_id: roomId, agent_id: "human:operator",
      to_agent_id: `${harness === "antigravity" ? "agy" : harness}:${workerId}`, body: "older room input" });
    await service.flushWakes(roomId);
    await until(() => store.nextIntake(workerId, 1) !== null);
  };
  const steer = (text: string, options: Partial<Parameters<typeof requestWorkerSteer>[0]> = {}) =>
    // Returns as soon as the steer settles, so a busy machine only makes it slower.
    requestWorkerSteer({ dataDir, workerId, actor: "human:operator", text, timeoutMs: 4_000, pollMs: 10, liveness, ...options });
  return { service, store, roomId, handle, workerId, liveness, endTurn, queue, steer };
}

test.each(["claude", "antigravity"] as const)("%s delivers a pending steer before older room input, exposes its durable receipt and wakes no room recipient", async harness => {
  const f = await steerFixture(harness);
  await f.queue();
  const pending = await f.steer("switch to review", STAYS_QUEUED);
  expect(pending.status).toBe("queued");
  expect(f.handle.prompts).toEqual(["original turn"]);
  expect(f.store.waitingWorkerInputs(f.workerId, 1).count).toBe(1);
  expect(f.store.workerSteers(f.workerId, 1)).toHaveLength(1);

  f.endTurn();
  await until(() => f.store.controlRequest(pending.request_id)?.state === "completed");
  const out = captureStdout();
  await handleServerCommand(parseCommand(["server", "steer", "--status", pending.request_id, "--wait", "1", "--json"]), { liveness: f.liveness });
  expect(JSON.parse(out())).toMatchObject({ status: "accepted", how: "next_turn", generation: 1, native_turn_id: expect.any(String) });
  const previous = out().length;
  await handleServerCommand(parseCommand(["server", "turn", f.workerId, "--json"]), { liveness: f.liveness });
  const turn = JSON.parse(out().slice(previous));
  expect(turn.steer_receipts).toEqual([{ request_id: pending.request_id, status: "accepted", how: "next_turn",
    generation: 1, native_turn_id: expect.any(String), error: null }]);
  expect(JSON.stringify(turn)).not.toContain("switch to review");
  expect(f.handle.prompts).toHaveLength(2);
  expect(f.handle.prompts[1]).toContain("switch to review");
  f.endTurn();
  await until(() => f.handle.prompts.length === 3);
  expect(f.handle.prompts[2]).toContain("older room input");
  expect(f.store.controlRequest(pending.request_id)?.steer_text).toBeNull();
  const events = f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 20, event_types: ["worker_steered"] });
  expect(events).toHaveLength(1);
  expect(events[0]!.payload?.body).toContain("switch to review");
  expect(f.service.db.prepare("SELECT COUNT(*) AS n FROM native_event_receipts WHERE event_seq = ?").get(events[0]!.event_seq))
    .toMatchObject({ n: 0 });
});

test("Codex starts no new turn and its receipt names the active native turn", async () => {
  const f = await steerFixture("codex", { steerCap: true });
  const receipt = await f.steer("switch direction");
  expect(receipt).toMatchObject({ status: "accepted", how: "steered", generation: 1, native_turn_id: "running-turn" });
  expect(f.handle.activeTurn).toBe("running-turn");
  expect(f.handle.prompts).toHaveLength(2);
});

test.each(["interrupted", "unconfirmed"] as const)("--interrupt %s settles without letting older room input jump ahead", async interruptOutcome => {
  const f = await steerFixture("antigravity", { interruptOutcome });
  await f.queue();
  const receipt = await f.steer("priority", { interrupt: true });
  expect(f.handle.interruptCalls).toBe(1);
  if (interruptOutcome === "interrupted") {
    expect(receipt).toMatchObject({ status: "accepted", how: "after_interrupt", generation: 1 });
    expect(f.handle.prompts[1]).toContain("priority");
  } else {
    expect(receipt).toMatchObject({ status: "not_delivered", error: "interrupt_unconfirmed" });
    expect(f.handle.prompts).toHaveLength(1);
  }
});

test("permission phase holds even a Codex steer until the permission is resolved", async () => {
  const f = await steerFixture("codex", { steerCap: true });
  f.handle.emit({ type: "activity", native_turn_id: "running-turn", kind: "permission_requested", activity_id: "p1" });
  const receipt = await f.steer("not an approval answer", STAYS_QUEUED);
  expect(receipt.status).toBe("queued");
  expect(f.handle.prompts).toHaveLength(1);
  f.handle.emit({ type: "approval_resolved", native_request_id: "p1" });
  expect(f.store.latestGeneration(f.workerId)?.turn_phase).toBe("model");
  await until(() => f.store.controlRequest(receipt.request_id)?.state === "completed");
  expect(f.store.controlRequest(receipt.request_id)?.native_turn_id).toBe("running-turn");
  expect(f.handle.prompts[1]).toContain("not an approval answer");
});

test("a queued steer is discarded on restart without writing to either generation", async () => {
  const f = await steerFixture();
  const pending = await f.steer("must not cross restart", STAYS_QUEUED);
  f.store.requestRestart(f.workerId, false, "human:operator", new Date().toISOString());
  f.endTurn();
  await until(() => f.store.controlRequest(pending.request_id)?.state === "failed");
  expect(f.store.controlRequest(pending.request_id)).toMatchObject({ outcome: "not_delivered", error: "worker_restarted", steer_text: null });
  expect(f.handle.prompts).toEqual(["original turn"]);
});

test("a keeper whose authorization changes before dispatch never writes the queued steer", async () => {
  let valid = true;
  let roomId: string | null = null;
  const f = await steerFixture("antigravity", {}, (input) => {
    if (input.is_operator) return { room_id: roomId, keeper_alias: null };
    if (!valid) throw new Error("keeper changed");
    return { room_id: roomId, keeper_alias: "fixture" };
  });
  roomId = f.roomId;
  const row = f.store.createControlRequest({
    request_id: "keeper-steer", kind: "steer", worker_id: f.workerId, actor: "claude:keeper", keeper_alias: "fixture",
    steer_text: "must not be disclosed", authorized_generation: 1, authorized_desired_version: 1,
    authorized_room_id: f.roomId, authorized_process_json: JSON.stringify({ harness_session_id: "harness:keeper" }),
    created_at: new Date().toISOString()
  });
  expect(row.state).toBe("pending");
  const pending = { request_id: row.request_id };
  valid = false;
  f.endTurn();
  await until(() => f.store.controlRequest(pending.request_id)?.state === "failed");
  expect(f.store.controlRequest(pending.request_id)).toMatchObject({ outcome: "not_delivered", error: "authorization_revoked", steer_text: null });
  expect(f.handle.prompts).toEqual(["original turn"]);
  const events = f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 20, event_types: ["worker_steered"] });
  expect(events).toHaveLength(1);
  expect(events[0]!.payload?.body).not.toContain("must not be disclosed");
});

test("an ambiguous Codex steer is never retried at the next turn", async () => {
  const f = await steerFixture("codex", { steerCap: true, steerOutcome: "uncertain" });
  const result = await f.steer("send once only");
  expect(result.status).toBe("uncertain");
  f.endTurn();
  const fresh = await f.steer("new intent");
  expect(fresh.status).toBe("accepted");
  expect(f.handle.prompts.filter(text => text.includes("send once only"))).toHaveLength(1);
  expect(f.store.controlRequest(result.request_id)?.steer_text).toBeNull();
});

test("written is not accepted until the same linked prompt starts", async () => {
  const f = await steerFixture();
  const submit = f.handle.submit.bind(f.handle);
  let delayed: Parameters<WorkerHandle["submit"]>[0] | undefined;
  f.handle.submit = async input => {
    if (!input.text.includes("delayed acknowledgement")) return submit(input);
    delayed = input;
    return "written";
  };
  f.endTurn();
  const result = await f.steer("delayed acknowledgement", STAYS_QUEUED);
  expect(result.status).toBe("queued");
  await until(() => delayed !== undefined);
  expect(f.store.controlRequest(result.request_id)).toMatchObject({ state: "running", outcome: null });
  expect(f.store.waitingWorkerInputs(f.workerId, 1).count).toBe(0);
  f.handle.emit({ type: "turn_started", input_id: delayed!.input_id, native_turn_id: "delayed-native" });
  await until(() => f.store.controlRequest(result.request_id)?.state === "completed");
  expect(f.store.controlRequest(result.request_id)).toMatchObject({ outcome: "accepted", native_turn_id: "delayed-native" });
});

test("a definitely unsent Codex steer waits for a fresh turn rather than trying the busy turn again", async () => {
  const f = await steerFixture("codex", { steerCap: true, steerOutcome: "rejected" });
  const result = await f.steer("definitely not written", STAYS_QUEUED);
  expect(result.status).toBe("queued");
  await until(() => f.store.controlRequest(result.request_id)?.delivery_mode === "next_turn");
  expect(f.store.controlRequest(result.request_id)?.state).toBe("pending");
  expect(f.handle.prompts).toEqual(["original turn"]);
  f.endTurn();
  await until(() => f.store.controlRequest(result.request_id)?.state === "completed");
  expect(f.store.controlRequest(result.request_id)).toMatchObject({ outcome: "accepted", delivery_mode: "next_turn" });
  expect(f.handle.prompts.filter(text => text.includes("definitely not written"))).toHaveLength(1);
});

test("steer rejects empty and oversized UTF-8 text before creating a request", async () => {
  const f = await steerFixture();
  await expect(f.steer("   ")).rejects.toThrow(/non-empty/);
  await expect(f.steer("😀".repeat(2049))).rejects.toThrow(/8 KiB/);
  expect(f.store.workerSteers(f.workerId, 1)).toHaveLength(0);
});

test("a confirmed interrupt still fences its steer until the native cancel write has settled", async () => {
  let release!: () => void;
  const write = new Promise<void>(resolve => { release = resolve; });
  let pending = true;
  const writeDone = write.finally(() => { pending = false; });
  const f = await steerFixture("antigravity", {
    onInterrupt: handle => {
      (handle as ControllableHandle & Required<Pick<WorkerHandle, "pendingControlWrite">>).pendingControlWrite =
        () => pending ? writeDone : null;
    }
  });
  const queued = await f.steer("wait for the cancel write", { interrupt: true, ...STAYS_QUEUED });
  expect(queued.status).toBe("queued");
  await until(() => f.handle.activeTurn === null);
  expect(f.handle.prompts).toEqual(["original turn"]);
  release();
  await until(() => f.store.controlRequest(queued.request_id)?.state === "completed");
  expect(f.store.controlRequest(queued.request_id)).toMatchObject({ outcome: "accepted", delivery_mode: "after_interrupt" });
});
