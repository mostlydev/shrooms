import { once } from "node:events";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { PortalActions } from "../src/portal/actions.js";
import { afterEach, expect, test, vi } from "vitest";
import { TalkingStickService } from "../src/service.js";
import { deliveryTokenHash } from "../src/server/membership-gc.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { createSystemProcessInspector, getCurrentProcessStartedAt } from "../src/process-utils.js";
import { formatChatEvent, formatChatStatus } from "../src/cli/chat-format.js";

const OPERATOR = "human:operator";
const WORKER = "claude:shutdown-test";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function setup() {
  const root = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "tt-down-"));
  const dataDir = path.join(root, "data");
  const serverDir = path.join(root, "server");
  const project = path.join(root, "room");
  fs.mkdirSync(project);
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = new TalkingStickService({ dataDir, processLivenessChecker: () => "alive" });
  cleanup.push(() => service.close());
  const room = service.joinPath({ agent_id: WORKER, context_path: project }).room_id;
  const env = { ...process.env, TALKING_STICK_DATA_DIR: dataDir, TT_SERVER_STATE_DIR: serverDir };
  for (const key of ["TT_ROOM", "TT_SERVER_ENDPOINT", "TT_SERVER_TOKEN", "TT_HARNESS_AGENT_ID", "CODEX_THREAD_ID", "CODEX_MANAGED_BY_NPM"]) {
    delete (env as NodeJS.ProcessEnv)[key];
  }
  const run = promisify(execFile);
  const cli = async (...args: string[]) => {
    const { stdout } = await run(process.execPath, [path.join(process.cwd(), "dist/cli.js"), ...args], { cwd: project, env });
    return JSON.parse(stdout);
  };
  return { root, dataDir, project, room, service, env, cli };
}

async function startTestProcess() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 100)"], { stdio: "ignore" });
  const exit = once(child, "exit");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });
  await once(child, "spawn");
  const pid = child.pid!;
  const processStart = createSystemProcessInspector({ cacheTtlMs: 0 }).inspect(pid)?.startTime;
  if (!processStart) throw new Error("Missing start time for the test process.");
  return { pid, processStart, exit, child };
}

test("closing preserves an existing lease, wakes the holder, and accepts a report before release", async () => {
  const { project, room, service } = setup();
  const turn = await service.waitForTurn({ agent_id: WORKER, room_id: room, max_wait_ms: 0 });
  expect(turn.status).toBe("your_turn");
  const closing = service.startRoomDown({ agent_id: OPERATOR, room_id: room, timeout_ms: 10_000 });
  expect(closing.members).toMatchObject([{ agent_id: WORKER, park_status: "requested" }]);
  const wake = await service.waitForTurn({ agent_id: WORKER, room_id: room, after_event_seq: 0, max_wait_ms: 0, include_events: true });
  expect(wake.events).toEqual(expect.arrayContaining([expect.objectContaining({
    event_type: "down_requested", to_agent_id: WORKER, payload: { body: expect.stringContaining(closing.attempt_id), delivery_hint: "normal" }
  })]));
  expect(() => service.joinPath({ agent_id: "codex:late", context_path: project }))
    .toThrow(expect.objectContaining({ code: "room_closing" }));
  expect(service.getRoomState({ room_id: room }).room.owner).toBe(WORKER);
  expect(() => service.createRoomInvite({ room_id: room, invited_by: OPERATOR, harness: "codex", mode: "headless" }))
    .toThrow(expect.objectContaining({ code: "room_closing" }));
  service.parkRoomDown({ room_id: room, agent_id: WORKER, attempt_id: closing.attempt_id,
    report: { git_state: "dirty", unpushed: ["refs/heads/work"] } });
  const stopping = service.prepareRoomDownStops(room, OPERATOR, closing.attempt_id, []);
  expect(stopping).toMatchObject({ phase: "stopping", owner_at_stop: WORKER, members: [
    { park_status: "parked", report: { git_state: "dirty", unpushed: ["refs/heads/work"] } }
  ] });
  const transcript = service.getRoomEvents({ room_id: room, include_all: true })
    .filter(event => ["room_closing", "room_parked", "room_stopping"].includes(event.event_type));
  const formatter = { self_agent_id: OPERATOR, name_of: (id: string) => id, color: false, show_turn_events: false };
  expect(transcript.map(event => formatChatEvent(event, formatter))).toEqual([
    expect.stringContaining("Closing · 0/1 parked"),
    expect.stringContaining(`${WORKER} parked · Closing · 1/1 parked`),
    expect.stringContaining("Stopping · 1/1 parked")
  ]);
  expect(service.getRoomState({ room_id: room }).room.owner).toBeNull();
  expect(service.claimRoomDownStop(room, OPERATOR, closing.attempt_id, WORKER, "first")).toBe(true);
  expect(service.claimRoomDownStop(room, OPERATOR, closing.attempt_id, WORKER, "second")).toBe(false);
  service.recordRoomDownStop(room, OPERATOR, closing.attempt_id, WORKER, "second", "stopped", "wrong");
  expect(service.finishRoomDown(room, OPERATOR, closing.attempt_id).phase).toBe("stopping");
  service.recordRoomDownStop(room, OPERATOR, closing.attempt_id, WORKER, "first", "manual", "External session");
  expect(service.finishRoomDown(room, OPERATOR, closing.attempt_id).phase).toBe("down");
});

