import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { PortalActions } from "../src/portal/actions.js";
import { CodexAdapter } from "../src/server/adapters/codex.js";
import { ClaudeAdapter } from "../src/server/adapters/claude.js";
import { OpencodeAdapter } from "../src/server/adapters/opencode.js";
import type { WorkerEvent, WorkerSpec } from "../src/server/adapter.js";
import { acquireOwnerLock, SERVER_CONTROL_CAPABILITIES, Server } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths, systemProcessLiveness } from "../src/server/run.js";
import { readServerSnapshot, readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore } from "../src/server/state.js";
import { buildWorkerModelSnapshot, requestWorkerModelChange } from "../src/server/worker-model.js";
import { formatWorkerModelChangeResult } from "../src/cli/server-commands.js";
import { TalkingStickService } from "../src/service.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";

const FIXTURE = path.resolve("tests/fixtures/codex-app-server.cjs");
const CLAUDE_FIXTURE = path.resolve("tests/fixtures/claude-stream.cjs");
const OPENCODE_FIXTURE = path.resolve("tests/fixtures/fake-opencode-serve.mjs");
const OPENCODE_MODELS = [
  { providerID: "anthropic", id: "claude-sonnet", package: "@opencode/ai/providers/anthropic", settings: { baseURL: "https://api.anthropic.com/v1" } },
  { providerID: "anthropic", id: "claude-haiku", package: "@opencode/ai/providers/anthropic", settings: { baseURL: "https://api.anthropic.com/v1" } },
  { providerID: "openai", id: "gpt-6.3-astra", package: "@opencode/ai/providers/openai/responses", settings: { baseURL: "https://api.openai.com/v1" } }
];
const CLAUDE_MODELS = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Use the default model" },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "Opus 5.5" },
  { value: "claude-fable-5-2[1m]", resolvedModel: "claude-fable-5-2", displayName: "Fable", description: "Fable 5.2" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "Sonnet 5.5" },
  { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "Haiku 5.5" }
];
const OPERATOR = "human:operator";
const HOST = "fixture-host";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-worker-model-")));
  const dataDir = path.join(root, "data");
  const serverDir = path.join(root, "server");
  const homeDir = path.join(root, "home");
  const roomDir = path.join(root, "alpha");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(roomDir, { recursive: true });
  fs.writeFileSync(path.join(roomDir, "package.json"), "{}");
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", serverDir);
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  vi.stubEnv("CODEX_HOME", "");
  vi.stubEnv("GROK_HOME", "");
  const serverRoot = prepareServerRoot(dataDir);
  const paths = serverPaths(serverRoot.dir);
  const store = new ServerStore(paths.database);
  cleanups.push(() => store.close());
  return { root, dataDir, serverDir, homeDir, roomDir, serverRoot, paths, store };
}

function codexSpec(workerId: string, cwd: string, extra: Partial<WorkerSpec> = {}): WorkerSpec {
  return {
    worker_id: workerId,
    harness: "codex",
    cwd,
    permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
    env: [],
    ...extra
  };
}

const SAMPLE_MODELS = [
  { id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true, hidden: false },
  { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: false, hidden: false },
  { id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6-Luna", isDefault: false, hidden: false }
];

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition.");
}

test("Codex adapter proves Thread vs Last turn separately, defers turn-fenced reroutes, rejects late prior-turn reroutes, and clears stale last-turn on unobserved success", async () => {
  const { roomDir, serverRoot } = makeRoot();
  const trace = path.join(roomDir, "trace.jsonl");
  const adapter = new CodexAdapter({ command: process.execPath, argsPrefix: [FIXTURE], startTimeoutMs: 5_000, requestTimeoutMs: 5_000 });
  expect(adapter.capabilities().model_switch).toBe("next_turn");
  const events: WorkerEvent[] = [];
  const handle = await adapter.start(
    codexSpec("w-codex", roomDir, {
      state_dir: serverRoot.dir,
      env: [
        { name: "FIXTURE_TRACE", from: "literal", value: trace },
        { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(SAMPLE_MODELS) },
        { name: "FIXTURE_CONFIG_MODEL", from: "literal", value: "gpt-6.3-astra" },
        { name: "FIXTURE_REROUTE_TO", from: "literal", value: "gpt-6-luna" }
      ]
    }),
    1,
    () => {}
  );
  cleanups.push(() => handle.stop(200));
  handle.onEvent(event => events.push(event));

  // Initial thread/start reports observed thread model and never infers last_turn before a turn executes.
  await waitFor(() => events.some(e => e.type === "model" && e.catalog && e.catalog.models.length === 3));
  const initialModelEvent = events.find(e => e.type === "model" && e.thread_model);
  expect(initialModelEvent).toMatchObject({ type: "model", thread_model: "gpt-6.3-astra", thread_model_source: "observed" });
  expect(events.some(e => e.type === "model" && e.last_turn_model)).toBe(false);

  const catalogEvent = events.find(e => e.type === "model" && e.catalog)!;
  expect(catalogEvent.type === "model" && catalogEvent.catalog?.default_model).toBe("gpt-6.3-astra");
  expect(catalogEvent.type === "model" && catalogEvent.catalog?.models.map(m => m.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"]);

  // 1. Real Codex next-turn override: thread/settings/updated proves Thread ONLY, never Last turn.
  handle.setNextTurnModel?.("gpt-6.2-sol");
  expect(await handle.submit({ input_id: "in-1", text: "fast", mode: "start_turn" })).toBe("accepted");
  await waitFor(() => events.some(e => e.type === "turn_completed" && e.native_turn_id === "turn-1"));
  expect(events.some(e => e.type === "model" && e.thread_model === "gpt-6.2-sol" && e.thread_model_source === "observed")).toBe(true);
  // A successful turn without correlated per-turn model evidence must NOT publish last_turn_model = "gpt-6.2-sol".
  expect(events.some(e => e.type === "model" && e.last_turn_model === "gpt-6.2-sol")).toBe(false);
  expect(events.some(e => e.type === "model" && e.last_turn_model === null && e.last_turn_model_source === null)).toBe(true);

  // 2. Explicit turn-correlated model evidence on turn/completed publishes observed last_turn_model.
  expect(await handle.submit({ input_id: "in-2", text: "explicit-turn-model", mode: "start_turn" })).toBe("accepted");
  await waitFor(() => events.some(e => e.type === "turn_completed" && e.native_turn_id === "turn-2"));
  expect(events.some(e => e.type === "model" && e.last_turn_model === "gpt-6.2-sol" && e.last_turn_model_source === "observed")).toBe(true);

  // 3. Reroute is fenced by active turnId and deferred until matching turn/completed (never published mid-turn).
  const beforeReroute = events.length;
  expect(await handle.submit({ input_id: "in-3", text: "reroute-slow", mode: "start_turn" })).toBe("accepted");
  await waitFor(() => events.slice(beforeReroute).some(e => e.type === "turn_started" && e.native_turn_id === "turn-3"));
  // Still mid-turn before 60ms completion: reroute must not be published early.
  expect(events.slice(beforeReroute).some(e => e.type === "model" && e.last_turn_model === "gpt-6-luna")).toBe(false);
  await waitFor(() => events.slice(beforeReroute).some(e => e.type === "turn_completed" && e.native_turn_id === "turn-3"));
  const rerouteEvents = events.slice(beforeReroute);
  const rerouteIdx = rerouteEvents.findIndex(e => e.type === "model" && e.last_turn_model === "gpt-6-luna" && e.last_turn_model_source === "rerouted");
  const completeIdx = rerouteEvents.findIndex(e => e.type === "turn_completed" && e.native_turn_id === "turn-3");
  expect(rerouteIdx).toBeGreaterThanOrEqual(0);
  expect(completeIdx).toBeGreaterThan(rerouteIdx);

  // 4. Delayed reroute referencing prior turn-3 during turn-4 is ignored, AND unobserved success on turn-4 clears stale last_turn_model.
  const beforeLate = events.length;
  expect(await handle.submit({ input_id: "in-4", text: "late-reroute", mode: "start_turn" })).toBe("accepted");
  await waitFor(() => events.slice(beforeLate).some(e => e.type === "turn_completed" && e.native_turn_id === "turn-4"));
  const lateEvents = events.slice(beforeLate);
  expect(lateEvents.some(e => e.type === "model" && e.last_turn_model === "gpt-6-luna")).toBe(false);
  expect(lateEvents.some(e => e.type === "model" && e.last_turn_model === null && e.last_turn_model_source === null)).toBe(true);
});

test("ServerDaemon applies next-turn switch, cancel/revert, same-session restart with proved reset default, and honest failure without auto-escalation", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  store.addWorker(codexSpec("w-codex", roomDir, {
    env: [
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(SAMPLE_MODELS) },
      { name: "FIXTURE_CONFIG_MODEL", from: "literal", value: "gpt-6.3-astra" }
    ]
  }), OPERATOR, at);

  const codexAdapter = new CodexAdapter({ command: process.execPath, argsPrefix: [FIXTURE], startTimeoutMs: 5_000, requestTimeoutMs: 5_000 });
  const daemon = new Server({
    store,
    adapters: { codex: codexAdapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());

  daemon.reconcileStartup();
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const worker = readServerWorkers(store.db).find(w => w.worker_id === "w-codex");
    return Boolean(worker?.model?.thread === "gpt-6.3-astra" && worker.model.choices.length === 3);
  });

  // 1. Before any turn runs, Thread is observed and Last turn is null.
  let snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.thread).toBe("gpt-6.3-astra");
  expect(snap.model.thread_source).toBe("observed");
  expect(snap.model.last_turn).toBeNull();
  expect(snap.model.default_model).toBe("gpt-6.3-astra");
  expect(snap.model.supported).toBe(true);

  // 2. Queue next-turn switch to gpt-6.2-sol, then cancel cleanly (reverts spec.model).
  const queued = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn",
    fence: snap.model.fence!, request_id: "req-1", actor: OPERATOR, at
  });
  expect(queued.change?.status).toBe("queued");
  expect(queued.configured_model).toBe("gpt-6.2-sol");

  const cancelled = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: null, mode: "cancel_queued",
    fence: queued.fence, request_id: "req-2", actor: OPERATOR, at
  });
  expect(cancelled.change).toBeNull();
  expect(cancelled.configured_model).toBeNull();

  // 3. Same-session restart to gpt-6.2-sol preserves session_id and settles applying -> applied.
  const originalSession = snap.generation?.session_id;
  const restartRes = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "restart_same_session",
    fence: cancelled.fence, request_id: "req-3", actor: OPERATOR, at
  });
  expect(restartRes.change?.status).toBe("applying");
  expect(restartRes.restart_pending).toBe(true);

  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.generation === 2 && w.model?.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.generation?.session_id).toBe(originalSession);
  expect(snap.model.thread).toBe("gpt-6.2-sol");
  expect(snap.model.change?.status).toBe("applied");

  // 4. Reset to default via same-session restart sends proved default_model (gpt-6.3-astra) explicitly.
  const resetRes = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: null, mode: "restart_same_session",
    fence: snap.model.fence!, request_id: "req-4", actor: OPERATOR, at
  });
  expect(resetRes.configured_model).toBeNull();
  expect(resetRes.change?.target_model).toBe("gpt-6.3-astra");
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.generation === 3 && w.model?.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.generation?.session_id).toBe(originalSession);
  expect(snap.model.thread).toBe("gpt-6.3-astra");

  // 5. Mismatched resume model transitions honestly to failed without escalating to fresh restart.
  const mismatchSpec = JSON.parse(store.worker("w-codex")!.spec_json) as WorkerSpec;
  mismatchSpec.env.push({ name: "FIXTURE_RESUME_MISMATCH", from: "literal", value: "gpt-6.3-astra" });
  store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = 'w-codex'").run(JSON.stringify(mismatchSpec));

  const failRes = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6-luna", mode: "restart_same_session",
    fence: snap.model.fence!, request_id: "req-5", actor: OPERATOR, at
  });
  expect(failRes.change?.status).toBe("applying");
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.generation === 4 && w.model?.change?.status === "failed";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.change?.status).toBe("failed");
  expect(snap.model.change?.error).toContain("gpt-6.3-astra");
  expect(store.worker("w-codex")!.fresh_next).toBe(0);
});

