import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import type { WorkerEvent, WorkerHandle, WorkerSpec } from "../src/server/adapter.js";
import { builtinAdapters } from "../src/server/adapters/index.js";
import { GrokAdapter, resolveGrokExecutable, type GrokAdapterOptions } from "../src/server/adapters/grok.js";
import { createSystemProcessInspector } from "../src/process-utils.js";
import { Server } from "../src/server/daemon.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("Protocol fixture did not settle.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fixture(mode = "", options: GrokAdapterOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-adapter-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = path.join(root, "trace.jsonl");
  const dataDir = path.join(root, "data");
  const spec: WorkerSpec = { worker_id: "w1", harness: "grok", cwd: root, permissions: { harness: "grok" },
    env: [{ name: "FIXTURE_MODE", from: "literal", value: mode }, { name: "FIXTURE_TRACE", from: "literal", value: trace }],
    server_env: { TALKING_STICK_DATA_DIR: dataDir }, state_dir: path.join(dataDir, "..", "state") };
  const adapter = new GrokAdapter({ command: process.execPath,
    argsPrefix: [fileURLToPath(new URL("./fixtures/grok-stdio.cjs", import.meta.url))], startTimeoutMs: 500,
    // Never the real ~/.grok in a test.
    home: path.join(root, "user-grok-default"), ...options });
  const events: WorkerEvent[] = [];
  const spawned: number[] = [];
  const start = async (signal?: AbortSignal): Promise<WorkerHandle> => {
    const handle = await adapter.start(spec, 1, (child) => { spawned.push(child.pid); }, signal);
    cleanup.push(() => handle.stop(100));
    handle.onEvent((event) => events.push(event));
    return handle;
  };
  const lines = () => fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>) : [];
  return { root, dataDir, trace, spec, adapter, events, spawned, start, lines };
}

describe("Grok capabilities", () => {
  test("advertises only the proven capabilities, and the built-in registry includes the adapter", () => {
    const adapter = new GrokAdapter();
    const supported = process.platform !== "win32";
    expect(adapter.capabilities()).toEqual({
      prompt: supported,
      steer: false,
      resume: supported,
      interrupt: supported,
      approvals: false,
      ...(supported ? { model_switch: "next_turn" } : {})
    });
    expect(builtinAdapters().grok?.capabilities()).toEqual(adapter.capabilities());
    expect(builtinAdapters().grok?.harness).toBe("grok");
  });

  test("an executable is resolved to an absolute real path", () => {
    expect(() => resolveGrokExecutable({ GROK_EXECUTABLE: "grok" })).toThrow("absolute");
    expect(resolveGrokExecutable({ GROK_EXECUTABLE: process.execPath })).toBe(fs.realpathSync(process.execPath));
    expect(() => resolveGrokExecutable({ PATH: "" })).toThrow("GROK_EXECUTABLE");
  });
});

