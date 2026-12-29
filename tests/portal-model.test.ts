import { changeRoomArchive } from "../src/room-archive.js";
import { ProtocolError } from "../src/errors.js";
import { deriveHumanCliIdentity } from "../src/identity.js";
import { PortalStream, type PortalStreamEnvelope } from "../src/portal/stream.js";
import { TalkingStickCommands } from "../src/commands.js";
import { closePortalRoom, retirePortalRoom, roomCloseFingerprint } from "../src/portal/room-management.js";
import { workerStartFingerprint } from "../src/portal/worker-removal.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { acquireOwnerLock } from "../src/server/daemon.js";
import { PortalActions } from "../src/portal/actions.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runCli } from "../src/cli-main.js";
import { resolveDatabasePath } from "../src/db.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { TalkingStickService } from "../src/service.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths, systemProcessLiveness } from "../src/server/run.js";
import { readRoomPresence, readServerSnapshot, readServerWorkers } from "../src/server/snapshot.js";
import { requestWorkerControl } from "../src/server/worker-control.js";
import { ServerStore } from "../src/server/state.js";

// Portal and CLI helpers check idleRoomTtlMs against wall time. Leave five
// minutes for later fixture events to occur before the helpers run.
const AT_MS = Date.now() - 5 * 60_000;
const AT = new Date(AT_MS).toISOString();
const OPERATOR = "human:operator";
const HOST = "fixture-host";
const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-portal-test-")));
  const dataDir = path.join(root, "data");
  const serverDir = path.join(root, "server");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir);
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", serverDir);
  vi.stubEnv("HOME", homeDir);
  const service = new TalkingStickService({
    dataDir, hostId: HOST, now: () => new Date(AT),
    processLivenessChecker: metadata => metadata.harness_pid === 401 || metadata.harness_pid === 409 ? "gone" : "alive"
  });
  cleanup.push(() => service.close());
  const makeRoomFolder = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    return dir;
  };
  return { service, dataDir, homeDir, makeRoomFolder };
}

function member(agent: string, pid: number) {
  return {
    session_kind: "harness_cli", harness_name: "claude", harness_session_id: "harness:" + agent,
    harness_pid: pid, harness_process_started_at: AT, host_id: HOST, harness_host_id: HOST
  };
}

function capture() {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
    chunks.push(String(chunk));
    return true;
  });
  return () => chunks.join("");
}

test("auth holds advise sign-in before resuming and transient holds still offer Resume", () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const folder = makeRoomFolder("auth-holds");
  service.joinPath({ agent_id: OPERATOR, context_path: folder });
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  for (const reason of ["auth_required", "wrong_auth_mode", "start_timeout", "auth_check_failed", "crash_loop"] as const) {
    store.addWorker({ worker_id: reason, harness: "claude", cwd: folder,
      permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
    store.hold(reason, reason, AT);
  }
  const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) },
    OPERATOR, new Date(AT));
  for (const reason of ["auth_required", "wrong_auth_mode"]) {
    expect(snapshot.needs.find(need => need.subject_id === reason)).toMatchObject({ actions: ["worker.resume"], hold: { reason } });
    const remedy = snapshot.workers.find(worker => worker.id === reason)?.remedy;
    expect(remedy).toContain("sign in to claude");
    expect(remedy).toContain(`; after signing in, run tt server resume ${reason}`);
  }
  for (const reason of ["start_timeout", "auth_check_failed", "crash_loop"]) {
    expect(snapshot.needs.find(need => need.subject_id === reason)?.actions).toEqual(["worker.resume"]);
  }
});

test("projects room, worker and keeper facts and ranks each kind of attention", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const alpha = makeRoomFolder("alpha");
  const movingPath = makeRoomFolder("moving");
  const movingRoom = service.openRoom({ context_path: movingPath }).room_id;
  service.beginRoomMove({ room_id: movingRoom, actor: OPERATOR, destination: makeRoomFolder("destination"),
    plan: { panes: [], workers: [] } });
  const beta = makeRoomFolder("beta");
  const pendingRoom = service.joinPath({ context_path: beta, agent_id: "grok:beta" }).room_id;
  const retainedGoal = service.addGoal({ room_id: pendingRoom, agent_id: "grok:beta", brief: "Keep work?", completion_criterion: "Decision" });
  service.leaveRoom({ room_id: pendingRoom, agent_id: "grok:beta" });
  service.joinPath({ context_path: beta, agent_id: "grok:beta", resume_if_idle: true });

  const room = service.joinPath({ context_path: alpha, agent_id: "claude:owner", process_metadata: member("owner", 100) }).room_id;
  for (const [id, pid] of [["busy", 200], ["held", 300], ["lost", 401], ["idle", 500]] as const) {
    service.joinPath({ context_path: alpha, agent_id: "claude:" + id, process_metadata: member(id, pid) });
  }
  service.joinPath({ context_path: alpha, agent_id: OPERATOR, process_metadata: { session_kind: "human_chat" } });
  await service.waitForTurn({ room_id: room, agent_id: "claude:owner", max_wait_ms: 0, auto_claim: true, allow_solo_claim: true });

  service.registerKeeper({ alias: "desk", agent_id: "codex:keeper", endpoint: {
    transport: "codex_queue", address: "fixture-keeper-session", secret: null,
    harness_session_id: "harness:fixture-keeper-session", host_id: HOST, pid: 777, process_started_at: AT
  } });
  service.setRoomKeeper({ room_id: room, agent_id: OPERATOR, alias: "desk" });
  service.saveRoomSet({ name: "sample", members: [{ canonical_path: alpha, room_id: room }, { canonical_path: beta, room_id: pendingRoom }] });
  service.setSetKeeper({ set_name: "sample", agent_id: OPERATOR, alias: "desk" });
  const shared = service.addSetGoal({ set_name: "sample", agent_id: OPERATOR, brief: "Ship both", completion_criterion: "Both green" });
  const goal = service.addGoal({ room_id: room, agent_id: OPERATOR, brief: "Ship alpha", completion_criterion: "Checks green", set_goal_id: shared.goal_id });
  const blocker = service.addBlocker({ room_id: room, agent_id: "claude:owner", body: "Choose a label\nMore detail" });
  service.sendMessage({ room_id: room, agent_id: "claude:owner", body: "Ready for review\nFull text stays in history" });

  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  for (const [id, pid, state] of [["busy", 200, "busy"], ["held", 300, "idle"], ["future", 600, "future-state"]] as const) {
    store.addWorker({ worker_id: id, harness: "claude", cwd: alpha, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
    store.recordGeneration({ worker_id: id, generation: 1, pid, process_started_at: AT, pgid: pid, session_id: id,
      state: state === "future-state" ? "idle" : state, started_at: AT });
    if (state === "future-state") store.db.prepare("UPDATE generations SET state = ? WHERE worker_id = ?").run(state, id);
  }
  store.hold("held", "crash_loop", AT);
  store.db.prepare("UPDATE generations SET turn_phase = 'tool', turn_started_at = ?, last_model_activity_at = ? WHERE worker_id = 'busy'")
    .run(AT, AT);
  const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT));

  expect(snapshot).toMatchObject({
    api: 1, launch: null, rev: service.getHostEventCursor(), generated_at: AT, operator: { id: OPERATOR },
    message_body_limit: { max_bytes: 4096, warn_bytes: 256 },
    keepers: [{ alias: "desk", harness: "codex", reachable: true, rooms: [room,pendingRoom], sets: ["sample"] }],
    starting_keepers: [],
    keeper_menu: [{ action: "keeper.start", label: "Start", choices: [
      { args: { harness: "claude" }, label: "Start", enabled: true, reason: null },
      { args: { harness: "codex" }, label: "Start Codex", enabled: process.platform === "darwin" }
    ] }, { action: "keeper.open", label: "New keeper", choices: [
      { args: { harness: "claude" }, label: "Claude desktop", enabled: true, reason: null },
      { args: { harness: "codex" }, label: "Codex desktop", enabled: true, reason: null },
      { args: { harness: "antigravity" }, label: "Antigravity", enabled: false, reason: "No keeper inbox yet" }
    ] }],
    sets: [{ name: "sample", members: [{ path: alpha, room_id: room }, {path: beta, room_id: pendingRoom}],
      keeper_approval: { alias: "desk", status: "approved" } }],
    shared_goals: [{ id: shared.goal_id, title: "Ship both", done_when: "Both green", rooms: [room], closed_goals: 0, total_goals: 1 }],
    workers: [
      { id: "busy", agent_id: "claude:busy", room_id: room, desired: "running", generation_state: "busy", queued_inputs: 0 },
      { id: "future", agent_id: null, room_id: room, generation_state: "future-state" },
      { id: "held", agent_id: "claude:held", room_id: room, hold_reason: "crash_loop", remedy: "tt server resume held" }
    ],
    workers_problem: null
  });
  expect(snapshot.rooms.find(entry => entry.id === movingRoom)?.state).toBe("moving");
  const modelRoom = snapshot.rooms.find(entry => entry.id === room)!;
  expect(modelRoom).toMatchObject({
    name: "alpha", path: alpha, state: "open", keeper: "desk", stick_holder: "claude:owner",
    counts: { agents: 5, working: 2, held: 1, lost: 1, open_goals: 1, open_blockers: 1 },
    goals: [{ id: goal.goal_id, title: "Ship alpha", done_when: "Checks green", status: "open", needs_reconfirm: false, shared_goal_id: shared.goal_id }],
    blockers: [{ id: blocker.blocker_id, title: "Choose a label", body: "Choose a label\nMore detail", author_id: "claude:owner", created_at: AT }],
    last_message: { first_line: "Ready for review", from: "claude:owner", at: AT }, last_activity_at: AT
  });
  expect(Object.fromEntries(modelRoom.agents.map(agent => [agent.id, agent.state]))).toEqual({
    "claude:owner": "stick", "claude:idle": "idle", "claude:busy": "working", "claude:held": "held", "claude:lost": "lost"
  });
  expect(modelRoom.agents.find(agent => agent.id === "claude:busy")?.doing).toBe("Using a tool");
  expect(modelRoom.agents.find(agent => agent.id === "claude:idle")?.menu).toMatchObject([{
    action: "member.remove",
    effect: "Remove claude from room",
    note: "Removing this member does not stop the agent. To stop it, exit the agent session in the terminal or app where it was started."
  }]);
  expect(modelRoom.agents.find(agent => agent.id === "claude:busy")?.menu).toMatchObject([{
    action: "worker.stop", args: { worker_id: "busy", room_id: room, desired_version: 1 },
    label: "Stop", enabled: true, reason: null, effect: "Stop busy"
  }, { action: "worker.stop_remove", label: "Remove", enabled: true }]);
  expect(snapshot.needs.map(({ kind, subject_id, actions, informational }) => ({ kind, subject_id, actions, informational }))).toEqual([
    { kind: "blocker", subject_id: blocker.blocker_id, actions: ["blocker.answer"], informational: false },
    { kind: "held_worker", subject_id: "held", actions: ["worker.resume"], informational: false },
    { kind: "lost_agent", subject_id: "claude:lost", actions: [], informational: true }
  ]);
  expect(service.getGoal({ room_id: pendingRoom, goal_id: retainedGoal.goal_id })).toMatchObject({ status: "open" });
  expect(service.getRoomReconfirmation(pendingRoom).goals).toEqual([]);
  expect(JSON.stringify(snapshot)).not.toContain("Full text stays in history");
});

test("routes live Antigravity workers using the native harness name and exact local process", () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const local = makeRoomFolder("local");
  const remote = makeRoomFolder("remote");
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());

  for (const [id, pid, cwd, host] of [
    ["busy", 101, local, HOST],
    ["held", 102, local, HOST],
    ["remote", 103, remote, "other-host"]
  ] as const) {
    service.joinPath({ context_path: cwd, agent_id: "agy:" + id, process_metadata: {
      ...member(id, pid), harness_name: "antigravity", harness_host_id: host
    } });
    store.addWorker({ worker_id: id, harness: "antigravity", cwd: local,
      permissions: { harness: "antigravity", mode: "default" }, env: [] }, OPERATOR, AT);
    store.recordGeneration({ worker_id: id, generation: 1, pid, process_started_at: AT, pgid: pid,
      session_id: id, state: "busy", started_at: AT });
  }
  store.hold("held", "crash_loop", AT);
  const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT));
  const localRoom = snapshot.rooms.find(room => room.path === local)!;
  expect(localRoom.agents).toMatchObject([
    { id: "agy:busy", harness: "antigravity", state: "working", worker_id: "busy" },
    { id: "agy:held", harness: "antigravity", state: "held", worker_id: "held" }
  ]);
  expect(snapshot.workers).toMatchObject([
    { id: "busy", room_id: localRoom.id, agent_id: "agy:busy" },
    { id: "held", room_id: localRoom.id, agent_id: "agy:held" },
    { id: "remote", room_id: localRoom.id, agent_id: null }
  ]);
  expect(snapshot.rooms.find(room => room.path === remote)?.agents).toMatchObject([
    { id: "agy:remote", state: "idle", worker_id: null }
  ]);
});

test("snapshot and host follower leave the room and server databases byte-identical", async () => {
  const { service, dataDir, homeDir, makeRoomFolder } = fixture();
  const a = service.joinPath({ context_path: makeRoomFolder("a"), agent_id: "claude:a" }).room_id;
  const b = service.joinPath({ context_path: makeRoomFolder("b"), agent_id: "codex:b" }).room_id;
  service.sendMessage({ room_id: a, agent_id: "claude:a", body: "first" });
  service.sendMessage({ room_id: b, agent_id: "codex:b", body: "second" });
  service.db.prepare("UPDATE room_events SET event_type = 'future_type' WHERE room_id = ?").run(b);
  service.sendMessage({ room_id: a, agent_id: "claude:a", body: "third" });
  const pathRoom = resolveDatabasePath({ dataDir });
  const pathServer = serverPaths(prepareServerRoot(dataDir).dir).database;
  service.close();
  new ServerStore(pathServer).close();

  const readFiles = () => [fs.readFileSync(pathRoom), fs.readFileSync(pathServer)];
  const before = readFiles();
  const output = capture();
  await runCli(["snapshot","--json"]);
  const snapshot = JSON.parse(output());
  expect(snapshot.rooms.map((room: { id: string }) => room.id)).toEqual([a,b]);
  const priorText = output().length;
  await runCli(["events","--all","--follow","--json","--after","0","--limit","1","--timeout","0ms"]);
  const lines = output().slice(priorText).trim().split("\n").map(line => JSON.parse(line));
  expect(lines.map(line => line.event.room_id)).toEqual([a,b,a]);
  expect(lines[1].event.event_type).toBe("future_type");
  expect(lines.map(line => line.rev)).toEqual(lines.map(line => line.event.event_seq));
  expect(lines.at(-1).rev).toBe(snapshot.rev);
  expect(readFiles()).toEqual(before);
  expect(fs.readdirSync(homeDir)).toEqual([]);
});

test("a host follower tails past its initial cursor and observes a new event in a different room", async () => {
  const { service, makeRoomFolder } = fixture();
  service.joinPath({ context_path: makeRoomFolder("first"), agent_id: "claude:first" });
  const second = makeRoomFolder("second");
  const output = capture();
  const follow = runCli(["events","--all","--follow","--json","--timeout","120ms"]);
  const room = service.joinPath({ context_path: second, agent_id: "codex:second" });
  service.sendMessage({ room_id: room.room_id, agent_id: "codex:second", body: "new event" });
  await follow;
  const lines = output().trim().split("\n").map(line => JSON.parse(line));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ api: 1, event: { room_id: room.room_id, event_type: "message_sent" } });
});

test("snapshot covers a profile of hundreds of rooms and an absent profile stays absent", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  for (let i = 0; i < 240; i++) service.openRoom({ context_path: makeRoomFolder("repo-" + i) });
  const output = capture();
  await runCli(["snapshot","--json"]);
  expect(JSON.parse(output()).rooms).toHaveLength(240);
  const empty = path.join(dataDir, "absent");
  vi.stubEnv("TALKING_STICK_DATA_DIR", empty);
  const start = output().length;
  await runCli(["snapshot","--json"]);
  expect(JSON.parse(output().slice(start))).toMatchObject({ rooms: [], workers: [], rev: 0 });
  expect(fs.existsSync(empty)).toBe(false);
});