test("fencing catches worker incarnation recreation, busy workers, unproved default reset, unknown models, non-Codex harnesses, confirmation and daemon capability gates", async () => {
  const { dataDir, roomDir, paths, store } = makeRoot();
  const at = new Date().toISOString();
  const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => service.close());
  const room = service.joinPath({ context_path: roomDir, agent_id: "codex:wk" });

  // Add Codex worker + Grok worker (unsupported) + managed Codex keeper.
  store.addWorker(codexSpec("w-codex", roomDir), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-codex", generation: 1, pid: 1001, process_started_at: at, pgid: 1001,
    session_id: "thr-1", state: "idle", started_at: at
  });
  store.updateGeneration("w-codex", 1, { thread_model: "gpt-6.3-astra", thread_model_source: "observed" });
  store.addWorker({
    worker_id: "w-grok", harness: "grok", cwd: roomDir,
    permissions: { harness: "grok", mode: "default" }, env: []
  }, OPERATOR, at);
  store.addWorker(codexSpec("keeper-ops", roomDir, { keeper: { alias: "ops", remote_control: false } }), OPERATOR, at);
  store.recordGeneration({
    worker_id: "keeper-ops", generation: 1, pid: 1002, process_started_at: at, pgid: 1002,
    session_id: "thr-keeper", state: "idle", started_at: at
  });

  // Null and empty catalogs fail closed for explicit model choices with zero spec/revision changes.
  let codexSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  const beforeNullRow = store.worker("w-codex")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "invented-before-catalog", mode: "next_turn",
    fence: codexSnap.model.fence!, request_id: "r-null-cat", actor: OPERATOR, at
  })).toThrow(/live Codex model list is discovered/);
  expect(store.worker("w-codex")!.spec_json).toBe(beforeNullRow.spec_json);
  expect(store.worker("w-codex")!.model_change_json).toBeNull();
  expect(store.worker("w-codex")!.model_revision).toBe(beforeNullRow.model_revision);

  store.updateWorkerModelCatalog("w-codex", { models: [], default_model: null, fetched_at: at });
  codexSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "invented-empty-catalog", mode: "next_turn",
    fence: codexSnap.model.fence!, request_id: "r-empty-cat", actor: OPERATOR, at
  })).toThrow(/live Codex model list is discovered/);
  expect(store.worker("w-codex")!.spec_json).toBe(beforeNullRow.spec_json);
  expect(store.worker("w-codex")!.model_change_json).toBeNull();
  expect(store.worker("w-codex")!.model_revision).toBe(beforeNullRow.model_revision);

  // Unproved default reset fails closed when catalog has not proved default_model.
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-codex", model: null, mode: "next_turn",
    fence: codexSnap.model.fence!, request_id: "r-unproved", actor: OPERATOR, at
  })).toThrow(/default model is verified/);

  // Populate live catalog; unknown model rejected.
  store.updateWorkerModelCatalog("w-codex", {
    models: [
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", is_default: true },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }
    ],
    default_model: "gpt-6.3-astra",
    fetched_at: at
  });
  codexSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "invented-model-9000", mode: "next_turn",
    fence: codexSnap.model.fence!, request_id: "r-invented", actor: OPERATOR, at
  })).toThrow(/not in this worker's verified Codex model list/);

  // Busy worker rejected honestly.
  store.updateGeneration("w-codex", 1, { state: "busy" });
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn",
    fence: codexSnap.model.fence!, request_id: "r-busy", actor: OPERATOR, at
  })).toThrow(/Worker is busy/);
  store.updateGeneration("w-codex", 1, { state: "idle" });

  // Grok worker is honestly unsupported.
  const grokSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-grok")!;
  expect(grokSnap.model.supported).toBe(false);
  expect(grokSnap.model.unsupported_reason).toContain("Grok");
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-grok", model: "grok-4", mode: "next_turn",
    fence: grokSnap.model.fence!, request_id: "r-grok", actor: OPERATOR, at
  })).toThrow(/not supported yet/);

  // PortalActions: non-operator forbidden, restart modes require confirmation, older daemon rejected.
  const agentActions = new PortalActions(dataDir, new Set(["worker.set_model"]), Date.now, 1000, undefined, { agent_id: "claude:peer", process_metadata: {} });
  cleanups.push(() => agentActions.close());
  expect(await agentActions.run("worker.set_model", {
    request_id: "op-only", args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn", fence: codexSnap.model.fence! }
  })).toMatchObject({ status: 403, body: { code: "operator_only" } });

  const actions = new PortalActions(dataDir, new Set(["worker.set_model"]), Date.now, 1000, undefined, { agent_id: OPERATOR, process_metadata: {} });
  cleanups.push(() => actions.close());
  expect(await actions.run("worker.set_model", {
    request_id: "need-confirm-restart",
    args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "restart_same_session", fence: codexSnap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 409, body: { code: "confirmation_required" } });
  expect(await actions.run("worker.set_model", {
    request_id: "need-confirm-fresh",
    args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "restart_fresh", fence: codexSnap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 409, body: { code: "confirmation_required" } });

  // Older daemon lock without worker_model capability fails with daemon_upgrade_required.
  const startedAt = getCurrentProcessStartedAt() ?? at;
  const releaseOldLock = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket, capabilities: ["ack_reminder"] }, systemProcessLiveness());
  expect(await actions.run("worker.set_model", {
    request_id: "old-daemon",
    args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn", fence: codexSnap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 409, body: { code: "daemon_upgrade_required" } });
  releaseOldLock();

  // Live daemon lock with worker_model succeeds for next_turn AND managed Codex keeper.
  const releaseLiveLock = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket, capabilities: [...SERVER_CONTROL_CAPABILITIES] }, systemProcessLiveness());
  cleanups.push(() => releaseLiveLock());
  const okNext = await actions.run("worker.set_model", {
    request_id: "ok-next",
    args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn", fence: codexSnap.model.fence!, room_id: room.room_id }
  });
  expect(okNext.status).toBe(200);

  // Worker incarnation fence: remove and recreate under the same worker_id (desired_version repeats to 1).
  const oldFence = (okNext.body as { ok: true; result: { fence: string } }).result.fence;
  store.removeWorker("w-codex");
  const later = new Date(Date.now() + 60_000).toISOString();
  store.addWorker(codexSpec("w-codex", roomDir), OPERATOR, later);
  store.recordGeneration({
    worker_id: "w-codex", generation: 1, pid: 1001, process_started_at: later, pgid: 1001,
    session_id: "thr-1", state: "idle", started_at: later
  });
  expect(await actions.run("worker.set_model", {
    request_id: "stale-incarnation",
    args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn", fence: oldFence, room_id: room.room_id }
  })).toMatchObject({ status: 409, body: { code: "target_active" } });

  // Portal snapshot exposes honest external model for unmanaged members and live model for managed Codex keeper.
  service.registerKeeper({
    alias: "ops", agent_id: "codex:keeper-ops",
    endpoint: { harness_session_id: "harness:thr-keeper", host_id: HOST, pid: 1002, process_started_at: at, transport: "codex_queue", address: "thr-keeper", secret: "s" }
  });
  const portalSnap = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(), undefined, [{
    worker_id: "keeper-ops", alias: "ops", harness: "codex", desired: "running", state: "idle",
    hold_reason: null, restricted: true, remote: "off", remote_url: null, remote_title: null, registered: true
  }]);
  const portalKeeper = portalSnap.keepers.find(k => k.alias === "ops")!;
  expect(portalKeeper.model.supported).toBe(true);
  expect(portalKeeper.model.worker_id).toBe("keeper-ops");
  const extMember = portalSnap.rooms[0]!.agents.find(a => a.id === "codex:wk")!;
  expect(extMember.model.supported).toBe(false);
  expect(extMember.model.thread_source).toBe("unknown");
});