describe("starting a Grok worker", () => {
  test("runs agent --no-leader stdio in the user's own GROK_HOME, creating and copying nothing", async () => {
    process.env.TT_ROOM = "/somewhere/else";
    process.env.GROK_AGENT = "1";
    process.env.GROK_SESSION_ID = "live-session";
    process.env.TT_SERVER_TOKEN = "should-not-leak";
    cleanup.push(() => {
      delete process.env.TT_ROOM;
      delete process.env.GROK_AGENT;
      delete process.env.GROK_SESSION_ID;
      delete process.env.TT_SERVER_TOKEN;
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-user-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const userHome = path.join(root, "user-grok");
    fs.mkdirSync(userHome, { mode: 0o700 });
    fs.writeFileSync(path.join(userHome, "config.toml"), 'permission_mode = "default"\n');
    fs.writeFileSync(path.join(userHome, "auth.json"), '{"secret":true}\n', { mode: 0o600 });
    const f = fixture("", { home: userHome });
    f.spec.model = "grok-4";
    f.spec.env.push(
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify([{ modelId: "grok-4", name: "Grok 4" }]) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "grok-4" }
    );
    const handle = await f.start();
    const startup = f.lines()[0];
    expect(startup.argv).toEqual(["agent", "--no-leader", "stdio"]);
    expect(startup.argv.join(" ")).not.toMatch(/always-approve|plugin-dir|--debug/);
    expect(startup.env).toMatchObject({
      TT_ROOM: null, GROK_AGENT: null, GROK_SESSION_ID: null,
      TT_SERVER_ENDPOINT: null, TT_SERVER_TOKEN: null,
      TALKING_STICK_DATA_DIR: f.dataDir, GROK_HOME: userHome,
    });
    expect(startup.homeFiles.sort()).toEqual(["auth.json", "config.toml"]);
    expect(fs.readFileSync(path.join(userHome, "auth.json"), "utf8")).toBe('{"secret":true}\n');
    expect(fs.existsSync(path.join(f.spec.state_dir!, "workers", "w1", "grok"))).toBe(false);
    expect(fs.existsSync(path.join(f.spec.state_dir!, "workers", "w1", "process-1.json"))).toBe(false);
    expect(fs.existsSync(path.join(f.dataDir, "server"))).toBe(false);
    expect(handle.sessionId()).toBe("grok-session-1");
    expect(f.events).toContainEqual({ type: "session", session_id: "grok-session-1" });
    expect(f.events.some((event) => event.type === "turn_started" || event.type === "turn_completed")).toBe(false);
    const initialize = f.lines().find((line) => line.method === "initialize");
    expect(initialize?.params).toEqual({ protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "talking_stick_server", version: "0" } });
    const created = f.lines().find((line) => line.method === "session/new");
    expect(created?.params).toEqual({ cwd: f.spec.cwd, mcpServers: [] });
    expect(f.lines().some((line) => line.method === "session/prompt" || line.method === "session/resume" || line.method === "session/load")).toBe(false);
  });

  test("passes native auto-approval when the worker specifies bypass", async () => {
    const f = fixture();
    f.spec.permissions = { harness: "grok", mode: "bypassPermissions" };
    await f.start();
    expect(f.lines()[0].argv).toEqual(["agent", "--no-leader", "--always-approve", "stdio"]);
  });

  test("a spec's GROK_HOME wins over the user's default", async () => {
    const f = fixture("", { home: "/nonexistent/default-grok" });
    const named = path.join(f.root, "named-grok");
    f.spec.env.push({ name: "GROK_HOME", from: "literal", value: named });
    await f.start();
    expect(f.lines()[0].env.GROK_HOME).toBe(named);
    expect(fs.existsSync(named)).toBe(false);
  });

  test.each(["XAI_API_KEY", "GROK_API_KEY"])("a %s reference is refused before spawn: workers run on the subscription login", async (name) => {
    const f = fixture();
    f.spec.env.push({ name, from: "inherit" });
    await expect(f.start()).rejects.toThrow(`${name} would run the worker on an API key`);
    expect(f.spawned).toEqual([]);
    expect(fs.existsSync(f.trace)).toBe(false);
  });

  test("the wrong permissions are rejected before spawn", async () => {
    const wrong = fixture();
    wrong.spec.permissions = { harness: "claude", mode: "default" };
    await expect(wrong.start()).rejects.toThrow(/permissions/);
    expect(wrong.spawned).toEqual([]);
  });

  test("an identity marker in the spec is rejected before spawn", async () => {
    const f = fixture();
    f.spec.env.push({ name: "GROK_AGENT", from: "literal", value: "1" });
    await expect(f.start()).rejects.toThrow(/identity marker/);
    expect(f.spawned).toEqual([]);
  });

  test.each(["auth", "no-session", "malformed"] as const)("a %s handshake stops the child", async (mode) => {
    const f = fixture(mode);
    await expect(f.start()).rejects.toThrow();
    expect(f.spawned).toHaveLength(1);
    expect(createSystemProcessInspector().inspect(f.spawned[0])).toBeNull();
  });

  test("abort stops a child waiting in handshake", async () => {
    const f = fixture("hang-init");
    const abort = new AbortController();
    const pending = f.start(abort.signal);
    await until(() => f.spawned.length === 1);
    abort.abort();
    await expect(pending).rejects.toThrow();
    expect(createSystemProcessInspector().inspect(f.spawned[0])).toBeNull();
  });
});

