import { applyModels, modelResults, previewModels, type ModelEnvironment } from "../src/server/model-plan.js";
import { modelEnvironment } from "../src/server/model-members.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runCli } from "../src/cli-main.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { PortalActions } from "../src/portal/actions.js";
import { CodexAdapter } from "../src/server/adapters/codex.js";
import { ClaudeAdapter } from "../src/server/adapters/claude.js";
import { OpencodeAdapter } from "../src/server/adapters/opencode.js";
import { GrokAdapter } from "../src/server/adapters/grok.js";
import { AntigravityAdapter } from "../src/server/adapters/antigravity.js";
import type { WorkerEvent, WorkerModelCatalog, WorkerSpec } from "../src/server/adapter.js";
import { acquireOwnerLock, SERVER_CONTROL_CAPABILITIES, Server } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths, systemProcessLiveness } from "../src/server/run.js";
import { readServerSnapshot, readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore } from "../src/server/state.js";
import { buildWorkerModelSnapshot, requestWorkerModelChange } from "../src/server/worker-model.js";
import { formatWorkerModelChangeResult, formatWorkerModelLines } from "../src/cli/server-commands.js";
import { headlessWhoLines, routeHeadlessWorkers } from "../src/cli/chat-server.js";
import { TalkingStickService } from "../src/service.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";

const FIXTURE = path.resolve("tests/fixtures/codex-app-server.cjs");
const CLAUDE_FIXTURE = path.resolve("tests/fixtures/claude-stream.cjs");
const OPENCODE_FIXTURE = path.resolve("tests/fixtures/fake-opencode-serve.mjs");
const GROK_FIXTURE = path.resolve("tests/fixtures/grok-stdio.cjs");
const AGY_FIXTURE = path.resolve("tests/fixtures/antigravity-acp.cjs");
const GROK_MODELS = [
  { modelId: "grok-4.7", name: "Grok 4.7", description: "Default Grok model" },
  { modelId: "grok-4.6", name: "Grok 4.6", description: "Fast Grok model" },
  { modelId: "grok-4.5", name: "Grok 4.5", description: "Legacy Grok model" }
];
const AGY_MODELS = [
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }
];
const AGY_CONFIG_OPTIONS = [
  {
    id: "model", category: "model", type: "select", currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }
    ]
  },
  {
    id: "thought_level", category: "thought_level", type: "select", currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" }
    ]
  }
];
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
    return w?.generation?.generation === 2 && w.model?.change?.status === "applied" && w.model.choices.length === 3;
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
    return w?.generation?.generation === 3 && w.model?.change?.status === "applied" && w.model.choices.length === 3;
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

  // Grok worker refuses while starting, and once idle without a live catalog fails closed until discovered.
  store.recordGeneration({
    worker_id: "w-grok", generation: 1, pid: 1003, process_started_at: at, pgid: 1003,
    session_id: "grok-1", state: "starting", started_at: at
  });
  let grokSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-grok")!;
  expect(grokSnap.model.supported).toBe(true);
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-grok", model: "grok-4", mode: "next_turn",
    fence: grokSnap.model.fence!, request_id: "r-grok-starting", actor: OPERATOR, at
  })).toThrow(/still starting/);
  store.updateGeneration("w-grok", 1, { state: "idle" });
  grokSnap = readServerWorkers(store.db).find(w => w.worker_id === "w-grok")!;
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-grok", model: "grok-4", mode: "next_turn",
    fence: grokSnap.model.fence!, request_id: "r-grok", actor: OPERATOR, at
  })).toThrow(/live Grok model list is discovered/);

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
    worker_id: "keeper-ops", alias: "ops", harness: "codex", desired: "running", desired_version: 0, state: "idle",
    generation: 1, session_id: "ops-sess", hold_reason: null, restricted: true,
    remote_desired: false, remote_supported: false, remote: "off", remote_url: null, remote_title: null, registered: true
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
  // This bounds the whole subscription check, several requests, so a busy host needs room.
  const adapter = new OpencodeAdapter({ command: process.execPath, argsPrefix: [OPENCODE_FIXTURE], startTimeoutMs: 6_000, requestTimeoutMs: 2_000 });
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
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-noop")?.model?.change?.status === "failed", 10_000);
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
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-var")?.model?.change?.status === "failed", 10_000);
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
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-hang")?.model?.change?.status === "failed", 10_000);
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
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-guard")?.model?.change?.status === "failed", 10_000);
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
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-forb")?.model?.change?.status === "failed", 10_000);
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
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-folder")?.model?.change?.status === "failed", 10_000);
  s = readServerWorkers(store.db).find(x => x.worker_id === "w-folder")!;
  expect(s.hold_reason).toBe("protocol_error");
  expect(fs.readFileSync(folderLog, "utf8").trim().split("\n").map(l => JSON.parse(l))
    .some(e => e.method === "POST" && String(e.path).endsWith("/model"))).toBe(false);
});

test("OpenCode keeps its model and stays available when the subscription check times out before a switch", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const daemon = new Server({
    store,
    adapters: { opencode: new OpencodeAdapter({ command: process.execPath, argsPrefix: [OPENCODE_FIXTURE], startTimeoutMs: 6_000, requestTimeoutMs: 2_000 }) },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());
  const log = path.join(roomDir, "slow.jsonl");
  const hang = path.join(roomDir, "hang-gate");
  store.addWorker(opencodeSpec("w-slow", roomDir, {
    env: [
      { name: "FAKE_OPENCODE_STOCK", from: "literal", value: "1" },
      { name: "FAKE_OPENCODE_LOG", from: "literal", value: log },
      { name: "FAKE_OPENCODE_MODELS", from: "literal", value: JSON.stringify(OPENCODE_MODELS) },
      { name: "FAKE_OPENCODE_HANG_GATE_AFTER", from: "literal", value: hang }
    ]
  }), OPERATOR, at);
  const worker = () => readServerWorkers(store.db).find(x => x.worker_id === "w-slow")!;
  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => worker()?.model?.thread === "anthropic/claude-sonnet" && worker().model.choices.length === 3);
  fs.writeFileSync(hang, "hang");
  requestWorkerModelChange(store, {
    worker_id: "w-slow", model: "anthropic/claude-haiku", mode: "next_turn",
    fence: worker().model.fence!, request_id: "oc-slow", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => worker().model.change?.status === "failed", 10_000);
  // Nothing was sent, so the last observed model still holds and the worker needs no reconciliation.
  expect(worker().model.change?.error).toContain("the model was not changed");
  expect(worker().model.configured).toBeNull();
  expect(worker().model.thread).toBe("anthropic/claude-sonnet");
  expect(worker().hold_reason).toBeNull();
  expect(fs.readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l))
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

function grokSpec(workerId: string, cwd: string, extra: Partial<WorkerSpec> = {}): WorkerSpec {
  return {
    worker_id: workerId,
    harness: "grok",
    cwd,
    permissions: { harness: "grok", mode: "default" },
    env: [],
    ...extra
  };
}

function antigravitySpec(workerId: string, cwd: string, extra: Partial<WorkerSpec> = {}): WorkerSpec {
  return {
    worker_id: workerId,
    harness: "antigravity",
    cwd,
    permissions: { harness: "antigravity", mode: "default" },
    env: [],
    ...extra
  };
}

function readTraceJsonl(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

test("managed Grok ACP discovers pinned default, switches live with _meta.model.Ok proof, serializes submits, quarantines on {} or timeout, enforces resume/reset, and gates capability", async () => {
  const { dataDir, roomDir, serverRoot, paths, store } = makeRoot();
  const at = new Date().toISOString();
  const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => service.close());
  const room = service.joinPath({ context_path: roomDir, agent_id: "codex:wk" });

  const traceMain = path.join(roomDir, "grok-main.jsonl");
  const persistMain = path.join(roomDir, "grok-main.model");
  const gateMain = path.join(roomDir, "grok-main.gate");
  const grokHome = path.join(roomDir, "grok-home");
  fs.mkdirSync(grokHome, { recursive: true });

  const adapter = new GrokAdapter({
    command: process.execPath,
    argsPrefix: [GROK_FIXTURE],
    home: grokHome,
    startTimeoutMs: 5_000,
    requestTimeoutMs: 400
  });
  const daemon = new Server({
    store,
    adapters: { grok: adapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());

  // 1. Boot catalog discovery with pinned default and immediate timing.
  store.addWorker(grokSpec("w-grok-main", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceMain },
      { name: "FIXTURE_MODEL_PERSIST", from: "literal", value: persistMain },
      { name: "FIXTURE_SET_MODEL_GATE", from: "literal", value: gateMain },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(GROK_MODELS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "grok-4.7" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-sess-1" }
    ]
  }), OPERATOR, at);

  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")?.model?.choices.length === 3);
  let snap = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")!;
  expect(snap.model.supported).toBe(true);
  expect(snap.model.default_model).toBe("grok-4.7");
  expect(snap.model.default_pinned).toBe(true);
  expect(snap.model.thread).toBe("grok-4.7");
  expect(snap.model.thread_source).toBe("observed");
  expect(snap.model.last_turn).toBeNull();
  expect(snap.model.modes.find(m => m.mode === "next_turn")?.applies).toBe("now");
  expect(formatWorkerModelLines("w-grok-main", snap.model).join("\n")).toContain("harness default (grok-4.7 · pinned)");

  // 2. Old daemon lock lacking worker_model_grok fails closed in PortalActions & CLI.
  const startedAt = getCurrentProcessStartedAt() ?? at;
  const actions = new PortalActions(dataDir, new Set(["worker.set_model"]), Date.now, 1000, undefined, { agent_id: OPERATOR, process_metadata: {} });
  cleanups.push(() => actions.close());
  const releaseOld = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: ["worker_model", "worker_model_claude", "worker_model_opencode"]
  }, systemProcessLiveness());
  expect(await actions.run("worker.set_model", {
    request_id: "grok-old-cap",
    args: { worker_id: "w-grok-main", model: "grok-4.6", mode: "next_turn", fence: snap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 409, body: { code: "daemon_upgrade_required" } });
  await expect(runCli(["server", "model", "w-grok-main", "grok-4.6", "--json"])).rejects.toThrow(/Restart the rooms server to enable live Grok model switching/);
  releaseOld();

  // 3. Live switch serialized with queued prompt behind pendingControlWrite, confirmed via _meta.model.Ok.
  const releaseLive = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: [...SERVER_CONTROL_CAPABILITIES]
  }, systemProcessLiveness());
  cleanups.push(() => releaseLive());
  const liveReq = await actions.run("worker.set_model", {
    request_id: "grok-live-1",
    args: { worker_id: "w-grok-main", model: "grok-4.6", mode: "next_turn", fence: snap.model.fence!, room_id: room.room_id }
  });
  expect(liveReq.status).toBe(200);
  expect(formatWorkerModelChangeResult((liveReq.body as { ok: true; result: Parameters<typeof formatWorkerModelChangeResult>[0] }).result))
    .toContain("switching thread to grok-4.6 now");

  // Trigger tick so set_model starts and pauses at gateMain, then submit a prompt while set_model is in flight.
  const tickPromise = daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")?.model?.change?.applying_phase === "control");
  await waitFor(() => readTraceJsonl(traceMain).some(m => m.method === "session/set_model"));
  const submitPromise = daemon.submit("w-grok-main", "hello after switch", "start_turn", "operator");
  await new Promise(r => setTimeout(r, 60));
  // Prompt MUST wait until set_model finishes (never sent concurrently!).
  const midTrace = readTraceJsonl(traceMain).map(m => m.method).filter(Boolean);
  expect(midTrace.filter(m => m === "session/prompt")).toHaveLength(0);
  // Release gate so set_model settles and the queued prompt drains sequentially.
  fs.writeFileSync(gateMain, "go");
  await tickPromise;
  await submitPromise;
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")?.model?.change?.status === "applied");
  await waitFor(() => readTraceJsonl(traceMain).some(m => m.method === "session/prompt"));
  const methods = readTraceJsonl(traceMain).map(m => m.method).filter(Boolean);
  expect(methods.indexOf("session/set_model")).toBeLessThan(methods.indexOf("session/prompt"));
  snap = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")!;
  expect(snap.model.thread).toBe("grok-4.6");
  expect(snap.model.last_turn).toBeNull();
  expect(snap.model.change?.applied_evidence).toBe("thread_settings");
  expect(snap.generation?.session_id).toBe("grok-sess-1");
  expect(fs.readFileSync(persistMain, "utf8").trim()).toBe("grok-4.6");

  // 4. restart_same_session explicit (grok-4.5) preserves session ID and persists grok-4.5;
  //    then restart_same_session reset (null) overrides persisted grok-4.5 back to verified default grok-4.7.
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")?.generation?.state === "idle");
  snap = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")!;
  requestWorkerModelChange(store, {
    worker_id: "w-grok-main", model: "grok-4.5", mode: "restart_same_session",
    fence: snap.model.fence!, request_id: "grok-restart-exp", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main");
    return w?.generation?.generation === 2 && w.generation.state === "idle" && w.model.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")!;
  expect(snap.generation?.session_id).toBe("grok-sess-1");
  expect(snap.model.thread).toBe("grok-4.5");
  expect(snap.model.configured).toBe("grok-4.5");
  expect(snap.model.change?.applied_evidence).toBe("startup");
  expect(fs.readFileSync(persistMain, "utf8").trim()).toBe("grok-4.5");

  requestWorkerModelChange(store, {
    worker_id: "w-grok-main", model: null, mode: "restart_same_session",
    fence: snap.model.fence!, request_id: "grok-restart-reset", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main");
    return w?.generation?.generation === 3 && w.generation.state === "idle" && w.model.change?.status === "applied";
  });
  snap = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-main")!;
  expect(snap.generation?.session_id).toBe("grok-sess-1");
  expect(snap.model.thread).toBe("grok-4.7");
  expect(snap.model.configured).toBeNull();
  expect(snap.model.change?.applied_evidence).toBe("startup");
  expect(fs.readFileSync(persistMain, "utf8").trim()).toBe("grok-4.7");

  // 5. Empty `{}` ack from session/set_model fails, reverts spec, clears stale thread, quarantines, and rejects queued prompts.
  const traceEmpty = path.join(roomDir, "grok-empty.jsonl");
  store.addWorker(grokSpec("w-grok-empty", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceEmpty },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(GROK_MODELS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "grok-4.7" },
      { name: "FIXTURE_SET_MODEL_EMPTY_ACK", from: "literal", value: "1" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-sess-empty" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-grok-empty")?.model?.choices.length === 3);
  const emptySnap = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-empty")!;
  requestWorkerModelChange(store, {
    worker_id: "w-grok-empty", model: "grok-4.6", mode: "next_turn",
    fence: emptySnap.model.fence!, request_id: "grok-empty-fail", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-grok-empty")?.hold_reason === "protocol_error");
  const afterEmpty = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-empty")!;
  expect(afterEmpty.model.change?.status).toBe("failed");
  expect(afterEmpty.model.configured).toBeNull();
  expect(afterEmpty.model.thread).toBeNull();
  expect(afterEmpty.model.thread_source).toBe("unknown");
  await expect(daemon.submit("w-grok-empty", "must not run", "start_turn", "operator")).rejects.toThrow();
  expect(readTraceJsonl(traceEmpty).filter(m => m.method === "session/prompt")).toHaveLength(0);

  // 6. Timeout on session/set_model fails, reverts spec, clears stale thread, quarantines with zero replay.
  const traceHang = path.join(roomDir, "grok-hang.jsonl");
  store.addWorker(grokSpec("w-grok-hang", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceHang },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(GROK_MODELS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "grok-4.7" },
      { name: "FIXTURE_SET_MODEL_HANG", from: "literal", value: "1" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-sess-hang" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-grok-hang")?.model?.choices.length === 3);
  const hangSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-hang")!;
  requestWorkerModelChange(store, {
    worker_id: "w-grok-hang", model: "grok-4.6", mode: "next_turn",
    fence: hangSnap.model.fence!, request_id: "grok-hang-fail", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-grok-hang")?.hold_reason === "protocol_error");
  const afterHang = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-hang")!;
  expect(afterHang.model.change?.status).toBe("failed");
  expect(afterHang.model.configured).toBeNull();
  expect(afterHang.model.thread).toBeNull();
  expect(afterHang.model.thread_source).toBe("unknown");
  expect(readTraceJsonl(traceHang).filter(m => m.method === "session/set_model")).toHaveLength(1);

  // 7. Resumed Grok without init default never derives default from resumed currentModelId, sends ZERO set_model on resume,
  //    refuses unproved live/same-session reset, and allows restart_fresh reset with zero wire write & no fabricated thread.
  const traceUnproved = path.join(roomDir, "grok-unproved.jsonl");
  const persistUnproved = path.join(roomDir, "grok-unproved.model");
  fs.writeFileSync(persistUnproved, "grok-4.6");
  store.addWorker(grokSpec("w-grok-resumed", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceUnproved },
      { name: "FIXTURE_MODEL_PERSIST", from: "literal", value: persistUnproved },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(GROK_MODELS) },
      { name: "FIXTURE_OMIT_INIT_DEFAULT", from: "literal", value: "1" },
      { name: "FIXTURE_OMIT_CURRENT_MODEL", from: "literal", value: "1" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-sess-resumed" }
    ]
  }), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-grok-resumed", generation: 1, pid: null, process_started_at: null, pgid: null,
    session_id: "grok-sess-resumed", state: "idle", started_at: at
  });
  store.endGeneration("w-grok-resumed", 1, at, { reason: "stopped" });
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-resumed");
    return w?.generation?.generation === 2 && w.generation.state === "idle" && w.model.choices.length === 3;
  });
  const resumedSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-resumed")!;
  expect(resumedSnap.model.thread).toBe("grok-4.6");
  expect(resumedSnap.model.default_model).toBeNull();
  expect(readTraceJsonl(traceUnproved).filter(m => m.method === "session/set_model")).toHaveLength(0);
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-grok-resumed", model: null, mode: "next_turn",
    fence: resumedSnap.model.fence!, request_id: "grok-unproved-live", actor: OPERATOR, at
  })).toThrow(/default model is verified/);
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-grok-resumed", model: null, mode: "restart_same_session",
    fence: resumedSnap.model.fence!, request_id: "grok-unproved-same", actor: OPERATOR, at
  })).toThrow(/default model is verified/);

  // restart_fresh reset succeeds with zero set_model write and does not fabricate thread when session/new omits currentModelId.
  requestWorkerModelChange(store, {
    worker_id: "w-grok-resumed", model: null, mode: "restart_fresh",
    fence: resumedSnap.model.fence!, request_id: "grok-unproved-fresh", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-resumed");
    return w?.generation?.generation === 3 && w.generation.state === "idle" && w.model.change?.status === "applied";
  });
  const afterFresh = readServerWorkers(store.db).find(x => x.worker_id === "w-grok-resumed")!;
  expect(afterFresh.model.configured).toBeNull();
  expect(afterFresh.model.thread).toBeNull();
  expect(afterFresh.model.thread_source).toBe("unknown");
  expect(afterFresh.model.change?.applied_evidence).toBe("config_cleared");
  expect(formatWorkerModelLines("w-grok-resumed", afterFresh.model).join("\n")).toContain("configuration cleared; thread model unknown");
  expect(readTraceJsonl(traceUnproved).filter(m => m.method === "session/set_model")).toHaveLength(0);
});