test("CLI tt server model inspects, switches next-turn, cancels, and requires --yes for restart/fresh", async () => {
  const { roomDir, store } = makeRoot();
  const at = new Date().toISOString();
  store.addWorker(codexSpec("w-codex", roomDir), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-codex", generation: 1, pid: 2001, process_started_at: at, pgid: 2001,
    session_id: "thr-cli", state: "idle", started_at: at
  });
  store.updateGeneration("w-codex", 1, { thread_model: "gpt-6.3-astra", thread_model_source: "observed" });
  store.updateWorkerModelCatalog("w-codex", {
    models: [
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", is_default: true },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }
    ],
    default_model: "gpt-6.3-astra",
    fetched_at: at
  });

  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { chunks.push(String(chunk)); return true; });
  await runCli(["server", "model", "w-codex", "--json"]);
  const inspected = JSON.parse(chunks.join(""));
  expect(inspected.model.thread).toBe("gpt-6.3-astra");
  expect(inspected.model.last_turn).toBeNull();

  chunks.length = 0;
  await runCli(["server", "model", "w-codex", "gpt-6.2-sol", "--json"]);
  const switched = JSON.parse(chunks.join(""));
  expect(switched.mode).toBe("next_turn");
  expect(switched.change.status).toBe("queued");

  chunks.length = 0;
  await runCli(["server", "model", "w-codex", "--cancel", "--json"]);
  const cancelled = JSON.parse(chunks.join(""));
  expect(cancelled.mode).toBe("cancel_queued");
  expect(cancelled.configured_model).toBeNull();

  // Restart and fresh refuse without --yes and succeed with --yes.
  await expect(runCli(["server", "model", "w-codex", "gpt-6.2-sol", "--mode", "restart"])).rejects.toThrow(/--yes/);
  await expect(runCli(["server", "model", "w-codex", "gpt-6.2-sol", "--mode", "fresh"])).rejects.toThrow(/--yes/);

  chunks.length = 0;
  await runCli(["server", "model", "w-codex", "gpt-6.2-sol", "--mode", "fresh", "--yes", "--json"]);
  const fresh = JSON.parse(chunks.join(""));
  expect(fresh.mode).toBe("restart_fresh");
  expect(fresh.restart_pending).toBe(true);
});

test("ServerDaemon catches ignored and rerouted next-turn overrides, closes deferred submit cancel race, and preserves A->B->C cancel baseline", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const startGate = path.join(roomDir, "start.gate");
  const trace = path.join(roomDir, "daemon-trace.jsonl");
  store.addWorker(codexSpec("w-codex", roomDir, {
    model: "gpt-6.3-astra",
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: trace },
      { name: "FIXTURE_START_GATE", from: "literal", value: startGate },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(SAMPLE_MODELS) },
      { name: "FIXTURE_CONFIG_MODEL", from: "literal", value: "gpt-6.3-astra" },
      { name: "FIXTURE_REROUTE_TO", from: "literal", value: "gpt-6-luna" }
    ]
  }), OPERATOR, at);

  const codexAdapter = new CodexAdapter({ command: process.execPath, argsPrefix: [FIXTURE], startTimeoutMs: 5_000, requestTimeoutMs: 5_000 });
  const daemon = new Server({
    store,
    adapters: { codex: codexAdapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());

  daemon.reconcileStartup();
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const worker = readServerWorkers(store.db).find(w => w.worker_id === "w-codex");
    return Boolean(worker?.model?.thread === "gpt-6.3-astra" && worker.model.choices.length === 3);
  });

  // 1. Baseline preservation: A -> queue B -> replace with C -> cancel restores A (not unobserved B).
  let snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  const qB = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn",
    fence: snap.model.fence!, request_id: "q-b", actor: OPERATOR, at
  });
  expect(qB.configured_model).toBe("gpt-6.2-sol");
  expect(qB.change?.previous_model).toBe("gpt-6.3-astra");

  const qC = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6-luna", mode: "next_turn",
    fence: qB.fence, request_id: "q-c", actor: OPERATOR, at
  });
  expect(qC.configured_model).toBe("gpt-6-luna");
  expect(qC.change?.previous_model).toBe("gpt-6.3-astra");

  const cancelledC = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: null, mode: "cancel_queued",
    fence: qC.fence, request_id: "cancel-c", actor: OPERATOR, at
  });
  expect(cancelledC.change).toBeNull();
  expect(cancelledC.configured_model).toBe("gpt-6.3-astra");

  // 2. Ignored next-turn override settles to failed (never stays queued or re-arms on a later turn).
  const qIgnored = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn",
    fence: cancelledC.fence, request_id: "q-ignored", actor: OPERATOR, at
  });
  expect(qIgnored.change?.status).toBe("queued");
  await daemon.submit("w-codex", "ignore-model", "start_turn", "operator");
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.state === "idle" && w.model?.change?.status === "failed";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.change?.status).toBe("failed");
  expect(snap.model.change?.error).toContain("ignored or unconfirmed");
  expect(snap.model.configured).toBe("gpt-6.3-astra");
  expect(snap.model.thread).toBe("gpt-6.3-astra");
  expect(snap.model.last_turn).toBeNull();

  // Subsequent normal turn must NOT re-arm the failed override.
  await daemon.submit("w-codex", "fast", "start_turn", "operator");
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.state === "idle";
  });
  const traceEntries = fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const turnStarts = traceEntries.filter(entry => entry.method === "turn/start");
  expect(turnStarts[0].params.model).toBe("gpt-6.2-sol");
  expect(turnStarts[1].params.model).toBeUndefined();

  // 3. Rerouted next-turn override settles to failed even if thread/settings/updated fired, while reporting rerouted last_turn.
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn",
    fence: snap.model.fence!, request_id: "q-rerouted", actor: OPERATOR, at
  });
  await daemon.submit("w-codex", "reroute", "start_turn", "operator");
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.state === "idle" && w.model?.change?.status === "failed" && w.model?.last_turn === "gpt-6-luna";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.change?.error).toContain("rerouted");
  expect(snap.model.last_turn).toBe("gpt-6-luna");
  expect(snap.model.last_turn_source).toBe("rerouted");

  // 4. Deferred submit + concurrent cancel race: claiming before wire dispatch disallows cancel AND replacement once applying.
  const qRace = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6-luna", mode: "next_turn",
    fence: snap.model.fence!, request_id: "q-race", actor: OPERATOR, at
  });
  const pendingSubmit = daemon.submit("w-codex", "defer-start", "start_turn", "operator");
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.model?.change?.status === "applying";
  });
  const applyingSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(applyingSnap.model.change?.status).toBe("applying");
  expect(applyingSnap.model.modes.every(m => !m.enabled)).toBe(true);
  // Stale fence cancel fails.
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-codex", model: null, mode: "cancel_queued",
    fence: qRace.fence, request_id: "cancel-stale", actor: OPERATOR, at
  })).toThrow(/changed since you opened it/);
  // Fresh fence cancel ALSO fails while applying on the wire.
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-codex", model: null, mode: "cancel_queued",
    fence: applyingSnap.model.fence!, request_id: "cancel-fresh", actor: OPERATOR, at
  })).toThrow(/already being applied/);
  // Replacement while applying ALSO fails.
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.3-astra", mode: "next_turn",
    fence: applyingSnap.model.fence!, request_id: "replace-while-applying", actor: OPERATOR, at
  })).toThrow(/already being applied/);
  // Spec remains intact while on the wire.
  expect(applyingSnap.model.configured).toBe("gpt-6-luna");

  // Release the gate: turn executes, confirms thread_model = gpt-6-luna, settles to applied, and clears stale last_turn.
  fs.writeFileSync(startGate, "go");
  await pendingSubmit;
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.state === "idle" && w.model?.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.thread).toBe("gpt-6-luna");
  expect(snap.model.thread_source).toBe("observed");
  expect(snap.model.last_turn).toBeNull();
  expect(snap.model.change?.status).toBe("applied");
  expect(snap.model.change?.applied_evidence).toBe("thread_settings");

  // 5. Rejected RPC (-32000) returning uncertain with no bound turn fails the model change, preserves input uncertainty, and does not replay or block.
  const qReject = requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn",
    fence: snap.model.fence!, request_id: "q-rpc-reject", actor: OPERATOR, at
  });
  expect(qReject.change?.status).toBe("queued");
  const rejectedSubmit = await daemon.submit("w-codex", "reject-rpc", "start_turn", "operator");
  expect(rejectedSubmit.outcome).toBe("uncertain");
  const rejectedInputRow = store.db.prepare("SELECT state FROM inputs WHERE input_id = ?").get(rejectedSubmit.input_id) as { state: string };
  expect(rejectedInputRow.state).toBe("uncertain");
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.change?.status).toBe("failed");
  expect(snap.model.change?.error).toContain("without starting a turn");
  expect(snap.model.configured).toBe("gpt-6-luna");
  expect(snap.model.modes.some(m => m.enabled)).toBe(true);
  // Next normal turn must NOT replay gpt-6.2-sol.
  const traceCountBefore = fs.readFileSync(trace, "utf8").trim().split("\n").length;
  await daemon.submit("w-codex", "fast", "start_turn", "operator");
  await waitFor(() => readServerWorkers(store.db).find(w => w.worker_id === "w-codex")?.generation?.state === "idle");
  const afterRejectStarts = fs.readFileSync(trace, "utf8").trim().split("\n").slice(traceCountBefore)
    .map(line => JSON.parse(line)).filter(e => e.method === "turn/start");
  expect(afterRejectStarts[0].params.model).toBeUndefined();

  // 6. Duplicate prior-turn turn/completed arriving before new turn_started must NOT consume/fail the new claim.
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn",
    fence: snap.model.fence!, request_id: "q-dup-prior", actor: OPERATOR, at
  });
  await daemon.submit("w-codex", "dup-prior-complete", "start_turn", "operator");
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.state === "idle" && w.model?.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.thread).toBe("gpt-6.2-sol");
  expect(snap.model.change?.status).toBe("applied");

  // 7. Conflicting evidence fails in BOTH directions:
  // 7a. Thread settings matches target (gpt-6.3-astra), but explicit observed turn model disagrees (gpt-6-luna).
  requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.3-astra", mode: "next_turn",
    fence: snap.model.fence!, request_id: "q-conflict-1", actor: OPERATOR, at
  });
  await daemon.submit("w-codex", "conflict-thread-wins", "start_turn", "operator");
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.state === "idle" && w.model?.change?.status === "failed";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.change?.status).toBe("failed");
  expect(snap.model.change?.error).toContain("executed the turn on gpt-6-luna");
  expect(snap.model.last_turn).toBe("gpt-6-luna");
  expect(snap.model.last_turn_source).toBe("observed");
  expect(snap.model.configured).toBe("gpt-6.2-sol");

  // 7b. Explicit observed turn model matches target (gpt-6.2-sol), but thread settings disagrees (gpt-6-luna).
  requestWorkerModelChange(store, {
    worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn",
    fence: snap.model.fence!, request_id: "q-conflict-2", actor: OPERATOR, at
  });
  await daemon.submit("w-codex", "conflict-turn-wins", "start_turn", "operator");
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(entry => entry.worker_id === "w-codex");
    return w?.generation?.state === "idle" && w.model?.change?.status === "failed";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  expect(snap.model.change?.status).toBe("failed");
  expect(snap.model.change?.error).toContain("reported thread model");
  expect(snap.model.configured).toBe("gpt-6.2-sol");
});