test("reports why a worker cannot run, counts stale and folder-missing apart, without offering to remove a running worker", () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const alpha = makeRoomFolder("alpha");
  const gone = makeRoomFolder("gone");
  const roomless = makeRoomFolder("roomless");
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());

  const workers = [
    ["ok", 201, alpha], ["plain", 202, alpha], ["boots", 203, alpha], ["gone-held", 204, gone], ["gone-free", 205, gone]
  ] as const;
  let room = "";
  for (const [id, pid, cwd] of workers) {
    room = service.joinPath({ context_path: alpha, agent_id: "claude:" + id, process_metadata: member(id, pid) }).room_id;
    store.addWorker({ worker_id: id, harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
    store.recordGeneration({ worker_id: id, generation: 1, pid, process_started_at: AT, pgid: pid, session_id: id,
      state: id === "ok" ? "busy" : "idle", started_at: AT });
  }
  store.addWorker({ worker_id: "roomless", harness: "claude", cwd: roomless,
    permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  // Two workers in the room's folder that never joined it: one held across restarts, one whose folder is gone.
  const sub = path.join(alpha, "sub");
  fs.mkdirSync(sub);
  for (const [id, cwd] of [["unjoined", alpha], ["unjoined-gone", sub]] as const) {
    store.addWorker({ worker_id: id, harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  }
  fs.rmSync(sub, { recursive: true });
  for (const id of ["plain", "boots", "gone-held", "roomless", "unjoined"]) store.hold(id, "crash_loop", AT);
  store.db.prepare("UPDATE workers SET hold_boot_count = 2 WHERE worker_id = 'unjoined'").run();
  store.db.prepare("UPDATE workers SET hold_boot_count = 2 WHERE worker_id = 'boots'").run();
  fs.rmSync(gone, { recursive: true });

  const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT));
  const modelRoom = snapshot.rooms.find(entry => entry.id === room)!;
  expect(Object.fromEntries(modelRoom.agents.map(agent => [agent.id, [agent.state, agent.hold]]))).toEqual({
    "claude:ok": ["working", null],
    "claude:plain": ["held", { reason: "crash_loop", folder_missing: false, stale: null, boots_held: 0 }],
    "claude:boots": ["held", { reason: "crash_loop", folder_missing: false, stale: "held_across_restarts", boots_held: 2 }],
    // The original hold is kept beside the missing folder.
    "claude:gone-held": ["held", { reason: "crash_loop", folder_missing: true, stale: "folder_missing", boots_held: 0 }],
    // No hold reason, but it cannot run.
    "claude:gone-free": ["held", { reason: null, folder_missing: true, stale: "folder_missing", boots_held: 0 }]
  });
  // Held counts the room's agents; stale and folder-missing also count the two workers that never joined.
  expect(modelRoom.counts).toMatchObject({ agents: 5, working: 1, held: 4, stale: 5, folder_missing: 3 });

  expect(snapshot.needs.map(({ kind, room_id, subject_id, actions, hold }) => ({ kind, room_id, subject_id, actions, stale: hold?.stale ?? null }))).toEqual([
    { kind: "held_worker", room_id: room, subject_id: "gone-free", actions: [], stale: "folder_missing" },
    { kind: "held_worker", room_id: room, subject_id: "gone-held", actions: ["worker.resume"], stale: "folder_missing" },
    { kind: "held_worker", room_id: room, subject_id: "unjoined-gone", actions: [], stale: "folder_missing" },
    { kind: "held_worker", room_id: room, subject_id: "boots", actions: ["worker.resume"], stale: "held_across_restarts" },
    // A stale worker with no open room has no room view to appear in, so it must appear here.
    { kind: "held_worker", room_id: null, subject_id: "roomless", actions: ["worker.resume"], stale: "room_missing" },
    { kind: "held_worker", room_id: room, subject_id: "unjoined", actions: ["worker.resume"], stale: "held_across_restarts" },
    { kind: "held_worker", room_id: room, subject_id: "plain", actions: ["worker.resume"], stale: null }
  ]);
  expect(snapshot.needs.find(need => need.subject_id === "gone-held")?.summary).toBe("gone-held is held: crash_loop and missing its folder");
  expect(snapshot.needs.find(need => need.subject_id === "gone-free")?.summary).toBe("gone-free is missing its folder");
  expect(Object.fromEntries(snapshot.workers.map(worker => [worker.id, worker.hold?.stale ?? null]))).toEqual({
    ok: null, plain: null, boots: "held_across_restarts", "gone-held": "folder_missing", "gone-free": "folder_missing", roomless: "room_missing",
    unjoined: "held_across_restarts", "unjoined-gone": "folder_missing"
  });
});

test("a room shut down cleanly offers Reopen room in its menu; reopening starts nobody", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const folder = makeRoomFolder("clean-down");
  const { room_id } = service.openRoom({ context_path: folder });
  const other = service.openRoom({ context_path: makeRoomFolder("still-open") }).room_id;
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  // The room's worker stopped with the room: no hold, nothing for the needs list.
  store.addWorker({ worker_id: "rested", cwd: folder, harness: "claude", env: [], permissions: { harness: "claude", mode: "default" } }, OPERATOR, AT);
  store.setDesired("rested", "stopped", OPERATOR, AT);
  const view = () => buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(AT));
  const room = (id = room_id) => view().rooms.find(entry => entry.id === id)!;
  const reopen = (id = room_id) => room(id).management_menu.find(item => item.action === "room.reopen");
  expect(reopen()).toBeUndefined();

  const actions = new PortalActions(dataDir, new Set(["room.reopen"]), Date.now, 1000, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  const run = (id: string, confirmed: boolean, attempt = "none") => actions.run("room.reopen", {
    request_id: `reopen.${id}.${confirmed}.${Math.random()}`, args: { room_id: id, attempt }, ...(confirmed ? { confirmed: true } : {}) });
  // An open room is not reopened, and a room still shutting down is not either.
  expect(await run(room_id, true)).toMatchObject({ status: 409, body: { code: "target_active" } });
  const closing = service.startRoomDown({ room_id, agent_id: OPERATOR, timeout_ms: 0 });
  expect(reopen()).toBeUndefined();
  expect(await run(room_id, true, closing.attempt_id)).toMatchObject({ status: 409, body: { code: "target_active" } });
  service.prepareRoomDownStops(room_id, OPERATOR, closing.attempt_id, []);
  expect(service.finishRoomDown(room_id, OPERATOR, closing.attempt_id).phase).toBe("down");

  expect(room().state).toBe("down");
  expect(view().needs.filter(need => need.room_id === room_id)).toEqual([]);
  expect(reopen()).toMatchObject({ label: "Reopen room", enabled: true, reason: null, effect: "Reopen clean-down",
    note: "The room opens again. No members are started: add or resume them afterwards.",
    args: { room_id, attempt: closing.attempt_id } });
  expect(reopen(other)).toBeUndefined();
  expect(room().management_menu.map(item => item.label)).toEqual(["Reopen room", "Close room", "Delete room"]);
  // Add member says what to do first.
  expect(new Set(room().menu[0]!.choices.map(choice => choice.reason))).toEqual(new Set(["Room down · Reopen room in its menu first"]));

  expect(await run(room_id, false, closing.attempt_id)).toMatchObject({ status: 409, body: { code: "confirmation_required" } });
  // A confirmation that names no shutdown, or another one, opens nothing.
  expect((await actions.run("room.reopen", { request_id: "no-attempt", args: { room_id }, confirmed: true })).status).toBe(400);
  expect(await run(room_id, true, "another-attempt")).toMatchObject({ status: 409, body: { code: "stale_down_attempt" } });
  expect(service.getRoomDown(room_id)?.phase).toBe("down");
  expect(await run(room_id, true, closing.attempt_id)).toMatchObject({ status: 200, body: { result: { room_id, lifecycle: null } } });
  expect(service.getRoomDown(room_id)?.phase).toBe("reopened");
  expect(room().state).toBe("open");
  expect(reopen()).toBeUndefined();
  expect(room().menu[0]!.choices.some(choice => choice.reason?.startsWith("Room down"))).toBe(false);
  // Nobody was started.
  expect(store.worker("rested")).toMatchObject({ desired: "stopped", restart_next: 0, hold_reason: null });
  expect(store.latestGeneration("rested")).toBeNull();

  // Down, open, down again: the confirmation given for the first shutdown does not open the second.
  const again = service.startRoomDown({ room_id, agent_id: OPERATOR, timeout_ms: 0 });
  service.prepareRoomDownStops(room_id, OPERATOR, again.attempt_id, []);
  service.finishRoomDown(room_id, OPERATOR, again.attempt_id);
  expect(again.attempt_id).not.toBe(closing.attempt_id);
  expect(await run(room_id, true, closing.attempt_id)).toMatchObject({ status: 409, body: { code: "stale_down_attempt" } });
  expect(service.getRoomDown(room_id)?.phase).toBe("down");
  expect(reopen()?.args).toEqual({ room_id, attempt: again.attempt_id });

  // Only the operator may: an agent's portal is refused.
  const agentActions = new PortalActions(dataDir, new Set(["room.reopen"]), Date.now, 1000, undefined,
    { agent_id: "codex:wk", process_metadata: {} });
  cleanup.push(() => agentActions.close());
  expect(await agentActions.run("room.reopen", { request_id: "agent-reopen", args: { room_id, attempt: again.attempt_id }, confirmed: true }))
    .toMatchObject({ status: 403, body: { code: "operator_only" } });
  expect(service.getRoomDown(room_id)?.phase).toBe("down");
});

test("a stopped worker in an open room offers Start, or Start fresh once its conversation was retired", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const folder = makeRoomFolder("start-room");
  const { room_id } = service.openRoom({ context_path: folder });
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  const add = (worker_id: string, at = AT) => {
    store.addWorker({ worker_id, cwd: folder, harness: "claude", env: [], permissions: { harness: "claude", mode: "default" } }, OPERATOR, at);
    store.recordGeneration({ worker_id, generation: 1, pid: null, process_started_at: null, pgid: null,
      session_id: worker_id + "-session", state: "idle", started_at: AT });
    store.endGeneration(worker_id, 1, AT, { reason: "stopped" });
    store.setDesired(worker_id, "stopped", OPERATOR, AT);
  };
  add("rested");     // stopped by the operator: its conversation can be resumed
  add("departed");   // stopped because its room membership ended: its conversation was retired
  store.audit(AT, "server", "membership_stop", "departed", { generation: 1, reason: "room_down" });
  add("held");       // stopped and held: cleared from the needs list, not started from here
  store.hold("held", "crash_loop", AT);
  add("running");
  store.setDesired("running", "running", OPERATOR, AT, true);

  const view = (daemon: "running" | "stopped" = "running") =>
    buildPortalSnapshot(service, { kind: "ready", daemon, workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT));
  const menu = (id: string, daemon?: "running" | "stopped") =>
    view(daemon).rooms.find(room => room.id === room_id)!.management_workers.find(worker => worker.id === id)!.menu;
  const version = (id: string) => store.worker(id)!.desired_version;
  expect(menu("rested")).toMatchObject([
    { action: "worker.resume", label: "Start", enabled: true, reason: null, effect: "Start rested",
      args: { worker_id: "rested", room_id, desired_version: version("rested"), record: expect.stringMatching(/^[a-f0-9]{16}$/) } },
    { action: "worker.remove", label: "Remove", enabled: true }]);
  expect(menu("departed")).toMatchObject([
    { action: "worker.restart", label: "Start fresh", enabled: true, effect: "Start departed in a new conversation",
      note: "Its earlier conversation ended when it left the room, so it starts a new one and joins again.",
      args: { worker_id: "departed", room_id, desired_version: version("departed"), fresh: 1, record: expect.stringMatching(/^[a-f0-9]{16}$/) } },
    { action: "worker.remove" }]);
  expect(menu("held").map(item => item.action)).toEqual(["worker.remove"]);
  expect(menu("running").map(item => item.action)).toEqual(["worker.stop"]);
  expect(menu("rested", "stopped")[0]).toMatchObject({ enabled: false, reason: "Rooms server stopped" });

  const actions = new PortalActions(dataDir, new Set(["worker.resume", "worker.restart"]), Date.now, 1000, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  let n = 0;
  const run = (item: { action: string; args: Record<string, string | number> }, confirmed = false) =>
    actions.run(item.action, { request_id: `start-${++n}`, args: item.args, ...(confirmed ? { confirmed: true } : {}) });

  // While the room is down neither is offered, and a request sent anyway is refused.
  const start = menu("rested")[0]!;
  const fresh = menu("departed")[0]!;
  const down = service.startRoomDown({ room_id, agent_id: OPERATOR, timeout_ms: 0 });
  expect(menu("rested")[0]).toMatchObject({ enabled: false, reason: "Room closing" });
  expect(await run(start)).toMatchObject({ status: 409, body: { code: "room_down" } });
  service.prepareRoomDownStops(room_id, OPERATOR, down.attempt_id, []);
  service.finishRoomDown(room_id, OPERATOR, down.attempt_id);
  expect(menu("rested")[0]).toMatchObject({ enabled: false, reason: "Room down · Reopen room first" });
  expect(menu("departed")[0]).toMatchObject({ enabled: false, reason: "Room down · Reopen room first" });
  expect(await run(start)).toMatchObject({ status: 409, body: { code: "room_down" } });
  expect(await run(fresh, true)).toMatchObject({ status: 409, body: { code: "room_down" } });
  expect(store.worker("rested")).toMatchObject({ desired: "stopped" });
  expect(store.worker("departed")).toMatchObject({ desired: "stopped", restart_next: 0 });
  service.activateRoom(room_id, OPERATOR, undefined, down.attempt_id);

  // A request for an earlier state of the worker, or for another room, is refused.
  expect(await run({ ...start, args: { ...start.args, desired_version: version("rested") - 1 } }))
    .toMatchObject({ status: 409, body: { code: "target_active" } });
  expect(await run({ ...start, args: { ...start.args, room_id: "another-room" } })).toMatchObject({ status: 409, body: { code: "target_active" } });
  // Start is one click and keeps the conversation.
  expect(await run(start)).toMatchObject({ status: 200, body: { result: { worker_id: "rested", desired: "running", restart_pending: false } } });
  expect(store.worker("rested")).toMatchObject({ desired: "running", fresh_next: 0, restart_next: 0 });
  expect(await run(start)).toMatchObject({ status: 409, body: { code: "target_active" } });

  // Start fresh asks first, needs the exact worker state, and begins a new conversation.
  expect(await run(fresh)).toMatchObject({ status: 409, body: { code: "confirmation_required" } });
  expect((await run({ ...fresh, args: { worker_id: "departed", fresh: 1 } }, true)).status).toBe(400);
  expect(await run({ ...fresh, args: { ...fresh.args, desired_version: version("departed") - 1 } }, true))
    .toMatchObject({ status: 409, body: { code: "target_active" } });
  // The plain resume of a retired conversation stays refused, as on the command line.
  expect((await run({ action: "worker.resume", args: { worker_id: "departed", room_id, desired_version: version("departed") } })).status)
    .toBeGreaterThanOrEqual(400);
  expect(store.worker("departed")).toMatchObject({ desired: "stopped" });
  expect(await run(fresh, true)).toMatchObject({ status: 200, body: { result: { worker_id: "departed", desired: "running", restart_pending: true } } });
  expect(store.worker("departed")).toMatchObject({ desired: "running", fresh_next: 1, restart_next: 1 });
  expect(await run(fresh, true)).toMatchObject({ status: 409, body: { code: "target_active" } });
  // A running worker is never started fresh from a stale menu.
  expect(await run({ action: "worker.restart", args: { worker_id: "running", room_id, desired_version: version("running"), fresh: 1,
    record: fresh.args.record! } }, true)).toMatchObject({ status: 409, body: { code: "target_active" } });
  // The exact form is whole or absent: no record, or a record without the room, is not a request at all.
  expect((await run({ action: "worker.restart", args: { worker_id: "running", room_id, desired_version: version("running"), fresh: 1 } }, true)).status).toBe(400);
  expect((await run({ action: "worker.resume", args: { worker_id: "running", record: "0000000000000000" } })).status).toBe(400);
});

test("a Start offered for one worker record does not start a later one, or one that became held", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const folder = makeRoomFolder("fenced-room");
  const { room_id } = service.openRoom({ context_path: folder });
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  const add = (worker_id: string, at: string, departed: boolean) => {
    store.addWorker({ worker_id, cwd: folder, harness: "claude", env: [], permissions: { harness: "claude", mode: "default" } }, OPERATOR, at);
    store.recordGeneration({ worker_id, generation: 1, pid: null, process_started_at: null, pgid: null,
      session_id: worker_id + "-session", state: "idle", started_at: at });
    store.endGeneration(worker_id, 1, at, { reason: "stopped" });
    store.setDesired(worker_id, "stopped", OPERATOR, at);
    if (departed) store.audit(at, "server", "membership_stop", worker_id, { generation: 1, reason: "room_down" });
  };
  const menu = (id: string) => buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) },
    OPERATOR, new Date(AT)).rooms.find(room => room.id === room_id)!.management_workers.find(worker => worker.id === id)!.menu;
  const actions = new PortalActions(dataDir, new Set(["worker.resume", "worker.restart"]), Date.now, 1000, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  let n = 0;
  const run = (item: { action: string; args: Record<string, string | number> }, confirmed = false) =>
    actions.run(item.action, { request_id: `fence-${++n}`, args: item.args, ...(confirmed ? { confirmed: true } : {}) });

  // Removed and added again under the same id: the desired version repeats, the record does not.
  for (const [id, departed] of [["seat", true], ["bench", false]] as const) {
    add(id, AT, departed);
    const offered = menu(id)[0]!;
    const versionThen = store.worker(id)!.desired_version;
    store.removeWorker(id);
    add(id, new Date(AT_MS + 180_000).toISOString(), departed);
    expect(store.worker(id)!.desired_version).toBe(versionThen);
    expect(await run(offered, true)).toMatchObject({ status: 409, body: { code: "target_active" } });
    expect(store.worker(id)).toMatchObject({ desired: "stopped", restart_next: 0, fresh_next: 0 });
    // What the menu offers now is for the new record, and works.
    expect(menu(id)[0]!.args.record).not.toBe(offered.args.record);
    expect((await run(menu(id)[0]!, true)).status).toBe(200);
  }

  // A hold set without a change of desired version: the earlier Start neither clears it nor starts the worker.
  add("held-same", AT, false);
  const beforeHold = menu("held-same")[0]!;
  const versionThen = store.worker("held-same")!.desired_version;
  store.hold("held-same", "crash_loop", AT);
  expect(store.worker("held-same")!.desired_version).toBe(versionThen);
  expect(await run(beforeHold)).toMatchObject({ status: 409, body: { code: "target_active" } });
  expect(store.worker("held-same")).toMatchObject({ desired: "stopped", hold_reason: "crash_loop", restart_next: 0 });
  expect(menu("held-same").map(item => item.action)).toEqual(["worker.remove"]);
  // Nor do the same arguments sent as a fresh start: a worker that did not leave its room has no
  // new conversation to be given, held or not, and its hold is not cleared that way.
  expect(await run({ action: "worker.restart", args: { ...beforeHold.args, fresh: 1 } }, true))
    .toMatchObject({ status: 409, body: { code: "target_active" } });
  expect(store.worker("held-same")).toMatchObject({ desired: "stopped", hold_reason: "crash_loop", restart_next: 0, fresh_next: 0 });
  add("plain", AT, false);
  expect(await run({ action: "worker.restart", args: { ...menu("plain")[0]!.args, fresh: 1 } }, true))
    .toMatchObject({ status: 409, body: { code: "target_active" } });
  expect(store.worker("plain")).toMatchObject({ desired: "stopped", restart_next: 0, fresh_next: 0 });
  // Nor does a Start made up for a held worker, with its present record.
  expect(await run({ action: "worker.resume", args: { ...beforeHold.args } })).toMatchObject({ status: 409, body: { code: "target_active" } });
  expect(store.worker("held-same")).toMatchObject({ desired: "stopped", hold_reason: "crash_loop" });

  // A worker whose conversation was retired shows no hold, as in its status: Start fresh is still what its
  // menu offers after a hold is recorded, and it does what the command line's fresh restart does.
  add("held-fresh", AT, true);
  const freshBefore = menu("held-fresh")[0]!;
  store.hold("held-fresh", "crash_loop", AT);
  expect(menu("held-fresh")[0]).toMatchObject({ action: "worker.restart", label: "Start fresh", enabled: true, args: freshBefore.args });
  expect((await run(freshBefore, true)).status).toBe(200);
  expect(store.worker("held-fresh")).toMatchObject({ desired: "running", hold_reason: null, fresh_next: 1 });

  // A run still open under the stopped record: not started over it.
  add("open-run", AT, false);
  const offered = menu("open-run")[0]!;
  store.recordGeneration({ worker_id: "open-run", generation: 2, pid: null, process_started_at: null, pgid: null,
    session_id: "open-run-session", state: "idle", started_at: AT });
  expect(await run(offered)).toMatchObject({ status: 409, body: { code: "target_active" } });
  expect(store.worker("open-run")).toMatchObject({ desired: "stopped" });
});