test("managed Antigravity ACP proves compound model+thinking via fresh post-write config_option_update, rejects stale/foreign/mismatched updates with quarantine, never derives default from resume, and preserves auth & capability gates", async () => {
  const { dataDir, homeDir, roomDir, serverRoot, paths, store } = makeRoot();
  const at = new Date().toISOString();
  const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => service.close());
  const room = service.joinPath({ context_path: roomDir, agent_id: "codex:wk" });

  const adapter = new AntigravityAdapter({
    command: process.execPath,
    argsPrefix: [AGY_FIXTURE],
    startTimeoutMs: 5_000,
    requestTimeoutMs: 300
  });
  const daemon = new Server({
    store,
    adapters: { antigravity: adapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());

  // 1. Fresh boot proves default_model from session/new and switches compound + non-compound models live.
  const traceMain = path.join(roomDir, "agy-main.jsonl");
  store.addWorker(antigravitySpec("w-agy-main", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceMain },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(AGY_MODELS) },
      { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "gemini-4-neon-high" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "agy-sess-1" }
    ]
  }), OPERATOR, at);
  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-main")?.model?.choices.length === 3);
  let snap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-main")!;
  expect(snap.model.supported).toBe(true);
  expect(snap.model.default_model).toBe("gemini-4-neon-high");
  expect(snap.model.default_pinned).toBe(true);
  expect(snap.model.thread).toBe("gemini-4-neon-high");
  expect(snap.model.last_turn).toBeNull();
  expect(snap.model.modes.find(m => m.mode === "next_turn")?.applies).toBe("now");

  // Capability gate: old daemon lacking worker_model_antigravity fails closed.
  const startedAt = getCurrentProcessStartedAt() ?? at;
  const actions = new PortalActions(dataDir, new Set(["worker.set_model"]), Date.now, 1000, undefined, { agent_id: OPERATOR, process_metadata: {} });
  cleanups.push(() => actions.close());
  const releaseOld = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: ["worker_model", "worker_model_claude", "worker_model_opencode", "worker_model_grok"]
  }, systemProcessLiveness());
  expect(await actions.run("worker.set_model", {
    request_id: "agy-old-cap",
    args: { worker_id: "w-agy-main", model: "gemini-4-carbon-medium", mode: "next_turn", fence: snap.model.fence!, room_id: room.room_id }
  })).toMatchObject({ status: 409, body: { code: "daemon_upgrade_required" } });
  releaseOld();

  const releaseLive = acquireOwnerLock(paths.lock, {
    pid: process.pid, process_started_at: startedAt, socket_path: paths.legacySocket,
    capabilities: [...SERVER_CONTROL_CAPABILITIES]
  }, systemProcessLiveness());
  cleanups.push(() => releaseLive());

  // Live compound switch (model + thought_level) confirmed by fresh post-write config_option_update.
  expect((await actions.run("worker.set_model", {
    request_id: "agy-live-compound",
    args: { worker_id: "w-agy-main", model: "gemini-4-carbon-medium", mode: "next_turn", fence: snap.model.fence!, room_id: room.room_id }
  })).status).toBe(200);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-main")?.model?.change?.status === "applied");
  snap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-main")!;
  expect(snap.model.thread).toBe("gemini-4-carbon-medium");
  expect(snap.model.last_turn).toBeNull();
  expect(snap.model.change?.applied_evidence).toBe("thread_settings");
  expect(snap.generation?.session_id).toBe("agy-sess-1");

  // Live non-compound orchestrator model switch.
  requestWorkerModelChange(store, {
    worker_id: "w-agy-main", model: "gemini-pro-orchestrator-neon", mode: "next_turn",
    fence: snap.model.fence!, request_id: "agy-live-orch", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-main")?.model?.change?.request_id === "agy-live-orch" &&
    readServerWorkers(store.db).find(x => x.worker_id === "w-agy-main")?.model?.change?.status === "applied");
  snap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-main")!;
  expect(snap.model.thread).toBe("gemini-pro-orchestrator-neon");

  // 2. Stale pre-write update + foreign-session update + `{}` alone MUST FAIL and quarantine.
  const traceStale = path.join(roomDir, "agy-stale.jsonl");
  store.addWorker(antigravitySpec("w-agy-stale", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceStale },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(AGY_MODELS) },
      { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "gemini-4-neon-high" },
      { name: "FIXTURE_STALE_UPDATE", from: "literal", value: "1" },
      { name: "FIXTURE_SET_MODEL_FOREIGN_UPDATE", from: "literal", value: "1" },
      { name: "FIXTURE_SET_MODEL_NO_UPDATE", from: "literal", value: "1" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "agy-sess-stale" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-stale")?.model?.choices.length === 3);
  const staleSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-stale")!;
  requestWorkerModelChange(store, {
    worker_id: "w-agy-stale", model: "gemini-4-carbon-medium", mode: "next_turn",
    fence: staleSnap.model.fence!, request_id: "agy-stale-fail", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-stale")?.hold_reason === "protocol_error");
  const afterStale = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-stale")!;
  expect(afterStale.model.change?.status).toBe("failed");
  expect(afterStale.model.configured).toBeNull();
  expect(afterStale.model.thread).toBeNull();
  expect(afterStale.model.thread_source).toBe("unknown");

  // 3. Matching model but WRONG thought_level in config_option_update MUST FAIL and quarantine.
  const traceWrongThought = path.join(roomDir, "agy-wrong-thought.jsonl");
  store.addWorker(antigravitySpec("w-agy-thought", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceWrongThought },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(AGY_MODELS) },
      { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "gemini-4-neon-high" },
      { name: "FIXTURE_SET_MODEL_UPDATE_OVERRIDE", from: "literal", value: JSON.stringify({ model: "gemini-4-carbon", thought_level: "high" }) },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "agy-sess-thought" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-thought")?.model?.choices.length === 3);
  const thoughtSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-thought")!;
  requestWorkerModelChange(store, {
    worker_id: "w-agy-thought", model: "gemini-4-carbon-medium", mode: "next_turn",
    fence: thoughtSnap.model.fence!, request_id: "agy-thought-fail", actor: OPERATOR, at
  });
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-thought")?.hold_reason === "protocol_error");
  const afterThought = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-thought")!;
  expect(afterThought.model.change?.status).toBe("failed");
  expect(afterThought.model.change?.error).toContain("thought_level=high");
  expect(afterThought.model.configured).toBeNull();
  expect(afterThought.model.thread).toBeNull();

  // 4. Resumed Antigravity session NEVER derives default_model from resumed currentModelId,
  //    sends ZERO set_model on ordinary unpinned resume, enforces explicit restart_same_session,
  //    refuses unproved live/same-session reset, and allows restart_fresh reset with zero wire write.
  const traceResumed = path.join(roomDir, "agy-resumed.jsonl");
  store.addWorker(antigravitySpec("w-agy-resumed", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceResumed },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(AGY_MODELS) },
      { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "gemini-4-neon-high" },
      { name: "FIXTURE_RESUME_MODEL", from: "literal", value: "gemini-4-carbon-medium" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "agy-sess-resumed" }
    ]
  }), OPERATOR, at);
  store.recordGeneration({
    worker_id: "w-agy-resumed", generation: 1, pid: null, process_started_at: null, pgid: null,
    session_id: "agy-sess-resumed", state: "idle", started_at: at
  });
  store.endGeneration("w-agy-resumed", 1, at, { reason: "stopped" });
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-resumed");
    return w?.generation?.generation === 2 && w.generation.state === "idle" && w.model.choices.length === 3;
  });
  let resSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-resumed")!;
  expect(resSnap.model.thread).toBe("gemini-4-carbon-medium");
  expect(resSnap.model.default_model).toBeNull();
  expect(readTraceJsonl(traceResumed).filter(m => m.method === "session/set_model")).toHaveLength(0);
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-agy-resumed", model: null, mode: "next_turn",
    fence: resSnap.model.fence!, request_id: "agy-unproved-live", actor: OPERATOR, at
  })).toThrow(/default model is verified/);
  expect(() => requestWorkerModelChange(store, {
    worker_id: "w-agy-resumed", model: null, mode: "restart_same_session",
    fence: resSnap.model.fence!, request_id: "agy-unproved-same", actor: OPERATOR, at
  })).toThrow(/default model is verified/);

  // Explicit restart_same_session enforces session/set_model before ready while preserving session ID.
  requestWorkerModelChange(store, {
    worker_id: "w-agy-resumed", model: "gemini-pro-orchestrator-neon", mode: "restart_same_session",
    fence: resSnap.model.fence!, request_id: "agy-same-exp", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-resumed");
    return w?.generation?.generation === 3 && w.generation.state === "idle" && w.model.change?.status === "applied";
  });
  resSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-resumed")!;
  expect(resSnap.generation?.session_id).toBe("agy-sess-resumed");
  expect(resSnap.model.thread).toBe("gemini-pro-orchestrator-neon");
  expect(resSnap.model.default_model).toBeNull();
  expect(readTraceJsonl(traceResumed).filter(m => m.method === "session/set_model")).toHaveLength(1);

  // Fresh reset clears spec.model with zero extra set_model write and discovers default from session/new.
  requestWorkerModelChange(store, {
    worker_id: "w-agy-resumed", model: null, mode: "restart_fresh",
    fence: resSnap.model.fence!, request_id: "agy-fresh-reset", actor: OPERATOR, at
  });
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => {
    const w = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-resumed");
    return w?.generation?.generation === 4 && w.generation.state === "idle" && w.model.change?.status === "applied";
  });
  resSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-resumed")!;
  expect(resSnap.model.configured).toBeNull();
  expect(resSnap.model.thread).toBe("gemini-4-neon-high");
  expect(resSnap.model.default_model).toBe("gemini-4-neon-high");
  expect(readTraceJsonl(traceResumed).filter(m => m.method === "session/set_model")).toHaveLength(1);

  // 5. Auth gate preserved: invalid Antigravity settings still hold wrong_auth_mode without spawning.
  const agySettingsDir = path.join(homeDir, ".gemini", "antigravity-cli");
  fs.mkdirSync(agySettingsDir, { recursive: true });
  fs.writeFileSync(path.join(agySettingsDir, "settings.json"), JSON.stringify({ modelProvider: "vertex" }));
  const traceAuth = path.join(roomDir, "agy-auth.jsonl");
  store.addWorker(antigravitySpec("w-agy-auth", roomDir, {
    model: "gemini-4-carbon-medium",
    env: [{ name: "FIXTURE_TRACE", from: "literal", value: traceAuth }]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-auth")?.hold_reason === "wrong_auth_mode");
  expect(fs.existsSync(traceAuth)).toBe(false);
});

test("ACP enforces configured pins fail-closed on empty/omitted/missing catalog, skips no-op set_model when session currentModelId matches pin, and vetoes contradictory config_option_updates in both orders on live and startup", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const grokHome = path.join(roomDir, "grok-home");
  fs.mkdirSync(grokHome, { recursive: true });

  const grokAdapter = new GrokAdapter({
    command: process.execPath, argsPrefix: [GROK_FIXTURE], home: grokHome,
    startTimeoutMs: 5_000, requestTimeoutMs: 350
  });
  const agyAdapter = new AntigravityAdapter({
    command: process.execPath, argsPrefix: [AGY_FIXTURE],
    startTimeoutMs: 5_000, requestTimeoutMs: 350
  });
  const daemon = new Server({
    store,
    adapters: { grok: grokAdapter, antigravity: agyAdapter },
    dataDir,
    stateDir: serverRoot.dir,
    processLiveness: systemProcessLiveness()
  });
  cleanups.push(() => daemon.shutdown());
  daemon.reconcileStartup();

  // 1a. Empty catalog with differing currentModelId MUST fail closed before ready (hold protocol_error, names configured ID + recovery, zero prompts).
  const traceEmptyCat = path.join(roomDir, "grok-empty-cat.jsonl");
  store.addWorker(grokSpec("w-pin-empty", roomDir, {
    model: "grok-4.6",
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceEmptyCat },
      { name: "FIXTURE_MODELS", from: "literal", value: "[]" },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "grok-4.7" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-pin-empty" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-pin-empty")?.hold_reason === "protocol_error");
  const heldEmpty = readServerWorkers(store.db).find(x => x.worker_id === "w-pin-empty")!;
  const heldEmptyExit = JSON.parse(store.latestGeneration("w-pin-empty")?.exit_json ?? "{}") as { error?: string };
  expect(heldEmpty.generation?.ended_at).not.toBeNull();
  expect(heldEmptyExit.error).toContain("grok-4.6");
  expect(heldEmptyExit.error).toContain("tt server resume w-pin-empty");
  expect(heldEmptyExit.error).toContain("separate worker");
  expect(heldEmptyExit.error).not.toMatch(/\bremove\b/i);
  await expect(daemon.submit("w-pin-empty", "must not run", "start_turn", "operator")).rejects.toThrow();
  expect(readTraceJsonl(traceEmptyCat).filter(m => m.method === "session/prompt")).toHaveLength(0);

  // 1b. Omitted catalog with absent currentModelId MUST fail closed before ready.
  const traceOmittedCat = path.join(roomDir, "grok-omitted-cat.jsonl");
  store.addWorker(grokSpec("w-pin-omitted", roomDir, {
    model: "grok-4.6",
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceOmittedCat },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-pin-omitted" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-pin-omitted")?.hold_reason === "protocol_error");
  const heldOmittedExit = JSON.parse(store.latestGeneration("w-pin-omitted")?.exit_json ?? "{}") as { error?: string };
  expect(heldOmittedExit.error).toContain("grok-4.6");
  expect(readTraceJsonl(traceOmittedCat).filter(m => m.method === "session/prompt")).toHaveLength(0);

  // 1c. Configured pin missing from non-empty catalog MUST fail closed before ready with clear hold naming pin + recovery.
  const traceMissingPin = path.join(roomDir, "grok-missing-pin.jsonl");
  store.addWorker(grokSpec("w-pin-missing", roomDir, {
    model: "grok-retired",
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceMissingPin },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(GROK_MODELS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "grok-4.7" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-pin-missing" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-pin-missing")?.hold_reason === "protocol_error");
  const heldMissingExit = JSON.parse(store.latestGeneration("w-pin-missing")?.exit_json ?? "{}") as { error?: string };
  expect(heldMissingExit.error).toContain("grok-retired");
  expect(heldMissingExit.error).toContain("tt server resume w-pin-missing");
  expect(readTraceJsonl(traceMissingPin).filter(m => m.method === "session/prompt")).toHaveLength(0);

  // 1d. Unpinned worker with empty catalog still starts cleanly with zero set_model writes.
  const traceUnpinned = path.join(roomDir, "grok-unpinned-empty.jsonl");
  store.addWorker(grokSpec("w-unpinned-empty", roomDir, {
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceUnpinned },
      { name: "FIXTURE_MODELS", from: "literal", value: "[]" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-unpinned-empty" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-unpinned-empty")?.generation?.state === "idle");
  expect(readTraceJsonl(traceUnpinned).filter(m => m.method === "session/set_model")).toHaveLength(0);

  // 2. No-op startup skip (F2): exact session-scoped currentModelId matching spec.model skips session/set_model on BOTH fresh and resumed sessions,
  //    proving Thread directly with zero writes and no Last turn claim.
  const traceFreshNoop = path.join(roomDir, "agy-fresh-noop.jsonl");
  store.addWorker(antigravitySpec("w-agy-noop", roomDir, {
    model: "gemini-4-neon-high",
    env: [
      { name: "FIXTURE_TRACE", from: "literal", value: traceFreshNoop },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(AGY_MODELS) },
      { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "gemini-4-neon-high" },
      { name: "FIXTURE_RESUME_MODEL", from: "literal", value: "gemini-4-neon-high" },
      { name: "FIXTURE_SET_MODEL_REJECT", from: "literal", value: "1" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "agy-noop-sess" }
    ]
  }), OPERATOR, at);
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-noop")?.generation?.state === "idle");
  let noopSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-noop")!;
  expect(noopSnap.model.thread).toBe("gemini-4-neon-high");
  expect(noopSnap.model.thread_source).toBe("observed");
  expect(noopSnap.model.last_turn).toBeNull();
  expect(readTraceJsonl(traceFreshNoop).filter(m => m.method === "session/set_model")).toHaveLength(0);

  // Resume with matching currentModelId also skips session/set_model (zero writes).
  store.requestRestart("w-agy-noop", false, OPERATOR, at);
  await daemon.tick();
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === "w-agy-noop")?.generation?.generation === 2 &&
    readServerWorkers(store.db).find(x => x.worker_id === "w-agy-noop")?.generation?.state === "idle");
  noopSnap = readServerWorkers(store.db).find(x => x.worker_id === "w-agy-noop")!;
  expect(noopSnap.model.thread).toBe("gemini-4-neon-high");
  expect(noopSnap.model.last_turn).toBeNull();
  expect(readTraceJsonl(traceFreshNoop).filter(m => m.method === "session/set_model")).toHaveLength(0);

  // 3a. Contradictory complete updates BEFORE `{}` on LIVE switch: [match, mismatch] AND [mismatch, match] both veto success,
  //     quarantine, fail/revert, clear Thread to unknown, and reject queued prompts.
  for (const [label, updates] of [
    ["match-then-mismatch", [{ model: "gemini-4-carbon", thought_level: "medium" }, { model: "gemini-4-carbon", thought_level: "low" }]],
    ["mismatch-then-match", [{ model: "gemini-4-carbon", thought_level: "low" }, { model: "gemini-4-carbon", thought_level: "medium" }]]
  ] as const) {
    const wid = `w-agy-live-${label}`;
    const traceFile = path.join(roomDir, `${wid}.jsonl`);
    store.addWorker(antigravitySpec(wid, roomDir, {
      env: [
        { name: "FIXTURE_TRACE", from: "literal", value: traceFile },
        { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(AGY_MODELS) },
        { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
        { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "gemini-4-neon-high" },
        { name: "FIXTURE_SET_MODEL_UPDATES", from: "literal", value: JSON.stringify(updates) },
        { name: "FIXTURE_SESSION_ID", from: "literal", value: `${wid}-sess` }
      ]
    }), OPERATOR, at);
    await daemon.tick();
    await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === wid)?.model?.choices.length === 3);
    const snap = readServerWorkers(store.db).find(x => x.worker_id === wid)!;
    requestWorkerModelChange(store, {
      worker_id: wid, model: "gemini-4-carbon-medium", mode: "next_turn",
      fence: snap.model.fence!, request_id: `req-${wid}`, actor: OPERATOR, at
    });
    await daemon.tick();
    await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === wid)?.hold_reason === "protocol_error");
    const after = readServerWorkers(store.db).find(x => x.worker_id === wid)!;
    expect(after.model.change?.status).toBe("failed");
    expect(after.model.change?.error).toContain("thought_level=low");
    expect(after.model.configured).toBeNull();
    expect(after.model.thread).toBeNull();
    expect(after.model.thread_source).toBe("unknown");
    await expect(daemon.submit(wid, "must not run", "start_turn", "operator")).rejects.toThrow();
    expect(readTraceJsonl(traceFile).filter(m => m.method === "session/set_model")).toHaveLength(1);
    expect(readTraceJsonl(traceFile).filter(m => m.method === "session/prompt")).toHaveLength(0);
  }

  // 3b. Contradictory complete updates BEFORE `{}` on STARTUP enforcement: both orders fail closed before ready!
  for (const [label, updates] of [
    ["match-then-mismatch", [{ model: "gemini-4-carbon", thought_level: "medium" }, { model: "gemini-4-carbon", thought_level: "low" }]],
    ["mismatch-then-match", [{ model: "gemini-4-carbon", thought_level: "low" }, { model: "gemini-4-carbon", thought_level: "medium" }]]
  ] as const) {
    const wid = `w-agy-boot-${label}`;
    const traceFile = path.join(roomDir, `${wid}.jsonl`);
    store.addWorker(antigravitySpec(wid, roomDir, {
      model: "gemini-4-carbon-medium",
      env: [
        { name: "FIXTURE_TRACE", from: "literal", value: traceFile },
        { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(AGY_MODELS) },
        { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
        { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "gemini-4-neon-high" },
        { name: "FIXTURE_SET_MODEL_UPDATES", from: "literal", value: JSON.stringify(updates) },
        { name: "FIXTURE_SESSION_ID", from: "literal", value: `${wid}-sess` }
      ]
    }), OPERATOR, at);
    await daemon.tick();
    await waitFor(() => readServerWorkers(store.db).find(x => x.worker_id === wid)?.hold_reason === "protocol_error");
    const after = readServerWorkers(store.db).find(x => x.worker_id === wid)!;
    const afterExit = JSON.parse(store.latestGeneration(wid)?.exit_json ?? "{}") as { error?: string };
    expect(after.generation?.ended_at).not.toBeNull();
    expect(afterExit.error).toContain("thought_level=low");
    expect(store.latestGeneration(wid)?.thread_model).toBeNull();
    expect(after.model.thread_source).toBe("configured");
    expect(readTraceJsonl(traceFile).filter(m => m.method === "session/prompt")).toHaveLength(0);
  }

  // 4. Operator-visible hold surfaces (F3 / #49825): rendered tt server status, tt chat summary, and portal snapshot
  //    MUST derive start_error + remedy from the typed pin_unavailable marker (naming configured model + resume + separate worker, NO remove),
  //    while generic protocol_error holds (e.g. contradictory startup update) stay generic!
  const statusService = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanups.push(() => statusService.close());
  statusService.joinPath({ context_path: roomDir, agent_id: "codex:observer" });

  // 4a. Rendered `tt server status` CLI output.
  const statusChunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { statusChunks.push(String(chunk)); return true; });
  await runCli(["server", "status"]);
  const statusOut = statusChunks.join("");
  const pinLineBlock = statusOut.slice(statusOut.indexOf("w-pin-empty"), statusOut.indexOf("w-pin-omitted"));
  expect(pinLineBlock).toContain('Configured model "grok-4.6" is unavailable in Grok\'s live model list.');
  expect(pinLineBlock).toContain('Restore "grok-4.6" and run tt server resume w-pin-empty');
  expect(pinLineBlock).toContain("separate worker");
  expect(pinLineBlock).not.toMatch(/\bremove\b/i);

  // 4b. Rendered `tt chat` headless summary (`routeHeadlessWorkers` + `formatHeadlessSummary`).
  const serverSnap = readServerSnapshot(dataDir);
  const routed = routeHeadlessWorkers(serverSnap, {
    membersForSession: () => [],
    memberAlive: () => false,
    roomForPath: () => ({ room_path: roomDir, room_id: statusService.peekRoomForPath({ context_path: roomDir }).room?.room_id ?? null })
  });
  const chatLines = headlessWhoLines(routed.workers, id => id);
  const pinChatLine = chatLines.find(line => line.startsWith("w-pin-empty "))!;
  expect(pinChatLine).toContain('Configured model "grok-4.6" is unavailable');
  expect(pinChatLine).toContain("tt server resume w-pin-empty");
  expect(pinChatLine).not.toMatch(/\bremove\b/i);

  // 4c. Rendered Portal snapshot (`buildPortalSnapshot`: held_worker need summary + pin_unavailable marker + worker remedy).
  const portalSnap = buildPortalSnapshot(statusService, serverSnap, OPERATOR, new Date());
  const pinNeed = portalSnap.needs.find(n => n.id === "held_worker:w-pin-empty")!;
  expect(pinNeed.pin_unavailable).toBe(true);
  expect(pinNeed.summary).toContain('Configured model "grok-4.6" is unavailable');
  expect(pinNeed.summary).toContain("tt server resume w-pin-empty");
  expect(pinNeed.summary).toContain("separate worker");
  expect(pinNeed.summary).not.toMatch(/\bremove\b/i);
  const pinWorker = portalSnap.workers.find(w => w.id === "w-pin-empty")!;
  expect(pinWorker.remedy).toContain('"grok-4.6"');
  expect(pinWorker.remedy).toContain("tt server resume w-pin-empty");
  expect(pinWorker.remedy).not.toMatch(/\bremove\b/i);

  // 4d. Generic protocol_error (contradictory startup update without pin_unavailable) stays generic on all surfaces!
  const genericNeed = portalSnap.needs.find(n => n.id === "held_worker:w-agy-boot-match-then-mismatch")!;
  expect(genericNeed.pin_unavailable).toBeUndefined();
  expect(genericNeed.summary).toBe("w-agy-boot-match-then-mismatch is held: protocol_error");
  const genericChatLine = chatLines.find(line => line.startsWith("w-agy-boot-match-then-mismatch "))!;
  expect(genericChatLine).toContain("Startup protocol request rejected (session/set_model)");
  expect(genericChatLine).toContain("Check tt server status and logs");

  // 4e. Repeated server boots (hold_boot_count >= 2) MUST NOT append `remove` via staleRemedy on marked pin_unavailable holds
  //     across rendered `tt server status`, chat, set-status, and portal, while unrelated stale holds keep their existing staleRemedy!
  store.db.prepare("UPDATE workers SET hold_boot_count = 3 WHERE worker_id IN ('w-pin-empty', 'w-agy-boot-match-then-mismatch')").run();
  statusChunks.length = 0;
  await runCli(["server", "status"]);
  const staleStatusOut = statusChunks.join("");
  const stalePinBlock = staleStatusOut.slice(staleStatusOut.indexOf("w-pin-empty"), staleStatusOut.indexOf("w-pin-omitted"));
  expect(stalePinBlock).toContain('Configured model "grok-4.6" is unavailable');
  expect(stalePinBlock).toContain("tt server resume w-pin-empty");
  expect(stalePinBlock).not.toMatch(/\bremove\b/i);
  const staleGenericBlock = staleStatusOut.slice(staleStatusOut.indexOf("w-agy-boot-match-then-mismatch"), staleStatusOut.indexOf("w-agy-boot-mismatch-then-match"));
  expect(staleGenericBlock).toContain("next:");
  expect(staleGenericBlock).toContain("remove");

  const staleServerSnap = readServerSnapshot(dataDir);
  const staleRouted = routeHeadlessWorkers(staleServerSnap, {
    membersForSession: () => [],
    memberAlive: () => false,
    roomForPath: () => ({ room_path: roomDir, room_id: statusService.peekRoomForPath({ context_path: roomDir }).room?.room_id ?? null })
  });
  const stalePinChat = headlessWhoLines(staleRouted.workers, id => id).find(line => line.startsWith("w-pin-empty "))!;
  expect(stalePinChat).toContain("tt server resume w-pin-empty");
  expect(stalePinChat).not.toMatch(/\bremove\b/i);
  const stalePortal = buildPortalSnapshot(statusService, staleServerSnap, OPERATOR, new Date());
  const stalePinNeed = stalePortal.needs.find(n => n.id === "held_worker:w-pin-empty")!;
  expect(stalePinNeed.summary).toContain("tt server resume w-pin-empty");
  expect(stalePinNeed.summary).not.toMatch(/\bremove\b/i);
  const stalePinWorker = stalePortal.workers.find(w => w.id === "w-pin-empty")!;
  expect(stalePinWorker.remedy).toContain("tt server resume w-pin-empty");
  expect(stalePinWorker.remedy).not.toMatch(/\bremove\b/i);
  // Unrelated generic hold still gets staleRemedy (unchanged).
  const staleGenericWorker = stalePortal.workers.find(w => w.id === "w-agy-boot-match-then-mismatch")!;
  expect(staleGenericWorker.remedy).toContain("remove");
});