function claudeSpec(workerId: string, cwd: string, extra: Partial<WorkerSpec> = {}): WorkerSpec {
  return {
    worker_id: workerId,
    harness: "claude",
    cwd,
    permissions: { harness: "claude", mode: "default" },
    env: [],
    ...extra
  };
}

test("Claude adapter discovers live catalog with exact specifiers and resolved models, excludes Task subagents and synthetic models from Last turn, and never calls set_model on ordinary start", async () => {
  const { roomDir, serverRoot } = makeRoot();
  const trace = path.join(roomDir, "claude-trace.jsonl");
  const adapter = new ClaudeAdapter({ command: process.execPath, argsPrefix: [CLAUDE_FIXTURE], startTimeoutMs: 5_000, requestTimeoutMs: 5_000 });
  expect(adapter.capabilities().model_switch).toBe("next_turn");
  const events: WorkerEvent[] = [];
  const handle = await adapter.start(
    claudeSpec("w-claude", roomDir, {
      state_dir: serverRoot.dir,
      env: [
        { name: "FIXTURE_TRACE", from: "literal", value: trace },
        { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(CLAUDE_MODELS) }
      ]
    }),
    1,
    () => {}
  );
  cleanups.push(() => handle.stop(200));
  handle.onEvent(event => events.push(event));

  // Ordinary start emits live catalog with exact values (preserving [1m]) and default_model,
  // never infers opus as is_default, and never invokes set_model.
  const catalogEv = events.find(e => e.type === "model" && e.catalog);
  expect(catalogEv?.type === "model" && catalogEv.catalog?.default_model).toBe("claude-opus-5-5");
  expect(catalogEv?.type === "model" && catalogEv.catalog?.models.map(m => [m.id, m.resolved_model, m.is_default])).toEqual([
    ["opus", "claude-opus-5-5", false],
    ["claude-fable-5-2[1m]", "claude-fable-5-2", false],
    ["sonnet", "claude-sonnet-5-5", false],
    ["haiku", "claude-haiku-5-5", false]
  ]);
  expect(events.some(e => e.type === "model" && e.thread_model)).toBe(false);
  const startTrace = fs.readFileSync(trace, "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(startTrace.some(m => m.type === "control_request" && m.request?.subtype === "set_model")).toBe(false);

  // Live setModel("sonnet") returns concrete resolved model without restarting.
  expect(await handle.setModel!({ model: "sonnet" })).toEqual({ status: "applied", model: "claude-sonnet-5-5" });

  // Subagent turn: top-level assistant runs claude-sonnet-5-5 while nested Task subagent runs claude-haiku-5-5
  // and result.modelUsage mixes both. Last turn MUST report claude-sonnet-5-5 only.
  expect(await handle.submit({ input_id: "c-1", text: "subagent", mode: "start_turn" })).toBe("written");
  await waitFor(() => events.some(e => e.type === "turn_completed" && e.native_turn_id === "c-1"));
  expect(events.some(e => e.type === "model" && e.thread_model === "claude-sonnet-5-5" && e.thread_model_source === "observed")).toBe(true);
  expect(events.some(e => e.type === "model" && e.last_turn_model === "claude-sonnet-5-5" && e.last_turn_model_source === "observed")).toBe(true);
  expect(events.some(e => e.type === "model" && e.last_turn_model === "claude-haiku-5-5")).toBe(false);

  // Synthetic-only assistant model clears stale last_turn_model to null on success.
  const beforeSynth = events.length;
  expect(await handle.submit({ input_id: "c-2", text: "synthetic-only", mode: "start_turn" })).toBe("written");
  await waitFor(() => events.slice(beforeSynth).some(e => e.type === "turn_completed" && e.native_turn_id === "c-2"));
  expect(events.slice(beforeSynth).some(e => e.type === "model" && e.last_turn_model === null && e.last_turn_model_source === null)).toBe(true);
  expect(events.slice(beforeSynth).some(e => e.type === "model" && e.last_turn_model === "<synthetic>")).toBe(false);

  // Ambiguous mixed top-level models clear last_turn_model to null.
  const beforeMixed = events.length;
  expect(await handle.submit({ input_id: "c-3", text: "mixed-top-level", mode: "start_turn" })).toBe("written");
  await waitFor(() => events.slice(beforeMixed).some(e => e.type === "turn_completed" && e.native_turn_id === "c-3"));
  expect(events.slice(beforeMixed).some(e => e.type === "model" && e.last_turn_model === null && e.last_turn_model_source === null)).toBe(true);

  // Unobserved assistant turn clears stale last_turn_model to null.
  const beforeUnobs = events.length;
  expect(await handle.submit({ input_id: "c-4", text: "unobserved", mode: "start_turn" })).toBe("written");
  await waitFor(() => events.slice(beforeUnobs).some(e => e.type === "turn_completed" && e.native_turn_id === "c-4"));
  expect(events.slice(beforeUnobs).some(e => e.type === "model" && e.last_turn_model === null && e.last_turn_model_source === null)).toBe(true);
});

test("ServerDaemon drives Claude live set_model, serializes submit/cancel races, invalidates stale thread on timeout/late response, guards foreign keeper turns, and verifies startup resume/reset/mismatch", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const setGate = path.join(roomDir, "set-model.gate");
  const keeperGate = path.join(roomDir, "keeper-turn.gate");
  const trace = path.join(roomDir, "claude-daemon-trace.jsonl");

  store.addWorker(claudeSpec("w-claude", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: trace },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(CLAUDE_MODELS) },
      { name: "FIXTURE_SET_MODEL_GATE", from: "literal", value: setGate }
    ]
  }), OPERATOR, at);

  const claudeAdapter = new ClaudeAdapter({ command: process.execPath, argsPrefix: [CLAUDE_FIXTURE], startTimeoutMs: 5_000, requestTimeoutMs: 350 });
  const daemon = new Server({
    store,
    adapters: { claude: claudeAdapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());

  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-claude");
    return Boolean(w?.model?.choices.length === 4);
  });

  // 1. Live set_model + cancel race + submit serialization while gated.
  let snap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(snap.model.modes[0]).toMatchObject({ label: "Now", timing: "Changes the thread now", continuity: "same session · no restart" });
  const qSonnet = requestWorkerModelChange(store, {
    worker_id: "w-claude", model: "sonnet", mode: "next_turn",
    fence: snap.model.fence!, request_id: "cl-1", actor: OPERATOR, at
  });
  expect(qSonnet.applies_immediately).toBe(true);
  expect(formatWorkerModelChangeResult(qSonnet)).toContain("switching thread to sonnet now (same session, no restart)");
  const tickPromise = daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(w => w.worker_id === "w-claude")?.model?.change?.status === "applying");
  const applyingSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(applyingSnap.model.change?.applying_phase).toBe("control");
  // Cancel fails with BOTH stale and fresh fence while applying on the wire.
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-claude", model: null, mode: "cancel_queued",
    fence: qSonnet.fence, request_id: "cl-cancel-stale", actor: OPERATOR, at
  })).toThrow(/changed since you opened it/);
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-claude", model: null, mode: "cancel_queued",
    fence: applyingSnap.model.fence!, request_id: "cl-cancel-fresh", actor: OPERATOR, at
  })).toThrow(/already being applied/);

  // Submit racing set_model serializes cleanly behind set_model (never writes user turn before set_model settles).
  const racingSubmit = daemon.submit("w-claude", "normal-turn", "start_turn", "operator");
  await new Promise(r => setTimeout(r, 30));
  const midTrace = fs.readFileSync(trace, "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(midTrace.some(m => m.type === "user")).toBe(false);
  fs.writeFileSync(setGate, "go");
  await tickPromise;
  await racingSubmit;
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-claude");
    return w?.generation?.state === "idle" && w.model?.last_turn === "claude-sonnet-5-5" && w.model?.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(snap.model.thread).toBe("claude-sonnet-5-5");
  expect(snap.model.thread_source).toBe("observed");
  expect(snap.model.last_turn).toBe("claude-sonnet-5-5");
  expect(snap.model.change?.applied_evidence).toBe("thread_settings");
  expect(snap.generation?.generation).toBe(1);

  // 2. Timeout invalidates stale observed thread_model, restores spec.model, and ignores late post-timeout response.
  fs.unlinkSync(setGate);
  requestWorkerModelChange(store, {
    worker_id: "w-claude", model: "haiku", mode: "next_turn",
    fence: snap.model.fence!, request_id: "cl-timeout", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(w => w.worker_id === "w-claude")?.model?.change?.status === "failed");
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(snap.model.change?.status).toBe("failed");
  expect(snap.model.configured).toBe("sonnet");
  expect(snap.model.thread).toBe("sonnet");
  expect(snap.model.thread_source).toBe("configured");
  // Release gate so the late control_response arrives after timeout: must NOT overwrite failed state or observed thread.
  fs.writeFileSync(setGate, "go");
  await new Promise(r => setTimeout(r, 60));
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(snap.model.change?.status).toBe("failed");
  expect(snap.model.thread_source).toBe("configured");

  // 3. Live reset to default sends literal "default" (never default_model/resolved_model) and confirms concrete default_model (claude-opus-5-5) while clearing spec.model.
  requestWorkerModelChange(store, {
    worker_id: "w-claude", model: null, mode: "next_turn",
    fence: snap.model.fence!, request_id: "cl-reset-live", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(w => w.worker_id === "w-claude")?.model?.change?.status === "applied");
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(snap.model.configured).toBeNull();
  expect(snap.model.thread).toBe("claude-opus-5-5");
  expect(snap.model.thread_source).toBe("observed");
  const setModelRequests = fs.readFileSync(trace, "utf8").trim().split("\n")
    .map(l => JSON.parse(l))
    .filter(m => m.type === "control_request" && m.request?.subtype === "set_model")
    .map(m => m.request.model);
  expect(setModelRequests).toEqual(["sonnet", "haiku", "default"]);

  // 4. Managed Claude keeper: foreign turn makes keeper busy (model switch rejected), then idle allows live set_model.
  store.addWorker(claudeSpec("keeper-claude", roomDir, {
    keeper: { alias: "ops-claude", remote_control: true },
    env: [
      { name: "FIXTURE_MODE", from: "literal", value: "remote-turn" },
      { name: "FIXTURE_STEER_GATE", from: "literal", value: keeperGate },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(CLAUDE_MODELS) }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => {
    const k = readServerWorkers(store.db).find(w => w.worker_id === "keeper-claude");
    return Boolean(k?.model?.choices.length === 4 && k?.generation?.state === "busy");
  });
  let keeperSnap = readServerWorkers(store.db).find(w => w.worker_id === "keeper-claude")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "keeper-claude", model: "haiku", mode: "next_turn",
    fence: keeperSnap.model.fence!, request_id: "k-busy", actor: OPERATOR, at
  })).toThrow(/Worker is busy/);
  fs.writeFileSync(keeperGate, "go");
  await waitFor(() => readServerWorkers(store.db).find(w => w.worker_id === "keeper-claude")?.generation?.state === "idle");
  keeperSnap = readServerWorkers(store.db).find(w => w.worker_id === "keeper-claude")!;
  requestWorkerModelChange(store, {
    worker_id: "keeper-claude", model: "haiku", mode: "next_turn",
    fence: keeperSnap.model.fence!, request_id: "k-haiku", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(w => w.worker_id === "keeper-claude")?.model?.change?.status === "applied");
  keeperSnap = readServerWorkers(store.db).find(w => w.worker_id === "keeper-claude")!;
  expect(keeperSnap.model.thread).toBe("claude-haiku-5-5");
  expect(keeperSnap.model.change?.applied_evidence).toBe("thread_settings");

  // 5. Same-session restart preserving exact session_id and [1m] specifier, followed by startup reset and startup mismatch.
  const originalSession = snap.generation?.session_id;
  requestWorkerModelChange(store, {
    worker_id: "w-claude", model: "claude-fable-5-2[1m]", mode: "restart_same_session",
    fence: snap.model.fence!, request_id: "cl-restart-fable", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-claude");
    return w?.generation?.generation === 2 && w.model?.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(snap.generation?.session_id).toBe(originalSession);
  expect(snap.model.configured).toBe("claude-fable-5-2[1m]");
  expect(snap.model.thread).toBe("claude-fable-5-2");
  expect(snap.model.change?.applied_evidence).toBe("startup");

  // Startup reset to default omits --model and confirms default_model on same session.
  requestWorkerModelChange(store, {
    worker_id: "w-claude", model: null, mode: "restart_same_session",
    fence: snap.model.fence!, request_id: "cl-restart-reset", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-claude");
    return w?.generation?.generation === 3 && w.model?.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(snap.generation?.session_id).toBe(originalSession);
  expect(snap.model.configured).toBeNull();
  expect(snap.model.thread).toBe("claude-opus-5-5");

  // Startup mismatch fails the change, holds the worker (no queued work released to unintended model), and reverts spec.
  const mismatchSpec = JSON.parse(store.worker("w-claude")!.spec_json) as WorkerSpec;
  mismatchSpec.env.push({ name: "FIXTURE_SET_MODEL_MODE", from: "literal", value: "mismatch" });
  store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = 'w-claude'").run(JSON.stringify(mismatchSpec));
  requestWorkerModelChange(store, {
    worker_id: "w-claude", model: "sonnet", mode: "restart_same_session",
    fence: snap.model.fence!, request_id: "cl-restart-mismatch", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-claude");
    return w?.hold_reason === "protocol_error" && w.model?.change?.status === "failed";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(snap.model.change?.error).toContain("claude-wrong-1-0");
  expect(snap.model.configured).toBeNull();
  expect(snap.generation?.ended_at).not.toBeNull();
});

test("Claude capability gate rejects #538 daemon lacking worker_model_claude while allowing Codex, and catalog alias drift invalidates fences", async () => {
  const { dataDir, roomDir, paths, store } = makeRoot();
  const at = new Date().toISOString();
  const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => service.close());
  const room = service.joinPath({ context_path: roomDir, agent_id: "claude:wk" });

  store.addWorker(codexSpec("w-codex", roomDir), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-codex", generation: 1, pid: 3001, process_started_at: at, pgid: 3001,
    session_id: "thr-1", state: "idle", started_at: at
  });
  store.updateWorkerModelCatalog("w-codex", {
    models: [{ id: "gpt-6.3-astra", label: "GPT-6.3-Astra", is_default: true }, { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }],
    default_model: "gpt-6.3-astra",
    fetched_at: at
  });

  store.addWorker(claudeSpec("w-claude", roomDir), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-claude", generation: 1, pid: 3002, process_started_at: at, pgid: 3002,
    session_id: "cls-1", state: "idle", started_at: at
  });
  store.updateWorkerModelCatalog("w-claude", {
    models: [
      { id: "opus", label: "Opus (claude-opus-5-5)", is_default: false, resolved_model: "claude-opus-5-5" },
      { id: "sonnet", label: "Sonnet (claude-sonnet-5-5)", is_default: false, resolved_model: "claude-sonnet-5-5" }
    ],
    default_model: "claude-opus-5-5",
    fetched_at: at
  });

  // Daemon advertising only #538 worker_model (without worker_model_claude): Codex succeeds, Claude fails closed!
  const startedAt = getCurrentProcessStartedAt() ?? at;
  const release538Lock = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: ["ack_reminder", "worker_model"]
  }, systemProcessLiveness());
  const actions = new PortalActions(dataDir, new Set(["worker.set_model"]), Date.now, 1000, undefined, { agent_id: OPERATOR, process_metadata: {} });
  cleanups.push(() => actions.close());

  const codexSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
  const claudeSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(await actions.run("worker.set_model", {
    request_id: "cap-codex-ok",
    args: { worker_id: "w-codex", model: "gpt-6.2-sol", mode: "next_turn", fence: codexSnap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 200 });
  expect(await actions.run("worker.set_model", {
    request_id: "cap-claude-old-daemon",
    args: { worker_id: "w-claude", model: "sonnet", mode: "next_turn", fence: claudeSnap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 409, body: { code: "daemon_upgrade_required" } });
  await expect(runCli(["server", "model", "w-claude", "sonnet"])).rejects.toThrow(/live Claude model switching/);
  release538Lock();

  // Upgraded daemon with worker_model_claude allows Claude, and catalog alias drift invalidates stale fence.
  const releaseNewLock = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: [...SERVER_CONTROL_CAPABILITIES]
  }, systemProcessLiveness());
  cleanups.push(() => releaseNewLock());

  const staleFenceBeforeDrift = claudeSnap.model.fence!;
  store.updateWorkerModelCatalog("w-claude", {
    models: [
      { id: "opus", label: "Opus (claude-opus-5-5)", is_default: false, resolved_model: "claude-opus-5-5" },
      { id: "sonnet", label: "Sonnet (claude-sonnet-5-6)", is_default: false, resolved_model: "claude-sonnet-5-6" }
    ],
    default_model: "claude-opus-5-5",
    fetched_at: at
  });
  expect(await actions.run("worker.set_model", {
    request_id: "cap-claude-drift",
    args: { worker_id: "w-claude", model: "sonnet", mode: "next_turn", fence: staleFenceBeforeDrift, room_id: room.room_id }
  })).toMatchObject({ status: 409, body: { code: "target_active" } });

  const freshClaudeSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(freshClaudeSnap.model.fence).not.toBe(staleFenceBeforeDrift);
  expect(await actions.run("worker.set_model", {
    request_id: "cap-claude-ok",
    args: { worker_id: "w-claude", model: "sonnet", mode: "next_turn", fence: freshClaudeSnap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 200 });

  // Non-operator still forbidden on managed Claude keeper.
  const agentActions = new PortalActions(dataDir, new Set(["worker.set_model"]), Date.now, 1000, undefined, { agent_id: "codex:peer", process_metadata: {} });
  cleanups.push(() => agentActions.close());
  expect(await agentActions.run("worker.set_model", {
    request_id: "cap-non-op",
    args: { worker_id: "w-claude", model: "opus", mode: "next_turn", fence: freshClaudeSnap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 403, body: { code: "operator_only" } });

  // Claude null reset on restart_fresh with NO catalog must fail closed with zero spec/version/restart writes.
  store.addWorker(claudeSpec("w-claude-nocat", roomDir), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-claude-nocat", generation: 1, pid: 3003, process_started_at: at, pgid: 3003,
    session_id: "cls-nocat", state: "idle", started_at: at
  });
  const noCatBefore = store.worker("w-claude-nocat")!;
  const noCatSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude-nocat")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-claude-nocat", model: null, mode: "restart_fresh",
    fence: noCatSnap.model.fence!, request_id: "cl-fresh-nocat", actor: OPERATOR, at
  })).toThrow(/default model is verified/);
  const noCatAfter = store.worker("w-claude-nocat")!;
  expect(noCatAfter.desired_version).toBe(noCatBefore.desired_version);
  expect(noCatAfter.restart_next).toBe(0);
  expect(noCatAfter.fresh_next).toBe(0);
  expect(noCatAfter.spec_json).toBe(noCatBefore.spec_json);
  expect(noCatAfter.model_revision).toBe(noCatBefore.model_revision);
  expect(noCatAfter.model_change_json).toBeNull();
});

test("Claude invalidates stale prior catalog on empty initialize, revalidates catalog drift at control claim with zero wire write, and never spins drainOnce on restart_next", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const trace = path.join(roomDir, "claude-hardening-trace.jsonl");

  // 1. Seed a stale prior catalog, then start Claude whose initialize returns models: [] -> catalog is cleared.
  store.addWorker(claudeSpec("w-empty-init", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: trace },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify([]) }
    ]
  }), OPERATOR, at);
  store.updateWorkerModelCatalog("w-empty-init", {
    models: [{ id: "sonnet", label: "Sonnet", resolved_model: "claude-sonnet-5-5" }],
    default_model: "claude-opus-5-5",
    fetched_at: at
  });

  const adapter = new ClaudeAdapter({ command: process.execPath, argsPrefix: [CLAUDE_FIXTURE], startTimeoutMs: 5_000, requestTimeoutMs: 2_000 });
  const daemon = new Server({
    store,
    adapters: { claude: adapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());

  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-empty-init");
    return w?.generation?.state === "idle" && w.model?.choices.length === 0 && w.model?.default_model === null;
  });
  const emptySnap = readServerWorkers(store.db).find(w => w.worker_id === "w-empty-init")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-empty-init", model: "sonnet", mode: "next_turn",
    fence: emptySnap.model.fence!, request_id: "stale-after-empty", actor: OPERATOR, at
  })).toThrow(/live Claude model list is discovered/);

  // 2. Queue sonnet, then drift/remove sonnet from store catalog BEFORE daemon.tick -> fails & reverts with ZERO set_model write!
  const trace2 = path.join(roomDir, "claude-drift-trace.jsonl");
  store.addWorker(claudeSpec("w-drift", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: trace2 },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(CLAUDE_MODELS) }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-drift")?.model?.choices.length === 4);
  const driftSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-drift")!;
  requestWorkerModelChange(store, {
    worker_id: "w-drift", model: "sonnet", mode: "next_turn",
    fence: driftSnap.model.fence!, request_id: "q-drift", actor: OPERATOR, at
  });
  // Mutate stored catalog to remove "sonnet" before daemon claims it.
  store.updateWorkerModelCatalog("w-drift", {
    models: [{ id: "opus", label: "Opus", resolved_model: "claude-opus-5-5" }],
    default_model: "claude-opus-5-5",
    fetched_at: at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-drift")?.model?.change?.status === "failed");
  const afterDrift = readServerWorkers(store.db).find(w => w.worker_id === "w-drift")!;
  expect(afterDrift.model.change?.error).toContain("no longer in the worker's live model list");
  expect(afterDrift.model.configured).toBeNull();
  const driftTrace = fs.readFileSync(trace2, "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(driftTrace.some(m => m.type === "control_request" && m.request?.subtype === "set_model")).toBe(false);

  // 3. Queued Claude switch + intake + separate restart_next must NOT spin drainOnce or starve restart!
  store.updateWorkerModelCatalog("w-drift", {
    models: [{ id: "opus", label: "Opus", resolved_model: "claude-opus-5-5" }, { id: "haiku", label: "Haiku", resolved_model: "claude-haiku-5-5" }],
    default_model: "claude-opus-5-5",
    fetched_at: at
  });
  const preRestartSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-drift")!;
  requestWorkerModelChange(store, {
    worker_id: "w-drift", model: "haiku", mode: "next_turn",
    fence: preRestartSnap.model.fence!, request_id: "q-before-restart", actor: OPERATOR, at
  });
  // Simulate separate restart_next set while queued switch + journaled intake exist.
  store.db.prepare("UPDATE workers SET restart_next = 1, desired_version = desired_version + 1 WHERE worker_id = 'w-drift'").run();
  store.journalInput({ input_id: "in-wait", worker_id: "w-drift", generation: 1, mode: "start_turn", source: "tt_envelope", created_at: at, batch_token: "bt-1" });
  // Trigger tick: restart proceeds promptly without starving on drainOnce.
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-drift")?.generation?.generation === 2);
});

function opencodeSpec(workerId: string, cwd: string, extra: Partial<WorkerSpec> = {}): WorkerSpec {
  return {
    worker_id: workerId,
    harness: "opencode",
    cwd,
    permissions: { harness: "opencode", mode: "default" },
    env: [],
    ...extra
  };
}

test("ServerDaemon drives OpenCode live POST /session/:id/model with GET read-back, submit/cancel serialization, live reset, and restart_same_session", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const log = path.join(roomDir, "opencode-live.jsonl");
  const gate = path.join(roomDir, "opencode-gate");
  const persist = path.join(roomDir, "opencode-sessions.json");

  store.addWorker(opencodeSpec("w-oc", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: log },
      { name: "FAKE_OPENCODE_MODEL_GATE", from: "literal", value: gate },
      { name: "FAKE_OPENCODE_PERSIST_FILE", from: "literal", value: persist },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_DEFAULT_MODEL", from: "literal", value: JSON.stringify(OPENCODE_MODELS[0]) }
    ]
  }), OPERATOR, at);

  const adapter = new OpencodeAdapter({ command: process.execPath, argsPrefix: [OPENCODE_FIXTURE], startTimeoutMs: 6_000, requestTimeoutMs: 2_000 });
  expect(adapter.capabilities().model_switch).toBe("next_turn");
  const daemon = new Server({
    store,
    adapters: { opencode: adapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());

  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-oc");
    return w?.generation?.state === "idle" && w.model?.choices.length === 3 && w.model.thread === "anthropic/claude-sonnet";
  });

  // 1. Live catalog, immediate "Now" mode with explicit applies="now", Last turn stays null.
  let snap = readServerWorkers(store.db).find(w => w.worker_id === "w-oc")!;
  expect(snap.model.supported).toBe(true);
  expect(snap.model.default_model).toBe("anthropic/claude-sonnet");
  expect(snap.model.thread).toBe("anthropic/claude-sonnet");
  expect(snap.model.thread_source).toBe("observed");
  expect(snap.model.last_turn).toBeNull();
  expect(snap.model.modes[0]).toMatchObject({
    mode: "next_turn",
    applies: "now",
    label: "Now",
    timing: "Changes the thread now",
    continuity: "same session · no restart"
  });
  expect(snap.model.choices.map(c => ({ id: c.id, applies_live: c.applies_live, variant: c.variant }))).toEqual([
    { id: "anthropic/claude-sonnet", applies_live: true, variant: "default" },
    { id: "anthropic/claude-haiku", applies_live: true, variant: "default" },
    { id: "openai/gpt-6.3-astra", applies_live: true, variant: "default" }
  ]);
  const initialSession = snap.generation!.session_id!;

  // 2. Live switch gated: cancel refused while applying, racing submit serialized behind pendingControlWrite.
  const qHaiku = requestWorkerModelChange(store, {
    worker_id: "w-oc", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: snap.model.fence!, request_id: "oc-live-1", actor: OPERATOR, at
  });
  expect(qHaiku.applies_immediately).toBe(true);
  expect(formatWorkerModelChangeResult(qHaiku)).toContain("switching thread to anthropic/claude-haiku now (same session, no restart)");
  const tickP = daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(w => w.worker_id === "w-oc")?.model?.change?.status === "applying");
  const applyingSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-oc")!;
  expect(applyingSnap.model.change?.applying_phase).toBe("control");
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-oc", model: null, mode: "cancel_queued",
    fence: applyingSnap.model.fence!, request_id: "oc-cancel-mid", actor: OPERATOR, at
  })).toThrow(/already being applied/);

  const racingSubmit = daemon.submit("w-oc", "hello after switch", "start_turn", "operator");
  await new Promise(r => setTimeout(r, 40));
  const midEntries = fs.readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(midEntries.some(e => e.method === "POST" && String(e.path).endsWith("/prompt"))).toBe(false);

  fs.writeFileSync(gate, "go");
  await tickP;
  await racingSubmit;
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-oc");
    return w?.generation?.state === "idle" && w.model?.change?.status === "applied" && w.model.thread === "anthropic/claude-haiku";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-oc")!;
  expect(snap.generation?.session_id).toBe(initialSession);
  expect(snap.generation?.generation).toBe(1);
  expect(snap.model.thread).toBe("anthropic/claude-haiku");
  expect(snap.model.thread_source).toBe("observed");
  expect(snap.model.last_turn).toBeNull();
  expect(snap.model.change?.applied_evidence).toBe("thread_settings");

  // Verify exact OpenCode v2.4.1 POST /api/session/:id/model payload shape { model: { providerID, id } }.
  const postCalls = fs.readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(e => e.method === "POST" && String(e.path).endsWith("/model"));
  expect(postCalls.map(c => c.body)).toEqual([{ model: { providerID: "anthropic", id: "claude-haiku" } }]);

  // 3. Live reset (model: null) treated as verified route -> sends proved default, clears spec.model.
  requestWorkerModelChange(store, {
    worker_id: "w-oc", model: null, mode: "next_turn",
    fence: snap.model.fence!, request_id: "oc-reset-1", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-oc");
    return w?.model?.change?.request_id === "oc-reset-1" && w.model.change.status === "applied";
  });
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-oc")!;
  expect(snap.model.configured).toBeNull();
  expect(snap.model.thread).toBe("anthropic/claude-sonnet");
  expect(snap.generation?.session_id).toBe(initialSession);

  // 4. restart_same_session to cross-provider openai/gpt-6.3-astra preserves session_id, narrows policy to openai, confirms Thread.
  requestWorkerModelChange(store, {
    worker_id: "w-oc", model: "openai/gpt-6.3-astra", mode: "restart_same_session",
    fence: snap.model.fence!, request_id: "oc-restart-same", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-oc");
    return w?.generation?.generation === 2 && w.generation.state === "idle" && w.model?.change?.status === "applied";
  }, 6_000);
  snap = readServerWorkers(store.db).find(w => w.worker_id === "w-oc")!;
  expect(snap.generation?.session_id).toBe(initialSession);
  expect(snap.model.thread).toBe("openai/gpt-6.3-astra");
  expect(snap.model.thread_source).toBe("observed");
  expect(snap.model.change?.applied_evidence).toBe("startup");
  // Booted pinned to openai -> allowed_providers narrowed to ["openai"], default_model anthropic/claude-sonnet is NOT in allowed_providers so default_model is null.
  expect(snap.model.choices.map(c => c.id)).toEqual(["openai/gpt-6.3-astra"]);
  expect(snap.model.default_model).toBeNull();
  // Unverified default reset MUST be refused even on restart_fresh without touching desired_version or spec.
  const preVersion = store.worker("w-oc")!.desired_version;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-oc", model: null, mode: "restart_fresh",
    fence: snap.model.fence!, request_id: "oc-fresh-no-default", actor: OPERATOR, at
  })).toThrow(/default model is verified/);
  expect(store.worker("w-oc")!.desired_version).toBe(preVersion);
});

