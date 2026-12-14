import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import type { WorkerEvent, WorkerSpec } from "../src/server/adapter.js";
import { AcpRpc } from "../src/server/adapters/acp-rpc.js";
import { AcpWorkerHandle } from "../src/server/adapters/acp-worker.js";
import { AntigravityAdapter } from "../src/server/adapters/antigravity.js";

import { routeHeadlessWorkers, headlessWhoLines } from "../src/cli/chat-server.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { Server } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { readTurnLog, workerTurnLogPath } from "../src/server/turn-log.js";
import { TalkingStickService } from "../src/service.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const posix = test.skipIf(process.platform === "win32");

function fixture(options: { requestTimeoutMs?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-agy-acp-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = path.join(root, "trace.jsonl");
  const spec: WorkerSpec = {
    worker_id: "agy1", harness: "antigravity", cwd: root,
    permissions: { harness: "antigravity", mode: "default" },
    env: [{ name: "HOME", from: "literal", value: root }, { name: "FIXTURE_TRACE", from: "literal", value: trace }]
  };
  const adapter = new AntigravityAdapter({ command: process.execPath,
    argsPrefix: [fileURLToPath(new URL("./fixtures/antigravity-acp.cjs", import.meta.url))],
    startTimeoutMs: 2_000, requestTimeoutMs: options.requestTimeoutMs });
  const events: WorkerEvent[] = [];
  const start = async () => {
    const handle = await adapter.start(spec, 1, () => {});
    cleanup.push(() => handle.stop(100));
    handle.onEvent(event => events.push(event));
    return handle;
  };
  const method = (name: string) => fs.readFileSync(trace, "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).find(entry => entry.method === name);
  return { root, trace, spec, adapter, events, start, method };
}

test("an ACP prompt can finish after a long-running turn", async () => {
  vi.useFakeTimers();
  try {
    const rpc = new AcpRpc();
    const write = vi.fn(async () => {});
    rpc.process = { pid: 123, pgid: 123, processStartedAt: "start", write, alive: () => true, async stop() {} };
    const completed = vi.fn();
    const rejected = vi.fn();
    const result = rpc.request("session/prompt", {}, undefined).then(completed, rejected);
    await vi.advanceTimersByTimeAsync(45 * 60_000);
    expect(completed).not.toHaveBeenCalled();
    expect(rejected).not.toHaveBeenCalled();
    rpc.complete({ id: 1, result: { stopReason: "end_turn" } });
    await result;
    expect(completed).toHaveBeenCalledWith({ stopReason: "end_turn" });

    write.mockImplementationOnce(() => new Promise(() => {}));
    const stalled = rpc.request("session/prompt", {}, undefined).catch(error => error);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(stalled).resolves.toMatchObject({ phase: "uncertain" });
  } finally {
    vi.useRealTimers();
  }
});

posix("runs through native ACP, accepts a prompt and resumes the exact conversation", async () => {
  const f = fixture();
  const handle = await f.start();
  expect(handle.sessionId()).toBe("fixture-conversation");
  expect(await handle.probe()).toBe("alive");
  expect(await handle.submit({ input_id: "a", text: "first", mode: "start_turn" })).toBe("written");
  await expect.poll(() => f.events).toContainEqual({ type: "turn_completed", native_turn_id: "a", outcome: "success" });
  expect(f.method("session/prompt").params.sessionId).toBe("fixture-conversation");
  await handle.stop(100);
  f.spec.resume_session_id = "fixture-conversation";
  expect((await f.start()).sessionId()).toBe("fixture-conversation");
  f.spec.resume_session_id = "unrelated";
  await expect(f.start()).rejects.toThrow(/did not confirm/);
});

posix("cancels the exact active turn and declines an ACP permission request", async () => {
  const f = fixture();
  const handle = await f.start();
  expect(await handle.submit({ input_id: "a", text: "wait", mode: "start_turn" })).toBe("written");
  expect(await handle.submit({ input_id: "extra", text: "invalid", mode: "steer" })).toBe("rejected");
  expect(await handle.interrupt("other")).toBe("not_busy");
  expect(await handle.interrupt("a")).toBe("interrupted");
  await expect.poll(() => f.events).toContainEqual({ type: "turn_completed", native_turn_id: "a", outcome: "interrupted" });

  expect(await handle.submit({ input_id: "b", text: "permission", mode: "start_turn" })).toBe("written");
  await expect.poll(() => f.events).toContainEqual(expect.objectContaining({
    type: "approval_requested", native_request_id: JSON.stringify("perm"), summary: "echo hello"
  }));
  await expect(handle.answerApproval(JSON.stringify("perm"), "allow")).rejects.toThrow(/no matching denial/);
  await handle.answerApproval(JSON.stringify("perm"), "deny");
  await expect.poll(() => f.events).toContainEqual({ type: "turn_completed", native_turn_id: "b", outcome: "success" });
});

posix("refuses an oversized permission request without journalling the raw details", async () => {
  const f = fixture();
  const handle = await f.start();
  expect(await handle.submit({ input_id: "large", text: "oversized permission", mode: "start_turn" })).toBe("written");
  await expect.poll(() => f.events).toContainEqual({ type: "request_refused", method: "session/request_permission" });
  await expect.poll(() => f.events).toContainEqual({ type: "turn_completed", native_turn_id: "large", outcome: "success" });
  expect(f.events.some(event => event.type === "approval_requested")).toBe(false);
});

posix("requires an account login and passes bypass only when chosen", async () => {
  const f = fixture();
  const settings = path.join(f.root, ".gemini", "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, '{ auth: { type: "agent-platform" } }');
  await expect(f.start()).rejects.toMatchObject({ reason: "wrong_auth_mode" });
  expect(fs.existsSync(f.trace)).toBe(false);
  fs.writeFileSync(settings, '{ auth: { type: "oauth-personal" } }');
  f.spec.permissions = { harness: "antigravity", mode: "bypassPermissions" };
  await f.start();
  expect(JSON.parse(fs.readFileSync(f.trace, "utf8").split("\n")[0]).argv)
    .toEqual(["acp", "--stdio", "--dangerously-skip-permissions"]);
});

posix("passes only completed direct read results to the receipt verifier and omits proofs from turn detail", async () => {
  const f = fixture();
  f.spec.state_dir = f.root;
  f.spec.server_env = { TT_SERVER_ENDPOINT: "test", TT_SERVER_TOKEN: "scratch" };
  const handle = await f.start();
  await handle.submit({ input_id: "i-read", text: "read-pending", mode: "start_turn" });
  await expect.poll(() => f.events.some(event => event.type === "turn_completed")).toBe(true);
  const activity = f.events.filter(event => event.type === "activity");
  expect(activity.filter(event => event.read).map(event => event.activity_id)).toEqual(["read"]);
  expect(JSON.stringify(activity.map(event => event.detail))).not.toContain("private-test");
});

posix("selects turn detail without forwarding foreign frames", async () => {
  const f = fixture();
  const handle = await f.start();
  const { events } = f;
  await handle.submit({ input_id: "i-observe", text: "activity", mode: "start_turn" });
  await expect.poll(() => events.some(event => event.type === "turn_completed")).toBe(true);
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

posix("a never-closing ACP tool and old undelivered input notify the keeper once without controlling the worker", async () => {
  const { root, spec, adapter } = fixture();
  let now = Date.parse("2026-12-05T10:00:00Z");
  const clock = () => new Date(now);
  const at = () => clock().toISOString();
  const hostId = "local-fixture";
  const wakes: string[] = [];
  const dataDir = path.join(root, "room-data");
  const room = new TalkingStickService({ dataDir, hostId, now: clock, processLivenessChecker: () => "alive",
    nativeWakeTransport: { deliver: async request => { wakes.push(request.text); return { outcome: "queued" }; } }
  });
  cleanup.push(() => room.close());
  const store = new ServerStore(serverDatabasePath(path.join(root, "server")));
  cleanup.push(() => store.close());
  const server = new Server({ store, adapters: { antigravity: adapter }, now: clock, processLiveness: () => "alive",
    bridge: createRoomBridge(room, { hostId, dataDir }) });
  cleanup.push(() => server.shutdown());
  const { room_id } = room.joinPath({ context_path: root, agent_id: "agy:fixture" });
  room.registerKeeper({ alias: "fixture", agent_id: "claude:keeper", endpoint: {
    transport: "claude_inbox", address: path.join(root, "fixture.sock"), secret: "fixture", host_id: hostId,
    pid: 1000, process_started_at: "fixture-start", harness_session_id: "harness:fixture-keeper"
  } });
  room.setRoomKeeper({ room_id, agent_id: "human:operator", alias: "fixture" });

  const worker_id = spec.worker_id;
  store.addWorker(spec, "human:operator", at());
  server.reconcileStartup();
  await server.tick();
  await expect.poll(() => store.latestGeneration(worker_id)?.state).toBe("idle");
  const live = store.latestGeneration(worker_id)!;
  const { generation } = live;
  room.joinPath({ context_path: root, agent_id: "agy:fixture", room_id, process_metadata: {
    host_id: hostId, session_kind: "harness_cli", harness_name: "antigravity",
    harness_host_id: hostId, harness_session_id: `harness:${live.session_id}`, harness_pid: live.pid,
    harness_process_started_at: live.process_started_at
  } });
  const startedAt = at();
  await server.submit(worker_id, "long-tool", "start_turn", "operator");
  await expect.poll(() => store.latestGeneration(worker_id)?.turn_phase).toBe("tool");
  expect(store.latestGeneration(worker_id)?.tool_started_at).toBe(startedAt);
  expect(store.latestGeneration(worker_id)?.last_model_activity_at).toBe(startedAt);

  const addInput = (id: string) => store.journalInput({
    input_id: id, worker_id, generation, mode: "start_turn", source: "tt_envelope", created_at: at()
  });
  now += 6 * 60_000;
  const oldest = at();
  addInput("waiting-one");
  now += 60_000;
  addInput("waiting-two");
  addInput("uncertain");
  store.updateInput("uncertain", worker_id, generation, "uncertain", at());
  await server.noticeWorkerAttention();
  expect(wakes).toEqual([]);

  const view = () => ({ kind: "ready" as const, daemon: "running" as const, workers: readServerWorkers(store.db, now) });
  const portal = () => buildPortalSnapshot(room, view(), "human:operator", clock());
  now += 24 * 60_000;
  await server.noticeWorkerAttention();
  await server.noticeWorkerAttention();
  expect(wakes).toHaveLength(2);
  expect(wakes[0]).toContain("running a tool for 31m");
  expect(wakes[0]).toContain("fixture-private-title");
  expect(wakes[0]).toContain("tt server restart agy1");
  expect(wakes[0]).not.toContain("do not record raw command");
  expect(wakes[1]).toContain("2 waiting · oldest 25m");
  const [worker] = view().workers;
  expect(worker).toMatchObject({ queued_inputs: 2, oldest_queued_at: oldest, uncertain_inputs: 1,
    long_tool_at: startedAt, overdue_queue_at: oldest });
  expect(portal().needs).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "long_tool", subject_id: worker_id }),
    expect.objectContaining({ kind: "queued_input", subject_id: worker_id, summary: expect.stringContaining("2 waiting · oldest 25m") })
  ]));
  expect(portal().rooms[0].agents[0]).toMatchObject({ id: "agy:fixture", queued: { count: 2, oldest_at: oldest } });
  expect(JSON.stringify(portal())).not.toContain("fixture-private-title");
  const headless = routeHeadlessWorkers(view(), {
    membersForSession: () => [], memberAlive: () => false, roomForPath: room_path => ({ room_path, room_id })
  });
  expect(headlessWhoLines(headless.workers, String, clock())[0]).toContain("tool 31m");
  expect(headlessWhoLines(headless.workers, String, clock())[0]).toContain("2 waiting · oldest 25m");
  expect(JSON.stringify(room.getRecentRoomEvents({ room_id, limit: 50 }))).not.toContain("fixture-private-title");
  expect(store.latestGeneration(worker_id)?.ended_at).toBeNull();
  expect(store.worker(worker_id)).toMatchObject({ desired: "running", restart_next: 0, hold_reason: null });

  store.updateInput("waiting-one", worker_id, generation, "accepted", at());
  expect(view().workers[0]).toMatchObject({ queued_inputs: 1, oldest_queued_at: new Date(Date.parse(oldest) + 60_000).toISOString() });
  await server.noticeWorkerAttention();
  expect(wakes).toHaveLength(2);
  store.updateInput("waiting-two", worker_id, generation, "written", at());
  expect(view().workers[0]).toMatchObject({ queued_inputs: 0, oldest_queued_at: null, uncertain_inputs: 1 });
  expect(portal().needs.some(need => need.kind === "queued_input")).toBe(false);
});