const planEnv: ModelEnvironment = { available: true, members: [], blocked: () => null };
function planFleet() {
  const root = makeRoot();
  const { store, roomDir } = root;
  const at = new Date().toISOString();
  for (const id of ["idle", "keeper", "busy", "held", "stopped", "except", "pin"]) {
    store.addWorker(codexSpec(id, roomDir, {
      ...(id === "keeper" ? { keeper: { alias: "outside", remote_control: false } } : {}),
      ...(id === "pin" ? { model: "one", effort: "deep" } : {})
    }), OPERATOR, at);
    store.recordGeneration({ worker_id: id, generation: 1, pid: 20, pgid: 20, process_started_at: at,
      session_id: "saved-" + id, state: id === "busy" ? "busy" : "idle", started_at: at });
    store.updateGeneration(id, 1, { thread_model: "one", thread_model_source: "observed", thread_effort: "deep" });
    store.updateWorkerModelCatalog(id, { models: [
      { id: "one", label: "one", efforts: ["deep", "fast"], default_effort: "fast" },
      { id: "two", label: "two", efforts: ["fast"] }
    ], default_model: "one", fetched_at: at });
  }
  store.db.exec("UPDATE workers SET desired='stopped' WHERE worker_id='stopped'");
  store.hold("held", "protocol_error", at);
  const env: ModelEnvironment = { ...planEnv, members: ["a", "b"].flatMap(room => [
    { room, id: "member", harness: "codex", session: "saved-idle", keeper: false },
    { room, id: "external", harness: "codex", session: "outside", keeper: false }
  ]) };
  return { ...root, env, at };
}