test("a down-room completed bootstrap offers Bring room up and retries only its saved session", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const folder = makeRoomFolder("down-room");
  const { room_id } = service.openRoom({ context_path: folder });
  const closed = service.startRoomDown({ room_id, agent_id: OPERATOR, timeout_ms: 0 });
  service.prepareRoomDownStops(room_id, OPERATOR, closed.attempt_id, []);
  expect(service.finishRoomDown(room_id, OPERATOR, closed.attempt_id).phase).toBe("down");

  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  const later = new Date(AT_MS + 60_000).toISOString();
  // Admission was sealed at AT; the clean bootstrap failed to enrol
  // before the other workers finished stopping and the room became down.
  service.db.prepare("UPDATE room_down_attempts SET ended_at = ? WHERE attempt_id = ?")
    .run(new Date(AT_MS + 120_000).toISOString(), closed.attempt_id);
  function held(worker_id: string, finished: boolean) {
    store.addWorker({ worker_id, cwd: folder, harness: "claude", env: [], permissions: { harness: "claude", mode: "default" } }, OPERATOR, later);
    store.recordGeneration({ worker_id, generation: 1, pid: null, process_started_at: null, pgid: null,
      session_id: worker_id + "-saved-session", state: "idle", started_at: later });
    expect(store.claimBootstrap(worker_id, worker_id + "-saved-session", worker_id + "-input", 1, later)).toBe(true);
    store.db.prepare("UPDATE inputs SET state = ?, turn_outcome = ? WHERE input_id = ?")
      .run(finished ? "completed" : "uncertain", finished ? "success" : null, worker_id + "-input");
    store.hold(worker_id, "bootstrap_failed", later);
  }
  held("finished", true);
  held("uncertain", false);
  held("stopped", true);
  store.setDesired("stopped", "stopped", OPERATOR, later);
  held("auth", true);
  store.hold("auth", "auth_check_failed", later);

  const view = () => buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(later));
  expect(view().needs).toEqual(expect.arrayContaining([
    expect.objectContaining({ subject_id: "finished", summary: "down-room is down, so finished cannot start.", actions: ["room.up"] }),
    expect.objectContaining({ subject_id: "uncertain", actions: [] })
  ]));
  expect(view().workers.find(worker => worker.id === "finished")?.remedy).toContain("Bring room up: tt room up finished");
  const output = capture();
  await runCli(["server", "status", "--text"]);
  await runCli(["room", "list", "--all", "--text"]);
  expect(output().match(/Bring room up: tt room up finished/g)).toHaveLength(2);
  expect(output()).not.toContain("tt room up uncertain");
  expect(output()).not.toContain("tt room up stopped");
  expect(output()).not.toContain("tt server resume auth");
  expect(view().needs.find(need => need.subject_id === "stopped")?.actions ?? []).not.toContain("room.up");
  await expect(runCli(["room", "up", "stopped", "--text"])).rejects.toThrow(/stopped/i);
  expect(store.worker("stopped")).toMatchObject({ desired: "stopped", restart_next: 0 });
  expect(service.getRoomDown(room_id)?.phase).toBe("down");

  const actions = new PortalActions(dataDir, new Set(["room.up"]));
  const stream = new PortalStream({ dataDir });
  const events: PortalStreamEnvelope[] = [];
  stream.subscribe({ allowedData: new Set(["needs", "workers"]), onEvent: event => events.push(event) });
  try {
    const run = (worker_id: string, confirmed: boolean, room = room_id) => actions.run("room.up", {
      request_id: [worker_id, String(confirmed), room].join("."), args: { room_id: room, worker_id },
      ...(confirmed ? { confirmed: true } : {})
    });
    expect(await run("finished", false)).toMatchObject({ status: 409, body: { code: "confirmation_required" } });
    expect(await run("finished", true, "different-room")).toMatchObject({ status: 409 });
    expect(await run("uncertain", true)).toMatchObject({ status: 409 });
    expect(await run("stopped", true)).toMatchObject({ status: 409 });
    expect(service.getRoomDown(room_id)?.phase).toBe("down");
    expect(store.worker("finished")).toMatchObject({ hold_reason: "bootstrap_failed", restart_next: 0 });
    expect(await run("finished", true)).toMatchObject({ status: 200, body: { result: { room_id, restart_pending: true } } });
    expect(service.getRoomDown(room_id)?.phase).toBe("reopened");
    expect(store.worker("finished")).toMatchObject({ hold_reason: null, desired: "running", restart_next: 1, fresh_next: 0 });
    expect(store.latestGeneration("finished")?.session_id).toBe("finished-saved-session");
    expect(store.worker("uncertain")).toMatchObject({ hold_reason: "bootstrap_failed", restart_next: 0 });
    expect(view().needs.some(need => need.actions.includes("room.up"))).toBe(false);

    stream.syncNow();
    const recoveredCursor = service.getHostEventCursor();
    // A launch can fail after the room reopens. This is a server-state-only
    // change and must reach an already connected portal without a room event.
    store.clearRestart("finished");
    store.hold("finished", "start_timeout", later);
    expect(service.getHostEventCursor()).toBe(recoveredCursor);
    events.length = 0;
    stream.syncNow();
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "needs", payload: expect.arrayContaining([
        expect.objectContaining({ subject_id: "finished", hold: expect.objectContaining({ reason: "start_timeout" }),
          actions: ["worker.resume"] })
      ]) })
    ]));

    const downAgain = service.startRoomDown({ room_id, agent_id: OPERATOR, timeout_ms: 0 });
    service.prepareRoomDownStops(room_id, OPERATOR, downAgain.attempt_id, []);
    expect(service.finishRoomDown(room_id, OPERATOR, downAgain.attempt_id).phase).toBe("down");
    held("cli-finished", true);
    await runCli(["room", "up", "cli-finished", "--text"]);
    expect(output()).toContain("Same-session restart queued for cli-finished");
    expect(service.getRoomDown(room_id)?.phase).toBe("reopened");
    expect(store.worker("cli-finished")).toMatchObject({ restart_next: 1, fresh_next: 0 });
  } finally { stream.close(); actions.close(); }
});


test("a stopped and removed worker's gone enrollment does not block explicit Portal Delete", () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const cwd = makeRoomFolder("alpha");
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:ended", process_metadata: member("ended", 401) });
  const scope = { room_id: room.room_id, name: "alpha" };
  const view = () => buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(AT)).rooms
    .find(entry => entry.id === room.room_id)!;
  // A dead-looking pane, with no trusted managed endpoint, remains a member.
  expect(view().management_menu).toMatchObject([
    { action: "room.close", label: "Close room", enabled: true, effect: "Close alpha",
      note: "Removes claude ended, no longer running. The room is archived with its history; Restore brings it back." },
    { action: "room.close", label: "Delete room", enabled: true, effect: "Delete alpha and its history" }]);
  service.registerNativeWakeEndpoint({ room_id: room.room_id, agent_id: "claude:ended",
    transport: "server", address: "/unused.sock#w1@1", secret: "fixture", harness_session_id: "harness:ended", host_id: HOST });
  service.joinPath({ context_path: cwd, agent_id: "human:fixture:chat:observer",
    process_metadata: { session_kind: "human_chat" } });
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  store.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] },
    OPERATOR, AT);
  store.setDesired("w1", "stopped", OPERATOR, AT);
  const commands = new TalkingStickCommands(service);
  expect(view().management_menu[1]).toMatchObject({ enabled: true, note: expect.stringContaining("Removes w1, no longer running.") });
  expect(() => retirePortalRoom(commands, dataDir, scope)).toThrow(/Remove worker w1/);
  store.removeWorker("w1");
  // The stopped child is gone but the daemon does not erase its enrollment.
  expect(service.getRoomState({ room_id: room.room_id }).members).toHaveLength(2);
  expect(view().management_menu[1]).toMatchObject({ enabled: true, args: { then: "delete" } });
  expect(view().agents.find(agent => agent.id === "claude:ended")).toMatchObject({ state: "lost", menu: [] });
  const live = service.joinPath({ context_path: cwd, agent_id: "claude:live", process_metadata: member("live", 402) });
  service.registerNativeWakeEndpoint({ room_id: live.room_id, agent_id: "claude:live",
    transport: "server", address: "/unused.sock#other@1", secret: "other-fixture", harness_session_id: "harness:live", host_id: HOST });
  // A server-run member with no worker record in this room cannot be stopped from here.
  expect(view().management_menu).toMatchObject([{ enabled: false, reason: "Worker still running" },
    { enabled: false, reason: "Worker still running" }]);
  expect(() => retirePortalRoom(commands, dataDir, scope)).toThrow(/still has members/);
  service.leaveRoom({ room_id: room.room_id, agent_id: "claude:live" });
  expect(retirePortalRoom(commands, dataDir, scope)).toMatchObject({ retired: true });
  expect(service.listRooms({ read_only: true }).rooms).toHaveLength(0);
  expect(fs.existsSync(path.join(cwd, "package.json"))).toBe(true);
});


test("a held delivery and the command that clears it show in tt server status and tt brief text", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const cwd = makeRoomFolder("alpha");
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:pane", process_metadata: member("pane", 300) });
  service.joinPath({ context_path: cwd, agent_id: "claude:worker", process_metadata: member("worker", 402) });
  service.registerNativeWakeEndpoint({ room_id: room.room_id, agent_id: "claude:worker", transport: "server",
    address: "/unused.sock#w1@1", secret: "fixture", harness_session_id: "harness:worker", host_id: HOST });
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  store.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w1", generation: 1, pid: 200, process_started_at: AT, pgid: 200, session_id: "w1",
    state: "idle", started_at: AT });
  // The worker's delivery was written but never acknowledged, and a newer message waits behind it.
  const held = service.sendMessage({ agent_id: "claude:pane", room_id: room.room_id, to_agent_id: "claude:worker", body: "first" }).event_seq;
  service.sendMessage({ agent_id: "claude:pane", room_id: room.room_id, to_agent_id: "claude:worker", body: "second" });
  service.db.prepare(`INSERT INTO native_delivery_batches (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode)
    VALUES ('heldtok1', ?, 'claude:worker', 'harness:worker', ?, ?, 'managed_written')`).run(room.room_id, HOST, JSON.stringify([held]));
  service.db.prepare(`UPDATE member_wake_endpoints SET awaiting_wait = 1, batch_id = 'heldtok1', batch_started_at = ?
    WHERE agent_id = 'claude:worker' AND transport = 'server'`).run(AT);
  expect(service.heldDeliveries()).toMatchObject([{ worker_id: "w1", generation: 1, token: "heldtok1", unread: 1 }]);

  const output = capture();
  await runCli(["server", "status", "--text"]);
  await runCli(["room", "brief", cwd, "--text"]);
  const label = `delivery held: waiting for ack of heldtok1 since ${AT}`;
  const remedy = 'tt server steer w1 "Run: tt ack heldtok1"';
  // Once on the worker's status line and once on the member's brief line, each with the command.
  expect(output().split(label)).toHaveLength(3);
  expect(output()).toContain(`  next: ${remedy}`);
  expect(output()).toContain(`  claude:worker · ${label}. Run ${remedy}`);
});

