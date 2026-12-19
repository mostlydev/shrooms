import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CodexAdapter } from "../src/server/adapters/codex.js";
import type { HarnessAdapter, InterruptOutcome, WorkerEvent, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { Server } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { createSystemProcessInspector } from "../src/process-utils.js";
import { TalkingStickCommands, TalkingStickService, createSystemNativeWakeTransport } from "../src/index.js";
import type { ProcessMetadata } from "../src/types.js";
import { runCli } from "../src/cli.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class StubHandle implements WorkerHandle {
  readonly spec: WorkerSpec;
  readonly generation: number;
  readonly pid = process.pid;
  readonly processStartedAt = "2026-12-18T22:11:01Z";
  readonly pgid = process.pid;
  sessionId(): string | null {
    return "thread-g62";
  }
  readonly submitted: Array<{ input_id: string; text: string; mode: "start_turn" | "steer" }> = [];
  private listeners: Array<(event: WorkerEvent) => void> = [];
  private readonly onSubmit: (input: { input_id: string; text: string; mode: "start_turn" | "steer" }) => Promise<"accepted" | "rejected" | "uncertain">;

  constructor(
    spec: WorkerSpec,
    generation: number,
    onSubmit: (input: { input_id: string; text: string; mode: "start_turn" | "steer" }) => Promise<"accepted" | "rejected" | "uncertain">
  ) {
    this.spec = spec;
    this.generation = generation;
    this.onSubmit = onSubmit;
  }

  onEvent(listener: (event: WorkerEvent) => void): void {
    this.listeners.push(listener);
  }

  emit(event: WorkerEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async submit(input: { input_id: string; text: string; mode: "start_turn" | "steer" }): Promise<"accepted" | "rejected" | "uncertain"> {
    this.submitted.push(input);
    return this.onSubmit(input);
  }

  async interrupt(): Promise<InterruptOutcome> {
    return "unconfirmed";
  }

  async answerApproval(): Promise<void> {}

  async probe(): Promise<"alive"> {
    return "alive";
  }

  async stop(): Promise<void> {}
}

function makeStubAdapter(
  onSubmit: (handle: StubHandle, input: { input_id: string; text: string; mode: "start_turn" | "steer" }) => Promise<"accepted" | "rejected" | "uncertain">
): HarnessAdapter & { handles: StubHandle[] } {
  const handles: StubHandle[] = [];
  return {
    harness: "codex",
    capabilities: () => ({ prompt: true, resume: true, interrupt: true, approvals: true }),
    handles,
    async start(spec: WorkerSpec, generation: number): Promise<WorkerHandle> {
      const handle: StubHandle = new StubHandle(spec, generation, (input) => onSubmit(handle, input));
      handles.push(handle);
      queueMicrotask(() => {
        handle.emit({ type: "session", session_id: "thread-g62" });
        handle.emit({ type: "state", state: "idle" });
      });
      return handle;
    }
  };
}

function countUncertainInputs(store: ServerStore, workerId: string): number {
  const row = store.db.prepare("SELECT COUNT(*) AS n FROM inputs WHERE worker_id = ? AND state = 'uncertain'").get(workerId) as { n: number };
  return row.n;
}

describe("bootstrap turn/start timeout after enrollment", () => {
  test("reconciles bootstrap as completed when the worker joined the room before turn/start timed out", async () => {
    const root = tempDir("tt-g62-enrolled-");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const service = new TalkingStickService({
      dbPath: path.join(dataDir, "rooms.sqlite"),
      nativeWakeTransport: createSystemNativeWakeTransport()
    });
    cleanup.push(() => service.close());
    const commands = new TalkingStickCommands(service);

    const store = new ServerStore(serverDatabasePath(prepareServerRoot(dataDir).dir));
    cleanup.push(() => store.close());

    const socketPath = path.join(root, "server.sock");
    const spec: WorkerSpec = {
      worker_id: "tablet-codex",
      harness: "codex",
      cwd: repoDir,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      env: [],
      server_env: { TALKING_STICK_DATA_DIR: dataDir },
      state_dir: path.join(root, "state")
    };
    store.addWorker(spec, "human:op", "2026-12-18T22:11:01.000Z");

    const hostId = os.hostname();
    const bridge = createRoomBridge(service, { dataDir, hostId });

    const adapter = makeStubAdapter(async (handle, input) => {
      // Simulate Codex running `tt join` during bootstrap, then timing out on the turn/start RPC response.
      const meta: ProcessMetadata = {
        host_id: hostId,
        pid: handle.pid,
        process_started_at: handle.processStartedAt,
        session_kind: "harness_cli",
        display_name: "codex",
        harness_name: "codex",
        harness_session_id: "harness:thread-g62",
        harness_host_id: hostId,
        harness_pid: handle.pid,
        harness_process_started_at: handle.processStartedAt
      };
      const joined = service.joinPath({
        agent_id: "codex:enrolled1",
        context_path: repoDir,
        process_metadata: meta,
        recover: true
      });
      commands.registerNativeWakeEndpoints(
        { agent_id: "codex:enrolled1", process_metadata: meta },
        { room_id: joined.room_id, env: handle.spec.server_env ?? {}, host_id: hostId }
      );
      handle.emit({ type: "input", input_id: input.input_id, outcome: "written" });
      return "uncertain";
    });

    const warnSpy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const server = new Server({
      store,
      adapters: { codex: adapter },
      processLiveness: () => "alive",
      bridge,
      socketPath,
      bootstrap: true
    });

    server.reconcileStartup();
    await server.tick();

    expect(store.worker("tablet-codex")?.hold_reason).toBeNull();
    expect(countUncertainInputs(store, "tablet-codex")).toBe(0);
    const inputRow = store.db.prepare("SELECT source, state, turn_outcome FROM inputs WHERE worker_id = ?").get("tablet-codex") as
      { source: string; state: string; turn_outcome: string | null };
    expect(inputRow).toEqual({ source: "bootstrap", state: "completed", turn_outcome: "success" });

    const audits = store.db.prepare("SELECT action, detail FROM audit WHERE worker_id = ? ORDER BY id").all("tablet-codex") as
      Array<{ action: string; detail: string | null }>;
    expect(audits.some((row) => row.action === "bootstrap_enrolled_after_timeout")).toBe(true);
    expect(audits.some((row) => row.action === "bootstrap_failed_detail")).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();

    // Subsequent ticks must not re-send bootstrap or hold the worker.
    await server.tick();
    expect(adapter.handles[0]?.submitted).toHaveLength(1);
    expect(store.worker("tablet-codex")?.hold_reason).toBeNull();
  });

  test("still holds bootstrap_failed with step detail and never replays when turn/start times out without room join", async () => {
    const root = tempDir("tt-g62-unenrolled-");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const service = new TalkingStickService({
      dbPath: path.join(dataDir, "rooms.sqlite"),
      nativeWakeTransport: createSystemNativeWakeTransport()
    });
    cleanup.push(() => service.close());

    const store = new ServerStore(serverDatabasePath(prepareServerRoot(dataDir).dir));
    cleanup.push(() => store.close());

    const socketPath = path.join(root, "server.sock");
    const spec: WorkerSpec = {
      worker_id: "tablet-codex",
      harness: "codex",
      cwd: repoDir,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      env: [],
      server_env: { TALKING_STICK_DATA_DIR: dataDir },
      state_dir: path.join(root, "state")
    };
    store.addWorker(spec, "human:op", "2026-12-18T22:11:01.000Z");

    const bridge = createRoomBridge(service, { dataDir, hostId: os.hostname() });

    const adapter = makeStubAdapter(async (handle, input) => {
      // No `tt join` happens before the turn/start RPC times out.
      handle.emit({ type: "input", input_id: input.input_id, outcome: "written" });
      return "uncertain";
    });

    const warnSpy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const server = new Server({
      store,
      adapters: { codex: adapter },
      processLiveness: () => "alive",
      bridge,
      socketPath,
      bootstrap: true
    });

    server.reconcileStartup();
    await server.tick();

    expect(store.worker("tablet-codex")?.hold_reason).toBe("bootstrap_failed");
    expect(countUncertainInputs(store, "tablet-codex")).toBe(1);

    const detailAudit = store.db.prepare(
      "SELECT detail FROM audit WHERE worker_id = ? AND action = 'bootstrap_failed_detail' ORDER BY id DESC LIMIT 1"
    ).get("tablet-codex") as { detail: string } | undefined;
    expect(detailAudit).toBeTruthy();
    expect(JSON.parse(detailAudit!.detail)).toMatchObject({
      generation: 1,
      step: "dispatch_uncertain"
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[dispatch_uncertain]"));

    // Subsequent ticks must never replay the uncertain bootstrap input.
    await server.tick();
    expect(adapter.handles[0]?.submitted).toHaveLength(1);
  });

  test("ignores a late bootstrap result from a superseded generation so it cannot hold the replacement", async () => {
    const root = tempDir("tt-g62-superseded-");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const service = new TalkingStickService({
      dbPath: path.join(dataDir, "rooms.sqlite"),
      nativeWakeTransport: createSystemNativeWakeTransport()
    });
    cleanup.push(() => service.close());
    const commands = new TalkingStickCommands(service);

    const store = new ServerStore(serverDatabasePath(dataDir));
    cleanup.push(() => store.close());

    const socketPath = path.join(root, "server.sock");
    const spec: WorkerSpec = {
      worker_id: "tablet-codex",
      harness: "codex",
      cwd: repoDir,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      env: [],
      server_env: { TALKING_STICK_DATA_DIR: dataDir },
      state_dir: path.join(root, "state")
    };
    store.addWorker(spec, "human:op", "2026-12-18T22:11:01.000Z");

    const hostId = os.hostname();
    const bridge = createRoomBridge(service, { dataDir, hostId });

    let resolveGen1!: (value: "accepted" | "rejected" | "uncertain") => void;
    const adapter = makeStubAdapter(async (handle, input) => {
      if (handle.generation === 1) {
        return new Promise<"accepted" | "rejected" | "uncertain">((resolve) => {
          resolveGen1 = resolve;
        });
      }
      const meta: ProcessMetadata = {
        host_id: hostId,
        pid: handle.pid,
        process_started_at: handle.processStartedAt,
        session_kind: "harness_cli",
        display_name: "codex",
        harness_name: "codex",
        harness_session_id: "harness:thread-g62",
        harness_host_id: hostId,
        harness_pid: handle.pid,
        harness_process_started_at: handle.processStartedAt
      };
      const joined = service.joinPath({
        agent_id: "codex:gen2seat",
        context_path: repoDir,
        process_metadata: meta,
        recover: true
      });
      commands.registerNativeWakeEndpoints(
        { agent_id: "codex:gen2seat", process_metadata: meta },
        { room_id: joined.room_id, env: handle.spec.server_env ?? {}, host_id: hostId }
      );
      handle.emit({ type: "turn_started", native_turn_id: "turn-gen2", input_id: input.input_id });
      handle.emit({ type: "turn_completed", native_turn_id: "turn-gen2", outcome: "success" });
      return "accepted";
    });

    const warnSpy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const server = new Server({
      store,
      adapters: { codex: adapter },
      processLiveness: () => "alive",
      bridge,
      socketPath,
      bootstrap: true
    });

    server.reconcileStartup();
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(adapter.handles[0]?.submitted).toHaveLength(1);

    // Stop generation 1 and start generation 2 while generation 1's bootstrap promise is still pending.
    store.setDesired("tablet-codex", "stopped", "human:op", "2026-12-18T22:12:00.000Z");
    await server.tick();
    store.setDesired("tablet-codex", "running", "human:op", "2026-12-18T22:13:00.000Z", true);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(store.worker("tablet-codex")?.hold_reason).toBeNull();

    // Late uncertain result from superseded generation 1 must not hold generation 2.
    resolveGen1("uncertain");
    await new Promise((r) => setTimeout(r, 20));

    expect(store.worker("tablet-codex")?.hold_reason).toBeNull();
    const gen2Holds = store.db.prepare(
      "SELECT detail FROM audit WHERE worker_id = ? AND action = 'bootstrap_failed_detail'"
    ).all("tablet-codex") as Array<{ detail: string }>;
    expect(gen2Holds.some((row) => JSON.parse(row.detail).generation === 2)).toBe(false);
    expect(gen2Holds.some((row) => JSON.parse(row.detail).step === "dispatch_uncertain")).toBe(false);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("[dispatch_uncertain]"));
  });

  test("records sanitized step and outcome on dispatch_error without leaking raw error messages", async () => {
    const root = tempDir("tt-g62-err-");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const service = new TalkingStickService({
      dbPath: path.join(dataDir, "rooms.sqlite"),
      nativeWakeTransport: createSystemNativeWakeTransport()
    });
    cleanup.push(() => service.close());

    const store = new ServerStore(serverDatabasePath(dataDir));
    cleanup.push(() => store.close());

    const spec: WorkerSpec = {
      worker_id: "tablet-codex",
      harness: "codex",
      cwd: repoDir,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      env: [],
      server_env: { TALKING_STICK_DATA_DIR: dataDir },
      state_dir: path.join(root, "state")
    };
    store.addWorker(spec, "human:op", "2026-12-18T22:11:01.000Z");

    const adapter = makeStubAdapter(async () => {
      throw new Error("raw-sensitive-stderr-payload");
    });

    const warnSpy = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const server = new Server({
      store,
      adapters: { codex: adapter },
      processLiveness: () => "alive",
      bridge: createRoomBridge(service, { dataDir, hostId: os.hostname() }),
      socketPath: path.join(root, "server.sock"),
      bootstrap: true
    });

    server.reconcileStartup();
    await server.tick();
    await new Promise((r) => setTimeout(r, 20));

    expect(store.worker("tablet-codex")?.hold_reason).toBe("bootstrap_failed");
    const detailAudit = store.db.prepare(
      "SELECT detail FROM audit WHERE worker_id = ? AND action = 'bootstrap_failed_detail' ORDER BY id DESC LIMIT 1"
    ).get("tablet-codex") as { detail: string } | undefined;
    expect(detailAudit).toBeTruthy();
    expect(JSON.parse(detailAudit!.detail)).toMatchObject({
      generation: 1,
      step: "dispatch_uncertain",
      outcome: "uncertain"
    });
    expect(detailAudit!.detail).not.toContain("raw-sensitive-stderr-payload");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[dispatch_uncertain]"));
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("raw-sensitive-stderr-payload"));
  });
});

describe("CodexAdapter turn/started promotion on RPC timeout", () => {
  function codexFixture(mode: string) {
    const root = tempDir("tt-g62-codex-");
    const spec: WorkerSpec = {
      worker_id: "w-codex",
      harness: "codex",
      cwd: root,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      env: [{ name: "FIXTURE_MODE", from: "literal", value: mode }],
      server_env: { TALKING_STICK_DATA_DIR: path.join(root, "data"), TT_SERVER_ENDPOINT: "/tmp/test.sock#w-codex@1", TT_SERVER_TOKEN: "tok" },
      state_dir: path.join(root, "state")
    };
    const adapter = new CodexAdapter({
      command: process.execPath,
      argsPrefix: [fileURLToPath(new URL("./fixtures/codex-app-server.cjs", import.meta.url))],
      requestTimeoutMs: 80,
      startTimeoutMs: 500,
      home: path.join(root, "user-codex")
    });
    return { spec, adapter };
  }

  test("promotes a timed-out turn/start to accepted when turn/started already arrived", async () => {
    const { spec, adapter } = codexFixture("started-no-reply");
    const handle = await adapter.start(spec, 1, () => {});
    cleanup.push(() => handle.stop(100));
    const events: WorkerEvent[] = [];
    handle.onEvent((event) => events.push(event));

    const outcome = await handle.submit({ input_id: "in-1", text: "fast", mode: "start_turn" });
    expect(outcome).toBe("accepted");
    expect(events).toContainEqual(expect.objectContaining({ type: "input", input_id: "in-1", outcome: "accepted", native_turn_id: "turn-1" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "turn_completed", native_turn_id: "turn-1", outcome: "success" }));
  });

  test("still returns uncertain when turn/start times out before turn/started", async () => {
    const { spec, adapter } = codexFixture("no-reply");
    const handle = await adapter.start(spec, 1, () => {});
    cleanup.push(() => handle.stop(100));

    const outcome = await handle.submit({ input_id: "in-2", text: "slow", mode: "start_turn" });
    expect(outcome).toBe("uncertain");
  });

  test("ignores a duplicate same-thread turn/started for a prior completed turn and returns uncertain on timeout", async () => {
    const { spec, adapter } = codexFixture("");
    const handle = await adapter.start(spec, 1, () => {});
    cleanup.push(() => handle.stop(100));
    const events: WorkerEvent[] = [];
    handle.onEvent((event) => events.push(event));

    const first = await handle.submit({ input_id: "in-a", text: "fast", mode: "start_turn" });
    expect(first).toBe("accepted");
    const completionsAfterFirst = events.filter((e) => e.type === "turn_completed").length;
    expect(completionsAfterFirst).toBeGreaterThanOrEqual(1);

    const second = await handle.submit({ input_id: "in-b", text: "dup-started-no-reply", mode: "start_turn" });
    expect(second).toBe("uncertain");
    expect(events.some((e) => e.type === "input" && e.input_id === "in-b" && e.outcome === "accepted")).toBe(false);
    expect(events.filter((e) => e.type === "turn_completed")).toHaveLength(completionsAfterFirst);
  });
});

describe("tt room brief held worker projection", () => {
  test("marks a held live worker as not live and surfaces worker_hold in JSON and text output", async () => {
    const root = tempDir("tt-g62-brief-");
    const repoDir = path.join(root, "project");
    fs.mkdirSync(repoDir, { recursive: true });
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const prevDataDir = process.env.TALKING_STICK_DATA_DIR;
    const prevServerStateDir = process.env.TT_SERVER_STATE_DIR;
    process.env.TALKING_STICK_DATA_DIR = dataDir;
    delete process.env.TT_SERVER_STATE_DIR;
    cleanup.push(() => {
      if (prevDataDir === undefined) delete process.env.TALKING_STICK_DATA_DIR;
      else process.env.TALKING_STICK_DATA_DIR = prevDataDir;
      if (prevServerStateDir === undefined) delete process.env.TT_SERVER_STATE_DIR;
      else process.env.TT_SERVER_STATE_DIR = prevServerStateDir;
    });

    const inspector = createSystemProcessInspector();
    const selfInfo = inspector.inspect(process.pid);
    expect(selfInfo?.startTime).toBeTruthy();
    const startedAt = selfInfo!.startTime!.trim();
    const hostId = os.hostname();

    const service = new TalkingStickService({
      dbPath: path.join(dataDir, "rooms.sqlite"),
      nativeWakeTransport: createSystemNativeWakeTransport()
    });
    service.joinPath({
      agent_id: "codex:heldseat",
      context_path: repoDir,
      process_metadata: {
        host_id: hostId,
        pid: process.pid,
        process_started_at: startedAt,
        session_kind: "harness_cli",
        display_name: "codex",
        harness_name: "codex",
        harness_session_id: "harness:sess-held",
        harness_host_id: hostId,
        harness_pid: process.pid,
        harness_process_started_at: startedAt
      }
    });
    service.joinPath({
      agent_id: "codex:healthy1",
      context_path: repoDir,
      process_metadata: {
        host_id: hostId,
        pid: process.pid,
        process_started_at: startedAt,
        session_kind: "harness_cli",
        display_name: "codex",
        harness_name: "codex",
        harness_session_id: "harness:sess-healthy",
        harness_host_id: hostId,
        harness_pid: process.pid,
        harness_process_started_at: startedAt
      }
    });
    service.close();

    const store = new ServerStore(serverDatabasePath(prepareServerRoot(dataDir).dir));
    store.addWorker({
      worker_id: "w-held",
      harness: "codex",
      cwd: repoDir,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
      env: [],
      server_env: { TALKING_STICK_DATA_DIR: dataDir },
      state_dir: path.join(root, "state-held")
    }, "human:op", "2026-12-18T22:11:01.000Z");
    store.recordGeneration({
      worker_id: "w-held",
      generation: 1,
      pid: process.pid,
      process_started_at: startedAt,
      pgid: null,
      session_id: "sess-held",
      state: "idle",
      started_at: "2026-12-18T22:11:01.000Z"
    });
    store.hold("w-held", "bootstrap_failed", "2026-12-18T22:11:14.000Z");
    store.close();

    const capture = async (argv: string[]): Promise<string> => {
      let out = "";
      const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
        out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write);
      try {
        await runCli(argv);
      } finally {
        spy.mockRestore();
      }
      return out;
    };

    const briefJson = JSON.parse(await capture(["room", "brief", repoDir, "--json"]));
    const heldMember = briefJson.members.find((m: { agent_id: string }) => m.agent_id === "codex:heldseat");
    const healthyMember = briefJson.members.find((m: { agent_id: string }) => m.agent_id === "codex:healthy1");
    expect(heldMember).toMatchObject({
      agent_id: "codex:heldseat",
      live: false,
      worker_hold: { worker_id: "w-held", reason: "bootstrap_failed" }
    });
    expect(healthyMember).toMatchObject({
      agent_id: "codex:healthy1",
      live: true
    });
    expect(healthyMember.worker_hold).toBeUndefined();

    const briefText = await capture(["room", "brief", repoDir, "--text"]);
    expect(briefText).toContain("codex:heldseat (held: bootstrap_failed)");
    expect(briefText).toContain("codex:healthy1");
    expect(briefText).not.toContain("codex:healthy1 (held:");
  });
});