test("model plans bind membership, pins and eligibility, queue once, and retry only failed targets", () => {
  const { store, env, at } = planFleet();
  const scope = { harness: "codex" } as const;
  const edit = { model: "two", except: ["except"] };
  const preview = previewModels(store, env, scope, edit);
  expect(preview.targets.filter(t => t.timing).map(t => t.worker)).toEqual(["busy", "idle", "keeper"]);
  expect(preview.targets.find(t => t.worker === "idle")?.rooms).toEqual(["a", "b"]);
  expect(preview.targets.find(t => t.worker === "pin")?.reason).toMatch(/Incompatible/);
  expect(preview.targets.find(t => t.worker === "external")?.reason).toMatch(/External/);
  const id = preview.confirmation!;
  const commit = () => applyModels(store, () => env, scope, edit, id, OPERATOR, at);
  expect(() => applyModels(store, () => planEnv, scope, edit, id, OPERATOR, at)).toThrow(/Preview changed/);
  store.updateGeneration("busy", 1, { session_id: "replacement" });
  expect(commit).toThrow(/Preview changed/);
  store.updateGeneration("busy", 1, { session_id: "saved-busy" });
  expect(store.workers().every(w => w.model_revision === 0)).toBe(true);
  const result = commit();
  expect(result.results.map(r => r.status)).toEqual(["queued", "queued", "queued"]);
  expect(commit()).toEqual(result);
  expect(store.worker("busy")?.model_revision).toBe(1);
  expect(store.worker("stopped")?.desired).toBe("stopped");
  expect(store.worker("held")?.model_revision).toBe(0);
  store.db.exec("UPDATE workers SET model_change_json=json_set(model_change_json,'$.status','failed') WHERE worker_id='busy'");
  expect(modelResults(store, id).results[0]!.status).toBe("failed");
  const retry = previewModels(store, env, scope, { ...edit, retry: id });
  expect(retry.targets.filter(t => t.timing).map(t => t.worker)).toEqual(["busy"]);
  expect(() => previewModels(store, env, scope, { model: "one", retry: id })).toThrow(/original/);
});

test("model plans support one axis, explicit reset, compound ACP proof and unknown effort", () => {
  const { store, at } = planFleet();
  const scope = { worker: "pin" };
  const first = (edit: Parameters<typeof previewModels>[3]) => previewModels(store, planEnv, scope, edit).targets[0]!;
  expect(first({ effort: null })).toMatchObject({ target_effort: "fast", target_model: "one", overrides: ["effort"] });
  expect(first({ model: "two", effort: null }).reason).toMatch(/unsupported/);
  expect(first({ model: "two", effort: "fast" }).overrides).toEqual(["model", "effort"]);
  expect(first({ effort: "imagined" }).reason).toMatch(/unsupported/);
  store.db.exec("UPDATE workers SET spec_json=json_set(spec_json,'$.harness','antigravity') WHERE worker_id='pin'");
  store.updateWorkerModelCatalog("pin", { models: [
    { id: "one", label: "one", base_model: "base", effort: "deep", efforts: ["deep", "fast"] },
    { id: "other", label: "other", base_model: "base", effort: "fast", efforts: ["deep", "fast"] }
  ], default_model: null, fetched_at: at });
  expect(first({ effort: "fast" }).target_model).toBe("other");
  expect(first({ effort: null }).reason).toMatch(/reset/);
});

test("model plans expose CLI inspection and fail closed without daemon capability", async () => {
  const { store, dataDir } = planFleet();
  const service = new TalkingStickService({ dataDir });
  service.close();
  expect(modelEnvironment(dataDir, true).members).toEqual([]);
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { chunks.push(String(chunk)); return true; });
  await runCli(["server", "models", "--harness", "codex", "--reset-effort", "--json"]);
  const preview = JSON.parse(chunks.join(""));
  expect(preview.confirmation).toBeNull();
  expect(preview.targets.find((t: {worker: string}) => t.worker === "idle").reason).toMatch(/running server/);
  expect(store.worker("idle")?.model_revision).toBe(0);
  await expect(runCli(["server", "models", "idle", "--harness", "codex"])).rejects.toThrow(/Choose/);
});