function closeFixture() {
  const made = fixture();
  const cwd = made.makeRoomFolder("alpha");
  const { service, dataDir } = made;
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:pane", process_metadata: member("pane", 300) });
  // The worker's member: its process (pid 401) reads as gone once the worker has ended.
  service.joinPath({ context_path: cwd, agent_id: "claude:worker", process_metadata: member("worker", 401) });
  service.registerNativeWakeEndpoint({ room_id: room.room_id, agent_id: "claude:worker", transport: "server",
    address: "/unused.sock#w1@1", secret: "fixture", harness_session_id: "harness:worker", host_id: HOST });
  const observer = { agent_id: "human:fixture:chat:observer", process_metadata: { session_kind: "human_chat" } };
  service.joinPath({ context_path: cwd, agent_id: observer.agent_id, process_metadata: observer.process_metadata });
  const paths = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  const addWorker = (worker_id: string, folder: string, pid: number) => {
    store.addWorker({ worker_id, harness: "claude", cwd: folder, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
    store.recordGeneration({ worker_id, generation: 1, pid, process_started_at: AT, pgid: pid, session_id: worker_id,
      state: "idle", started_at: AT });
  };
  addWorker("w1", cwd, 200);
  const commands = new TalkingStickCommands(service);
  const who = { operator: { agent_id: OPERATOR, process_metadata: {} }, observer };
  const menu = () => buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(AT)).rooms
    .find(entry => entry.id === room.room_id)!.management_menu;
  const members = () => service.getRoomState({ room_id: room.room_id }).members.map(entry => entry.agent_id).sort();
  const close = (then: "archive" | "delete", args: Record<string, string> = {}, waitMs = 40) => closePortalRoom(commands, dataDir, who,
    { room_id: room.room_id, name: "alpha", then, members: String(menu()[then === "archive" ? 0 : 1]!.args.members), ...args },
    { waitMs, pollMs: 5, noticeMs: 0 });
  const serverRuns = () => cleanup.push(acquireOwnerLock(paths.lock,
    { pid: process.pid, process_started_at: getCurrentProcessStartedAt() }, systemProcessLiveness()));
  return { ...made, cwd, room, store, commands, menu, members, close, addWorker, serverRuns };
}

test("one step closes a whole room: its workers stop, its members leave, and only then is it deleted", async () => {
  const { service, makeRoomFolder, cwd, room, store, menu, members, close, addWorker, serverRuns } = closeFixture();
  const betaFolder = makeRoomFolder("beta");
  const beta = service.joinPath({ context_path: betaFolder, agent_id: "codex:beta", process_metadata: member("beta", 302) });
  addWorker("w2", betaFolder, 201);
  service.addGoal({ room_id: room.room_id, agent_id: "claude:pane", brief: "Ship alpha", completion_criterion: "Checks green" });
  service.addBlocker({ room_id: room.room_id, agent_id: "claude:pane", body: "Choose a label" });
  serverRuns();
  // Archiving keeps the room's questions, so it asks for them to be answered. Deleting says what it discards.
  expect(menu()).toMatchObject([
    { action: "room.close", label: "Close room", args: { then: "archive" }, enabled: false, reason: "Open blockers" },
    { action: "room.close", label: "Delete room", args: { room_id: room.room_id, name: "alpha", then: "delete" }, enabled: true,
      effect: "Delete alpha and its history",
      note: "w1 is told, then stopped and removed; any work in progress is interrupted. " +
        "claude pane is told and removed from the room; its session stays open. " +
        "1 open goal and 1 open blocker are discarded. " +
        "Messages, notes, goals and blockers are deleted for good. Folder files stay." }]);
  // The archive confirmation is bound to who is in the room; the delete one also to the open work it discards.
  const pane = service.roomCloseMembers(room.room_id, new Set(["w1"])).find(entry => entry.agent_id === "claude:pane")!;
  expect(menu()[0]!.args.members).toBe(roomCloseFingerprint([{ worker_id: "w1", created_at: AT, desired: "running", desired_version: 1, run: { generation: 1, started_at: AT } }], [pane]));
  expect(menu()[1]!.args.members).toBe(roomCloseFingerprint([{ worker_id: "w1", created_at: AT, desired: "running", desired_version: 1, run: { generation: 1, started_at: AT } }], [pane], service.roomCloseOpen(room.room_id)));
  expect(service.roomCloseOpen(room.room_id)).toHaveLength(2);
  await expect(close("archive")).rejects.toThrow(/open blockers/);
  await expect(close("delete", { name: "other" })).rejects.toThrow(/room changed/);
  await expect(close("delete", { members: "0".repeat(16) })).rejects.toThrow(/members or open work changed/);
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
  // The worker is told to stop but does not: the room stays whole.
  await expect(close("delete")).rejects.toThrow(
    /w1 did not stop, so the room is still open and nothing was removed\..* This attempt told w1 to stop; start it again from the room/);
  expect(members()).toEqual(["claude:pane", "claude:worker", "human:fixture:chat:observer"]);
  expect(store.worker("w1")).toMatchObject({ desired: "stopped" });
  expect(service.listGoals({ room_id: room.room_id })).toHaveLength(1);
  // It ends a moment into the next try, as it does when the server stops it.
  setTimeout(() => store.endGeneration("w1", 1, AT, { code: 0 }), 20);
  const notices = () => service.getRecentRoomEvents({ room_id: room.room_id, limit: 10, event_types: ["message_sent"] })
    .map(event => String((event.payload as { body: string }).body));
  // The room heard it was closing, and then that it was not.
  expect(notices()).toEqual([
    "The operator is deleting this room. Its workers are about to be stopped and its other members removed. " +
      "Save what you can now. No reply is needed.",
    expect.stringMatching(/^The room was not closed\. w1 did not stop/)]);
  expect(await close("delete", {}, 5_000)).toEqual({ room_id: room.room_id, outcome: "deleted", members: [
    { id: "claude:pane", label: "claude pane", result: "removed from the room", told: "not reached" },
    { id: "w1", label: "claude worke", result: "stopped and removed" }] });
  expect(service.listRooms({ read_only: true, include_archived: true }).rooms.map(entry => entry.room_id)).toEqual([beta.room_id]);
  expect(store.worker("w1")).toBeNull();
  // Another room's worker and member are not touched, and no file in the folder is.
  expect(store.worker("w2")).toMatchObject({ desired: "running" });
  expect(store.liveGenerations().map(row => row.worker_id)).toEqual(["w2"]);
  expect(service.getRoomState({ room_id: beta.room_id }).members.map(entry => entry.agent_id)).toEqual(["codex:beta"]);
  expect(fs.existsSync(path.join(cwd, "package.json"))).toBe(true);
});

test("closing a room needs the rooms server to stop a running worker, then archives it for Restore", async () => {
  const { service, dataDir, room, store, commands, menu, members, close } = closeFixture();
  service.sendMessage({ room_id: room.room_id, agent_id: "claude:pane", body: "Kept in the archive" });
  expect(menu()).toMatchObject([{ label: "Close room", enabled: false, reason: "Rooms server not running" },
    { label: "Delete room", enabled: false, reason: "Rooms server not running" }]);
  await expect(close("archive")).rejects.toMatchObject({ code: "server_not_running", message: expect.stringContaining("w1 cannot be stopped") });
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
  expect(members()).toContain("claude:pane");
  // An ended worker needs no server to stop it.
  store.endGeneration("w1", 1, AT, { code: 0 });
  expect(menu()).toMatchObject([{ label: "Close room", enabled: true, effect: "Close alpha",
    note: "Stops w1, with no running worker process. claude pane is told and removed from the room; its session stays open. " +
      "w1 stays with the room, stopped, to start again after Restore. " +
      "The room is archived with its history; Restore brings it back." }, { label: "Delete room", enabled: true,
    note: expect.stringContaining("Stops and removes w1, with no running worker process.") }]);
  expect(await close("archive")).toMatchObject({ outcome: "archived", members: [
    { id: "claude:pane", result: "removed from the room" }, { id: "w1", result: "stopped, record kept" }] });
  expect(store.worker("w1")).toMatchObject({ desired: "stopped" });
  expect(service.listRooms({ read_only: true }).rooms).toEqual([]);
  changeRoomArchive(commands, dataDir, { agent_id: OPERATOR, process_metadata: {} }, { room_id: room.room_id, archived: false });
  expect(service.listRooms({ read_only: true }).rooms).toMatchObject([{ room_id: room.room_id }]);
  expect(members()).not.toContain("claude:pane");
  expect(service.getRecentRoomEvents({ room_id: room.room_id, limit: 5, event_types: ["message_sent"] }))
    .toMatchObject([{ payload: { body: "Kept in the archive" } },
      { from_agent_id: "human:fixture:chat:observer", to_agent_id: "claude:pane", payload: {
        body: expect.stringMatching(/^The operator is closing this room\. Its workers are about to be stopped/) } }]);
});

test("closing a room removes the member of each running worker it stops, so Restore brings back an empty room", async () => {
  const { service, dataDir, room, store, commands, menu, members, close, serverRuns } = closeFixture();
  serverRuns();
  expect(menu()[0]).toMatchObject({ label: "Close room", enabled: true,
    note: expect.stringContaining("w1 is told, then stopped; any work in progress is interrupted.") });
  // The worker ends when the server stops it, a moment after the close asks.
  setTimeout(() => store.endGeneration("w1", 1, AT, { code: 0 }), 20);
  expect(await close("archive", {}, 5_000)).toMatchObject({ outcome: "archived", members: [
    { id: "claude:pane", result: "removed from the room" }, { id: "w1", result: "stopped, record kept" }] });
  expect(store.worker("w1")).toMatchObject({ desired: "stopped" });
  // Both members left in the same write as the archive, each with its own kick.
  expect(members()).toEqual(["human:fixture:chat:observer"]);
  expect(service.getRecentRoomEvents({ room_id: room.room_id, limit: 10, event_types: ["kick", "room_archived"] })
    .map(event => [event.event_type, event.to_agent_id])).toEqual([["kick", "claude:pane"], ["kick", "claude:worker"], ["room_archived", null]]);

  changeRoomArchive(commands, dataDir, { agent_id: OPERATOR, process_metadata: {} }, { room_id: room.room_id, archived: false });
  const restored = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(AT)).rooms.find(entry => entry.id === room.room_id)!;
  // Nobody is in the restored room: no lost member, no ended member left to clear away.
  expect(restored.agents).toEqual([]);
  expect(members()).toEqual(["human:fixture:chat:observer"]);
  expect(service.getRoomState({ room_id: room.room_id }).lost_members ?? []).toEqual([]);
  // The worker's record came back with the room, stopped, to start in a new conversation.
  expect(restored.management_workers).toMatchObject([{ id: "w1", desired: "stopped", menu: [{ label: "Start fresh", enabled: true }, { label: "Remove" }] }]);
  expect(restored.management_menu.find(item => item.label === "Close room")).toMatchObject({
    note: "w1 stays with the room, stopped, to start again after Restore. The room is archived with its history; Restore brings it back." });
  // The stopped worker's session cannot slip back into the room it was closed out of.
  expect(() => service.joinPath({ context_path: room.canonical_path, agent_id: "claude:worker", process_metadata: member("worker", 401) }))
    .toThrow(/removed|revoked/i);
});

test("a closed room keeps its stopped workers, and after Restore each starts again from its menu", async () => {
  const { service, dataDir, cwd, room, store, close, serverRuns } = closeFixture();
  serverRuns();
  // A second worker that was added and never ran: it has no conversation to retire.
  store.addWorker({ worker_id: "w0", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.setDesired("w0", "stopped", OPERATOR, AT);
  setTimeout(() => store.endGeneration("w1", 1, AT, { code: 0 }), 20);
  expect((await close("archive", {}, 5_000)).members).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "w0", result: "stopped, record kept" }),
    expect.objectContaining({ id: "w1", result: "stopped, record kept" })]));
  // Both records stay, stopped. The one that ran left the room with the close, which retired its conversation.
  expect(store.workers().map(worker => [worker.worker_id, worker.desired])).toEqual([["w0", "stopped"], ["w1", "stopped"]]);
  expect([store.stoppedByDeparture("w0"), store.stoppedByDeparture("w1")]).toEqual([false, true]);
  expect(store.auditRows().filter(row => row.action === "membership_stop").map(row => [row.worker_id, JSON.parse(row.detail!)]))
    .toEqual([["w1", { reason: "room_closed", room_id: room.room_id, generation: 1 }]]);

  const actions = new PortalActions(dataDir, new Set(["worker.resume", "worker.restart", "room.restore"]), Date.now, 1000, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  let n = 0;
  const run = (action: string, args: Record<string, string | number>, confirmed = false) =>
    actions.run(action, { request_id: `kept-${++n}`, args, ...(confirmed ? { confirmed: true } : {}) });
  const view = () => buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(AT));
  // While the room is archived nothing of it starts, even from a request made by hand.
  expect(view().rooms.find(entry => entry.id === room.room_id)).toBeUndefined();
  expect(await run("worker.resume", { worker_id: "w0", room_id: room.room_id, desired_version: store.worker("w0")!.desired_version,
    record: workerStartFingerprint(store.worker("w0")!, null) })).toMatchObject({ status: 409,
    body: { code: "target_active", message: "The room is archived. Restore it first." } });
  expect(store.worker("w0")).toMatchObject({ desired: "stopped" });
  // The same holds without the room named, for the older restart, and from the command line.
  const refused = { status: 409, body: { code: "target_active", message: "The room is archived. Restore it first." } };
  expect(await run("worker.resume", { worker_id: "w0" })).toMatchObject(refused);
  expect(await run("worker.restart", { worker_id: "w1" }, true)).toMatchObject(refused);
  const presence = readRoomPresence(dataDir);
  try {
    expect(presence.roomArchived(cwd)).toBe(true);
    for (const [action, worker] of [["resume", "w0"], ["restart", "w1"]] as const) {
      expect(() => requestWorkerControl(store, action, worker, OPERATOR, AT, false, presence.roomArchived))
        .toThrow("The room is archived. Restore it first.");
    }
  } finally { presence.close(); }
  for (const argv of [["server", "resume", "w0"], ["server", "restart", "w1"], ["server", "restart", "w1", "--fresh"]]) {
    await expect(runCli(argv)).rejects.toThrow("The room is archived. Restore it first.");
  }
  expect(store.workers().map(worker => [worker.worker_id, worker.desired, worker.restart_next])).toEqual([["w0", "stopped", 0], ["w1", "stopped", 0]]);
  // Stopping is never refused, and neither is a keeper, which belongs to no room.
  expect(requestWorkerControl(store, "stop", "w0", OPERATOR, AT, false, () => true)).toMatchObject({ desired: "stopped" });

  expect((await run("room.restore", { room_id: room.room_id })).status).toBe(200);
  const restoredPresence = readRoomPresence(dataDir);
  try { expect(restoredPresence.roomArchived(cwd)).toBe(false); } finally { restoredPresence.close(); }
  const menus = () => Object.fromEntries(view().rooms.find(entry => entry.id === room.room_id)!.management_workers
    .map(worker => [worker.id, worker.menu]));
  expect(menus().w0).toMatchObject([{ action: "worker.resume", label: "Start", enabled: true }, { action: "worker.remove" }]);
  expect(menus().w1).toMatchObject([{ action: "worker.restart", label: "Start fresh", enabled: true, args: { fresh: 1 },
    note: "Its earlier conversation ended when it left the room, so it starts a new one and joins again." }, { action: "worker.remove" }]);
  expect(await run("worker.resume", menus().w0![0]!.args)).toMatchObject({ status: 200, body: { result: { worker_id: "w0", desired: "running" } } });
  // The saved conversation of the one that ran is not resumed: only a new one starts.
  expect((await run("worker.resume", { ...menus().w1![0]!.args, fresh: 0 })).status).toBeGreaterThanOrEqual(400);
  expect(await run("worker.restart", menus().w1![0]!.args, true)).toMatchObject({ status: 200,
    body: { result: { worker_id: "w1", desired: "running", restart_pending: true } } });
  expect(store.worker("w1")).toMatchObject({ desired: "running", fresh_next: 1 });
});

test("deleting a closed room removes the workers it kept, in one confirmed step that names them", async () => {
  const { service, dataDir, room, store, close } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  await close("archive");
  expect(store.worker("w1")).toMatchObject({ desired: "stopped" });
  const item = () => buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(AT)).archived_rooms
    .find(entry => entry.id === room.room_id)!.management_menu[1]!;
  expect(item()).toMatchObject({ action: "room.close", label: "Delete", enabled: true, effect: "Delete alpha and its history",
    args: { room_id: room.room_id, name: "alpha", then: "delete" },
    note: "Removes w1, no longer running. Messages, notes, goals and blockers are deleted for good. Folder files stay." });
  const actions = new PortalActions(dataDir, new Set(["room.close"]), Date.now, 1000, undefined, { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  const run = (args: Record<string, string | number>, request_id: string) => actions.run("room.close", { request_id, args, confirmed: true });
  // The confirmation is for these workers: one added to the folder since is not removed under it.
  const before = item().args;
  store.addWorker({ worker_id: "w9", harness: "claude", cwd: room.canonical_path, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.setDesired("w9", "stopped", OPERATOR, AT);
  expect((await run(before, "kept-delete-1")).status).toBe(400);
  expect(store.workers().map(worker => worker.worker_id)).toEqual(["w1", "w9"]);
  expect(item().note).toContain("Removes w1 and w9, no longer running.");
  expect(await run(item().args, "kept-delete-2")).toMatchObject({ status: 200, body: { result: { outcome: "deleted", members: [
    { id: "w1", result: "stopped and removed" }, { id: "w9", result: "stopped and removed" }] } } });
  expect(store.workers()).toEqual([]);
  expect(service.listRooms({ read_only: true, include_archived: true }).rooms).toEqual([]);
});

test("a Delete confirmed for an archived room does nothing once the room is restored", async () => {
  const { service, dataDir, room, store, close } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  await close("archive");
  const view = () => buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(AT));
  const archivedDelete = view().archived_rooms.find(entry => entry.id === room.room_id)!.management_menu[1]!;
  expect(archivedDelete).toMatchObject({ action: "room.close", label: "Delete", enabled: true, args: { then: "delete" } });
  const actions = new PortalActions(dataDir, new Set(["room.close", "room.restore"]), Date.now, 1000, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  expect((await actions.run("room.restore", { request_id: "restore-1", args: { room_id: room.room_id } })).status).toBe(200);
  // The confirmation was for the archived room. The room is open again, so it deletes nothing.
  expect(await actions.run("room.close", { request_id: "stale-delete-1", args: archivedDelete.args, confirmed: true }))
    .toMatchObject({ status: 400, body: { code: "invalid_input" } });
  expect(service.listRooms({ read_only: true, include_archived: true }).rooms.map(entry => [entry.room_id, entry.archived_at ?? null]))
    .toEqual([[room.room_id, null]]);
  expect(store.workers().map(worker => worker.worker_id)).toEqual(["w1"]);
  // The open room's own Delete carries a different confirmation, and archiving again makes that one stale too.
  const openDelete = view().rooms.find(entry => entry.id === room.room_id)!.management_menu.find(item => item.label === "Delete room")!;
  expect(openDelete.args.members).not.toBe(archivedDelete.args.members);
  await close("archive");
  expect(await actions.run("room.close", { request_id: "stale-delete-2", args: openDelete.args, confirmed: true }))
    .toMatchObject({ status: 400, body: { code: "invalid_input" } });
  expect(service.listRooms({ read_only: true, include_archived: true }).rooms.map(entry => entry.room_id)).toEqual([room.room_id]);
  expect(store.workers().map(worker => worker.worker_id)).toEqual(["w1"]);
});

test("an ended member that appears after the preview, tied to another room's worker, is not removed under the old confirmation", async () => {
  const { service, makeRoomFolder, cwd, room, store, menu, members, close, addWorker } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  addWorker("w2", makeRoomFolder("beta"), 201);
  const confirmed = String(menu()[0]!.args.members);
  // An ended server-run enrollment joins alpha; its endpoint names w2, whose record belongs to beta.
  service.joinPath({ context_path: cwd, agent_id: "codex:stray", process_metadata: member("stray", 409) });
  service.registerNativeWakeEndpoint({ room_id: room.room_id, agent_id: "codex:stray", transport: "server",
    address: "/unused.sock#w2@1", secret: "fixture", harness_session_id: "harness:stray", host_id: HOST });
  // The confirmation the operator gave did not cover it: nothing is removed.
  expect(menu()[0]!.args.members).not.toBe(confirmed);
  await expect(close("archive", { members: confirmed })).rejects.toThrow(/members or open work changed/);
  expect(members()).toEqual(["claude:pane", "claude:worker", "codex:stray", "human:fixture:chat:observer"]);
  expect(store.worker("w1")).not.toBeNull();
  expect(service.listRooms({ read_only: true }).rooms.map(entry => entry.room_id)).toContain(room.room_id);
  // The menu now names it, and a confirmation of that removes it with the room. Beta's worker is not touched.
  expect(menu()[0]!.note).toMatch(/Removes [^.]*codex stray[^.]*, no longer running\./);
  expect(await close("archive")).toMatchObject({ outcome: "archived" });
  expect(members()).toEqual(["human:fixture:chat:observer"]);
  expect(store.worker("w2")).toMatchObject({ desired: "running" });
  expect(store.liveGenerations().map(row => row.worker_id)).toEqual(["w2"]);
});

test("a blocker raised while the room is being told refuses the close with members and records intact", async () => {
  const { service, room, store, commands, close, members } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const send = commands.sendMessageAndWake.bind(commands);
  commands.sendMessageAndWake = async (identity, input) => {
    const sent = await send(identity, input);
    if (input.body.startsWith("The operator is closing")) {
      service.addBlocker({ room_id: room.room_id, agent_id: "claude:pane", body: "Don't archive yet" });
    }
    return sent;
  };
  await expect(close("archive")).rejects.toThrow(/open blockers.*nothing was stopped or removed/);
  expect(members()).toContain("claude:pane");
  expect(store.worker("w1")).not.toBeNull();
  expect(service.listRooms({ read_only: true }).rooms).toHaveLength(1);
});

test("a goal opened after the menu was built needs a fresh Delete confirmation", async () => {
  const { service, room, store, menu, close, members } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const confirmed = String(menu()[1]!.args.members);
  service.addGoal({ room_id: room.room_id, agent_id: "claude:pane", brief: "New unconfirmed goal", completion_criterion: "Keep me" });
  await expect(close("delete", { members: confirmed })).rejects.toThrow(/open work changed/);
  expect(members()).toContain("claude:pane");
  expect(service.listGoals({ room_id: room.room_id })).toHaveLength(1);
  // Archiving keeps goals, so its confirmation does not depend on them.
  expect(await close("archive")).toMatchObject({ outcome: "archived" });
});

test("a join while the room is being told stops no worker under the stale confirmation", async () => {
  const { service, cwd, store, commands, close, members, serverRuns } = closeFixture();
  serverRuns();
  const send = commands.sendMessageAndWake.bind(commands);
  commands.sendMessageAndWake = async (identity, input) => {
    const sent = await send(identity, input);
    if (input.body.startsWith("The operator is closing")) {
      service.joinPath({ context_path: cwd, agent_id: "grok:late", process_metadata: member("late", 302) });
    }
    return sent;
  };
  await expect(close("archive")).rejects.toThrow(/members or open work changed, so it is still open and nothing was stopped or removed/);
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
  expect(members()).toEqual(["claude:pane", "claude:worker", "grok:late", "human:fixture:chat:observer"]);
});

test("a stopped record that cannot be removed after the room closed is reported, not hidden", async () => {
  const { service, store, close } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  vi.spyOn(ServerStore.prototype, "removeWorker").mockImplementation(() => { throw new Error("disk full"); });
  const result = await close("delete");
  vi.restoreAllMocks();
  // The room's side committed as one write. Clearing the record is a separate step that can be done again.
  expect(result).toMatchObject({ outcome: "deleted", note: "The stopped record of w1 could not be removed. Run tt server remove w1.",
    members: [{ id: "claude:pane", result: "removed from the room" }, { id: "w1", result: "stopped, record left behind" }] });
  expect(service.listRooms({ read_only: true, include_archived: true }).rooms).toEqual([]);
  expect(store.worker("w1")).toMatchObject({ desired: "stopped" });
});

test("a kick made inside someone else's write is refused whole, so a caller that carries on cannot commit half of it", () => {
  const { service, room, members } = closeFixture();
  service.db.prepare(`CREATE TEMP TRIGGER fail_kick_event BEFORE INSERT ON room_events
    WHEN NEW.event_type = 'kick' BEGIN SELECT RAISE(ABORT, 'scratch failure'); END`).run();
  service.db.prepare("BEGIN IMMEDIATE").run();
  try {
    expect(() => service.kickMember({ room_id: room.room_id, agent_id: "human:fixture:chat:observer",
      target_agent_id: "claude:pane", force: true, preserve_room: true })).toThrow();
    // The outer operation handles an inner refusal, then commits its own work.
    service.db.prepare("COMMIT").run();
  } finally {
    if (service.db.inTransaction) service.db.prepare("ROLLBACK").run();
  }
  expect(members()).toContain("claude:pane");
});

test("a failure part-way through the room's side of a close undoes all of it", async () => {
  const { service, room, store, close, members } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  // The member's removal succeeds, then archiving fails inside the same write.
  service.db.prepare(`CREATE TEMP TRIGGER fail_archive_event BEFORE INSERT ON room_events
    WHEN NEW.event_type = 'room_archived' BEGIN SELECT RAISE(ABORT, 'scratch failure'); END`).run();
  await expect(close("archive")).rejects.toThrow(/scratch failure/);
  expect(members()).toContain("claude:pane");
  expect(store.worker("w1")).not.toBeNull();
  expect(service.listRooms({ read_only: true }).rooms.map(entry => entry.room_id)).toEqual([room.room_id]);
});

test.each(["archive", "delete"] as const)("%s names and removes an ended worker's member whose server record is gone", async (then) => {
  const { service, room, store, menu, members, close } = closeFixture();
  // The worker ended and its record was removed earlier; only its member row is left in the room.
  store.endGeneration("w1", 1, AT, { code: 0 });
  store.db.exec("DELETE FROM generations WHERE worker_id = 'w1'; DELETE FROM workers WHERE worker_id = 'w1';");
  expect(store.workers()).toEqual([]);
  expect(members()).toContain("claude:worker");
  const item = menu()[then === "archive" ? 0 : 1]!;
  expect(item.enabled).toBe(true);
  // The label is the member's short name, as everywhere in the menu.
  expect(item.note).toContain("Removes claude worke, no longer running.");

  const result = await close(then);
  expect(result.members).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "claude:worker", result: "removed from the room" })]));
  if (then === "delete") {
    expect(service.listRooms({ read_only: true, include_archived: true }).rooms).toEqual([]);
    return;
  }
  // Restore does not bring the ended member back.
  service.setRoomArchived({ room_id: room.room_id, agent_id: OPERATOR, archived: false });
  expect(members()).not.toContain("claude:worker");
});