test("cancel resumes admission, while down is durable, chat is observational, and up can reopen", async () => {
  const { project, dataDir, room, service } = setup();
  const first = service.startRoomDown({ agent_id: OPERATOR, room_id: room, timeout_ms: 1000 });
  expect(service.cancelRoomDown(room, OPERATOR)).toMatchObject({ phase: "cancelled", attempt_id: first.attempt_id });
  const closing = service.startRoomDown({ agent_id: OPERATOR, room_id: room, timeout_ms: 0 });
  expect(closing.attempt_id).not.toBe(first.attempt_id);
  expect(service.prepareRoomDownStops(room, OPERATOR, closing.attempt_id, []).members[0].park_status).toBe("timed_out");
  service.claimRoomDownStop(room, OPERATOR, closing.attempt_id, WORKER, "first");
  service.recordRoomDownStop(room, OPERATOR, closing.attempt_id, WORKER, "first", "manual", "External session");
  service.finishRoomDown(room, OPERATOR, closing.attempt_id);
  const reloaded = new TalkingStickService({ dataDir });
  try {
    expect(reloaded.openRoom({ context_path: project })).toMatchObject({ room_id: room, lifecycle: "down" });
    expect(() => reloaded.createRoomInvite({ room_id: room, invited_by: OPERATOR, harness: "codex", mode: "headless" }))
      .toThrow(expect.objectContaining({ code: "room_down" }));
    expect(() => reloaded.joinPath({ agent_id: WORKER, context_path: project }))
      .toThrow(expect.objectContaining({ code: "room_down" }));
    await expect(reloaded.waitForTurn({ room_id: room, agent_id: WORKER })).resolves.toMatchObject({ status: "closed" });
    const observer = { agent_id: "human:operator:chat:test", context_path: project, process_metadata: { session_kind: "human_chat" } };
    reloaded.joinPath(observer);
    expect(reloaded.getRoomDown(room)?.phase).toBe("down");
    reloaded.activateRoom(room, OPERATOR);
    expect(reloaded.getRoomDown(room)?.phase).toBe("reopened");
    expect(reloaded.leaveRoom({ room_id: room, agent_id: observer.agent_id }).status).toBe("room_deleted");
    expect(reloaded.getRoomDown(room)).toBeNull();
    expect(reloaded.joinPath({ agent_id: WORKER, context_path: project }).room_state.owner).toBeNull();
  } finally { reloaded.close(); }
});