test("model plans use Codex advertised effort on the next turn only and require fresh confirmation", async () => {
  const { store, daemon, queue, at } = await codexPlanProbe();
  const id = queue({ effort: "high" });
  expect(readServerWorkers(store.db)[0]?.model.configured_effort).toBeNull();
  await daemon.submit("probe", "fast", "start_turn", "operator");
  await waitFor(() => modelResults(store, id).results[0]?.status === "applied");
  expect(readServerWorkers(store.db)[0]?.model).toMatchObject({ configured: null, configured_effort: "high", thread_effort: "high" });
  const reset = queue({ effort: null });
  await daemon.submit("probe", "ignore-effort", "start_turn", "operator");
  await waitFor(() => modelResults(store, reset).results[0]?.status === "failed");
  expect(readServerWorkers(store.db)[0]?.model.configured_effort).toBe("high");
  const both = queue({ model: SAMPLE_MODELS[1]!.model, effort: null });
  await daemon.submit("probe", "fast", "start_turn", "operator");
  await waitFor(() => modelResults(store, both).results[0]?.status === "applied");
  expect(readServerWorkers(store.db)[0]?.model).toMatchObject({ configured: SAMPLE_MODELS[1]!.model,
    configured_effort: null, thread_effort: "low" });
  const stale = queue({ effort: "high" });
  store.updateWorkerModelCatalog("probe", { models: [], default_model: null, fetched_at: at });
  await daemon.submit("probe", "fast", "start_turn", "operator");
  expect(modelResults(store, stale).results[0]?.status).toBe("failed");
  expect(store.latestGeneration("probe")?.generation).toBe(1);
});

test("model plans require a matching operator confirmation and preserve the queue across retries", async () => {
  const { modelsCommand } = await import("../src/cli/models.js");
  const { parseCommand } = await import("../src/cli/parser.js");
  const { store, env } = planFleet();
  const args = ["server", "models", "--harness", "codex", "--effort", "fast", "--except", "except"];
  const preview = modelsCommand(parseCommand(args), store, () => env, OPERATOR, true);
  if (!("confirmation" in preview) || !preview.confirmation) throw new Error("Missing preview");
  const confirm = parseCommand([...args, "--confirm", preview.confirmation]);
  expect(() => modelsCommand(confirm, store, () => env, OPERATOR, false)).toThrow(/operator/);
  const spec = store.worker("busy")!.spec_json;
  const result = modelsCommand(confirm, store, () => env, OPERATOR, true);
  expect(result).toMatchObject({ workers: ["busy", "idle", "keeper", "pin"] });
  expect(modelsCommand(confirm, store, () => env, OPERATOR, true)).toEqual(result);
  expect(store.worker("busy")!.spec_json).toBe(spec);
  expect(store.worker("busy")!.restart_next).toBe(0);
  expect(store.latestGeneration("busy")!.state).toBe("busy");
  expect(() => modelsCommand(parseCommand(["server", "models", "idle", "--model", "one", "--confirm", preview.confirmation!]),
    store, () => env, OPERATOR, true)).toThrow(/different request/);
});

test("model plans expire across generations without moving the pin, replaying input or starting a new session", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const trace = path.join(roomDir, "plan-resume.jsonl");
  const initial = codexSpec("resume", roomDir, { env: [
    { name: "FIXTURE_TRACE", from: "literal", value: trace },
    { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(SAMPLE_MODELS) }
  ] });
  const at = new Date().toISOString();
  store.addWorker(initial, OPERATOR, at);
  const server = () => new Server({ store, dataDir, stateDir: serverRoot.dir, processLiveness: systemProcessLiveness(),
    adapters: { codex: new CodexAdapter({ command: process.execPath, argsPrefix: [FIXTURE] }) } });
  let daemon = server();
  cleanups.push(() => daemon.shutdown());
  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db)[0]?.model.choices.length === 3);
  const scope = { worker: "resume" };
  const edit = { model: SAMPLE_MODELS[1]!.model };
  const preview = previewModels(store, planEnv, scope, edit);
  const id = preview.confirmation!;
  applyModels(store, () => planEnv, scope, edit, id, OPERATOR, at);
  await daemon.shutdown();
  daemon = server();
  daemon.reconcileStartup();
  await daemon.tick();
  await daemon.tick();
  expect(store.latestGeneration("resume")).toMatchObject({ generation: 2, session_id: preview.targets[0]!.session });
  expect(modelResults(store, id).results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("expired") });
  expect(JSON.parse(store.worker("resume")!.spec_json)).toEqual(initial);
  const methods = readTraceJsonl(trace).map(row => row.method);
  expect(methods.filter(m => m === "thread/start")).toHaveLength(1);
  expect(methods.filter(m => m === "thread/resume")).toHaveLength(1);
  expect(methods).not.toContain("turn/start");
});

test("model plans apply an advertised compound Antigravity effort on the current session once", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const trace = path.join(roomDir, "plan-acp.jsonl");
  const choices = [...AGY_MODELS, { modelId: "gemini-4-neon-low", name: "Neon (Low)" }];
  store.addWorker(antigravitySpec("compound", roomDir, { env: [
    { name: "FIXTURE_TRACE", from: "literal", value: trace },
    { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(choices) },
    { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
    { name: "FIXTURE_SESSION_ID", from: "literal", value: "plan-session" }
  ] }), OPERATOR, at);
  const daemon = new Server({ store, dataDir, stateDir: serverRoot.dir, processLiveness: systemProcessLiveness(),
    adapters: { antigravity: new AntigravityAdapter({ command: process.execPath, argsPrefix: [AGY_FIXTURE] }) } });
  cleanups.push(() => daemon.shutdown());
  daemon.reconcileStartup();
  await daemon.tick();
  const scope = { harness: "antigravity" } as const;
  const edit = { effort: "low" };
  const preview = previewModels(store, planEnv, scope, edit);
  const id = preview.confirmation!;
  expect(preview.targets[0]).toMatchObject({ target_model: "gemini-4-neon-low", snapshot: { thread_effort: "high" } });
  expect(previewModels(store, planEnv, scope, { effort: "medium" }).confirmation).toBeNull();
  applyModels(store, () => planEnv, scope, edit, id, OPERATOR, at);
  await daemon.tick();
  await daemon.tick();
  expect(modelResults(store, id).results[0]?.status).toBe("applied");
  expect(readServerWorkers(store.db)[0]?.model).toMatchObject({
    thread: "gemini-4-neon-low", configured: "gemini-4-neon-low", thread_effort: "low"
  });
  const writes = readTraceJsonl(trace).filter(row => row.method === "session/set_model");
  expect(writes).toHaveLength(1);
  expect(writes[0]?.params).toMatchObject({ sessionId: "plan-session", modelId: "gemini-4-neon-low" });
});

test("model plans reject ambiguous ownership even for a single worker", () => {
  const { store, env } = planFleet();
  store.updateGeneration("busy", 1, { session_id: "saved-idle" });
  expect(previewModels(store, env, { worker: "idle" }, { model: "two" })).toMatchObject({
    confirmation: null, targets: [{ reason: "Ambiguous session ownership" }]
  });
});

function queuedPlan() {
  const { store, env, at } = planFleet();
  const scope = { worker: "idle" };
  const edit = { model: "two" };
  const id = previewModels(store, env, scope, edit).confirmation!;
  applyModels(store, () => env, scope, edit, id, OPERATOR, at);
  const fence = () => previewModels(store, env, scope).targets[0]!.snapshot!.fence!;
  return { store, env, scope, id, at, fence };
}

test("a pending plan blocks a new preview and legacy replacement even with a fresh fence", () => {
  const { store, env, scope, id, at, fence } = queuedPlan();
  expect(previewModels(store, env, scope, { effort: "fast" })).toMatchObject({
    confirmation: null, targets: [{ reason: "Pending model change" }]
  });
  expect(() => requestWorkerModelChange(store, { worker_id: scope.worker, mode: "next_turn",
    model: "one", actor: OPERATOR, at, request_id: "replace", fence: fence() })).toThrow(/Cancel the confirmed change/);
  expect(modelResults(store, id).results).toEqual([{ worker: "idle", status: "queued", error: null }]);
});

test("cancelling a queued plan preserves a newer saved pin", () => {
  const { store, scope, at, fence } = queuedPlan();
  store.db.exec("UPDATE workers SET spec_json=json_set(spec_json,'$.model','one') WHERE worker_id='idle'");
  const before = store.worker("idle")!.spec_json;
  const cancelled = requestWorkerModelChange(store, { worker_id: scope.worker, mode: "cancel_queued",
    model: null, actor: OPERATOR, at, request_id: "cancel", fence: fence() });
  expect(cancelled.configured_model).toBe("one");
  expect(store.db.prepare("SELECT json_extract(detail,'$.reverted_to') AS pin FROM audit WHERE action='worker_model_cancelled'").get())
    .toMatchObject({ pin: "one" });
  expect(store.worker("idle")).toMatchObject({ spec_json: before, model_change_json: null });
});

test("a queued plan can be cancelled while its worker is busy; legacy and applying changes still wait", () => {
  const { store, scope, at, fence } = queuedPlan();
  const generation = store.latestGeneration(scope.worker)!.generation;
  store.updateGeneration(scope.worker, generation, { state: "busy" });
  const before = store.worker(scope.worker)!.spec_json;
  const cancelled = requestWorkerModelChange(store, { worker_id: scope.worker, mode: "cancel_queued",
    model: null, actor: OPERATOR, at, request_id: "cancel-busy", fence: fence() });
  expect(cancelled).toMatchObject({ mode: "cancel_queued", change: null });
  // Nothing was written to the worker: the saved spec is untouched.
  expect(store.worker(scope.worker)).toMatchObject({ spec_json: before, model_change_json: null });

  // A plan already on the wire stays uncancellable.
  const applying = queuedPlan();
  applying.store.db.exec("UPDATE workers SET model_change_json=json_set(model_change_json,'$.status','applying') WHERE worker_id='idle'");
  applying.store.updateGeneration("idle", applying.store.latestGeneration("idle")!.generation, { state: "busy" });
  expect(() => requestWorkerModelChange(applying.store, { worker_id: "idle", mode: "cancel_queued",
    model: null, actor: OPERATOR, at, request_id: "cancel-applying", fence: applying.fence() })).toThrow(/already being applied/);

  // A legacy queued request (no plan) still waits for an idle worker.
  const legacy = queuedPlan();
  legacy.store.db.exec("UPDATE workers SET model_change_json=json_remove(model_change_json,'$.plan') WHERE worker_id='idle'");
  legacy.store.updateGeneration("idle", legacy.store.latestGeneration("idle")!.generation, { state: "busy" });
  expect(() => requestWorkerModelChange(legacy.store, { worker_id: "idle", mode: "cancel_queued",
    model: null, actor: OPERATOR, at, request_id: "cancel-legacy", fence: legacy.fence() })).toThrow(/Worker is busy/);
});

test("model plan retry excludes otherwise eligible workers outside the failed set", () => {
  const { store, env, at } = planFleet();
  const scope = { harness: "codex" } as const;
  const edit = { model: "two", except: ["except"] };
  const id = previewModels(store, env, scope, edit).confirmation!;
  applyModels(store, () => env, scope, edit, id, OPERATOR, at);
  store.db.exec("UPDATE workers SET model_change_json=json_set(model_change_json,'$.status','failed') WHERE worker_id='busy'");
  // Even if the original exception is omitted, the retry cannot expand its scope.
  const retry = { model: "two", retry: id };
  const preview = previewModels(store, env, scope, retry);
  expect(preview.targets.find(t => t.worker === "except")?.reason).toBe("Outside outstanding failures");
  expect(applyModels(store, () => env, scope, retry, preview.confirmation!, OPERATOR, at).results.map(r => r.worker)).toEqual(["busy"]);
  expect(store.worker("except")?.model_revision).toBe(0);
});

async function codexPlanProbe(effort?: string, requestTimeoutMs?: number) {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const trace = path.join(roomDir, "probe.jsonl");
  const gate = path.join(roomDir, "complete");
  const at = new Date().toISOString();
  const models = SAMPLE_MODELS.map(m => ({ ...m, supportedReasoningEfforts: [
    { reasoningEffort: "high" }, { reasoningEffort: "low" }
  ], defaultReasoningEffort: "low" }));
  const catalogFile = path.join(roomDir, "catalog.json");
  store.addWorker(codexSpec("probe", roomDir, { effort, env: [
    { name: "FIXTURE_CATALOG", from: "literal", value: catalogFile },
    { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(models) },
    { name: "FIXTURE_TRACE", from: "literal", value: trace },
    { name: "FIXTURE_START_GATE", from: "literal", value: gate }
  ] }), OPERATOR, at);
  const server = () => new Server({ store, adapters: { codex: new CodexAdapter({ requestTimeoutMs, command: process.execPath, argsPrefix: [FIXTURE] }) },
    dataDir, stateDir: serverRoot.dir, processLiveness: systemProcessLiveness() });
  let daemon = server();
  cleanups.push(() => daemon.shutdown());
  daemon.reconcileStartup();
  await daemon.tick();
  await waitFor(() => readServerWorkers(store.db)[0]?.model.choices.length === 3);
  const scope = { worker: "probe" };
  const queue = (edit: Parameters<typeof applyModels>[3], env = planEnv) => {
    const id = previewModels(store, env, scope, edit).confirmation!;
    expect(id).toBeTruthy();
    applyModels(store, () => env, scope, edit, id, OPERATOR, at);
    return id;
  };
  const restart = async () => {
    await daemon.shutdown();
    daemon = server();
    daemon.reconcileStartup();
    await daemon.tick();
    await daemon.tick();
  };
  return { store, daemon, queue, restart, gate, trace, at, catalogFile, serverRoot };
}