test("inactive-only close never stops a queued worker even with its current fingerprint", async () => {
  const { store, room, commands, dataDir, menu } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const before = store.worker("w1");
  await expect(closePortalRoom(commands, dataDir, { operator: { agent_id: OPERATOR, process_metadata: {} } },
    { room_id: room.room_id, name: "alpha", then: "archive", members: String(menu()[0]!.args.members) },
    { inactiveOnly: true })).rejects.toThrow(/worker is active now/);
  expect(store.worker("w1")).toEqual(before);
});

test("a worker confirmed as ended is not stopped once it is running again", async () => {
  const { store, menu, members, close, serverRuns } = closeFixture();
  serverRuns();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const old = menu()[0]!;
  expect(old.note).toContain("Stops w1, with no running worker process.");
  store.recordGeneration({ worker_id: "w1", generation: 2, pid: 201, process_started_at: AT, pgid: 201, session_id: "w1",
    state: "busy", started_at: AT });
  // The menu now warns that work is interrupted, under a different confirmation.
  expect(menu()[0]!.note).toContain("any work in progress is interrupted");
  expect(menu()[0]!.args.members).not.toBe(old.args.members);
  const before = members();
  await expect(close("archive", { members: String(old.args.members) })).rejects.toThrow(/members or open work changed/);
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
  expect(members()).toEqual(before);
});

test("a worker restarted since the confirmation is not stopped under it", async () => {
  const { store, menu, close, serverRuns } = closeFixture();
  serverRuns();
  const old = menu()[0]!;
  store.endGeneration("w1", 1, AT, { code: 0 });
  store.recordGeneration({ worker_id: "w1", generation: 2, pid: 201, process_started_at: AT, pgid: 201, session_id: "w1",
    state: "busy", started_at: AT });
  expect(menu()[0]!.note).toBe(old.note);
  await expect(close("archive", { members: String(old.args.members) })).rejects.toThrow(/members or open work changed/);
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
});

test("a worker removed and added again under the same id is not stopped on the old confirmation", async () => {
  const { store, cwd, menu, close, serverRuns } = closeFixture();
  serverRuns();
  const old = menu()[0]!;
  store.endGeneration("w1", 1, AT, { code: 0 });
  expect(store.removeWorker("w1")).toBe(true);
  const later = "2026-11-01T01:02:03.000Z";
  store.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" },
    env: [] }, OPERATOR, later);
  // The new record numbers its runs from 1 again, so the run number alone would match.
  store.recordGeneration({ worker_id: "w1", generation: 1, pid: 201, process_started_at: later, pgid: 201, session_id: "replacement",
    state: "busy", started_at: later });
  expect(menu()[0]!.args.members).not.toBe(old.args.members);
  await expect(close("archive", { members: String(old.args.members) })).rejects.toThrow(/members or open work changed/);
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
});

test("an ended worker replaced by another record under the same id needs a new confirmation", async () => {
  const { store, cwd, menu, close, members } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const old = menu()[0]!;
  expect(store.removeWorker("w1")).toBe(true);
  store.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" },
    env: [] }, OPERATOR, "2026-11-01T01:02:03.000Z");
  const before = members();
  await expect(close("archive", { members: String(old.args.members) })).rejects.toThrow(/members or open work changed/);
  expect(store.worker("w1")).not.toBeNull();
  expect(members()).toEqual(before);
});

test("a worker that ends by itself needs a new confirmation, and the room then closes", async () => {
  const { store, menu, close } = closeFixture();
  const old = menu()[0]!;
  store.endGeneration("w1", 1, AT, { code: 0 });
  await expect(close("archive", { members: String(old.args.members) })).rejects.toThrow(/members or open work changed/);
  expect(menu()[0]!.note).toContain("Stops w1, with no running worker process.");
  expect(menu()[1]!.note).toContain("Stops and removes w1, with no running worker process.");
  await expect(close("archive")).resolves.toMatchObject({ outcome: "archived" });
});

test("a record added again under the same id after the room closed is not removed by the cleanup", async () => {
  const { service, store, cwd, close } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const later = "2026-11-01T01:02:03.000Z";
  const transaction = ServerStore.prototype.transaction;
  let replaced = false;
  vi.spyOn(ServerStore.prototype, "transaction").mockImplementation(function (this: ServerStore, run: () => unknown) {
    const result = transaction.call(this, run);
    // Once the room's side has committed, the same id is removed and added again, already stopped, with the same settings.
    if (!replaced && service.listRooms({ read_only: true, include_archived: true }).rooms.length === 0) {
      replaced = true;
      store.removeWorker("w1");
      store.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, later);
      store.db.prepare("UPDATE workers SET desired = 'stopped' WHERE worker_id = 'w1'").run();
    }
    return result;
  } as typeof transaction);
  const result = await close("delete");
  vi.restoreAllMocks();
  expect(replaced).toBe(true);
  // The record the close stopped is gone. The one now under its id is someone else's, and nobody is told to remove it.
  expect(result.members).toContainEqual(expect.objectContaining({ id: "w1", result: "stopped and removed" }));
  expect(result.note).toBe("w1 changed after the room closed and was left untouched.");
  expect(result.note).not.toContain("tt server remove w1");
  expect(store.worker("w1")).toMatchObject({ created_at: later, desired: "stopped" });
});

test("a stopped record whose settings changed after the room closed is left untouched, with no remove command", async () => {
  const { service, store, close } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const transaction = ServerStore.prototype.transaction;
  let changed = false;
  vi.spyOn(ServerStore.prototype, "transaction").mockImplementation(function (this: ServerStore, run: () => unknown) {
    const result = transaction.call(this, run);
    if (!changed && service.listRooms({ read_only: true, include_archived: true }).rooms.length === 0) {
      changed = true;
      const spec = JSON.parse(store.worker("w1")!.spec_json) as Record<string, unknown>;
      store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = 'w1'").run(JSON.stringify({ ...spec, env: [{ name: "X", from: "literal", value: "1" }] }));
    }
    return result;
  } as typeof transaction);
  const result = await close("delete");
  vi.restoreAllMocks();
  expect(changed).toBe(true);
  expect(result.members).toContainEqual(expect.objectContaining({ id: "w1", result: "stopped, record left behind" }));
  expect(result.note).toBe("w1 changed after the room closed and was left untouched.");
  expect(store.worker("w1")).not.toBeNull();
});

test("a stopped record someone else removed after the room closed is not reported as left behind", async () => {
  const { service, store, close } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const transaction = ServerStore.prototype.transaction;
  let removed = false;
  vi.spyOn(ServerStore.prototype, "transaction").mockImplementation(function (this: ServerStore, run: () => unknown) {
    const result = transaction.call(this, run);
    if (!removed && service.listRooms({ read_only: true, include_archived: true }).rooms.length === 0) {
      removed = true;
      store.removeWorker("w1");
    }
    return result;
  } as typeof transaction);
  const result = await close("delete");
  vi.restoreAllMocks();
  expect(removed).toBe(true);
  expect(result.members).toContainEqual(expect.objectContaining({ id: "w1", result: "stopped and removed" }));
  expect(result.note).toBeUndefined();
});

test("the check before any stop runs under the server and room write locks, server first", async () => {
  const { store, service, commands, close, serverRuns } = closeFixture();
  serverRuns();
  const held: Array<{ server: boolean; room: boolean; desired: string | undefined }> = [];
  // The close opens its own connection to the server state, so its write lock is read from there.
  let serverWrites = 0;
  const transaction = ServerStore.prototype.transaction;
  const spy = vi.spyOn(ServerStore.prototype, "transaction").mockImplementation(function <T>(this: ServerStore, fn: () => T): T {
    return transaction.call(this, () => {
      serverWrites += 1;
      try { return fn(); } finally { serverWrites -= 1; }
    }) as T;
  });
  const stops = commands.closeRoomStops.bind(commands);
  commands.closeRoomStops = (args) => {
    // Entered with the server lock already held and the room lock not yet taken.
    held.push({ server: serverWrites > 0, room: service.db.inTransaction, desired: store.worker("w1")?.desired });
    return stops({ ...args, verify: () => {
      held.push({ server: serverWrites > 0, room: service.db.inTransaction, desired: store.worker("w1")?.desired });
      args.verify();
    } });
  };
  try { await expect(close("archive")).rejects.toThrow(/did not stop/); } finally { spy.mockRestore(); }
  expect(held).toEqual([
    { server: true, room: false, desired: "running" },
    { server: true, room: true, desired: "running" }
  ]);
  expect(store.worker("w1")).toMatchObject({ desired: "stopped" });
});

test("a worker record that changed while the room was being told stops nothing", async () => {
  const { store, commands, close, members, serverRuns } = closeFixture();
  serverRuns();
  const send = commands.sendMessageAndWake.bind(commands);
  commands.sendMessageAndWake = async (identity, input) => {
    const sent = await send(identity, input);
    if (input.body.startsWith("The operator is closing")) {
      store.db.prepare("UPDATE workers SET spec_json = json_set(spec_json, '$.env', json('[\"CHANGED\"]')) WHERE worker_id = 'w1'").run();
    }
    return sent;
  };
  await expect(close("archive")).rejects.toThrow(/w1 changed, so it is still open and nothing was stopped or removed/);
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
  expect(members()).toContain("claude:worker");
});

test("a stop step that fails part-way rolls back and names no worker as told to stop", async () => {
  const { store, cwd, close, addWorker, serverRuns } = closeFixture();
  addWorker("w3", cwd, 203);
  serverRuns();
  const setDesired = ServerStore.prototype.setDesired;
  const spy = vi.spyOn(ServerStore.prototype, "setDesired").mockImplementation(function (this: ServerStore, ...args: Parameters<ServerStore["setDesired"]>) {
    if (args[0] === "w3") throw new ProtocolError("target_active", "w3 cannot be stopped right now.");
    return setDesired.apply(this, args);
  });
  let message = "";
  try { await close("archive"); } catch (error) { message = (error as Error).message; } finally { spy.mockRestore(); }
  expect(message).toContain("w3 cannot be stopped right now.");
  expect(message).not.toContain("told");
  expect(message).not.toContain("w1");
  expect(store.worker("w1")).toMatchObject({ desired: "running" });
  expect(store.worker("w3")).toMatchObject({ desired: "running" });
});

test("the final close takes the server write lock before the room write lock", async () => {
  const { store, service, close } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  const transaction = ServerStore.prototype.transaction;
  const lockAcquisitions: boolean[] = [];
  const spy = vi.spyOn(ServerStore.prototype, "transaction").mockImplementation(function <T>(this: ServerStore, fn: () => T): T {
    if (!this.db.inTransaction) lockAcquisitions.push(service.db.inTransaction);
    return transaction.call(this, fn) as T;
  });
  try { await close("archive"); } finally { spy.mockRestore(); }
  expect(lockAcquisitions.length).toBeGreaterThan(0);
  expect(lockAcquisitions).not.toContain(true);
});

test("a refused room commit cannot remove the stopped worker record", async () => {
  const { store, commands, service, close, members } = closeFixture();
  store.endGeneration("w1", 1, AT, { code: 0 });
  service.db.exec(`CREATE TEMP TABLE review_parent(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE review_child(parent_id INTEGER REFERENCES review_parent(id) DEFERRABLE INITIALLY DEFERRED);`);
  const writeRoom = commands.closeRoom.bind(commands);
  commands.closeRoom = (args) => writeRoom({ ...args, verify: () => {
    args.verify();
    service.db.prepare("INSERT INTO review_child VALUES (999)").run();
  } });
  await expect(close("archive")).rejects.toThrow(/FOREIGN KEY constraint/);
  expect(members()).toContain("claude:pane");
  expect(store.worker("w1")).not.toBeNull();
  expect(service.listRooms({ read_only: true }).rooms).toHaveLength(1);
});