test.each(["closing", "stopping"])("up interrupts a shutdown in %s and fences its coordinator", (phase) => {
  const { project, room, service } = setup();
  const closing = service.startRoomDown({ room_id: room, agent_id: OPERATOR, timeout_ms: 0 });
  if (phase === "stopping") service.prepareRoomDownStops(room, OPERATOR, closing.attempt_id, []);
  expect(service.getRoomDown(room)?.phase).toBe(phase);
  service.activateRoom(room, OPERATOR);
  expect(service.claimRoomDownStop(room, OPERATOR, closing.attempt_id, WORKER, "old")).toBe(false);
  expect(service.prepareRoomDownStops(room, OPERATOR, closing.attempt_id, []).phase).toBe("reopened");
  expect(service.finishRoomDown(room, OPERATOR, closing.attempt_id).phase).toBe("reopened");
  expect(service.joinPath({ agent_id: "codex:new", context_path: project }).room_id).toBe(room);
});

test.each(["plain terminal", "Herdr pane"])("explicit join from a %s reopens only a completed shutdown", async (terminal) => {
  const { project, room, service, env } = setup();
  const joinEnv: NodeJS.ProcessEnv = { ...env };
  for (const key of ["TT_SERVER_ENDPOINT", "TT_SERVER_TOKEN", "TT_SERVER_PROCESS_FILE",
    "HERDR_ENV", "HERDR_PANE_ID", "TMUX", "TMUX_PANE"]) {
    delete joinEnv[key];
  }
  if (terminal === "Herdr pane") {
    joinEnv.HERDR_ENV = "1";
    joinEnv.HERDR_PANE_ID = "w1:p42";
  }
  const agent = "claude:late";
  const join = (markers: NodeJS.ProcessEnv = {}) => promisify(execFile)(process.execPath,
    [path.join(process.cwd(), "dist/cli.js"), "join", "--agent", agent, "--json"],
    { cwd: project, env: { ...joinEnv, ...markers } });
  const attempt = service.startRoomDown({ room_id: room, agent_id: OPERATOR, timeout_ms: 0 }).attempt_id;
  await expect(join()).rejects.toMatchObject({ stderr: expect.stringContaining("room_closing") });
  service.prepareRoomDownStops(room, OPERATOR, attempt, []);
  await expect(join()).rejects.toMatchObject({ stderr: expect.stringContaining("room_closing") });
  service.claimRoomDownStop(room, OPERATOR, attempt, WORKER, "fixture");
  service.recordRoomDownStop(room, OPERATOR, attempt, WORKER, "fixture", "manual", "fixture");
  service.finishRoomDown(room, OPERATOR, attempt);
  for (const marker of ["TT_SERVER_ENDPOINT", "TT_SERVER_TOKEN", "TT_SERVER_PROCESS_FILE"]) {
    await expect(join({ [marker]: "fixture" })).rejects.toMatchObject({
      stderr: expect.stringContaining("The room is down. Wait for the operator or designated keeper to reopen it.")
    });
    expect(service.getRoomDown(room)?.phase).toBe("down");
  }
  expect(JSON.parse((await join()).stdout).room_id).toBe(room);
  expect(service.getRoomDown(room)?.phase).toBe("reopened");
  expect(service.getRoomEvents({ room_id: room, include_all: true }).filter(event => event.event_type === "room_reopened"))
    .toMatchObject([{ from_agent_id: agent }]);
});