posix("reports unconfirmed when ACP session/cancel does not settle session/prompt in time", async () => {
  const f = fixture({ requestTimeoutMs: 120 });
  f.spec.env.push({ name: "FAKE_AGY_IGNORE_CANCEL", from: "literal", value: "1" });
  const handle = await f.start();
  expect(await handle.submit({ input_id: "hung", text: "wait", mode: "start_turn" })).toBe("written");
  expect(await handle.interrupt("hung")).toBe("unconfirmed");
  expect(f.events.some(event => event.type === "turn_completed")).toBe(false);
});

posix("advances last_model_activity_at on pre-turn ACP updates, tool output, and unknown notifications without forging turn start", async () => {
  const { root, spec, adapter } = fixture();
  let now = Date.parse("2026-12-05T10:00:00Z");
  const clock = () => new Date(now);
  const at = () => clock().toISOString();
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const store = new ServerStore(serverDatabasePath(path.join(root, "server")));
  cleanup.push(() => store.close());
  const server = new Server({ store, adapters: { antigravity: adapter }, stateDir, now: clock, processLiveness: () => "alive" });
  cleanup.push(() => server.shutdown());

  store.addWorker(spec, "human:operator", at());
  server.reconcileStartup();
  await server.tick();
  await expect.poll(() => store.latestGeneration(spec.worker_id)?.state).toBe("idle");
  const handle = server.handle(spec.worker_id) as AcpWorkerHandle;
  const sessionId = handle.sessionId()!;
  const send = (body: Record<string, unknown>) => handle.receive(JSON.stringify({ jsonrpc: "2.0", ...body }));
  const turn = () => readServerWorkers(store.db, now)[0].generation?.turn;

  const t0 = at();
  const submitted = await server.submit(spec.worker_id, "wait-silent", "start_turn", "operator");
  expect(submitted.outcome).toBe("written");
  expect(turn()).toEqual({ phase: "model", started_at: t0, last_event_at: t0 });
  expect(store.db.prepare("SELECT state FROM inputs WHERE input_id = ?").get(submitted.input_id)).toEqual({ state: "written" });

  // Pre-content ACP metadata and extension notifications advance last_model_activity_at
  // without marking the input accepted or polluting the private turn log.
  now += 15_000;
  const t1 = at();
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", tokens: 120 } } });
  expect(turn()).toEqual({ phase: "model", started_at: t0, last_event_at: t1 });
  expect(store.latestGeneration(spec.worker_id)?.last_model_activity_at).toBe(t1);
  expect(store.db.prepare("SELECT state FROM inputs WHERE input_id = ?").get(submitted.input_id)).toEqual({ state: "written" });

  now += 5_000;
  const t1b = at();
  send({ method: "session/status", params: { sessionId, status: "thinking" } });
  expect(turn()).toEqual({ phase: "model", started_at: t0, last_event_at: t1b });
  expect(readTurnLog(workerTurnLogPath(stateDir, spec.worker_id))?.events.map(event => event.kind)).toEqual(["turn_started"]);

  // Foreign session notifications and foreign-session server requests never advance this worker's activity clock.
  now += 10_000;
  send({ method: "session/update", params: { sessionId: "foreign-session", update: { sessionUpdate: "usage_update" } } });
  send({ method: "session/status", params: { sessionId: "foreign-session", status: "thinking" } });
  send({ id: 88, method: "fs/readTextFile", params: { sessionId: "foreign-session", path: "secret" } });
  expect(turn()?.last_event_at).toBe(t1b);

  // Same-session refused requests during the active turn do refresh activity time without forging turn start.
  now += 2_000;
  const t1c = at();
  send({ id: 89, method: "fs/readTextFile", params: { sessionId, path: "secret" } });
  expect(turn()?.last_event_at).toBe(t1c);
  expect(store.db.prepare("SELECT state FROM inputs WHERE input_id = ?").get(submitted.input_id)).toEqual({ state: "written" });

  // Starting a tool marks the turn accepted and anchors tool_started_at.
  now += 5_000;
  const t2 = at();
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call",
    toolCallId: "cmd-1", title: "npm run typecheck", status: "in_progress" } } });
  expect(store.db.prepare("SELECT state FROM inputs WHERE input_id = ?").get(submitted.input_id)).toEqual({ state: "accepted" });
  expect(turn()).toEqual({ phase: "tool", started_at: t0, last_event_at: t2, tool_started_at: t2 });

  // Streaming tool output and unshaped updates advance last_event_at while keeping tool_started_at anchored.
  now += 60_000;
  const t3 = at();
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update",
    toolCallId: "cmd-1", status: "in_progress", content: ["checking..."] } } });
  expect(turn()).toEqual({ phase: "tool", started_at: t0, last_event_at: t3, tool_started_at: t2 });

  now += 30_000;
  const t4 = at();
  send({ method: "session/update", params: { sessionId, update: { custom: true } } });
  expect(turn()).toEqual({ phase: "tool", started_at: t0, last_event_at: t4, tool_started_at: t2 });

  now += 5_000;
  const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: readServerWorkers(store.db, now) }, {
    membersForSession: () => [], memberAlive: () => false, roomForPath: room_path => ({ room_path, room_id: null })
  });
  expect(headlessWhoLines(view.workers, String, clock())[0]).toContain("tool 1m · turn 2m · last event 5s ago");

  const t5 = at();
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update",
    toolCallId: "cmd-1", status: "completed", rawOutput: "ok" } } });
  expect(turn()).toEqual({ phase: "model", started_at: t0, last_event_at: t5 });
  expect(await handle.interrupt(submitted.input_id)).toBe("interrupted");
});