test("archive is reversible, hides retained history, and refuses background joins", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const cwd = makeRoomFolder("alpha");
  const actor = deriveHumanCliIdentity();
  const commands = new TalkingStickCommands(service);
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:worker", process_metadata: member("worker", 300) });
  const setArchive = (archived: boolean) => changeRoomArchive(commands, dataDir, actor, { room_id: room.room_id, archived });
  expect(() => setArchive(true)).toThrow(/remove members/);
  const goal = service.addGoal({ room_id: room.room_id, agent_id: "claude:worker", brief: "Keep history", completion_criterion: "Retained" });
  const blocker = service.addBlocker({ room_id: room.room_id, agent_id: "claude:worker", body: "Need help" });
  service.leaveRoom({ room_id: room.room_id, agent_id: "claude:worker" });
  expect(() => setArchive(true)).toThrow(/open blockers/);
  await commands.sendMessageAndWake(actor, { room_id: room.room_id, resolves: blocker.blocker_id, body: "Proceed" });
  expect(setArchive(true).archived_at).toBe(AT);
  expect(service.listRooms({ read_only: true }).rooms).toEqual([]);
  expect(service.listRooms({ read_only: true, include_archived: true }).rooms).toMatchObject([{ room_id: room.room_id, archived_at: AT }]);
  expect(service.listGoals({ room_id: room.room_id })).toMatchObject([{ goal_id: goal.goal_id, status: "open" }]);
  expect(() => service.joinPath({ context_path: cwd, agent_id: "claude:background" })).toThrow(/archived/i);
  expect(service.joinPath({ context_path: cwd, agent_id: "claude:explicit", reopen_archived: true }).room_id).toBe(room.room_id);
  expect(service.listRooms({ read_only: true }).rooms).toMatchObject([{ room_id: room.room_id, archived_at: null }]);
});

test("stick holder whose per-turn guardian heartbeats as human_guardian stays in room.agents and aliveByRoom", async () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const cwd = makeRoomFolder("venture");
  const joined = service.joinPath({ context_path: cwd, agent_id: "agy:4f4cad99", process_metadata: { ...member("agy", 101), harness_name: "antigravity", display_name: "agy" } });
  const roomId = joined.room_id;
  service.joinPath({ context_path: cwd, agent_id: "claude:eac2f49a", process_metadata: { ...member("claude", 102), harness_name: "claude", display_name: "claude" } });
  service.joinPath({ context_path: cwd, agent_id: "codex:c656d9ed", process_metadata: { ...member("codex", 103), harness_name: "codex", display_name: "codex" } });
  // Human chat observer and human CLI participant stay excluded from room.agents.
  service.joinPath({ context_path: cwd, agent_id: "human:operator:chat:1", process_metadata: { session_kind: "human_chat" } });
  service.joinPath({ context_path: cwd, agent_id: OPERATOR, process_metadata: { session_kind: "human_cli" } });

  // Claude claims the stick and its per-turn guardian joins/heartbeats with session_kind = "human_guardian".
  await service.waitForTurn({ room_id: roomId, agent_id: "claude:eac2f49a", max_wait_ms: 0, auto_claim: true, allow_solo_claim: true });
  service.joinPath({
    context_path: cwd,
    agent_id: "claude:eac2f49a",
    process_metadata: { ...member("claude", 102), session_kind: "human_guardian", harness_name: "claude", display_name: "claude" }
  });

  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  store.addWorker({ worker_id: "venture-claude", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({
    worker_id: "venture-claude", generation: 1, pid: 102, process_started_at: AT, pgid: 102,
    session_id: "claude", state: "busy", started_at: AT
  });

  const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT));
  const room = snapshot.rooms.find(entry => entry.id === roomId)!;
  expect(room.stick_holder).toBe("claude:eac2f49a");
  expect(room.agents.map(a => ({ id: a.id, state: a.state, worker_id: a.worker_id }))).toEqual([
    { id: "agy:4f4cad99", state: "idle", worker_id: null },
    { id: "claude:eac2f49a", state: "stick", worker_id: "venture-claude" },
    { id: "codex:c656d9ed", state: "idle", worker_id: null }
  ]);
  expect(room.counts.agents).toBe(3);
  expect(room.counts.working).toBe(1);

  // A 4th agent joining later appears in the updated snapshot while claude still holds the stick.
  service.joinPath({ context_path: cwd, agent_id: "grok:ddd44444", process_metadata: { ...member("grok", 104), harness_name: "grok", display_name: "grok" } });
  const afterJoin = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT));
  const updated = afterJoin.rooms.find(entry => entry.id === roomId)!;
  expect(updated.agents.map(a => a.id)).toEqual(["agy:4f4cad99", "claude:eac2f49a", "codex:c656d9ed", "grok:ddd44444"]);
});