test("top-level down reports unmatched generations and the alias returns the same shutdown", async () => {
  const { project, dataDir, service, env, cli, room } = setup();
  const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  store.addWorker({ worker_id: "shutdown-test-orphan", harness: "claude", cwd: project, env: [], permissions: { harness: "claude", mode: "default" } }, OPERATOR, new Date().toISOString());
  store.recordGeneration({ worker_id: "shutdown-test-orphan", generation: 1, state: "idle",
    started_at: new Date().toISOString(), pid: process.pid, pgid: process.pid, process_started_at: getCurrentProcessStartedAt(),
    session_id: "unmatched-fixture" });
  const preview = await cli("down", project, "--print", "--agent", OPERATOR, "--json");
  expect(preview.unmatched_workers).toEqual(["server:shutdown-test-orphan#1"]);
  expect(service.getRoomDown(room)).toBeNull();
  const result = await cli("down", "--timeout", "0ms", "--agent", OPERATOR, "--json");
  expect(result).toMatchObject({ phase: "down", members: [
    { agent_id: WORKER, park_status: "timed_out", stop_status: "manual" },
    { agent_id: "server:shutdown-test-orphan#1", park_status: "not_joined", stop_status: "unverified" }
  ] });
  expect(store.worker("shutdown-test-orphan")?.desired).toBe("running");
  const repeat = await cli("room", "down", "--agent", OPERATOR, "--json");
  expect(repeat.attempt_id).toBe(result.attempt_id);
});

test.skipIf(process.platform === "win32")("compiled shutdown requests a park and stops the exact test process", async () => {
  const { project, service, cli, room } = setup();
  const { pid, processStart, exit } = await startTestProcess();
  service.joinPath({ agent_id: WORKER, context_path: project, process_metadata: {
    harness_name: "claude", harness_session_id: "harness:shutdown-process-fixture", harness_pid: pid,
    harness_host_id: os.hostname(), harness_process_started_at: processStart, session_kind: "harness_cli"
  } });
  const pending = cli("room", "down", "--timeout", "4s", "--agent", OPERATOR, "--json");
  await expect.poll(() => service.getRoomDown(room)?.phase).toBe("closing");
  const attempt = service.getRoomDown(room)!;
  const wait = await cli("wait", "--park", "--timeout", "0ms", "--agent", WORKER, "--json");
  expect(wait.events).toMatchObject([{ event_type: "down_requested" }]);
  const record = await cli("park", "--attempt", attempt.attempt_id, "--git-state", "dirty",
    "--unpushed", "refs/heads/a", "--unpushed", "refs/heads/b", "--agent", WORKER, "--json");
  expect(record.members[0]).toMatchObject({ park_status: "parked", report: { unpushed: ["refs/heads/a", "refs/heads/b"] } });
  expect(await pending).toMatchObject({ phase: "down", members: [{ agent_id: WORKER, stop_status: "stopped" }] });
  expect(await exit).toEqual([null, "SIGTERM"]);
});

test.skipIf(process.platform === "win32")("a joined server generation appears once and its departure does not prove it stopped", async () => {
  const { project, dataDir, service, env, cli, room } = setup();
  const { pid, processStart, child } = await startTestProcess();
  const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  const workerId = "shutdown-test-joined";
  const sessionId = "joined-fixture";
  const token = "fixture-token";
  const host = os.hostname();
  const now = new Date().toISOString();
  store.addWorker({ worker_id: workerId, harness: "claude", cwd: project, env: [],
    permissions: { harness: "claude", mode: "default" } }, OPERATOR, now);
  store.recordGeneration({ worker_id: workerId, generation: 1, state: "idle", started_at: now,
    pid, pgid: pid, process_started_at: processStart, session_id: sessionId, delivery_token_hash: deliveryTokenHash(token) });
  service.joinPath({ agent_id: WORKER, context_path: project, process_metadata: {
    harness_name: "claude", harness_session_id: `harness:${sessionId}`, harness_pid: pid,
    harness_host_id: host, harness_process_started_at: processStart, session_kind: "harness_cli"
  } });
  service.registerNativeWakeEndpoint({ room_id: room, agent_id: WORKER, transport: "server",
    address: `${paths.legacySocket}#${workerId}@1`, secret: token, host_id: host, harness_session_id: `harness:${sessionId}` });

  const preview = await cli("room", "down", "--print", "--agent", OPERATOR, "--json");
  expect(preview.unmatched_workers).toEqual([]);
  const result = await cli("room", "down", "--timeout", "0ms", "--agent", OPERATOR, "--json");
  expect(result).toMatchObject({ phase: "down", members: [
    { agent_id: WORKER, park_status: "timed_out", stop_status: "queued" }
  ] });
  const stopped = store.worker(workerId)!;
  expect(stopped.desired).toBe("stopped");
  expect(store.db.prepare("SELECT json_extract(detail, '$.reason') AS reason FROM audit WHERE worker_id = ? AND action = 'membership_stop'")
    .get(workerId)).toEqual({ reason: "room_down" });
  createRoomBridge(service).recordStoppedDeparture!(
    `${paths.legacySocket}#${workerId}@1`, deliveryTokenHash(token), now, stopped.desired_version);
  expect(service.db.prepare("SELECT departure, operator_version FROM managed_room_memberships WHERE room_id = ?").get(room))
    .toEqual({ departure: "left", operator_version: stopped.desired_version });
  expect(await cli("down", "--agent", OPERATOR, "--json")).toMatchObject({
    attempt_id: result.attempt_id, members: [{ agent_id: WORKER, stop_status: "queued" }]
  });
  expect(child.exitCode).toBeNull();
  expect(child.signalCode).toBeNull();
});