describe("a running Grok worker", () => {
  test("prompts, lists sessions, and cancels the active turn", async () => {
    const f = fixture();
    const handle = await f.start();
    expect(await handle.probe()).toBe("alive");
    expect(f.lines().some((line) => line.method === "session/list")).toBe(true);
    expect(await handle.submit({ input_id: "i1", text: "hello", mode: "start_turn" })).toBe("written");
    await until(() => f.events.some(event => event.type === "turn_completed"));
    expect(f.events).toContainEqual({ type: "turn_completed", native_turn_id: "i1", outcome: "success" });
    expect(await handle.submit({ input_id: "i2", text: "steer", mode: "steer" })).toBe("rejected");
    expect(await handle.submit({ input_id: "i3", text: "wait", mode: "start_turn" })).toBe("written");
    expect(await handle.interrupt("other")).toBe("not_busy");
    expect(await handle.interrupt("i3")).toBe("interrupted");
    await until(() => f.events.some(event => event.type === "turn_completed" && event.native_turn_id === "i3"));
    expect(f.events).toContainEqual({ type: "turn_completed", native_turn_id: "i3", outcome: "interrupted" });
    await expect(handle.answerApproval("req-1", "allow")).rejects.toThrow(/no matching denial/);
  });

  test("a Grok permission request is cancelled immediately and emits approval_refused without offering answerApproval", async () => {
    const f = fixture("permission");
    const handle = await f.start();
    expect(await handle.submit({ input_id: "i1", text: "permission", mode: "start_turn" })).toBe("written");
    await until(() => f.events.some(event => event.type === "turn_completed"));
    const refused = f.events.find(event => event.type === "approval_refused");
    expect(refused).toMatchObject({
      type: "approval_refused",
      native_request_id: "901",
      tool: "Grok tool",
      summary: "Run rm -rf build"
    });
    expect(refused && "detail" in refused ? refused.detail : "").toContain("Run rm -rf build");
    expect(f.events.some(event => event.type === "approval_requested")).toBe(false);
    await until(() => f.lines().some(line => line.id === 901));
    expect(f.lines().find(line => line.id === 901)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    await expect(handle.answerApproval("901", "deny")).rejects.toThrow(/no matching denial/);
  });

  test("an oversized Grok permission request still emits request_refused without storing raw detail", async () => {
    const f = fixture("oversized-permission");
    const handle = await f.start();
    expect(await handle.submit({ input_id: "i1", text: "permission", mode: "start_turn" })).toBe("written");
    await until(() => f.events.some(event => event.type === "turn_completed"));
    expect(f.events).toContainEqual({ type: "request_refused", method: "session/request_permission" });
    expect(f.events.some(event => event.type === "approval_refused")).toBe(false);
    expect(f.events.some(event => event.type === "approval_requested")).toBe(false);
    await until(() => f.lines().some(line => line.id === 901));
    expect(f.lines().find(line => line.id === 901)?.result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  test("the server records a refused Grok permission request as a denied approval and counts it in status", async () => {
    const f = fixture("permission");
    const store = new ServerStore(serverDatabasePath(f.dataDir));
    cleanup.push(() => store.close());
    const { server_env: _ignored, ...stored } = f.spec;
    store.addWorker(stored, "human:test", "2026-11-28T00:00:00.000Z");
    const server = new Server({
      store,
      adapters: { grok: f.adapter },
      dataDir: f.dataDir,
      processLiveness: () => "alive"
    });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    await server.tick();
    await server.submit("w1", "permission", "start_turn", "test");
    await until(() => store.recentApprovals().length === 1);

    expect(store.pendingApprovals()).toEqual([]);
    const [approval] = store.recentApprovals();
    expect(approval).toMatchObject({
      worker_id: "w1",
      generation: 1,
      native_request_id: "901",
      tool: "Grok tool",
      summary: "Run rm -rf build",
      status: "denied",
      decided_by: "server",
      answer_status: "delivered"
    });
    expect(approval.detail).toContain("Run rm -rf build");
    expect(approval.detail_sha256).toMatch(/^[0-9a-f]{64}$/);

    const [workerStatus] = readServerWorkers(store.db);
    expect(workerStatus.denied_requests).toBe(1);
    expect(store.auditRows("w1").some((row) => row.action === "approval_denied")).toBe(true);
    expect(store.auditRows("w1").some((row) => row.action === "native_request_refused")).toBe(false);
    await until(() => f.lines().some((line) => line.id === 901));
    expect(f.lines().find((line) => line.id === 901)?.result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  test("a failing cancelPermission write enters protocol_error and never records a delivered refusal", async () => {
    const f = fixture("permission");
    const store = new ServerStore(serverDatabasePath(f.dataDir));
    cleanup.push(() => store.close());
    const { server_env: _ignored, ...stored } = f.spec;
    store.addWorker(stored, "human:test", "2026-11-28T00:00:00.000Z");

    let activeHandle: WorkerHandle | undefined;
    const failingAdapter = {
      harness: "grok" as const,
      capabilities: () => f.adapter.capabilities(),
      start: async (
        spec: WorkerSpec,
        generation: number,
        onSpawn: (child: { pid: number; processStartedAt: string; pgid: number }) => void,
        signal?: AbortSignal
      ) => {
        const handle = await f.adapter.start(spec, generation, onSpawn, signal);
        activeHandle = handle;
        const internal = handle as unknown as {
          child: { write: (line: string) => Promise<void> };
        };
        const realWrite = internal.child.write.bind(internal.child);
        internal.child.write = async (line: string) => {
          if (line.includes('"cancelled"')) throw new Error("EPIPE: cancel write failed");
          return realWrite(line);
        };
        return handle;
      }
    };

    const server = new Server({
      store,
      adapters: { grok: failingAdapter },
      dataDir: f.dataDir,
      processLiveness: () => "alive"
    });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    await server.tick();
    expect(activeHandle).toBeDefined();
    await server.submit("w1", "permission", "start_turn", "test");
    await until(() => store.worker("w1")?.hold_reason === "protocol_error");

    expect(store.recentApprovals()).toEqual([]);
    expect(store.auditRows("w1").some((row) => row.action === "approval_denied")).toBe(false);
  });

  test("a server request is refused without waiting for input", async () => {
    const f = fixture("server-request");
    const handle = await f.start();
    await until(() => f.events.some((event) => event.type === "request_refused"));
    expect(f.events).toContainEqual({ type: "request_refused", method: "fs/readTextFile" });
    await until(() => f.lines().some((line) => line.error?.code === -32601));
    expect(f.lines().find((line) => line.error)?.id).toBe(900);
    expect(f.events.some((event) => event.type === "state")).toBe(false);
    expect(createSystemProcessInspector().inspect(handle.pid)).not.toBeNull();
  });

  test("a malformed line after start is a protocol error and stops the child", async () => {
    const f = fixture();
    const handle = await f.start();
    (handle as unknown as { receive(line: string): void }).receive("not-json");
    expect(f.events).toContainEqual({ type: "protocol_error" });
    await until(() => createSystemProcessInspector().inspect(handle.pid) == null);
  });
});

describe("server restarts", () => {
  test("a resume rejected by Grok is held without opening a new conversation", async () => {
    const f = fixture();
    const store = new ServerStore(serverDatabasePath(f.dataDir));
    cleanup.push(() => store.close());
    const { server_env: _ignored, ...stored } = f.spec;
    store.addWorker({ ...stored, resume_session_id: "already-open" }, "human:test", "t");
    const server = new Server({ store, adapters: { grok: f.adapter }, dataDir: f.dataDir, processLiveness: () => "gone" });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    await server.tick();
    expect(store.worker("w1")?.hold_reason).toBe("resume_failed");
    expect(f.lines().some(line => line.method === "session/resume")).toBe(true);
    expect(f.lines().some(line => line.method === "session/new")).toBe(false);
  });

  test("a later tick resumes the exact recorded Grok conversation", async () => {
    const f = fixture();
    const store = new ServerStore(serverDatabasePath(f.dataDir));
    cleanup.push(() => store.close());
    const { server_env: _ignored, ...stored } = f.spec;
    store.addWorker(stored, "human:test", "t");
    let now = Date.parse("2026-10-26T00:00:00.000Z");
    const server = new Server({ store, adapters: { grok: f.adapter }, dataDir: f.dataDir,
      processLiveness: () => "gone", now: () => new Date(now) });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    await server.tick();
    const generation = store.latestGeneration("w1");
    expect(generation?.session_id).toBe("grok-session-1");
    expect(generation?.delivery_token_hash).toBeNull();
    expect(server.acceptIntake({ type: "deliver", worker_id: "w1", generation: 1, token: "not-issued",
      batch_token: "b1", text: "hello" })).toEqual({ outcome: "failed", error: "bad_token" });
    expect(f.lines().some((line) => line.method === "session/prompt")).toBe(false);
    const handle = server.handle("w1");
    expect(handle).toBeTruthy();
    await handle!.stop(100);
    await until(() => store.latestGeneration("w1")?.state === "dead");
    const next = store.worker("w1")?.next_start_at;
    expect(next).toBeTruthy();
    now = Date.parse(next!) + 1;
    await server.tick();
    expect(store.worker("w1")?.hold_reason).toBeNull();
    expect(store.latestGeneration("w1")?.session_id).toBe("grok-session-1");
    expect(f.lines().filter((line) => Array.isArray(line.argv))).toHaveLength(2);
    expect(f.lines().find((line) => line.method === "session/resume")?.params?.sessionId).toBe("grok-session-1");
    expect(f.lines().some((line) => line.method === "session/prompt")).toBe(false);
  });

  test("an explicit fresh restart starts a new conversation", async () => {
    const f = fixture();
    const store = new ServerStore(serverDatabasePath(f.dataDir));
    cleanup.push(() => store.close());
    const { server_env: _ignored, ...stored } = f.spec;
    store.addWorker(stored, "human:test", "t");
    let now = Date.parse("2026-10-26T00:00:00.000Z");
    const server = new Server({ store, adapters: { grok: f.adapter }, dataDir: f.dataDir,
      processLiveness: () => "gone", now: () => new Date(now) });
    cleanup.push(() => server.shutdown());
    server.reconcileStartup();
    await server.tick();
    await server.handle("w1")!.stop(100);
    await until(() => Boolean(store.worker("w1")?.next_start_at));
    now = Date.parse(store.worker("w1")!.next_start_at!) + 1;
    store.requestRestart("w1", true, "human:test", "t2");
    await server.tick();
    expect(store.worker("w1")?.hold_reason).toBeNull();
    expect(store.latestGeneration("w1")?.session_id).toBe("grok-session-1");
    expect(f.lines().filter((line) => Array.isArray(line.argv))).toHaveLength(2);
    expect(f.lines().filter((line) => line.method === "session/new")).toHaveLength(2);
    expect(f.lines().some((line) => line.method === "session/resume" || line.method === "session/prompt")).toBe(false);
  });
});

test.each(["missing-session", "wrong-session"])("review: a live Grok process does not prove its recorded session is alive (%s)", async mode => {
  const f = fixture(mode); const handle = await f.start();
  expect(createSystemProcessInspector().inspect(handle.pid)).not.toBeNull();
  expect(await handle.probe()).toBe("unknown");
});

test("selects turn detail without forwarding foreign frames", async () => {
  const f = fixture();
  const handle = await f.start();
  const { events } = f;
  await handle.submit({ input_id: "i-observe", text: "activity", mode: "start_turn" });
  await until(() => events.some(event => event.type === "turn_completed"));
  const activity = events.filter(event => event.type === "activity");
  expect(activity.map(event => [event.kind, event.native_turn_id, event.activity_id])).toEqual([
    ["text", "i-observe", undefined],
    ["tool_started", "i-observe", "tool-1"],
    ["tool_output", "i-observe", "tool-1"],
    ["tool_ended", "i-observe", "tool-1"]
  ]);
  expect(JSON.stringify(activity)).toContain("private-");
  expect(JSON.stringify(activity)).not.toContain("private-foreign");
  expect(activity.every(event => Object.keys(event).every(key =>
    ["type", "kind", "native_turn_id", "activity_id", "detail"].includes(key)))).toBe(true);
});

test("reports unconfirmed when Grok ACP session/cancel does not settle session/prompt in time", async () => {
  const f = fixture("ignore-cancel", { requestTimeoutMs: 120 });
  const handle = await f.start();
  expect(await handle.submit({ input_id: "hung", text: "wait", mode: "start_turn" })).toBe("written");
  expect(await handle.interrupt("hung")).toBe("unconfirmed");
  expect(f.events.some(event => event.type === "turn_completed")).toBe(false);
});