test("Codex sends the confirmed effort on resume and the original pin on start", async () => {
  const { store, daemon, queue, trace, restart } = await codexPlanProbe("low");
  const session = store.latestGeneration("probe")!.session_id;
  const id = queue({ effort: "high" });
  await daemon.submit("probe", "fast", "start_turn", "operator");
  await waitFor(() => modelResults(store, id).results[0]?.status === "applied");
  await restart();
  const calls = readTraceJsonl(trace);
  expect(calls.filter(c => c.method === "thread/start")).toMatchObject([
    { params: { config: { model_reasoning_effort: "low" } } }
  ]);
  expect(calls.filter(c => c.method === "thread/resume")).toMatchObject([
    { params: { threadId: session, config: { model_reasoning_effort: "high" } } }
  ]);
  expect(calls.filter(c => c.method === "turn/start")).toHaveLength(1);
});

test.each(["spec", "rooms", "effort"])("model plan dispatch drift %s keeps ordinary input free of overrides", async drift => {
  const { store, daemon, queue, trace } = await codexPlanProbe();
  const session = store.latestGeneration("probe")!.session_id;
  // A room present at confirmation is absent when the daemon reads its own room inventory.
  const id = queue({ model: SAMPLE_MODELS[1]!.model, effort: "high" }, drift === "rooms"
    ? { ...planEnv, members: [{ room: "removed", session, harness: "codex", keeper: false, id: "member" }] } : planEnv);
  if (drift === "spec") store.db.exec("UPDATE workers SET spec_json=json_set(spec_json,'$.model','new-pin')");
  if (drift === "effort") store.updateGeneration("probe", 1, { thread_effort: "low" });
  const before = store.worker("probe")!.spec_json;
  await daemon.submit("probe", "fast", "start_turn", "operator");
  expect(modelResults(store, id).results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("expired") });
  expect(store.worker("probe")!.spec_json).toBe(before);
  const turns = readTraceJsonl(trace).filter(c => c.method === "turn/start");
  expect(turns).toHaveLength(1);
  expect(turns[0]!.params).not.toHaveProperty("effort");
  expect(turns[0]!.params).not.toHaveProperty("model");
});

test("Codex turn proof for a matching model without effort preserves a concurrent pin", async () => {
  const { store, daemon, queue, trace, gate } = await codexPlanProbe();
  const model = SAMPLE_MODELS[1]!.model;
  const id = queue({ model, effort: "high" });
  const pending = daemon.submit("probe", "defer-without-effort", "start_turn", "operator");
  await waitFor(() => readTraceJsonl(trace).some(c => c.method === "turn/start"));
  store.db.exec("UPDATE workers SET spec_json=json_set(spec_json,'$.model','concurrent-pin')");
  fs.writeFileSync(gate, "resume");
  await pending;
  const result = () => modelResults(store, id).results[0]!;
  await waitFor(() => ["failed", "applied"].includes(result().status));
  expect(store.latestGeneration("probe")!.thread_model).toBe(model);
  expect(result()).toMatchObject({ status: "failed", error: expect.stringContaining("requested effort") });
  expect(readServerWorkers(store.db)[0]!.model).toMatchObject({ configured: "concurrent-pin", configured_effort: null });
});

test("Codex rejects contradictory effort in turn proof even when the model matches", async () => {
  const { store, daemon, queue } = await codexPlanProbe();
  const id = queue({ model: SAMPLE_MODELS[1]!.model, effort: "high" });
  await daemon.submit("probe", "wrong-effort", "start_turn", "operator");
  const result = () => modelResults(store, id).results[0]!;
  await waitFor(() => ["failed", "applied"].includes(result().status));
  expect(result()).toMatchObject({ status: "failed", error: expect.stringContaining("requested effort") });
  expect(readServerWorkers(store.db)[0]!.model).toMatchObject({ configured: null, configured_effort: null,
    thread: SAMPLE_MODELS[1]!.model, thread_effort: "low" });
});

test("runtime catalogs: same Codex process reloads new IDs, refuses stale plans and keeps last good options offline", async () => {
  const { store, daemon, catalogFile, at } = await codexPlanProbe("low");
  const { requestCatalogRefresh } = await import("../src/server/worker-model.js");
  const { modelCompletions, formatModels } = await import("../src/cli/models.js");
  const scope = { worker: "probe" };
  const read = () => readServerWorkers(store.db)[0]!.model;
  const pick = () => modelCompletions({ line: "/model probe --model ", cursor: 21 }, [
    { worker_id: "probe", harness: "codex", model: read() }
  ])!;
  const before = read();
  const session = store.latestGeneration("probe");
  const old = previewModels(store, planEnv, scope, { effort: "high" });
  expect(old.confirmation).toBeTruthy();
  const edit = { model: "future/Orbit:2", effort: "Ultra+V2" };
  expect(pick().some(v => v.label === edit.model)).toBe(false);
  expect(previewModels(store, planEnv, scope, edit).confirmation).toBeNull();
  const reload = async (value: unknown, status = "fresh") => {
    fs.writeFileSync(catalogFile, JSON.stringify(value));
    requestCatalogRefresh(store, "probe", read().fence!);
    expect(read().catalog?.refresh_status).toBe("pending");
    await daemon.tick();
    await waitFor(() => read().catalog?.refresh_status === status);
  };
  await reload([{ model: edit.model, displayName: "Orbit", isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: edit.effort, displayName: "New depth" },
      { reasoningEffort: "quick" }, { reasoningEffort: "bad\u001b" }], defaultReasoningEffort: "quick" }]);
  expect(read().catalog?.digest).not.toEqual(before.catalog?.digest);
  expect(read().choices[0]?.settings?.[0]).toMatchObject({ kind: "ordered", writable: true,
    values: [{ id: edit.effort, label: "New depth" }, { id: "quick" }], default_id: "quick" });
  expect(pick().map(v => v.label)).toEqual([edit.model]);
  expect(read().configured_effort).toBe("low");
  expect(formatModels(previewModels(store, planEnv, scope))).toContain("missing effort pin");
  expect(() => requestCatalogRefresh(store, "probe", before.fence!)).toThrow(/changed/);
  expect(() => applyModels(store, () => planEnv, scope, old.edit, old.confirmation!, OPERATOR, at)).toThrow(/changed/);
  const current = read();
  for (const [failure, stage] of [[null, "rejected:-32601"], ["loop", "echo"], ["cycle", "cycle"],
    ["limit", "limit"], ["bad-cursor", "cursor"], ["malformed", "data"]] as const) {
    await reload(failure, "failed");
    expect(read().catalog?.refresh_error).toBe("Reload failed [model/list:" + stage + "]. Showing last known catalog.");
    expect(read().choices).toEqual(current.choices);
    expect(pick()).toEqual([]);
    expect(read().modes.find(m => m.mode === "next_turn")).toMatchObject({ enabled: false, reason: expect.stringContaining("stale") });
    expect(() => requestWorkerModelChange(store, { worker_id: "probe", mode: "next_turn",
      model: edit.model, actor: OPERATOR, at, request_id: "legacy", fence: read().fence! })).toThrow(/stale model catalog/);
    expect(read().catalog?.fetched_at).toBe(current.catalog?.fetched_at);
    expect(read().fence).toEqual(current.fence);
    expect(previewModels(store, planEnv, scope, edit).confirmation).toBeNull();
  }
  await reload([{ model: edit.model, displayName: "Renamed", isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: "quick" }, { reasoningEffort: edit.effort }] }]);
  const id = previewModels(store, planEnv, scope, edit).confirmation!;
  expect(id).toBeTruthy();
  applyModels(store, () => planEnv, scope, edit, id, OPERATOR, at);
  await daemon.submit("probe", "fast", "start_turn", "operator");
  await waitFor(() => modelResults(store, id).results[0]?.status === "applied");
  expect(read()).toMatchObject({ thread: edit.model, thread_effort: edit.effort, configured_effort: edit.effort });
  expect(store.latestGeneration("probe")).toMatchObject({ generation: session!.generation, session_id: session!.session_id, pid: session!.pid });
});

test("runtime catalogs: fleet draft expires on individual descriptor drift and account scope stays local", () => {
  const { store, env, at } = planFleet();
  const scope = { harness: "codex" } as const;
  const edit = { effort: "fast" };
  const a = JSON.parse(store.worker("idle")!.model_catalog_json!);
  const b = JSON.parse(store.worker("busy")!.model_catalog_json!);
  const preview = () => previewModels(store, env, scope, edit);
  const old = preview().confirmation!;
  for (const change of [{ label: "Relabel" }, { efforts: ["fast", "deep"] }, { default_effort: "deep" }]) {
    store.updateWorkerModelCatalog("idle", { ...a, models: [{ ...a.models[0], ...change }, a.models[1]] });
    expect(preview().confirmation).not.toEqual(old);
    expect(() => applyModels(store, () => env, scope, edit, old, OPERATOR, at)).toThrow(/changed/);
  }
  store.updateWorkerModelCatalog("idle", { ...a, fetched_at: "later" });
  expect(preview().confirmation).toEqual(old);
  store.updateWorkerModelCatalog("idle", { ...a, account_binding: "other" });
  expect(preview().confirmation).not.toEqual(old);
  expect(JSON.parse(store.worker("busy")!.model_catalog_json!)).toEqual(b);
  expect(store.workers().every(w => w.model_revision === 0)).toBe(true);
});

test("runtime catalogs: session config updates publish ordered pairs and read-only unknown settings", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const at = new Date().toISOString();
  const trace = path.join(roomDir, "refresh-acp.jsonl");
  const next = {
    models: { availableModels: [...AGY_MODELS, { modelId: "gemini-4-neon-quiet", name: "Quiet" }] },
    configOptions: [
      { id: "thought_level", type: "select", name: "Thinking", currentValue: "high",
        options: [{ value: "quiet", name: "Soft" }, { value: "high", name: "Full" }] },
      { id: "future", type: "alien", name: "Surprise\u001b[31m", currentValue: "v",
        options: [{ value: "v", name: "Value" }] }
    ]
  };
  store.addWorker(antigravitySpec("compound", roomDir, { env: [
    { name: "FIXTURE_TRACE", from: "literal", value: trace },
    { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(AGY_MODELS) },
    { name: "FIXTURE_CONFIG_OPTIONS", from: "literal", value: JSON.stringify(AGY_CONFIG_OPTIONS) },
    { name: "FIXTURE_CATALOG_UPDATE", from: "literal", value: JSON.stringify(next) }
  ] }), OPERATOR, at);
  const daemon = new Server({ store, dataDir, stateDir: serverRoot.dir, processLiveness: systemProcessLiveness(),
    adapters: { antigravity: new AntigravityAdapter({ command: process.execPath, argsPrefix: [AGY_FIXTURE] }) } });
  cleanups.push(() => daemon.shutdown());
  daemon.reconcileStartup();
  await daemon.tick();
  const read = () => readServerWorkers(store.db)[0]!.model;
  const old = read();
  expect(old.choices[0]?.efforts).toEqual(["high"]);
  await daemon.submit("compound", "read catalog", "start_turn", "operator");
  await waitFor(() => read().choices.length === 4);
  expect(read().catalog!.digest).not.toBe(old.catalog!.digest);
  expect(read().choices[0]!.efforts).toEqual(["quiet", "high"]);
  expect(read().choices[0]!.settings![0]).toMatchObject({ label: "Thinking", values: [{ label: "Soft" }, { label: "Full" }] });
  expect(read().catalog?.settings.find(s => s.id === "future")).toMatchObject({ writable: false, kind: "unknown", current_id: "v" });
  expect(JSON.stringify(read())).not.toContain("\\u001b");
  expect(readTraceJsonl(trace).filter(row => row.method === "session/set_model")).toHaveLength(0);
  const { requestCatalogRefresh } = await import("../src/server/worker-model.js");
  expect(() => requestCatalogRefresh(store, "compound", read().fence!)).toThrow(/same-session/);
  expect(store.worker("compound")!.restart_next).toBe(0);
});

test("runtime catalogs: no ambiguous compound ID or unrecognized writable type", async () => {
  const { matchAcpModel, describeModel, capabilitiesFor } = await import("../src/server/adapters/catalog.js");
  expect(matchAcpModel("a-b-c", new Set(["a", "a-b"]), new Set(["b-c", "c"]))).toBeNull();
  expect(matchAcpModel("a-b", new Set(["a", "a-b"]), new Set(["b"]))).toBeNull();
  expect(matchAcpModel("a-b", new Set(["a"]), new Set(["c"]))).toBeNull();
  const described = describeModel({ id: "model", label: "M", efforts: ["z"], settings: [
    { id: "effort", kind: "unknown", default_id: null, label: "?", values: [{ id: "z", label: "Z" }], writable: true }
  ] }, capabilitiesFor("codex"));
  expect(described.settings![0]?.writable).toBe(false);
});