test("chat preserves the lifecycle label at narrow widths", () => {
  expect(formatChatStatus({ members: [], owner: null, owner_since: null, reserved_for: null,
    now: new Date(), columns: 22, lifecycle: "Closing · 0/3 parked" }, { self_agent_id: OPERATOR, name_of: id => id, color: false, show_turn_events: false }))
    .toBe("Closing · 0/3 parked");
});


test("a reopen flags retained blockers once and the first join does not flag it again", () => {
  const { project, room, service } = setup();
  service.addGoal({ room_id: room, agent_id: OPERATOR, brief: "Check the build", completion_criterion: "Clean checkout builds" });
  service.addBlocker({ room_id: room, agent_id: WORKER, body: "Use the clean builder?" });
  service.leaveRoom({ room_id: room, agent_id: WORKER });
  const closing = service.startRoomDown({ room_id: room, agent_id: OPERATOR, timeout_ms: 0 });
  service.prepareRoomDownStops(room, OPERATOR, closing.attempt_id, []);
  expect(service.finishRoomDown(room, OPERATOR, closing.attempt_id).phase).toBe("down");
  service.activateRoom(room, OPERATOR);
  const pending = service.getRoomReconfirmation(room);
  expect(pending).toMatchObject({ goals: [], blockers: ["B1"] });
  service.joinPath({ room_id: room, context_path: project, agent_id: WORKER, resume_if_idle: true });
  expect(service.getRoomReconfirmation(room)).toEqual(pending);
  const restartEvents = service.getRecentRoomEvents({ room_id: room, limit: 10, event_types: ["room_reopened", "room_resumed"] });
  expect(restartEvents.map(event => event.event_type)).toEqual(["room_reopened"]);
});

test("a managed worker can finish the reopen before a later idle resume", () => {
  const { project, room, service } = setup();
  service.addGoal({ room_id: room, agent_id: OPERATOR, brief: "Check the build", completion_criterion: "Clean checkout builds" });
  service.addBlocker({ room_id: room, agent_id: WORKER, body: "Use the clean builder?" });
  service.leaveRoom({ room_id: room, agent_id: WORKER });
  const shutdown = service.startRoomDown({ room_id: room, agent_id: OPERATOR, timeout_ms: 0 });
  service.prepareRoomDownStops(room, OPERATOR, shutdown.attempt_id, []);
  service.finishRoomDown(room, OPERATOR, shutdown.attempt_id);
  service.activateRoom(room, OPERATOR);
  const before = service.getRoomReconfirmation(room);
  const console = { agent_id: "human:op:chat:12345678", context_path: project, room_id: room,
    resume_if_idle: true, process_metadata: { session_kind: "human_chat" } };
  service.joinPath(console);
  expect(service.getRoomReconfirmation(room)).toEqual(before);
  expect(service.getRecentRoomEvents({ room_id: room, limit: 10, event_types: ["join"] })).toEqual([]);
  service.leaveRoom({ room_id: room, agent_id: console.agent_id });
  service.joinPath({ context_path: project, room_id: room, agent_id: WORKER, resume_if_idle: false });
  expect(service.getRecentRoomEvents({ room_id: room, limit: 10, event_types: ["join"] }))
    .toMatchObject([{ from_agent_id: WORKER }]);
  expect(service.getRoomReconfirmation(room)).toEqual(before);
  expect(service.confirmGoals({ room_id: room, agent_id: WORKER, goal_ids: ["G1"] })).toEqual([]);
  expect(service.confirmBlockers({ room_id: room, agent_id: WORKER, blocker_ids: ["B1"] })).toEqual(["B1"]);
  service.leaveRoom({ room_id: room, agent_id: WORKER });
  service.joinPath({ context_path: project, room_id: room, agent_id: "human:later", resume_if_idle: true });
  const resumed = service.getRoomReconfirmation(room);
  expect(resumed.restart_seq).toBeGreaterThan(before.restart_seq);
  expect(resumed).toMatchObject({ goals: [], blockers: [] });
});