test("G59 truthful pairing: never infers external or running for lost, ended, or ambiguous workers and preserves foreign safety", () => {
  const { service, dataDir, makeRoomFolder } = fixture();
  const roomA = makeRoomFolder("alpha");
  const roomB = makeRoomFolder("beta");
  const joinedA = service.joinPath({
    context_path: roomA,
    agent_id: "claude:paired01",
    process_metadata: { ...member("claude-paired", 201), harness_name: "claude", display_name: "claude" }
  });
  const roomIdA = joinedA.room_id;
  // Proven live external member (no worker anywhere).
  service.joinPath({
    context_path: roomA,
    agent_id: "grok:ext00001",
    process_metadata: { ...member("grok-ext", 202), harness_name: "grok", display_name: "grok" }
  });
  // Disconnected / lost member (pid 401 is gone in fixture) whose managed worker actually ended while desired=running.
  service.joinPath({
    context_path: roomA,
    agent_id: "codex:lost0001",
    process_metadata: { ...member("codex-lost", 401), harness_name: "codex", display_name: "codex" }
  });
  // Ambiguous duplicate-worker member: two workers in roomA claim the same session/agent.
  service.joinPath({
    context_path: roomA,
    agent_id: "agy:dup00001",
    process_metadata: { ...member("agy-dup", 204), harness_name: "antigravity", display_name: "agy" }
  });
  // Foreign-hosted member: worker lives in roomB, agent joined roomA too (with server wake endpoint so it is a managed member).
  const foreignB = service.joinPath({
    context_path: roomB,
    agent_id: "codex:foreign1",
    process_metadata: { ...member("codex-foreign", 205), harness_name: "codex", display_name: "codex" }
  });
  service.joinPath({
    context_path: roomA,
    agent_id: "codex:foreign1",
    process_metadata: { ...member("codex-foreign", 205), harness_name: "codex", display_name: "codex" }
  });
  const pathsObj = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(pathsObj.database);
  cleanup.push(() => store.close());
  for (const rId of [foreignB.room_id, roomIdA]) {
    service.registerNativeWakeEndpoint({
      room_id: rId, agent_id: "codex:foreign1", transport: "server",
      address: `${pathsObj.legacySocket}#w-foreign@1`, secret: "foreign-fixture",
      harness_session_id: "harness:codex-foreign", host_id: HOST
    });
  }
  // 1. Proven live pair in roomA.
  store.addWorker({ worker_id: "w-paired", harness: "claude", cwd: roomA, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({
    worker_id: "w-paired", generation: 1, pid: 201, process_started_at: AT, pgid: 201,
    session_id: "claude-paired", state: "idle", started_at: AT
  });

  // 2. Worker desired=running whose latest generation ACTUALLY ENDED (restart/crash mismatch).
  store.addWorker({ worker_id: "w-ended", harness: "codex", cwd: roomA, permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({
    worker_id: "w-ended", generation: 1, pid: 401, process_started_at: AT, pgid: 401,
    session_id: "codex-lost", state: "idle", started_at: AT
  });
  store.endGeneration("w-ended", 1, AT, { reason: "exited", code: 0, signal: null });

  // 3. Ambiguous duplicate workers claiming agy:dup00001 in roomA (same session and pid -> ambiguous!).
  for (const wid of ["w-dup-1", "w-dup-2"] as const) {
    store.addWorker({ worker_id: wid, harness: "antigravity", cwd: roomA, permissions: { harness: "antigravity", mode: "default" }, env: [] }, OPERATOR, AT);
    store.recordGeneration({
      worker_id: wid, generation: 1, pid: 204, process_started_at: AT, pgid: 204,
      session_id: "agy-dup", state: "idle", started_at: AT
    });
  }

  // 4. Unlinked running worker waiting to join roomA.
  store.addWorker({ worker_id: "w-waiting", harness: "grok", cwd: roomA, permissions: { harness: "grok", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({
    worker_id: "w-waiting", generation: 1, pid: 210, process_started_at: AT, pgid: 210,
    session_id: "grok-wait", state: "starting", started_at: AT
  });

  // 5. Foreign worker owned by roomB.
  store.addWorker({ worker_id: "w-foreign", harness: "codex", cwd: roomB, permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({
    worker_id: "w-foreign", generation: 1, pid: 205, process_started_at: AT, pgid: 205,
    session_id: "codex-foreign", state: "idle", started_at: AT
  });

  const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT));
  const alpha = snapshot.rooms.find(entry => entry.id === roomIdA)!;
  const byId = new Map(alpha.agents.map(agent => [agent.id, agent]));

  // Proven pair: paired and omitted from management_workers.
  expect(byId.get("claude:paired01")?.pairing).toBe("paired");
  expect(byId.get("claude:paired01")?.worker_id).toBe("w-paired");

  // Proven live external: explicitly external.
  expect(byId.get("grok:ext00001")?.pairing).toBe("external");
  expect(byId.get("grok:ext00001")?.worker_id).toBeNull();
  expect(byId.get("grok:ext00001")?.model?.unsupported_reason).toBe("External session — shrooms cannot inspect or switch its model.");

  // Lost member: NEVER labeled external; unlinked with honest model reason.
  expect(byId.get("codex:lost0001")?.state).toBe("lost");
  expect(byId.get("codex:lost0001")?.pairing).toBe("unlinked");
  expect(byId.get("codex:lost0001")?.worker_id).toBeNull();
  expect(byId.get("codex:lost0001")?.model?.unsupported_reason).toBe("Worker link unavailable");

  // Ambiguous duplicate workers: refused (no linking by name/order).
  expect(byId.get("agy:dup00001")?.pairing).toBe("unlinked");
  expect(byId.get("agy:dup00001")?.worker_id).toBeNull();
  expect(byId.get("agy:dup00001")?.model?.unsupported_reason).toBe("Worker link unavailable");

  // Managed member without positive foreign-ownership socket/lock proof fails closed to unlinked (never external, never member.remove).
  const foreignAgent = byId.get("codex:foreign1");
  expect(foreignAgent?.pairing).toBe("unlinked");
  expect(foreignAgent?.worker_id).toBeNull();
  expect(foreignAgent?.menu).toEqual([]);

  // Unlinked workers report true actual_state / running / status_label instead of raw desired=running.
  const unlinked = new Map(alpha.management_workers.map(w => [w.id, w]));
  expect(unlinked.has("w-paired")).toBe(false);
  expect(unlinked.get("w-ended")).toMatchObject({
    desired: "running",
    actual_state: "ended",
    running: false,
    status_label: "Ended (configured to run)"
  });
  expect(unlinked.get("w-waiting")).toMatchObject({
    desired: "running",
    running: true,
    status_label: "Waiting to join"
  });
  expect(unlinked.has("w-dup-1")).toBe(true);
  expect(unlinked.has("w-dup-2")).toBe(true);
});

test("G59 PR-A: bidirectional uniqueness rejects duplicate seats in both orders and checks local host and normalized harness", () => {
  for (const seats of [["claude:paired01", "claude:alias02"], ["claude:alias02", "claude:paired01"]] as const) {
    const { service, dataDir, makeRoomFolder } = fixture();
    const roomA = makeRoomFolder("alpha");
    let roomIdA = "";
    for (const [idx, agentId] of seats.entries()) {
      const joined = service.joinPath({
        context_path: roomA,
        agent_id: agentId,
        process_metadata: {
          ...member("claude-paired", 201),
          harness_name: idx === 0 ? "claude" : " Claude ",
          display_name: "claude"
        }
      });
      roomIdA = joined.room_id;
    }
    // A remote-host member with identical session/pid must not collide with a single local worker pair.
    const roomB = makeRoomFolder("beta");
    const joinedB = service.joinPath({
      context_path: roomB,
      agent_id: "claude:local001",
      process_metadata: { ...member("claude-local", 202), harness_name: "claude", display_name: "claude" }
    });
    service.joinPath({
      context_path: roomB,
      agent_id: "claude:remote01",
      process_metadata: {
        ...member("claude-local", 202),
        harness_name: "claude",
        harness_host_id: "other-host",
        host_id: "other-host",
        display_name: "claude"
      }
    });

    const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
    cleanup.push(() => store.close());
    store.addWorker({ worker_id: "w-paired", harness: "claude", cwd: roomA, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
    store.recordGeneration({
      worker_id: "w-paired", generation: 1, pid: 201, process_started_at: AT, pgid: 201,
      session_id: "claude-paired", state: "idle", started_at: AT
    });
    store.addWorker({ worker_id: "w-local", harness: "claude", cwd: roomB, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
    store.recordGeneration({
      worker_id: "w-local", generation: 1, pid: 202, process_started_at: AT, pgid: 202,
      session_id: "claude-local", state: "idle", started_at: AT
    });

    const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT));
    const alpha = snapshot.rooms.find(entry => entry.id === roomIdA)!;
    for (const agentId of seats) {
      const seat = alpha.agents.find(agent => agent.id === agentId)!;
      expect(seat.pairing).toBe("unlinked");
      expect(seat.worker_id).toBeNull();
      expect(seat.menu).toEqual([]);
      expect(seat.model?.unsupported_reason).toBe("Worker link unavailable");
    }
    expect(alpha.management_workers.map(w => w.id)).toContain("w-paired");

    // In room B, the local seat pairs cleanly with w-local while the remote-host seat does not claim it.
    const beta = snapshot.rooms.find(entry => entry.id === joinedB.room_id)!;
    expect(beta.agents.find(a => a.id === "claude:local001")).toMatchObject({ pairing: "paired", worker_id: "w-local" });
    expect(beta.agents.find(a => a.id === "claude:remote01")?.worker_id).toBeNull();
  }
});

test("a worker restart shows one Restarting status by phase, then the member's own state once it rejoins or stalls", () => {
  const { dataDir, makeRoomFolder } = fixture();
  const gone = new Set<number>();
  const service = new TalkingStickService({ dataDir, hostId: HOST, now: () => new Date(AT),
    processLivenessChecker: metadata => gone.has(Number(metadata.harness_pid)) ? "gone" : "alive" });
  cleanup.push(() => service.close());
  const cwd = makeRoomFolder("restart-room");
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:w1", process_metadata: member("w1", 501) }).room_id;
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  store.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w1", generation: 1, pid: 501, process_started_at: AT, pgid: 501, session_id: "w1", state: "idle", started_at: AT });
  const view = (now = AT_MS) => {
    const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(now));
    const agent = snapshot.rooms.find(entry => entry.id === room)!.agents.find(entry => entry.id === "claude:w1")!;
    return { agent, needs: snapshot.needs.filter(need => need.subject_id === "claude:w1" || need.subject_id === "w1").map(need => need.kind) };
  };
  expect(view().agent).toMatchObject({ state: "idle" });

  // 1. Restart accepted, old generation still stopping.
  store.requestRestart("w1", false, OPERATOR, AT);
  expect(view().agent).toMatchObject({ state: "restarting", doing: "Restarting · stopping the old session",
    since: AT, restart: { phase: "stopping", since: AT, overdue: false } });
  // An old generation that outlasts the recovery window is a stalled stop, not a normal restart.
  expect(view(AT_MS + 181_000)).toEqual({ agent: expect.objectContaining({ state: "idle",
    doing: "Restart stalled while stopping the old session", restart: { phase: "stopping", since: AT, overdue: true } }), needs: [] });
  // 2. Old generation gone, start waiting in the stagger: still one Restarting status, no lost alert.
  gone.add(501);
  const endedAt = new Date(AT_MS + 1_000).toISOString();
  store.endGeneration("w1", 1, endedAt, { reason: "stopped" });
  store.setNextStart("w1", new Date(AT_MS + 26_000).toISOString());
  expect(view(AT_MS + 5_000)).toEqual({ agent: expect.objectContaining({ state: "restarting", worker_id: "w1",
    doing: "Restarting · starting", since: endedAt, restart: { phase: "starting", since: endedAt, overdue: false } }), needs: [] });
  // 3. Next generation started on the same session, member not yet back.
  store.clearRestart("w1");
  store.setNextStart("w1", null);
  const startedAt = new Date(AT_MS + 27_000).toISOString();
  store.recordGeneration({ worker_id: "w1", generation: 2, pid: 502, process_started_at: startedAt, pgid: 502, session_id: "w1", state: "idle", started_at: startedAt });
  expect(view(AT_MS + 30_000)).toEqual({ agent: expect.objectContaining({ state: "restarting",
    doing: "Restarting · rejoining the room", restart: { phase: "rejoining", since: startedAt, overdue: false } }), needs: [] });
  // 4. Past the recovery window it is no longer hidden: the member is lost, with the stalled phase as its reason.
  expect(view(AT_MS + 27_000 + 181_000)).toEqual({ agent: expect.objectContaining({ state: "lost",
    doing: "Restart stalled while rejoining the room", restart: expect.objectContaining({ overdue: true }) }), needs: ["lost_agent"] });
  // 5. A definitive bootstrap failure on the new generation before it rejoins carries its real hold and remedy.
  store.hold("w1", "bootstrap_failed", AT);
  const failed = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT_MS + 30_000));
  const failedAgent = failed.rooms.find(entry => entry.id === room)!.agents.find(entry => entry.id === "claude:w1")!;
  expect(failedAgent.state).not.toBe("restarting");
  expect(failedAgent.restart).toBeUndefined();
  expect(failedAgent.hold).toMatchObject({ reason: "bootstrap_failed" });
  expect(failed.needs.find(need => need.kind === "held_worker" && need.subject_id === "w1")).toMatchObject({
    summary: "w1 is held: bootstrap_failed", actions: ["worker.restart"], informational: false,
    hold: { reason: "bootstrap_failed" } });
  store.releaseHold("w1", "bootstrap_failed", AT);
  // 6. Verified rejoin with the new generation's own process ends the restart.
  service.joinPath({ context_path: cwd, agent_id: "claude:w1", process_metadata: { ...member("w1", 502), harness_process_started_at: startedAt } });
  expect(view(AT_MS + 40_000).agent).toMatchObject({ state: "idle" });
  expect(view(AT_MS + 40_000).agent.restart).toBeUndefined();
  // 7. A transient disconnect after that rejoin is a real loss, not a restart, even with the generation still live.
  gone.add(502);
  expect(view(AT_MS + 50_000)).toEqual({ agent: expect.objectContaining({ state: "lost", doing: null }), needs: ["lost_agent"] });
  expect(view(AT_MS + 50_000).agent.restart).toBeUndefined();
  // 8. A later generation the server started on its own (a crash restart) carries no restart evidence.
  store.endGeneration("w1", 2, new Date(AT_MS + 60_000).toISOString(), { reason: "crashed" });
  store.recordGeneration({ worker_id: "w1", generation: 3, pid: 503, process_started_at: startedAt, pgid: 503, session_id: "w1", state: "idle", started_at: startedAt });
  expect(view(AT_MS + 70_000).agent).toMatchObject({ state: "lost" });
  expect(view(AT_MS + 70_000).agent.restart).toBeUndefined();
});

test("a lost member beside a live generation with no accepted restart shows as lost, never Restarting", () => {
  const { dataDir, makeRoomFolder } = fixture();
  const gone = new Set<number>([701]);
  const service = new TalkingStickService({ dataDir, hostId: HOST, now: () => new Date(AT),
    processLivenessChecker: metadata => gone.has(Number(metadata.harness_pid)) ? "gone" : "alive" });
  cleanup.push(() => service.close());
  const cwd = makeRoomFolder("no-restart-room");
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:w3", process_metadata: member("w3", 701) }).room_id;
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  store.addWorker({ worker_id: "w3", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  // The old member is gone and a live generation runs the same session, but nobody asked for a restart.
  store.recordGeneration({ worker_id: "w3", generation: 1, pid: 702, process_started_at: AT, pgid: 702, session_id: "w3", state: "idle", started_at: AT });
  // A stop and resume clears any restart evidence too.
  store.requestRestart("w3", false, OPERATOR, AT);
  store.setDesired("w3", "stopped", OPERATOR, AT);
  store.setDesired("w3", "running", OPERATOR, AT);
  store.endGeneration("w3", 1, AT, { reason: "stopped" });
  store.recordGeneration({ worker_id: "w3", generation: 2, pid: 703, process_started_at: AT, pgid: 703, session_id: "w3", state: "idle", started_at: AT });
  const snapshot = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(AT_MS + 5_000));
  const agent = snapshot.rooms.find(entry => entry.id === room)!.agents.find(entry => entry.id === "claude:w3")!;
  expect(agent).toMatchObject({ state: "lost", doing: null });
  expect(agent.restart).toBeUndefined();
  expect(snapshot.needs.map(need => need.kind)).toContain("lost_agent");
});

test("a stalled start past the recovery window is flagged, while a scheduled stagger start is not", () => {
  const { dataDir, makeRoomFolder } = fixture();
  const gone = new Set<number>([601]);
  const service = new TalkingStickService({ dataDir, hostId: HOST, now: () => new Date(AT),
    processLivenessChecker: metadata => gone.has(Number(metadata.harness_pid)) ? "gone" : "alive" });
  cleanup.push(() => service.close());
  const cwd = makeRoomFolder("stall-room");
  const room = service.joinPath({ context_path: cwd, agent_id: "claude:w2", process_metadata: member("w2", 601) }).room_id;
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  store.addWorker({ worker_id: "w2", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w2", generation: 1, pid: 601, process_started_at: AT, pgid: 601, session_id: "w2", state: "idle", started_at: AT });
  store.requestRestart("w2", false, OPERATOR, AT);
  store.endGeneration("w2", 1, AT, { reason: "stopped" });
  const agent = (now: number) => buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) }, OPERATOR, new Date(now))
    .rooms.find(entry => entry.id === room)!.agents.find(entry => entry.id === "claude:w2")!;
  store.setNextStart("w2", new Date(AT_MS + 400_000).toISOString());
  expect(agent(AT_MS + 300_000)).toMatchObject({ state: "restarting", restart: { phase: "starting", overdue: false } });
  store.setNextStart("w2", null);
  expect(agent(AT_MS + 300_000)).toMatchObject({ state: "lost", doing: "Restart stalled while starting",
    restart: { phase: "starting", overdue: true } });
  // A pending restart without the server's acceptance time (an older server's record) is not shown as a restart.
  store.db.prepare("UPDATE workers SET restart_requested_at = NULL WHERE worker_id = 'w2'").run();
  expect(agent(AT_MS + 5_000)).toMatchObject({ state: "lost", doing: null });
  expect(agent(AT_MS + 5_000).restart).toBeUndefined();
});

test("buildPortalSnapshot marks unnamed empty no-keeper rooms as empty_unassigned, preserves deliberate named or active keeper-free rooms, and keeps available_sessions read-only without lifecycle stand-ins", () => {
  const { dataDir, makeRoomFolder, service } = fixture();
  const emptyDir = makeRoomFolder("2026-12-18-auto-empty");
  const namedEmptyDir = makeRoomFolder("2026-12-18-named-empty");
  const activeFreeDir = makeRoomFolder("deliberate-keeper-free");

  // 1. Auto-created empty room with no keeper, no members, no workers, no events, no declared name.
  const emptyRoom = service.openRoom({ context_path: emptyDir });

  // 2. Deliberately declared named empty room (provenance signal in .talking-stick/room.toml, not directory name).
  fs.mkdirSync(path.join(namedEmptyDir, ".talking-stick"), { recursive: true });
  fs.writeFileSync(path.join(namedEmptyDir, ".talking-stick", "room.toml"), 'id = "11111111-1111-4111-8111-111111111111"\nname = "deliberate-empty"\n');
  const namedEmptyRoom = service.openRoom({ context_path: namedEmptyDir });

  // 3. Deliberate keeper-free room with a confirmed joined member.
  const joinedFree = service.joinPath({
    context_path: activeFreeDir,
    agent_id: "claude:free0001",
    process_metadata: {
      harness_name: "claude",
      harness_session_id: "harness:free-sess",
      harness_host_id: service.getHostId(),
      harness_pid: 301,
      harness_process_started_at: AT
    }
  });

  // 4. Unattached stopped worker configured for activeFreeDir (never joined).
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  store.addWorker(
    { worker_id: "w-unattached-codex", harness: "codex", cwd: activeFreeDir, permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" }, env: [] },
    OPERATOR,
    AT
  );
  store.setDesired("w-unattached-codex", "stopped", OPERATOR, AT);

  // 5. Worker with restart_pending (restart_next = 1) must also never offer Attach.
  store.addWorker(
    { worker_id: "w-restarting-claude", harness: "claude", cwd: activeFreeDir, permissions: { harness: "claude", mode: "default" }, env: [] },
    OPERATOR,
    AT
  );
  store.requestRestart("w-restarting-claude", false, OPERATOR, AT);

  const snapshot = buildPortalSnapshot(
    service,
    { kind: "ready", daemon: "running", workers: readServerWorkers(store.db) },
    OPERATOR,
    new Date(AT)
  );

  const projectedEmpty = snapshot.rooms.find(r => r.id === emptyRoom.room_id)!;
  expect(projectedEmpty.empty_unassigned).toBe(true);
  expect(projectedEmpty.agents).toHaveLength(0);

  // Deliberate named empty room is preserved on the world map by declaration provenance, not name guessing.
  const projectedNamedEmpty = snapshot.rooms.find(r => r.id === namedEmptyRoom.room_id)!;
  expect(projectedNamedEmpty.empty_unassigned).toBeUndefined();

  const projectedFree = snapshot.rooms.find(r => r.id === joinedFree.room_id)!;
  expect(projectedFree.empty_unassigned).toBeUndefined();
  expect(projectedFree.agents.map(a => a.id)).toEqual(["claude:free0001"]);

  // Unattached & restarting workers appear in available_sessions strictly read-only (never Attach) and NEVER in room.agents.
  const bySessionId = new Map(snapshot.available_sessions.map(s => [s.id, s]));
  expect(bySessionId.get("worker:w-unattached-codex")).toEqual(
    expect.objectContaining({
      id: "worker:w-unattached-codex",
      label: "w-unattached-codex",
      harness: "codex",
      host: service.getHostId(),
      room_id: joinedFree.room_id,
      worker_id: "w-unattached-codex",
      attach_reason: expect.stringContaining("read-only")
    })
  );
  expect("attach" in bySessionId.get("worker:w-unattached-codex")!).toBe(false);
  expect(bySessionId.get("worker:w-restarting-claude")).toEqual(
    expect.objectContaining({
      id: "worker:w-restarting-claude",
      harness: "claude",
      attach_reason: expect.stringContaining("read-only")
    })
  );
  expect("attach" in bySessionId.get("worker:w-restarting-claude")!).toBe(false);
});

function portalStopFixture() {
  const f = fixture();
  const folder = f.makeRoomFolder("stop-room");
  const room_id = f.service.openRoom({ context_path: folder }).room_id;
  const declared = new Set(["room.down.preview", "room.down", "room.down.cancel", "room.reopen"]);
  const make = (actor = OPERATOR) => {
    const actions = new PortalActions(f.dataDir, declared, Date.now, 1000, undefined, { agent_id: actor, process_metadata: {} });
    cleanup.push(() => actions.close());
    return actions;
  };
  const actions = make();
  const run = (name: string, args = {}, confirmed = true, request_id = "req." + Math.random()) =>
    actions.run(name, { request_id, args: { room_id, ...args }, ...(confirmed ? { confirmed } : {}) });
  const preview = async () => {
    const reply = await run("room.down.preview", {}, false);
    expect(reply).toMatchObject({ status: 200, body: { ok: true } });
    if (!reply.body.ok) throw Error(reply.body.message);
    return reply.body.result as { confirmation: string; members: unknown[]; unmatched: string[] };
  };
  const status = () => buildPortalSnapshot(f.service, readServerSnapshot(f.dataDir), OPERATOR, new Date())
    .rooms.find(room => room.id === room_id)!.shutdown;
  return { ...f, folder, room_id, actions, make, run, preview, status };
}

test("portal shutdown requires a human, an exact preview and confirmation, then runs once and preserves history", async () => {
  const f = portalStopFixture();
  const { room_id, run, preview, status } = f;
  expect((await f.make("agy:a").run("room.down.preview", { request_id: "agent", args: { room_id } })).status).toBe(403);
  const { confirmation } = await preview();
  expect((await run("room.down", { confirmation }, false)).status).toBe(409);
  expect((await run("room.down", { confirmation, timeout: 0 })).status).toBe(400);
  expect(status()).toBeNull();
  const start = () => run("room.down", { confirmation }, true, "start.one");
  const [first, duplicate] = await Promise.all([start(), start()]);
  expect(first).toMatchObject({ status: 200, body: { result: { phase: "closing" } } });
  expect(duplicate).toEqual(first);
  expect((await run("room.down", { confirmation })).status).toBe(409);
  await vi.waitFor(() => expect(status()?.phase).toBe("down"));
  const attempt = status()!.attempt;
  expect((await run("room.down.cancel", { attempt })).status).toBe(409);
  expect((await run("room.reopen", { attempt })).status).toBe(200);
  expect((await run("room.down", { confirmation })).status).toBe(409);
  expect(status()).toBeNull();
  expect(fs.existsSync(path.join(f.folder, "package.json"))).toBe(true);
  expect(f.service.getRoomEvents({ room_id, include_all: true }).filter(e => e.event_type === "room_down")).toHaveLength(1);
});

test("portal shutdown rejects changed members, stale cancels and old previews even after cancel", async () => {
  const f = portalStopFixture();
  const { room_id, run, preview, status } = f;
  const stale = await preview();
  f.service.joinPath({ context_path: f.folder, agent_id: "claude:busy" });
  expect((await run("room.down", { confirmation: stale.confirmation })).status).toBe(409);
  expect(f.service.getRoomDown(room_id)).toBeNull();
  const before = await preview();
  expect(before.members).toMatchObject([{ agent: "claude:busy", method: "none" }]);
  expect((await run("room.down", { confirmation: before.confirmation })).status).toBe(200);
  const attempt = status()!.attempt;
  expect(status()).toMatchObject({ phase: "closing", members: [{ agent: "claude:busy", park: "requested" }] });
  expect(JSON.stringify(status())).not.toMatch(/identity|server_address|stop_owner|stop_detail|harness_pid/);
  expect((await run("room.down.cancel", { attempt })).status).toBe(200);
  expect((await run("room.down", { confirmation: before.confirmation })).status).toBe(409);
  const next = await preview();
  expect((await run("room.down", { confirmation: next.confirmation })).status).toBe(200);
  const current = status()!.attempt;
  expect(current).not.toBe(attempt);
  expect((await run("room.down.cancel", { attempt })).status).toBe(409);
  expect(status()).toMatchObject({ phase: "closing", attempt: current });
  f.service.parkRoomDown({ room_id, agent_id: "claude:busy", attempt_id: current,
    report: { git_state: "clean", unpushed: [], status: "private report" } });
  await vi.waitFor(() => expect(status()).toMatchObject({ phase: "down", members: [{ park: "parked", stop: "manual" }] }));
  expect(JSON.stringify(status())).not.toContain("private report");
});

test("portal shutdown uses the selected profile and never stops unmatched workers", async () => {
  const f = portalStopFixture();
  const store = new ServerStore(serverPaths(prepareServerRoot(f.dataDir).dir).database);
  cleanup.push(() => store.close());
  vi.stubEnv("TALKING_STICK_DATA_DIR", f.makeRoomFolder("another-profile"));
  const stale = await f.preview();
  store.addWorker({ worker_id: "unattached", cwd: f.folder, harness: "claude", env: [],
    permissions: { harness: "claude", mode: "default" } }, OPERATOR, AT);
  expect((await f.run("room.down", { confirmation: stale.confirmation })).status).toBe(409);
  const plan = await f.preview();
  expect(plan.unmatched).toEqual(["unattached"]);
  expect((await f.run("room.down", { confirmation: plan.confirmation })).status).toBe(200);
  await vi.waitFor(() => expect(f.status()).toMatchObject({ phase: "down", members: [
    { agent: "server:unattached", stop: "unverified" }
  ] }));
  expect(store.worker("unattached")?.desired).toBe("running");
});

test("keeper_menu advisory model_choices use fresh same-harness catalogs with sanitized labels, stable IDs only, and zero worker metadata", () => {
  const { dataDir, service, makeRoomFolder } = fixture();
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
  cleanup.push(() => store.close());
  const room = makeRoomFolder("room-cat");

  // Fresh running Claude worker with control chars in label + one invalid model ID (leading '-').
  store.addWorker({ worker_id: "w-claude-fresh", harness: "claude", cwd: room, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w-claude-fresh", generation: 1, pid: 301, process_started_at: AT, pgid: 301, session_id: "claude-f1", state: "idle", started_at: AT });
  store.updateWorkerModelCatalog("w-claude-fresh", {
    models: [
      { id: "claude-opus-4-6", label: "Opus\u0007 4.6\u202e" },
      { id: "-bad-flag", label: "Flag" },
      { id: "has space", label: "Spaced" },
      { id: "claude-sonnet-4-6", label: "Sonnet 4.6" }
    ],
    default_model: "claude-sonnet-4-6",
    account_binding: "secret-acct-hash",
    refresh_status: "fresh",
    fetched_at: AT
  });

  // Stale running Claude worker AND unstarted Claude worker must NOT contribute advisory choices!
  store.addWorker({ worker_id: "w-claude-stale", harness: "claude", cwd: room, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w-claude-stale", generation: 1, pid: 302, process_started_at: AT, pgid: 302, session_id: "claude-s1", state: "idle", started_at: AT });
  store.updateWorkerModelCatalog("w-claude-stale", {
    models: [{ id: "claude-stale-only", label: "Stale" }],
    default_model: "claude-stale-only",
    refresh_status: "stale",
    fetched_at: AT
  });
  store.addWorker({ worker_id: "w-claude-offline", harness: "claude", cwd: room, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.updateWorkerModelCatalog("w-claude-offline", {
    models: [{ id: "claude-offline-only", label: "Offline" }],
    default_model: "claude-offline-only",
    refresh_status: "fresh",
    fetched_at: AT
  });

  // Fresh running Codex worker contributes ONLY to codex choices (not claude!).
  store.addWorker({ worker_id: "w-codex-fresh", harness: "codex", cwd: room, permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w-codex-fresh", generation: 1, pid: 303, process_started_at: AT, pgid: 303, session_id: "codex-f1", state: "idle", started_at: AT });
  store.updateWorkerModelCatalog("w-codex-fresh", {
    models: [{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex" }],
    default_model: "gpt-5.3-codex",
    account_binding: "codex-acct-secret",
    refresh_status: "fresh",
    fetched_at: AT
  });

  const workers = readServerWorkers(store.db);
  // P04: inject raw control/bidi chars after readServerWorkers so advisoryStartModels' own catalogLabel sanitization is pinned!
  const freshClaude = workers.find(w => w.worker_id === "w-claude-fresh")!;
  freshClaude.model!.choices[0]!.label = "Raw\u0007\u202eOpus 4.6";
  const snap = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers }, OPERATOR, new Date(AT));
  const startMenu = snap.keeper_menu.find(entry => entry.action === "keeper.start")!;
  const claudeChoice = startMenu.choices.find(c => c.args.harness === "claude")!;
  const codexChoice = startMenu.choices.find(c => c.args.harness === "codex")!;

  expect(claudeChoice.model_choices).toEqual([
    { id: "claude-opus-4-6", label: "Raw  Opus 4.6" },
    { id: "claude-sonnet-4-6", label: "Sonnet 4.6" }
  ]);
  expect(codexChoice.model_choices).toEqual([
    { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" }
  ]);
  // Verify zero worker metadata or account bindings leaked into keeper_menu!
  const serialized = JSON.stringify(startMenu);
  expect(serialized).not.toContain("w-claude-fresh");
  expect(serialized).not.toContain("secret-acct-hash");
  expect(serialized).not.toContain("codex-acct-secret");
  expect(serialized).not.toContain("claude-stale-only");
  expect(serialized).not.toContain("claude-offline-only");
});

test("keeper.remote_control menu disables uncertain re-enable, pending updates, and unsupported harnesses with exact reasons", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shrooms-portal-krc-menu-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new TalkingStickService({ dataDir: dir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanup.push(() => service.close());

  const makeKeeper = (alias: string, overrides: Record<string, unknown>) => ({
    alias, harness: "claude" as const, worker_id: `keeper-${alias}`, desired: "running" as const, desired_version: 2,
    registered: true, hold_reason: null, state: "idle", generation: 1, session_id: `sess-${alias}`,
    restricted: true, remote_desired: true, remote_supported: true, remote: "on" as const,
    remote_url: null, remote_title: null, ...overrides
  });

  service.registerKeeper({
    alias: "uncertain-on", agent_id: "claude:uon",
    endpoint: { transport: "claude_inbox", address: "a1", secret: "sec-1", harness_session_id: "harness:sess-uncertain-on", host_id: HOST, pid: 701, process_started_at: AT }
  });
  service.registerKeeper({
    alias: "uncertain-off", agent_id: "claude:uoff",
    endpoint: { transport: "claude_inbox", address: "a2", secret: "sec-2", harness_session_id: "harness:sess-uncertain-off", host_id: HOST, pid: 702, process_started_at: AT }
  });
  service.registerKeeper({
    alias: "pending-k", agent_id: "claude:pend",
    endpoint: { transport: "claude_inbox", address: "a3", secret: "sec-3", harness_session_id: "harness:sess-pending-k", host_id: HOST, pid: 703, process_started_at: AT }
  });
  service.registerKeeper({
    alias: "codex-k", agent_id: "codex:ck",
    endpoint: { transport: "codex_queue", address: "sess-codex-k", secret: null, harness_session_id: "harness:sess-codex-k", host_id: HOST, pid: 704, process_started_at: AT }
  });

  const serverKeepers = [
    makeKeeper("uncertain-on", { remote_desired: true, remote: "uncertain" }),
    makeKeeper("uncertain-off", { remote_desired: false, remote: "uncertain" }),
    makeKeeper("pending-k", { remote_desired: false, remote: "pending" }),
    makeKeeper("codex-k", { harness: "codex" as const, remote_desired: false, remote_supported: false, remote: "off" })
  ];

  const snap = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: [] }, OPERATOR, new Date(AT), new Map(), serverKeepers);
  const itemFor = (alias: string) =>
    snap.keepers.find(k => k.alias === alias)!.menu!.find(m => m.action === "keeper.remote_control")!;

  // M01: uncertain re-enable is disabled with explicit restart reason; uncertain disable allows retry off.
  expect(itemFor("uncertain-on")).toMatchObject({
    enabled: false,
    args: { mode: "on" },
    reason: "Restart keeper before re-enabling remote control"
  });
  expect(itemFor("uncertain-off")).toMatchObject({
    enabled: true,
    label: "Retry turning remote control off",
    args: { mode: "off" },
    reason: null
  });
  // M02: pending update is disabled with waiting reason.
  expect(itemFor("pending-k")).toMatchObject({
    enabled: false,
    reason: "Waiting for remote control update"
  });
  // M03: unsupported harness is disabled with unsupported reason.
  expect(itemFor("codex-k")).toMatchObject({
    enabled: false,
    reason: "Not supported for this harness"
  });
});

test("G66 staggered recovery classifies verified recovering seats (active + lost_room_members) as read-only recovering with bounded rejoining overdue, and distinguishes orphan, stopped, blocked, and unknown without inferring authority", () => {
  const { dataDir, makeRoomFolder } = fixture();
  const service = new TalkingStickService({
    dataDir, hostId: HOST, now: () => new Date(AT),
    processLivenessChecker: metadata => (metadata.harness_pid !== null && metadata.harness_pid !== undefined && metadata.harness_pid >= 401 && metadata.harness_pid <= 409) ? "gone" : "alive"
  });
  cleanup.push(() => service.close());
  const roomDir = makeRoomFolder("staggered-recovery");
  const pathsObj = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(pathsObj.database);
  cleanup.push(() => store.close());

  const regManaged = (roomId: string, agentId: string, workerId: string, sessionId: string) => {
    service.registerNativeWakeEndpoint({
      room_id: roomId,
      agent_id: agentId,
      transport: "server",
      address: `${pathsObj.legacySocket}#${workerId}@1`,
      secret: `sec-${workerId}`,
      harness_session_id: `harness:${sessionId}`,
      host_id: HOST
    });
  };

  // 1. Active room member (codex) whose old process died (pid 401 -> gone) and worker is queued with next_at.
  const jCodex = service.joinPath({
    context_path: roomDir,
    agent_id: "codex:rec1",
    process_metadata: { ...member("sess-codex-rec", 401), harness_name: "codex", display_name: "codex" }
  });
  const roomId = jCodex.room_id;
  regManaged(roomId, "codex:rec1", "w-codex-rec", "sess-codex-rec");

  // 2. Lost room member (claude after SessionEnd, pid 409 -> gone) whose worker is starting -> rejoining -> paired.
  const jClaude = service.joinPath({
    context_path: roomDir,
    agent_id: "claude:rec2",
    process_metadata: { ...member("sess-claude-rec", 409), harness_name: "claude", display_name: "claude" }
  });
  regManaged(roomId, "claude:rec2", "w-claude-rec", "sess-claude-rec");
  expect(service.recordSessionLifecycle({
    harness: "claude", sessionId: "sess-claude-rec", pid: 409, processStartedAt: AT, event: "SessionEnd"
  })).toBe(1);

  // 3. Managed member whose worker was intentionally stopped -> unlinked_reason "stopped", NEVER "recovering" or "orphan".
  service.joinPath({
    context_path: roomDir,
    agent_id: "grok:stop1",
    process_metadata: { ...member("sess-grok-stop", 402), harness_name: "grok", display_name: "grok" }
  });
  regManaged(roomId, "grok:stop1", "w-grok-stop", "sess-grok-stop");

  // 4. Managed member whose worker is held/blocked -> unlinked_reason "blocked", NEVER "recovering".
  service.joinPath({
    context_path: roomDir,
    agent_id: "codex:held1",
    process_metadata: { ...member("sess-codex-held", 403), harness_name: "codex", display_name: "codex" }
  });
  regManaged(roomId, "codex:held1", "w-codex-held", "sess-codex-held");

  // 5. Genuine orphan (managed member whose worker was removed or session does not match any worker, even with matching display name & path!).
  service.joinPath({
    context_path: roomDir,
    agent_id: "claude:orphan1",
    process_metadata: { ...member("sess-orphan-missing", 404), harness_name: "claude", display_name: "claude" }
  });
  regManaged(roomId, "claude:orphan1", "w-orphan-gone", "sess-orphan-missing");

  // Server workers:
  // w-codex-rec: ended generation, queued with next_start_at in future.
  store.addWorker({ worker_id: "w-codex-rec", harness: "codex", cwd: roomDir, permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w-codex-rec", generation: 1, pid: 401, process_started_at: AT, pgid: 401, session_id: "sess-codex-rec", state: "idle", started_at: AT });
  store.endGeneration("w-codex-rec", 1, AT, { reason: "restarted", code: 0, signal: null });
  const nextAt = new Date(AT_MS + 9_000).toISOString();
  store.db.prepare("UPDATE workers SET next_start_at = ? WHERE worker_id = ?").run(nextAt, "w-codex-rec");

  // w-claude-rec: currently starting generation 2 (same session).
  store.addWorker({ worker_id: "w-claude-rec", harness: "claude", cwd: roomDir, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w-claude-rec", generation: 2, pid: 502, process_started_at: AT, pgid: 502, session_id: "sess-claude-rec", state: "starting", started_at: AT });

  // w-grok-stop: intentionally stopped.
  store.addWorker({ worker_id: "w-grok-stop", harness: "grok", cwd: roomDir, permissions: { harness: "grok", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w-grok-stop", generation: 1, pid: 402, process_started_at: AT, pgid: 402, session_id: "sess-grok-stop", state: "idle", started_at: AT });
  store.endGeneration("w-grok-stop", 1, AT, { reason: "stopped", code: 0, signal: null });
  store.db.prepare("UPDATE workers SET desired = 'stopped' WHERE worker_id = ?").run("w-grok-stop");

  // w-codex-held: held/blocked.
  store.addWorker({ worker_id: "w-codex-held", harness: "codex", cwd: roomDir, permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w-codex-held", generation: 1, pid: 403, process_started_at: AT, pgid: 403, session_id: "sess-codex-held", state: "idle", started_at: AT });
  store.endGeneration("w-codex-held", 1, AT, { reason: "crashed", code: 1, signal: null });
  store.hold("w-codex-held", "auth_required", AT);

  // Unmatched worker with same harness + cwd as claude:orphan1 but DIFFERENT session -> must NEVER link by display name/path!
  store.addWorker({ worker_id: "w-claude-other", harness: "claude", cwd: roomDir, permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, AT);
  store.recordGeneration({ worker_id: "w-claude-other", generation: 1, pid: 509, process_started_at: AT, pgid: 509, session_id: "sess-completely-different", state: "starting", started_at: AT });

  // Stage 1: queued + starting.
  const snap1 = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db, AT_MS) }, OPERATOR, new Date(AT_MS));
  const room1 = snap1.rooms.find(r => r.id === roomId)!;
  const byId1 = new Map(room1.agents.map(a => [a.id, a]));

  // Verified recovering seats: read-only (worker_id: null, menu: []), state: "recovering".
  // Their underlying workers remain reachable in management_workers with authorized controls, counted ONCE in room.recovery!
  expect(byId1.get("codex:rec1")).toMatchObject({
    state: "recovering",
    pairing: "recovering",
    worker_id: null,
    menu: [],
    recovery: { phase: "queued", next_at: nextAt, conversation: "same" }
  });
  expect((byId1.get("codex:rec1") as { recovery?: { ahead: number } }).recovery?.ahead).toBeGreaterThanOrEqual(1);
  expect(byId1.get("claude:rec2")).toMatchObject({
    state: "recovering",
    pairing: "recovering",
    worker_id: null,
    menu: [],
    recovery: { phase: "starting", ahead: 0, conversation: "same" }
  });
  const mgmt1 = new Map(room1.management_workers.map(w => [w.id, w]));
  expect(mgmt1.get("w-codex-rec")).toMatchObject({ category: "recovering", recovery: { phase: "queued" } });
  expect(mgmt1.get("w-codex-rec")!.menu.some(m => m.action === "worker.stop")).toBe(true);
  expect(mgmt1.get("w-claude-rec")).toMatchObject({ category: "recovering", recovery: { phase: "starting" } });
  expect(mgmt1.get("w-claude-rec")!.menu.some(m => m.action === "worker.stop")).toBe(true);
  // Room recovery summary counts each recovering worker exactly ONCE (2 matched seats + 1 unmatched starting worker = 3).
  expect(room1.recovery).toMatchObject({ total: 3, queued: 1, starting: 2, rejoining: 0, overdue: 0, next_at: nextAt });
  // Recovering seats do NOT produce alarming lost_agent needs while normal.
  expect(snap1.needs.some(n => n.kind === "lost_agent" && (n.subject_id === "codex:rec1" || n.subject_id === "claude:rec2"))).toBe(false);

  // Stopped, blocked, and genuine orphan are cleanly distinguished and never inferred as recovering or paired!
  expect(byId1.get("grok:stop1")).toMatchObject({ pairing: "unlinked", unlinked_reason: "stopped", worker_id: null, menu: [] });
  expect(byId1.get("codex:held1")).toMatchObject({ pairing: "unlinked", unlinked_reason: "blocked", worker_id: null, menu: [] });
  expect(byId1.get("claude:orphan1")).toMatchObject({ pairing: "unlinked", unlinked_reason: "orphan", worker_id: null, menu: [] });
  // Independently authorized management controls stay intact on management_workers with truthful categories!
  expect(mgmt1.get("w-grok-stop")).toMatchObject({ category: "stopped" });
  expect(mgmt1.get("w-grok-stop")!.menu.some(m => m.action === "worker.resume")).toBe(true);
  expect(mgmt1.get("w-codex-held")).toMatchObject({ category: "blocked" });
  expect(mgmt1.get("w-claude-other")).toMatchObject({ category: "recovering", recovery: { phase: "starting" } });
  expect(mgmt1.get("w-claude-other")!.menu.some(m => m.action === "worker.stop")).toBe(true);

  // Stage 2: Server unavailable -> NEVER guesses recovering or orphan; reports server_unavailable!
  const snapUnavail = buildPortalSnapshot(service, { kind: "unavailable", reason: "database" }, OPERATOR, new Date(AT_MS));
  const roomUnavail = snapUnavail.rooms.find(r => r.id === roomId)!;
  expect(roomUnavail.agents.find(a => a.id === "codex:rec1")).toMatchObject({ pairing: "unlinked", unlinked_reason: "server_unavailable", worker_id: null });
  expect(roomUnavail.agents.find(a => a.id === "claude:rec2")).toMatchObject({ pairing: "unlinked", unlinked_reason: "server_unavailable", worker_id: null });

  // Stage 3: w-claude-rec generation 2 transitions from starting -> idle (spawned, waiting to tt join -> "rejoining").
  store.updateGeneration("w-claude-rec", 2, { state: "idle" });
  const snapRejoin = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db, AT_MS + 10_000) }, OPERATOR, new Date(AT_MS + 10_000));
  const roomRejoin = snapRejoin.rooms.find(r => r.id === roomId)!;
  expect(roomRejoin.agents.find(a => a.id === "claude:rec2")).toMatchObject({
    state: "recovering",
    pairing: "recovering",
    worker_id: null,
    menu: [],
    recovery: { phase: "rejoining", ahead: 0, conversation: "same" }
  });
  expect(roomRejoin.recovery).toMatchObject({ rejoining: 1, overdue: 0 });

  // Stage 4: Bounded rejoining — past RESTART_RECOVERY_MS (180s), claude:rec2 becomes overdue -> state "lost" + needs attention,
  // while w-claude-rec STILL retains its authorized Stop control in management_workers (and is counted ONCE in room.recovery)!
  // Meanwhile, an unmatched idle worker (w-claude-other) past RESTART_RECOVERY_MS becomes genuine "unlinked" and is NOT counted as recovering!
  store.updateGeneration("w-claude-other", 1, { state: "idle" });
  const overdueNow = AT_MS + 185_000;
  const snapOverdue = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db, overdueNow) }, OPERATOR, new Date(overdueNow));
  const roomOverdue = snapOverdue.rooms.find(r => r.id === roomId)!;
  expect(roomOverdue.agents.find(a => a.id === "claude:rec2")).toMatchObject({
    state: "lost",
    pairing: "recovering",
    worker_id: null,
    menu: [],
    recovery: { phase: "rejoining", overdue: true }
  });
  const stalledWorker = roomOverdue.management_workers.find(w => w.id === "w-claude-rec")!;
  expect(stalledWorker).toMatchObject({ category: "recovering", recovery: { phase: "rejoining", overdue: true } });
  expect(stalledWorker.menu.some(m => m.action === "worker.stop")).toBe(true);
  const orphanWorker = roomOverdue.management_workers.find(w => w.id === "w-claude-other")!;
  expect(orphanWorker.category).toBe("unlinked");
  expect("recovery" in orphanWorker ? orphanWorker.recovery : undefined).toBeUndefined();
  // Only codex:rec1 (queued) and claude:rec2 (rejoining overdue) are counted — w-claude-other is NOT counted, and matched workers are NOT double-counted!
  expect(roomOverdue.recovery).toMatchObject({ total: 2, queued: 1, starting: 0, rejoining: 1, overdue: 1 });
  expect(snapOverdue.needs.some(n => n.kind === "lost_agent" && n.subject_id === "claude:rec2")).toBe(true);

  // Stage 5: claude:rec2 reports SessionStart and rejoins with generation 2's live PID (502 -> alive) -> transitions cleanly to paired with live controls, and leaves management_workers!
  service.recordSessionLifecycle({
    harness: "claude", sessionId: "sess-claude-rec", pid: 502, processStartedAt: AT, event: "SessionStart"
  });
  service.joinPath({
    context_path: roomDir,
    agent_id: "claude:rec2",
    recover: true,
    recovery_credentials: jClaude.recovery_credential ? { [roomId]: jClaude.recovery_credential } : undefined,
    process_metadata: { ...member("sess-claude-rec", 502), harness_name: "claude", display_name: "claude" }
  });
  const snapPaired = buildPortalSnapshot(service, { kind: "ready", daemon: "running", workers: readServerWorkers(store.db, AT_MS + 12_000) }, OPERATOR, new Date(AT_MS + 12_000));
  const roomPaired = snapPaired.rooms.find(r => r.id === roomId)!;
  expect(roomPaired.agents.find(a => a.id === "claude:rec2")).toMatchObject({
    pairing: "paired",
    worker_id: "w-claude-rec"
  });
  expect(roomPaired.agents.find(a => a.id === "claude:rec2")!.menu.some(m => m.action === "worker.stop")).toBe(true);
  expect(roomPaired.management_workers.map(w => w.id)).not.toContain("w-claude-rec");
});
