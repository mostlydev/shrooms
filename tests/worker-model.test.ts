import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { PortalActions } from "../src/portal/actions.js";
import { CodexAdapter } from "../src/server/adapters/codex.js";
import type { WorkerEvent, WorkerSpec } from "../src/server/adapter.js";
import { acquireOwnerLock, SERVER_CONTROL_CAPABILITIES, Server } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths, systemProcessLiveness } from "../src/server/run.js";
import { readServerSnapshot, readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore } from "../src/server/state.js";
import { buildWorkerModelSnapshot, requestWorkerModelChange } from "../src/server/worker-model.js";
import { TalkingStickService } from "../src/service.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";

const FIXTURE = path.resolve("tests/fixtures/codex-app-server.cjs");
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

test("Codex adapter discovers paginated model/list, observes thread vs last-turn/rerouted models, and sends next-turn override", async () => {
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

  // Arm native next-turn switch without restarting.
  handle.setNextTurnModel?.("gpt-6.2-sol");
  expect(await handle.submit({ input_id: "in-1", text: "fast", mode: "start_turn" })).toBe("accepted");
  await waitFor(() => events.some(e => e.type === "model" && e.last_turn_model === "gpt-6.2-sol"));
  expect(events.some(e => e.type === "model" && e.thread_model === "gpt-6.2-sol" && e.thread_model_source === "observed")).toBe(true);
  expect(events.some(e => e.type === "model" && e.last_turn_model === "gpt-6.2-sol" && e.last_turn_model_source === "observed")).toBe(true);

  // Subsequent rerouted turn records last_turn_model as rerouted while keeping thread_model separate.
  expect(await handle.submit({ input_id: "in-2", text: "reroute", mode: "start_turn" })).toBe("accepted");
  await waitFor(() => events.some(e => e.type === "model" && e.last_turn_model === "gpt-6-luna" && e.last_turn_model_source === "rerouted"));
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

  // Add Codex worker + Claude worker + managed Codex keeper.
  store.addWorker(codexSpec("w-codex", roomDir), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-codex", generation: 1, pid: 1001, process_started_at: at, pgid: 1001,
    session_id: "thr-1", state: "idle", started_at: at
  });
  store.updateGeneration("w-codex", 1, { thread_model: "gpt-6.3-astra", thread_model_source: "observed" });
  store.addWorker({
    worker_id: "w-claude", harness: "claude", cwd: roomDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, OPERATOR, at);
  store.addWorker(codexSpec("keeper-ops", roomDir, { keeper: { alias: "ops", remote_control: false } }), OPERATOR, at);
  store.recordGeneration({
    worker_id: "keeper-ops", generation: 1, pid: 1002, process_started_at: at, pgid: 1002,
    session_id: "thr-keeper", state: "idle", started_at: at
  });

  // Unproved default reset fails closed when catalog has not proved default_model.
  let codexSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-codex")!;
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

  // Claude worker is honestly unsupported.
  const claudeSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-claude")!;
  expect(claudeSnap.model.supported).toBe(false);
  expect(claudeSnap.model.unsupported_reason).toContain("Claude");
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-claude", model: "claude-sonnet", mode: "next_turn",
    fence: claudeSnap.model.fence!, request_id: "r-claude", actor: OPERATOR, at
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