test.skipIf(process.platform === "win32").each(["unchanged", "version", "moved"])(
  "portal shutdown rechecks a managed generation after collection (%s)", async drift => {
  const { project, dataDir, service, env, room } = setup();
  const { pid, processStart, child } = await startTestProcess();
  const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  const workerId = "shutdown-test-joined";
  const sessionId = "joined-fixture";
  const token = "fixture-token";
  const host = os.hostname();
  const now = new Date().toISOString();
  store.addWorker({ worker_id: workerId, harness: "claude", cwd: project, env: [],
    permissions: { harness: "claude", mode: "default" } }, OPERATOR, now);
  store.recordGeneration({ worker_id: workerId, generation: 1, state: "idle", started_at: now,
    pid, pgid: pid, process_started_at: processStart, session_id: sessionId, delivery_token_hash: deliveryTokenHash(token) });
  service.joinPath({ agent_id: WORKER, context_path: project, process_metadata: {
    harness_name: "claude", harness_session_id: `harness:${sessionId}`, harness_pid: pid,
    harness_host_id: host, harness_process_started_at: processStart, session_kind: "harness_cli"
  } });
  service.registerNativeWakeEndpoint({ room_id: room, agent_id: WORKER, transport: "server",
    address: `${paths.legacySocket}#${workerId}@1`, secret: token, host_id: host, harness_session_id: `harness:${sessionId}` });

  vi.stubEnv("TT_SERVER_STATE_DIR", env.TT_SERVER_STATE_DIR);
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const actions = new PortalActions(dataDir, new Set(["room.down.preview", "room.down"]), Date.now, undefined, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  const preview = await actions.run("room.down.preview", { request_id: "p", args: { room_id: room } });
  expect(preview).toMatchObject({ status: 200, body: { result: { members: [{ worker: workerId, method: "server" }] } } });
  if (!preview.body.ok) throw Error(preview.body.message);
  const { confirmation } = preview.body.result as { confirmation: string };
  expect(await actions.run("room.down", { request_id: "s", confirmed: true, args: { room_id: room, confirmation } }))
    .toMatchObject({ status: 200 });
  if (drift === "version") store.db.prepare("UPDATE workers SET desired_version = desired_version + 1").run();
  if (drift === "moved") store.db.prepare("UPDATE workers SET spec_json = json_set(spec_json, '$.cwd', ?)").run(dataDir);
  service.parkRoomDown({ room_id: room, agent_id: WORKER, attempt_id: service.getRoomDown(room)!.attempt_id,
    report: { git_state: "clean", unpushed: [] } });
  await expect.poll(() => service.getRoomDown(room)?.phase, { timeout: 5000 }).toBe("down");
  expect(service.getRoomDown(room)?.members[0].stop_status).toBe(drift === "unchanged" ? "queued" : "unverified");
  expect(store.worker(workerId)?.desired).toBe(drift === "unchanged" ? "stopped" : "running");
  expect(child.exitCode).toBeNull();
});