test("OpenCode fails closed and quarantines on no-op 204, variant mismatch, timeout, guard loss, forbidden provider drift, and wrong folder", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const adapter = new OpencodeAdapter({ command: process.execPath, argsPrefix: [OPENCODE_FIXTURE], startTimeoutMs: 6_000, requestTimeoutMs: 400 });
  const daemon = new Server({
    store,
    adapters: { opencode: adapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());

  // A. Silent no-op 204: POST returns 204 without updating model -> fails, restores spec, clears stale thread, holds worker (protocol_error), no prompt sent.
  const noopLog = path.join(roomDir, "noop.jsonl");
  store.addWorker(opencodeSpec("w-noop", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: noopLog },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_NOOP_MODEL", from: "literal", value: "1" }
    ]
  }), OPERATOR, at);
  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-noop")?.model?.choices.length === 3);
  let s = readServerWorkers(store.db).find(x => x.worker_id === "w-noop")!;
  requestWorkerModelChange(store, {
    worker_id: "w-noop", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: s.model.fence!, request_id: "oc-noop", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-noop")?.model?.change?.status === "failed");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-noop")!;
  expect(s.model.configured).toBeNull();
  expect(s.model.thread).toBeNull();
  expect(s.model.thread_source).toBe("unknown");
  expect(s.hold_reason).toBe("protocol_error");
  expect(s.model.change?.error).toContain("reconciliation");
  expect(fs.readFileSync(noopLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(e => e.method === "POST" && String(e.path).endsWith("/model"))).toHaveLength(1);
  await expect(daemon.submit("w-noop", "must not run", "start_turn", "operator")).rejects.toThrow();

  // B. Variant mismatch after POST (returns variant "high" instead of "default") -> exactly 1 POST, fails, reverts, clears stale thread, holds worker.
  const varLog = path.join(roomDir, "var.jsonl");
  store.addWorker(opencodeSpec("w-var", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: varLog },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_MISMATCH_MODEL", from: "literal", value: JSON.stringify({ providerID: "anthropic", id: "claude-haiku", variant: "high" }) }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-var")?.model?.choices.length === 3);
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-var")!;
  requestWorkerModelChange(store, {
    worker_id: "w-var", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: s.model.fence!, request_id: "oc-var", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-var")?.model?.change?.status === "failed");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-var")!;
  expect(s.model.configured).toBeNull();
  expect(s.model.thread).toBeNull();
  expect(s.hold_reason).toBe("protocol_error");
  expect(s.model.change?.error).toContain("variant high");
  expect(fs.readFileSync(varLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(e => e.method === "POST" && String(e.path).endsWith("/model"))).toHaveLength(1);

  // C. POST timeout -> exactly 1 POST, uncertain, restores spec, clears stale thread, holds worker, no replay.
  const hangLog = path.join(roomDir, "hang.jsonl");
  store.addWorker(opencodeSpec("w-hang", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: hangLog },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_HANG_MODEL", from: "literal", value: "1" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-hang")?.model?.choices.length === 3);
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-hang")!;
  requestWorkerModelChange(store, {
    worker_id: "w-hang", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: s.model.fence!, request_id: "oc-hang", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-hang")?.model?.change?.status === "failed");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-hang")!;
  expect(s.model.configured).toBeNull();
  expect(s.model.thread).toBeNull();
  expect(s.hold_reason).toBe("protocol_error");
  expect(fs.readFileSync(hangLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(e => e.method === "POST" && String(e.path).endsWith("/model"))).toHaveLength(1);

  // D. Guard loss before POST -> wrong_auth_mode hold with ZERO POST /model write.
  const guardLog = path.join(roomDir, "guard.jsonl");
  const guardDrop = path.join(roomDir, "guard-drop");
  store.addWorker(opencodeSpec("w-guard", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: guardLog },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_GUARD_DROPS_AFTER", from: "literal", value: guardDrop }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-guard")?.model?.choices.length === 3);
  fs.writeFileSync(guardDrop, "drop");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-guard")!;
  requestWorkerModelChange(store, {
    worker_id: "w-guard", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: s.model.fence!, request_id: "oc-guard", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-guard")?.model?.change?.status === "failed");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-guard")!;
  expect(s.hold_reason).toBe("wrong_auth_mode");
  expect(s.model.configured).toBeNull();
  expect(fs.readFileSync(guardLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .some(e => e.method === "POST" && String(e.path).endsWith("/model"))).toBe(false);

  // E. Forbidden provider drift on whole surface before POST -> refused with ZERO POST /model write, wrong_auth_mode hold.
  const forbLog = path.join(roomDir, "forb.jsonl");
  const forbTrigger = path.join(roomDir, "forb-trigger");
  store.addWorker(opencodeSpec("w-forb", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: forbLog },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_FORBIDDEN_AFTER", from: "literal", value: forbTrigger }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-forb")?.model?.choices.length === 3);
  fs.writeFileSync(forbTrigger, "drift");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-forb")!;
  requestWorkerModelChange(store, {
    worker_id: "w-forb", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: s.model.fence!, request_id: "oc-forb", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-forb")?.model?.change?.status === "failed");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-forb")!;
  expect(s.hold_reason).toBe("wrong_auth_mode");
  expect(fs.readFileSync(forbLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .some(e => e.method === "POST" && String(e.path).endsWith("/model"))).toBe(false);

  // F. Wrong folder before POST -> refused with ZERO POST /model write, protocol_error hold.
  const folderLog = path.join(roomDir, "folder.jsonl");
  const folderTrigger = path.join(roomDir, "folder-trigger");
  store.addWorker(opencodeSpec("w-folder", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: folderLog },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_WRONG_FOLDER_AFTER", from: "literal", value: folderTrigger }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-folder")?.model?.choices.length === 3);
  fs.writeFileSync(folderTrigger, "wrong-dir");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-folder")!;
  requestWorkerModelChange(store, {
    worker_id: "w-folder", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: s.model.fence!, request_id: "oc-folder", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-folder")?.model?.change?.status === "failed");
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-folder")!;
  expect(s.hold_reason).toBe("protocol_error");
  expect(fs.readFileSync(folderLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .some(e => e.method === "POST" && String(e.path).endsWith("/model"))).toBe(false);
});

test("OpenCode capability gate refuses old daemon lacking worker_model_opencode, enforces applies_live and allowed_providers at request and claim", async () => {
  const { dataDir, roomDir, serverRoot, paths, store } = makeRoot();
  const at = new Date().toISOString();
  const startedAt = getCurrentProcessStartedAt() ?? at;
  const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => service.close());
  const joined = service.joinPath({ context_path: roomDir, agent_id: "opencode:wk" });

  store.addWorker(opencodeSpec("w-oc-cap", roomDir), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-oc-cap", generation: 1, pid: process.pid, process_started_at: startedAt,
    pgid: process.pid, session_id: "ses_cap1", state: "idle", started_at: at, delivery_token_hash: null
  });
  store.updateGeneration("w-oc-cap", 1, { thread_model: "anthropic/claude-sonnet", thread_model_source: "observed" });
  store.updateWorkerModelCatalog("w-oc-cap", {
    models: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true },
      { id: "anthropic/claude-haiku", label: "anthropic/claude-haiku", resolved_model: "anthropic/claude-haiku", variant: "default", applies_live: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "default", applies_live: false }
    ],
    default_model: "anthropic/claude-sonnet",
    default_variant: "default",
    allowed_providers: ["anthropic"],
    fetched_at: at
  });

  // 1. Live next_turn refused for restart-only choice (applies_live: false / outside allowed_providers), while restart_same_session is allowed.
  let snap = readServerWorkers(store.db).find(w => w.worker_id === "w-oc-cap")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-oc-cap", model: "openai/gpt-6.3-astra", mode: "next_turn",
    fence: snap.model.fence!, request_id: "oc-cross-live", actor: OPERATOR, at
  })).toThrow(/requires a restart/);

  // 2. Old #539 daemon advertising worker_model + worker_model_claude (without worker_model_opencode) fails closed for OpenCode.
  const releaseOld = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: ["ack_reminder", "worker_model", "worker_model_claude"]
  }, systemProcessLiveness());
  const actions = new PortalActions(dataDir, new Set(["worker.set_model"]), Date.now, 1000, undefined, { agent_id: OPERATOR, process_metadata: {} });
  cleanups.push(() => actions.close());
  try {
    expect(await actions.run("worker.set_model", {
      request_id: "oc-old-daemon",
      args: { worker_id: "w-oc-cap", model: "anthropic/claude-haiku", mode: "next_turn", fence: snap.model.fence!, room_id: joined.room_id }
    })).toMatchObject({ status: 409, body: { code: "daemon_upgrade_required" } });
    await expect(runCli(["server", "model", "w-oc-cap", "anthropic/claude-haiku"])).rejects.toThrow(/live OpenCode model switching/);
  } finally {
    releaseOld();
  }

  // 3. Upgraded daemon advertising SERVER_CONTROL_CAPABILITIES allows OpenCode, and allowed_providers drift invalidates stale fence.
  const releaseNew = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: [...SERVER_CONTROL_CAPABILITIES]
  }, systemProcessLiveness());
  try {
    const staleFence = snap.model.fence!;
    store.updateWorkerModelCatalog("w-oc-cap", {
      models: [
        { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true },
        { id: "anthropic/claude-haiku", label: "anthropic/claude-haiku", resolved_model: "anthropic/claude-haiku", variant: "default", applies_live: true },
        { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "default", applies_live: true }
      ],
      default_model: "anthropic/claude-sonnet",
      default_variant: "default",
      allowed_providers: ["anthropic", "openai"],
      fetched_at: at
    });
    expect(await actions.run("worker.set_model", {
      request_id: "oc-drift-fence",
      args: { worker_id: "w-oc-cap", model: "anthropic/claude-haiku", mode: "next_turn", fence: staleFence, room_id: joined.room_id }
    })).toMatchObject({ status: 409, body: { code: "target_active" } });

    const freshFence = readServerWorkers(store.db).find(w => w.worker_id === "w-oc-cap")!.model.fence!;
    expect(await actions.run("worker.set_model", {
      request_id: "oc-fresh-ok",
      args: { worker_id: "w-oc-cap", model: "anthropic/claude-haiku", mode: "next_turn", fence: freshFence, room_id: joined.room_id }
    })).toMatchObject({ status: 200 });
  } finally {
    releaseNew();
  }

  // 4. Atomic claim re-check: queue a live switch while applies_live=true, then flip choice to applies_live=false before daemon.tick -> fails with ZERO POST!
  const claimLog = path.join(roomDir, "claim-recheck.jsonl");
  store.addWorker(opencodeSpec("w-oc-claim", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: claimLog },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) }
    ]
  }), OPERATOR, at);
  const adapter = new OpencodeAdapter({ command: process.execPath, argsPrefix: [OPENCODE_FIXTURE], startTimeoutMs: 6_000, requestTimeoutMs: 2_000 });
  const daemon = new Server({
    store, adapters: { opencode: adapter }, dataDir, stateDir: serverRoot.dir, processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());
  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")?.model?.choices.length === 3);
  const cSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")!;
  requestWorkerModelChange(store, {
    worker_id: "w-oc-claim", model: "openai/gpt-6.3-astra", mode: "next_turn",
    fence: cSnap.model.fence!, request_id: "oc-claim-drift", actor: OPERATOR, at
  });
  // Narrow stored catalog to anthropic-only with openai marked applies_live=false BEFORE daemon claims it.
  store.updateWorkerModelCatalog("w-oc-claim", {
    models: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "default", applies_live: false }
    ],
    default_model: "anthropic/claude-sonnet",
    default_variant: "default",
    allowed_providers: ["anthropic"],
    fetched_at: at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")?.model?.change?.status === "failed");
  const afterClaim = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")!;
  expect(afterClaim.model.change?.error).toContain("requires a restart");
  expect(afterClaim.model.configured).toBeNull();
  expect(fs.readFileSync(claimLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .some(e => e.method === "POST" && String(e.path).endsWith("/model"))).toBe(false);

  // 5. Default-only variant invariant at request and claim (explicit + reset, including default_variant and default entry) -> ZERO POSTs.
  // 5a. Request-time rejection for explicit custom variant and reset default_variant/default entry variant.
  store.updateWorkerModelCatalog("w-oc-claim", {
    models: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "high", applies_live: true, is_default: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "high", applies_live: true }
    ],
    default_model: "anthropic/claude-sonnet",
    default_variant: "default",
    allowed_providers: ["anthropic", "openai"],
    fetched_at: at
  });
  let vSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")!;
  const vVer = store.worker("w-oc-claim")!.desired_version;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-oc-claim", model: "openai/gpt-6.3-astra", mode: "next_turn",
    fence: vSnap.model.fence!, request_id: "oc-req-var-explicit", actor: OPERATOR, at
  })).toThrow(/unsupported variant "high"/);
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-oc-claim", model: "openai/gpt-6.3-astra", mode: "restart_same_session",
    fence: vSnap.model.fence!, request_id: "oc-req-var-restart", actor: OPERATOR, at
  })).toThrow(/unsupported variant "high"/);
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-oc-claim", model: null, mode: "next_turn",
    fence: vSnap.model.fence!, request_id: "oc-req-var-default-entry", actor: OPERATOR, at
  })).toThrow(/unsupported variant "high"/);
  store.updateWorkerModelCatalog("w-oc-claim", {
    models: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true }
    ],
    default_model: "anthropic/claude-sonnet",
    default_variant: "high",
    allowed_providers: ["anthropic", "openai"],
    fetched_at: at
  });
  vSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-oc-claim", model: null, mode: "restart_fresh",
    fence: vSnap.model.fence!, request_id: "oc-req-var-default-field", actor: OPERATOR, at
  })).toThrow(/unsupported variant "high"/);
  expect(store.worker("w-oc-claim")!.desired_version).toBe(vVer);

  // 5b. Claim-time variant drift: queue with default variant, then mutate ONLY choice.variant to "high" before tick -> ZERO POSTs, failed & reverted.
  store.updateWorkerModelCatalog("w-oc-claim", {
    models: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "default", applies_live: true }
    ],
    default_model: "anthropic/claude-sonnet",
    default_variant: "default",
    allowed_providers: ["anthropic", "openai"],
    fetched_at: at
  });
  vSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")!;
  requestWorkerModelChange(store, {
    worker_id: "w-oc-claim", model: "openai/gpt-6.3-astra", mode: "next_turn",
    fence: vSnap.model.fence!, request_id: "oc-claim-var-explicit", actor: OPERATOR, at
  });
  store.updateWorkerModelCatalog("w-oc-claim", {
    models: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "high", applies_live: true }
    ],
    default_model: "anthropic/claude-sonnet",
    default_variant: "default",
    allowed_providers: ["anthropic", "openai"],
    fetched_at: at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")?.model?.change?.request_id === "oc-claim-var-explicit" &&
    readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")?.model?.change?.status === "failed");
  let afterVar = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")!;
  expect(afterVar.model.change?.error).toContain('unsupported variant "high"');
  expect(afterVar.model.configured).toBeNull();

  // 5c. Claim-time default_variant drift on queued reset -> ZERO POSTs, failed & reverted.
  store.updateWorkerModelCatalog("w-oc-claim", {
    models: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true, is_default: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "default", applies_live: true }
    ],
    default_model: "openai/gpt-6.3-astra",
    default_variant: "default",
    allowed_providers: ["anthropic", "openai"],
    fetched_at: at
  });
  vSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")!;
  requestWorkerModelChange(store, {
    worker_id: "w-oc-claim", model: null, mode: "next_turn",
    fence: vSnap.model.fence!, request_id: "oc-claim-var-reset", actor: OPERATOR, at
  });
  store.updateWorkerModelCatalog("w-oc-claim", {
    models: [
      { id: "anthropic/claude-sonnet", label: "anthropic/claude-sonnet", resolved_model: "anthropic/claude-sonnet", variant: "default", applies_live: true },
      { id: "openai/gpt-6.3-astra", label: "openai/gpt-6.3-astra", resolved_model: "openai/gpt-6.3-astra", variant: "default", applies_live: true, is_default: true }
    ],
    default_model: "openai/gpt-6.3-astra",
    default_variant: "high",
    allowed_providers: ["anthropic", "openai"],
    fetched_at: at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")?.model?.change?.request_id === "oc-claim-var-reset" &&
    readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")?.model?.change?.status === "failed");
  afterVar = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-claim")!;
  expect(afterVar.model.change?.error).toContain('unsupported variant "high"');
  expect(fs.readFileSync(claimLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(e => e.method === "POST" && String(e.path).endsWith("/model"))).toHaveLength(0);

  // 6. When verifyModelSwitch detects a changed live verified default, publish fresh catalog WITHOUT changing Thread so retry confirms the new default.
  const defLog = path.join(roomDir, "default-drift.jsonl");
  const defFile = path.join(roomDir, "default-model.json");
  fs.writeFileSync(defFile, JSON.stringify(OPENCODE_MODELS[0])); // anthropic/claude-sonnet initially
  store.addWorker(opencodeSpec("w-oc-def-drift", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: defLog },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_DEFAULT_MODEL_FILE", from: "literal", value: defFile }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")?.model?.choices.length === 3);
  // First switch live to anthropic/claude-haiku so we can request a reset to default.
  let dSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")!;
  requestWorkerModelChange(store, {
    worker_id: "w-oc-def-drift", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: dSnap.model.fence!, request_id: "oc-def-prep", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")?.model?.thread === "anthropic/claude-haiku");

  // Queue reset expecting anthropic/claude-sonnet, then change live OpenCode /api/model/default to openai/gpt-6.3-astra BEFORE tick!
  dSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")!;
  expect(dSnap.model.default_model).toBe("anthropic/claude-sonnet");
  requestWorkerModelChange(store, {
    worker_id: "w-oc-def-drift", model: null, mode: "next_turn",
    fence: dSnap.model.fence!, request_id: "oc-def-stale-reset", actor: OPERATOR, at
  });
  fs.writeFileSync(defFile, JSON.stringify(OPENCODE_MODELS[2])); // openai/gpt-6.3-astra
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")?.model?.change?.request_id === "oc-def-stale-reset" &&
    readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")?.model?.change?.status === "failed");
  const afterDefDrift = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")!;
  expect(afterDefDrift.model.change?.error).toContain("changed from anthropic/claude-sonnet to openai/gpt-6.3-astra");
  // Fresh catalog published with new default, Thread stayed unchanged on anthropic/claude-haiku, ZERO extra POSTs (only the prep haiku POST).
  expect(afterDefDrift.model.default_model).toBe("openai/gpt-6.3-astra");
  expect(afterDefDrift.model.thread).toBe("anthropic/claude-haiku");
  expect(afterDefDrift.model.configured).toBe("anthropic/claude-haiku");
  expect(afterDefDrift.hold_reason).toBeNull();
  expect(fs.readFileSync(defLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(e => e.method === "POST" && String(e.path).endsWith("/model"))).toHaveLength(1);

  // Retry reset using the refreshed catalog & fence now confirms openai/gpt-6.3-astra cleanly!
  requestWorkerModelChange(store, {
    worker_id: "w-oc-def-drift", model: null, mode: "next_turn",
    fence: afterDefDrift.model.fence!, request_id: "oc-def-retry-ok", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")?.model?.change?.request_id === "oc-def-retry-ok" &&
    readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")?.model?.change?.status === "applied");
  const afterRetry = readServerWorkers(store.db).find(x => x.worker_id === "w-oc-def-drift")!;
  expect(afterRetry.model.thread).toBe("openai/gpt-6.3-astra");
  expect(afterRetry.model.configured).toBeNull();
  expect(fs.readFileSync(defLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(e => e.method === "POST" && String(e.path).endsWith("/model"))).toHaveLength(2);
});