test("runtime catalogs: descriptor routing, inline target checks and CLI refresh authority", async () => {
  const { store, env } = planFleet();
  const { modelsCommand, modelCompletions } = await import("../src/cli/models.js");
  const { parseCommand } = await import("../src/cli/parser.js");
  const scope = { worker: "idle" };
  const catalog = JSON.parse(store.worker("idle")!.model_catalog_json!);
  store.db.exec("UPDATE workers SET spec_json=json_set(spec_json,'$.harness','grok') WHERE worker_id='idle'");
  store.updateWorkerModelCatalog("idle", { ...catalog, capabilities: {
    timing: "next_turn", reset: "unsupported", effort: "turn", refresh_mode: "live"
  } });
  const target = previewModels(store, env, scope, { effort: "fast" }).targets[0]!;
  expect(target).toMatchObject({ timing: "next_turn", target_effort: "fast", snapshot: { thread_effort: "deep" } });
  expect(previewModels(store, env, scope, { model: null }).confirmation).toBeNull();
  const worker = { worker_id: "idle", harness: "grok", model: target.snapshot! };
  const draft = "/model --harness grok --effort ";
  expect(modelCompletions({ line: draft, cursor: draft.length }, [worker])!.map(x => x.draft.line))
    .toEqual([draft + "deep ", draft + "fast "]);
  const expected = { worker_id: "idle", fence: worker.model.fence! };
  for (const delta of [{ worker_id: "busy" }, { fence: "stale" }, { room_id: "wrong" }, { keeper_inbox: "wrong" }]) {
    expect(() => previewModels(store, env, scope, { effort: "fast", expected: { ...expected, ...delta } })).toThrow(/membership/);
  }
  const args = parseCommand(["server", "models", "idle", "--refresh-catalog"]);
  expect(() => modelsCommand(args, store, () => env, OPERATOR, false)).toThrow(/operator/);
  expect(() => modelsCommand(args, store, () => ({ ...env, available: false }), OPERATOR, true)).toThrow(/upgrade/);
  expect(modelsCommand(args, store, () => env, OPERATOR, true)).toEqual({ status: "pending", worker_id: "idle" });
  expect(store.worker("idle")!.model_revision).toBe(0);
});

test("runtime catalogs: a picker never applies the old cursor to another value on refresh", async () => {
  const { createModelPicker } = await import("../src/cli/models.js");
  const { store, env } = planFleet();
  const scope = { worker: "idle" };
  const picker = createModelPicker();
  const line = "/model idle --model ";
  const choices = (text: string) => picker({ line: text, cursor: text.length }, [{
    worker_id: "idle", harness: "codex", model: previewModels(store, env, scope).targets[0]!.snapshot!
  }]);
  expect(choices(line)?.[0]?.label).toBe("one");
  const catalog = JSON.parse(store.worker("idle")!.model_catalog_json!);
  store.updateWorkerModelCatalog("idle", { ...catalog, models: catalog.models.reverse() });
  expect(choices(line)).toEqual([]);
  expect(choices(line + "t")?.[0]?.label).toBe("two");
  expect(() => previewModels(store, env, scope, { model: "one", future: "z" } as never)).toThrow(/Unsupported/);
});

async function accountProbe(holdInitial = false) {
  const { roomDir } = makeRoot();
  const trace = path.join(roomDir, "requests");
  const file = path.join(roomDir, "catalog");
  const accountFile = path.join(roomDir, "account");
  const set = (account: string | null, action?: "notify" | "unload") =>
    fs.writeFileSync(accountFile, JSON.stringify({ account, action }));
  const list = (id: string) => fs.writeFileSync(file, JSON.stringify(id === "hold" ? id : [{ model: id }]));
  set("first");
  list(holdInitial ? "hold" : "alpha");
  const adapter = new CodexAdapter({ command: process.execPath, argsPrefix: [FIXTURE] });
  const handle = await adapter.start(codexSpec("probe", roomDir, { env: [
    { name: "FIXTURE_ACCOUNT", from: "literal", value: accountFile },
    { name: "FIXTURE_CATALOG", from: "literal", value: file },
    { name: "FIXTURE_TRACE", from: "literal", value: trace }
  ] }), 1, () => {});
  cleanups.push(() => handle.stop(200));
  const catalogs: WorkerModelCatalog[] = [];
  handle.onEvent(e => { if (e.type === "model" && e.catalog) catalogs.push(e.catalog); });
  const count = (method: string) => readTraceJsonl(trace).filter(m => m.method === method).length;
  await waitFor(() => holdInitial ? count("model/list") === 1 : catalogs.length === 1);
  const release = () => fs.writeFileSync(file + ".release", "");
  return { handle, catalogs, set, list, release, count, file };
}

test("runtime catalogs: account notification invalidates options and late discovery cannot replace the new catalog", async () => {
  const { handle, catalogs, set, list, count, release } = await accountProbe(true);
  // Even a matching account/read must not suppress immediate notification invalidation.
  set("first", "notify");
  list("beta");
  expect(await handle.probe()).toBe("alive");
  await waitFor(() => catalogs.at(-1)?.models[0]?.id === "beta");
  expect(catalogs[0]).toMatchObject({ refresh_status: "stale", models: [] });
  set("first");
  release();
  await waitFor(() => count("config/read") === 2);
  await handle.probe(); // A response after the held discovery's final RPC.
  expect(catalogs).toHaveLength(2);
  expect(catalogs[1]!.models[0]!.id).toBe("beta");
});

test("runtime catalogs: a silent account switch on idle reload supersedes an outstanding list without a new discovery", async () => {
  const { handle, catalogs, set, list, release, count } = await accountProbe();
  list("hold");
  const pending = handle.refreshModelCatalog!();
  await waitFor(() => count("model/list") === 2);
  set("second", "unload");
  expect(await handle.probe()).toBe("alive");
  release();
  await expect(pending).rejects.toThrow(/superseded/);
  expect(catalogs.at(-1)).toMatchObject({ refresh_status: "stale", models: [] });
  set("second");
  list("beta");
  const fresh = await handle.refreshModelCatalog!();
  expect(fresh.account_binding).not.toEqual(catalogs[0]!.account_binding);
  expect(fresh.models.map(m => m.id)).toEqual(["beta"]);
  set(null);
  await expect(handle.refreshModelCatalog!()).rejects.toThrow(/Sign-in required/);
  expect(catalogs.at(-2)).toMatchObject({ refresh_status: "stale", models: [] });
  expect(catalogs.at(-1)).toMatchObject({ refresh_status: "pending", models: [] });
  expect(count("model/list")).toBe(3);
});

test("runtime catalogs: repeated idle ticks share one pending refresh", async () => {
  const { store, daemon, catalogFile, trace } = await codexPlanProbe();
  const { requestCatalogRefresh } = await import("../src/server/worker-model.js");
  const read = () => readServerWorkers(store.db)[0]!.model;
  const lists = () => readTraceJsonl(trace).filter(m => m.method === "model/list").length;
  const initial = lists();
  fs.writeFileSync(catalogFile, JSON.stringify("hold"));
  requestCatalogRefresh(store, "probe", read().fence!);
  await daemon.tick();
  await waitFor(() => lists() === initial + 1);
  await daemon.tick();
  await daemon.tick();
  expect(read().catalog?.refresh_status).toBe("pending");
  fs.writeFileSync(catalogFile + ".release", "");
  await waitFor(() => read().catalog?.refresh_status !== "pending");
  expect(lists()).toBe(initial + 1);
  expect(read().choices[0]?.id).toBe("held-model");
});

test("runtime catalogs: changing only the keeper inbox expires an already confirmed plan at dispatch", async () => {
  const { store, queue, daemon, trace } = await codexPlanProbe();
  const session = store.latestGeneration("probe")!.session_id;
  const membership = (inbox: string): ModelEnvironment => ({ ...planEnv, members: [
    { id: "keeper", room: "a", harness: "codex", session, keeper: true, inbox }
  ] });
  const id = queue({ effort: "high" }, membership("original"));
  vi.spyOn(await import("../src/server/model-members.js"), "modelEnvironment").mockReturnValue(membership("replacement"));
  await daemon.submit("probe", "fast", "start_turn", "operator");
  expect(modelResults(store, id).results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("expired") });
  expect(readTraceJsonl(trace).find(c => c.method === "turn/start")!.params).not.toHaveProperty("effort");
});

test("runtime catalogs: current setting echoes preserve a preview but descriptor and observed effort drift do not", () => {
  const { store, env } = planFleet();
  const catalog = JSON.parse(store.worker("idle")!.model_catalog_json!);
  const snapshot = (current: string, label = "Style") => {
    const setting = { id: "style", label, kind: "choice" as const, current_id: current,
      default_id: null, writable: false, values: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };
    store.updateWorkerModelCatalog("idle", { ...catalog, settings: [setting],
      models: [{ ...catalog.models[0], settings: [setting] }, catalog.models[1]] });
    return previewModels(store, env, { worker: "idle" }, { effort: "fast" });
  };
  const before = snapshot("a");
  expect(before.confirmation).toBeTruthy();
  const echo = snapshot("b");
  expect(echo.targets[0]!.snapshot!.catalog!.settings[0]!.current_id).toBe("b");
  expect(echo.confirmation).toBe(before.confirmation);
  expect(snapshot("b", "Changed").confirmation).not.toBe(before.confirmation);
  store.updateGeneration("idle", 1, { thread_effort: "fast" });
  expect(snapshot("b").confirmation).not.toBe(before.confirmation);
});

test("runtime catalogs: unsupported controls stay out of the picker and confirmation replay binds the displayed target", async () => {
  const { store, env, at } = planFleet();
  const { modelsCommand, modelCompletions } = await import("../src/cli/models.js");
  const { parseCommand } = await import("../src/cli/parser.js");
  const scope = { worker: "idle" };
  const catalog = JSON.parse(store.worker("idle")!.model_catalog_json!);
  const caps = { timing: "next_turn", effort: "unsupported", reset: "unsupported", refresh_mode: "live" };
  store.updateWorkerModelCatalog("idle", { ...catalog, capabilities: caps,
    models: [catalog.models[0], { ...catalog.models[1], applies_live: false }] });
  const snapshot = previewModels(store, env, scope).targets[0]!.snapshot!;
  expect(snapshot.choices[0]!.settings![0]!.writable).toBe(false);
  expect(snapshot.catalog!.reset_model).toBe(false);
  expect(previewModels(store, env, scope, { model: null }).targets[0]!.reason).toBe("Model reset unsupported");
  expect(previewModels(store, env, scope, { effort: "fast" }).confirmation).toBeNull();
  const choices = (line: string) => modelCompletions({ line, cursor: line.length }, [
    { worker_id: "idle", harness: "codex", model: snapshot }
  ])!;
  expect(choices("/model idle --model ").map(c => c.label)).toEqual(["one"]);
  expect(choices("/model idle --effort ")).toEqual([]);
  const args = parseCommand(["server", "models", "idle", "--future", "x"]);
  expect(() => modelsCommand(args, store, () => env, OPERATOR, true)).toThrow(/Unknown model option/);
  store.updateWorkerModelCatalog("idle", catalog);
  const fence = previewModels(store, env, scope).targets[0]!.snapshot!.fence!;
  const edit = { effort: "fast", expected: { worker_id: "idle", fence, room_id: "a" } };
  const id = previewModels(store, env, scope, edit).confirmation!;
  expect(id).toBeTruthy();
  applyModels(store, () => env, scope, edit, id, OPERATOR, at);
  expect(() => applyModels(store, () => env, scope, { ...edit, expected: { ...edit.expected, room_id: "b" } },
    id, OPERATOR, at)).toThrow(/different request/);
});

test("Codex catalog delivery: a listener throw cannot replace a fetched catalog with an empty failure", async () => {
  const { handle, catalogs, release } = await accountProbe(true);
  const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    handle.onEvent(event => {
      if (event.type === "model" && event.catalog?.models.length) throw new Error("private listener payload");
    });
    release();
    await waitFor(() => catalogs.length > 0);
    await handle.probe();
    expect(catalogs.map(c => c.models.length)).toEqual([1]);
    expect(warning).toHaveBeenCalledWith("Codex catalog delivery failed [publish].");
  } finally { warning.mockRestore(); }
});

test("Codex discovery distinguishes invalid data, paging, RPC rejection and missing login without raw responses", async () => {
  const { handle, catalogs, set, file } = await accountProbe();
  for (const [value, stage] of [["malformed", "model/list:data"], ["loop", "model/list:echo"],
    ["cycle", "model/list:cycle"], ["limit", "model/list:limit"], ["bad-cursor", "model/list:cursor"],
    [null, "model/list:rejected:-32601"]] as const) {
    fs.writeFileSync(file, JSON.stringify(value));
    set("first", "notify");
    const before = catalogs.length;
    await handle.probe();
    await waitFor(() => catalogs.length >= before + 2);
    expect(catalogs.at(-1)?.refresh_error).toBe("Model discovery failed [" + stage + "].");
  }
  set(null, "notify");
  await handle.probe();
  await waitFor(() => catalogs.at(-1)?.refresh_status === "pending");
  expect(catalogs.at(-1)?.refresh_error).toBe("Waiting for sign-in [account/read:auth].");
});

test("Codex catalog delivery retries a busy SQLite save without another model/list", async () => {
  const { store, daemon, trace, catalogFile, serverRoot } = await codexPlanProbe();
  const second = new ServerStore(serverPaths(serverRoot.dir).database);
  store.db.exec("PRAGMA busy_timeout=5");
  const saves = store.updateWorkerModelCatalog.bind(store);
  const attempts: string[] = [];
  const spy = vi.spyOn(store, "updateWorkerModelCatalog").mockImplementation((id, catalog) => {
    if (catalog.models[0]?.id !== "fresh") return saves(id, catalog);
    attempts.push(id);
    if (attempts.length !== 1) return saves(id, catalog);
    second.db.exec("BEGIN IMMEDIATE");
    try { saves(id, catalog); } finally { second.db.exec("ROLLBACK"); }
  });
  try {
    const { requestCatalogRefresh } = await import("../src/server/worker-model.js");
    const read = () => readServerWorkers(store.db)[0]!.model;
    fs.writeFileSync(catalogFile, JSON.stringify([{ model: "fresh" }]));
    requestCatalogRefresh(store, "probe", read().fence!);
    const lists = () => readTraceJsonl(trace).filter(m => m.method === "model/list").length;
    const before = lists();
    await daemon.tick();
    await waitFor(() => read().catalog?.refresh_status !== "pending");
    expect(read().catalog?.refresh_status).toBe("fresh");
    expect(attempts).toEqual(["probe", "probe"]);
    expect(lists()).toBe(before + 1);
  } finally { spy.mockRestore(); second.close(); }
});

test.each(["routing-before", "routing-crossed", "routing-during", "routing-transient"])(
  "Codex %s binds discovery to a verified account, recovering on the next authenticated probe", async mode => {
    const { roomDir } = makeRoot();
    const trace = path.join(roomDir, "rpc");
    const adapter = new CodexAdapter({ command: process.execPath, argsPrefix: [FIXTURE] });
    const handle = await adapter.start(codexSpec("probe", roomDir, { env: [
      { name: "FIXTURE_MODE", from: "literal", value: mode },
      { name: "FIXTURE_TRACE", from: "literal", value: trace }
    ] }), 1, () => {});
    cleanups.push(() => handle.stop(200));
    const catalogs: WorkerModelCatalog[] = [];
    handle.onEvent(e => { if (e.type === "model" && e.catalog) catalogs.push(e.catalog); });
    const calls = () => readTraceJsonl(trace).map(m => m.method).filter(m => m === "account/read" || m === "model/list");
    if (mode === "routing-transient") {
      await waitFor(() => catalogs.some(c => !!c.refresh_error?.includes("account/read:auth")));
      expect(catalogs.at(-1)).toMatchObject({ refresh_status: "pending", models: [] });
      await handle.probe();
    }
    await waitFor(() => catalogs.some(c => !!c.models.length));
    await handle.probe();
    const during = mode === "routing-during" || mode === "routing-transient";
    expect(calls()).toEqual(["account/read", ...(mode === "routing-crossed" ? ["account/read"] : []),
      "model/list", ...(during ? ["account/read", ...(mode === "routing-transient" ? ["account/read"] : []), "model/list"] : [])]);
    const valid = catalogs.filter(c => c.models.length);
    expect(valid).toHaveLength(1);
    expect(valid[0]?.account_binding).toMatch(/^[a-f0-9]{64}$/);
    expect(valid[0]?.models[0]?.id).toBe(during ? "list-2" : "list-1");
    expect(JSON.stringify(catalogs)).not.toContain("user-");
    if (mode === "routing-before") {
      const next = await handle.refreshModelCatalog!();
      expect(next.account_binding).not.toBe(valid[0]!.account_binding);
      expect(catalogs.at(-2)).toMatchObject({ models: [], refresh_status: "stale" });
    }
  });

test("Codex scheduled reload with no saved choices reports the stage and no cache", async () => {
  const { store, daemon, catalogFile } = await codexPlanProbe();
  fs.writeFileSync(catalogFile, JSON.stringify("malformed"));
  store.updateWorkerModelCatalog("probe", { models: [], default_model: null,
    fetched_at: new Date(0).toISOString(), refresh_status: "failed" });
  await daemon.tick();
  const read = () => readServerWorkers(store.db)[0]!.model;
  await waitFor(() => !!read().catalog?.refresh_error);
  expect(read().catalog?.refresh_error).toBe("Reload failed [model/list:data]. No cached catalog available.");
  expect(read().choices).toEqual([]);
});

test.each(["generation", "newer list", "exhausted"])("Codex busy retry is fenced and bounded: %s", async scenario => {
  const { store, daemon, catalogFile } = await codexPlanProbe();
  const handle = (daemon as unknown as { handles: Map<string, import("../src/server/adapter.js").WorkerHandle> }).handles.get("probe")!;
  const save = store.updateWorkerModelCatalog.bind(store);
  let attempts = 0;
  const spy = vi.spyOn(store, "updateWorkerModelCatalog").mockImplementation((id, catalog) => {
    if (catalog.models[0]?.id !== "blocked") return save(id, catalog);
    attempts++;
    throw Object.assign(new Error("private sqlite payload"), { code: "SQLITE_BUSY" });
  });
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    fs.writeFileSync(catalogFile, JSON.stringify([{ model: "blocked" }]));
    await handle.refreshModelCatalog!();
    if (scenario === "generation") {
      store.endGeneration("probe", handle.generation, new Date().toISOString(), {});
    } else if (scenario === "newer list") {
      fs.writeFileSync(catalogFile, JSON.stringify([{ model: "new" }]));
      await handle.refreshModelCatalog!();
    }
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(attempts).toBe(scenario === "exhausted" ? 2 : 1);
    expect(warn).toHaveBeenCalledWith("Model catalog save deferred [persist:busy].");
    if (scenario === "exhausted") expect(warn).toHaveBeenCalledWith("Model catalog save failed [persist:retry].");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private sqlite payload");
    if (scenario === "newer list") expect(readServerWorkers(store.db)[0]!.model.choices[0]?.id).toBe("new");
  } finally { spy.mockRestore(); warn.mockRestore(); }
});

test("Codex sign-in wait survives overdue ticks and the recovery probe owns the only discovery", async () => {
  const { dataDir, roomDir, serverRoot, store } = makeRoot();
  const trace = path.join(roomDir, "requests");
  const account = path.join(roomDir, "fixture-account");
  const count = (method: string) => readTraceJsonl(trace).filter(m => m.method === method).length;
  fs.writeFileSync(account, JSON.stringify({ account: null }));
  let now = Date.now();
  store.addWorker(codexSpec("probe", roomDir, { env: [
    { name: "FIXTURE_ACCOUNT", from: "literal", value: account },
    { name: "FIXTURE_TRACE", from: "literal", value: trace },
    { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify([{ model: "recovered" }]) }
  ] }), OPERATOR, new Date(now).toISOString());
  const adapter = new CodexAdapter({ command: process.execPath, argsPrefix: [FIXTURE] });
  const start = vi.spyOn(adapter, "start");
  const daemon = new Server({ store, adapters: { codex: adapter }, now: () => new Date(now),
    dataDir, stateDir: serverRoot.dir, processLiveness: systemProcessLiveness() });
  cleanups.push(() => daemon.shutdown());
  daemon.reconcileStartup();
  await daemon.tick();
  const handle = await start.mock.results[0]!.value;
  const refresh = vi.spyOn(handle, "refreshModelCatalog");
  const read = () => readServerWorkers(store.db)[0]!.model;
  now += 16 * 60_000;
  await daemon.tick();
  expect(read().catalog).toMatchObject({ refresh_status: "pending", refresh_error: "Waiting for sign-in [account/read:auth]." });
  expect(read().choices).toEqual([]);
  expect(count("model/list")).toBe(0);

  // The probe reports idle while this tick still holds the pending sign-in snapshot.
  // Treating it as an explicit request would supersede the probe's own discovery.
  fs.writeFileSync(account, JSON.stringify({ account: "fixture" }));
  await daemon.tick();
  expect(store.latestGeneration("probe")?.state).toBe("idle");
  expect(refresh).not.toHaveBeenCalled();
  await waitFor(() => read().catalog?.refresh_status === "fresh");
  expect(read().choices.map(c => c.id)).toEqual(["recovered"]);
  expect(count("model/list")).toBe(1);
  expect(count("turn/start")).toBe(0);
});

test.each(["idle", "explicit"])("Codex %s reload accepts a verified account after the probe deadline", async mode => {
  const { store, daemon, trace, catalogFile } = await codexPlanProbe();
  const { requestCatalogRefresh } = await import("../src/server/worker-model.js");
  const read = () => readServerWorkers(store.db)[0]!.model;
  const gate = catalogFile + ".account-hold";
  const lists = () => readTraceJsonl(trace).filter(m => m.method === "model/list").length;
  const before = lists();
  fs.writeFileSync(gate, "ok");
  fs.writeFileSync(catalogFile, JSON.stringify([{ model: "after-reload" }]));
  if (mode === "idle") {
    store.db.exec("UPDATE workers SET model_catalog_json=json_set(model_catalog_json,'$.fetched_at','2020-01-01T00:00:00Z')");
  } else {
    requestCatalogRefresh(store, "probe", read().fence!);
  }
  await daemon.tick();
  await waitFor(() => !fs.existsSync(gate));
  await new Promise(resolve => setTimeout(resolve, 2_250));
  await daemon.tick();
  expect(read().catalog?.refresh_status).not.toBe("failed");
  expect(lists()).toBe(before);
  fs.writeFileSync(gate + ".release", "");
  await waitFor(() => read().choices[0]?.id === "after-reload");
  expect(read().catalog?.refresh_status).toBe("fresh");
  expect(lists()).toBe(before + 1);
  const accounts = readTraceJsonl(trace).filter(m => m.method === "account/read");
  expect(accounts).toHaveLength(2);
  expect(accounts[1]!.params).toEqual({ refreshToken: false });
}, 15_000);

test("Codex reload timeout keeps stale choices, ignores late auth and waits for an explicit reload", async () => {
  const { store, daemon, catalogFile, trace } = await codexPlanProbe(undefined, 500);
  const { requestCatalogRefresh } = await import("../src/server/worker-model.js");
  const read = () => readServerWorkers(store.db)[0]!.model;
  const before = read();
  const gate = catalogFile + ".account-hold";
  fs.writeFileSync(gate, "missing");
  requestCatalogRefresh(store, "probe", before.fence!);
  await daemon.tick();
  await waitFor(() => read().catalog?.refresh_status === "failed");
  const failed = read();
  expect(failed.catalog?.refresh_error).toBe("Reload failed [account/read:timeout]. Showing last known catalog.");
  expect(failed.choices).toEqual(before.choices);
  expect(failed.catalog?.digest).toBe(before.catalog?.digest);
  expect(previewModels(store, planEnv, { worker: "probe" }, { effort: "high" }).confirmation).toBeNull();
  fs.writeFileSync(gate + ".release", "");
  await waitFor(() => readTraceJsonl(trace).some(m => m.releasedAccountRead));
  await daemon.tick();
  expect(read().catalog).toEqual(failed.catalog);
  expect(readTraceJsonl(trace).filter(m => m.method === "account/read")).toHaveLength(2);
  expect(store.latestGeneration("probe")?.state).toBe("idle");
  requestCatalogRefresh(store, "probe", failed.fence!);
  await daemon.tick();
  await waitFor(() => read().catalog?.refresh_status === "fresh");
  expect(readTraceJsonl(trace).filter(m => m.method === "account/read")).toHaveLength(3);
});

test("an account update during reload invalidates a delayed auth response before it can publish", async () => {
  const { handle, catalogs, set, file, list, count } = await accountProbe();
  const gate = file + ".account-hold";
  fs.writeFileSync(gate, "missing");
  const pending = handle.refreshModelCatalog!();
  await waitFor(() => !fs.existsSync(gate));
  set("second", "notify");
  list("beta");
  expect(await handle.probe()).toBe("alive");
  await waitFor(() => catalogs.at(-1)?.models[0]?.id === "beta");
  expect(catalogs.at(-1)?.account_binding).not.toBe(catalogs[0]!.account_binding);
  fs.writeFileSync(gate + ".release", "");
  await expect(pending).rejects.toThrow(/superseded/);
  expect(catalogs.at(-1)?.models[0]?.id).toBe("beta");
  expect(count("model/list")).toBe(2);
});

test.each(["startup", "probe"])("Codex %s keeps the two-second account deadline", async phase => {
  const { roomDir } = makeRoot();
  const trace = path.join(roomDir, "requests");
  const file = path.join(roomDir, "catalog");
  const gate = file + ".account-hold";
  const adapter = new CodexAdapter({ command: process.execPath, argsPrefix: [FIXTURE] });
  const start = async () => {
    const handle = await adapter.start(codexSpec("probe", roomDir, { env: [
      { name: "FIXTURE_MODE", from: "literal", value: "no-auth" },
      { name: "FIXTURE_CATALOG", from: "literal", value: file },
      { name: "FIXTURE_TRACE", from: "literal", value: trace }
    ] }), 1, () => {});
    cleanups.push(() => handle.stop(200));
    return handle;
  };
  const handle = phase === "probe" ? await start() : undefined;
  fs.writeFileSync(gate, "ok");
  // Release a valid reply well after the probe deadline but inside the reload window.
  const result = (handle ? handle.probe() : start()).catch(error => error);
  await waitFor(() => !fs.existsSync(gate));
  await new Promise(resolve => setTimeout(resolve, 2_450));
  fs.writeFileSync(gate + ".release", "");
  if (handle) {
    expect(await result).toBe("unknown");
    await waitFor(() => readTraceJsonl(trace).some(m => m.releasedAccountRead));
  } else {
    expect(await result).toMatchObject({ kind: "start_timeout", rpc: { method: "account/read", phase: "uncertain" } });
  }
  expect(readTraceJsonl(trace).some(m => m.method === "model/list")).toBe(false);
}, 15_000);

test("Codex model/list retains the longer catalog deadline", async () => {
  const { catalogs, release } = await accountProbe(true);
  await new Promise(resolve => setTimeout(resolve, 2_450));
  release();
  await waitFor(() => catalogs.length > 0);
  expect(catalogs[0]?.models[0]?.id).toBe("held-model");
}, 15_000);
