import { once } from "node:events";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { TalkingStickCommands } from "../src/commands.js";
import { acquireLaunchLock } from "../src/launch-record.js";
import { PortalActions } from "../src/portal/actions.js";
import { PortalShutdown } from "../src/portal/room-shutdown.js";
import { afterEach, expect, test, vi } from "vitest";
import { TalkingStickService } from "../src/service.js";
import { deliveryTokenHash } from "../src/server/membership-gc.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { createSystemProcessInspector, getCurrentProcessStartedAt } from "../src/process-utils.js";
import { formatChatEvent, formatChatStatus } from "../src/cli/chat-format.js";
import { previewKickStop, stopRoomMember } from "../src/cli/kick-stop.js";
import { finishRoomDown } from "../src/cli/room-down.js";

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
  // A failed assertion can leave a CLI child running; stop and await it before the scratch root is removed.
  const running = new Set<{ child: ReturnType<typeof run>["child"]; settled: Promise<void>; stopped: boolean }>();
  cleanup.push(async () => {
    for (const entry of running) {
      entry.stopped = true;
      if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill("SIGKILL");
      await entry.settled;
    }
  });
  const launch = async (...args: string[]) => {
    const pending = run(process.execPath, [path.join(process.cwd(), "dist/cli.js"), ...args], { cwd: project, env });
    const entry = { child: pending.child, settled: pending.then(() => {}, () => {}), stopped: false };
    running.add(entry);
    try {
      const { stdout } = await pending;
      return JSON.parse(stdout);
    } catch (error) {
      // Stopped by cleanup after the test already failed: settle quietly, not as an unhandled rejection.
      if (entry.stopped) return undefined;
      throw error;
    } finally {
      running.delete(entry);
    }
  };
  // Observed at launch: a CLI that fails before the test awaits it (say, during a phase poll) must not
  // surface as an unhandled rejection. Callers that await still get the real exit error.
  const cli = (...args: string[]) => {
    const result = launch(...args);
    result.catch(() => {});
    return result;
  };
  // Resolves once every CLI child launched so far has exited.
  const cliSettled = () => Promise.all([...running].map(entry => entry.settled));
  return { root, dataDir, project, room, service, env, cli, cliSettled };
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
  // The CLI child starts cold; under parallel CI load it can take well over the default 1s poll.
  await expect.poll(() => service.getRoomDown(room)?.phase, { timeout: 10_000 }).toBe("closing");
  const attempt = service.getRoomDown(room)!;
  const wait = await cli("wait", "--park", "--timeout", "0ms", "--agent", WORKER, "--json");
  expect(wait.events).toMatchObject([{ event_type: "down_requested" }]);
  const record = await cli("park", "--attempt", attempt.attempt_id, "--git-state", "dirty",
    "--unpushed", "refs/heads/a", "--unpushed", "refs/heads/b", "--agent", WORKER, "--json");
  expect(record.members[0]).toMatchObject({ park_status: "parked", report: { unpushed: ["refs/heads/a", "refs/heads/b"] } });
  expect(await pending).toMatchObject({ phase: "down", members: [{ agent_id: WORKER, stop_status: "stopped" }] });
  expect(await exit).toEqual([null, "SIGTERM"]);
});

test("a CLI that fails before the test awaits it keeps its error for the await", async () => {
  const { cli, cliSettled } = setup();
  const pending = cli("room", "down", "--timeout", "not-a-duration", "--agent", OPERATOR, "--json");
  await cliSettled();
  // Let an unobserved rejection reach Node's unhandled-rejection check before anyone awaits it.
  await new Promise(resolve => setImmediate(resolve));
  await expect(pending).rejects.toThrow(/Command failed[\s\S]*not-a-duration/);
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

async function setupManagedPortalRoom(workerCwd?: (ctx: ReturnType<typeof setup>) => string) {
  const ctx = setup();
  const { project, dataDir, service, env, room } = ctx;
  const { pid, processStart, child } = await startTestProcess();
  const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  const workerId = "shutdown-test-joined";
  const sessionId = "joined-fixture";
  const token = "fixture-token";
  const host = os.hostname();
  const now = new Date().toISOString();
  const cwd = workerCwd ? workerCwd(ctx) : project;
  store.addWorker({ worker_id: workerId, harness: "claude", cwd, env: [],
    permissions: { harness: "claude", mode: "default" } }, OPERATOR, now);
  store.recordGeneration({ worker_id: workerId, generation: 1, state: "idle", started_at: now,
    pid, pgid: pid, process_started_at: processStart, session_id: sessionId, delivery_token_hash: deliveryTokenHash(token) });
  service.joinPath({ agent_id: WORKER, context_path: project, process_metadata: {
    harness_name: "claude", harness_session_id: `harness:${sessionId}`, harness_pid: pid,
    harness_host_id: host, harness_process_started_at: processStart, session_kind: "harness_cli"
  } });
  service.registerNativeWakeEndpoint({ room_id: room, agent_id: WORKER, transport: "server",
    address: `${paths.legacySocket}#${workerId}@1`, secret: token, host_id: host, harness_session_id: `harness:${sessionId}` });
  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", env.TT_SERVER_STATE_DIR);
  cleanup.push(() => { vi.unstubAllEnvs(); });
  return { ...ctx, store, workerId, pid, processStart, child, host, now };
}

test.skipIf(process.platform === "win32").each(["unchanged", "version", "moved", "missing_fence"] as const)(
  "CLI resume of a portal shutdown enforces persisted stop fences (%s)", async mode => {
  const { dataDir, service, room, store, workerId, child } = await setupManagedPortalRoom();
  const actions = new PortalActions(dataDir, new Set(["room.down.preview", "room.down"]), Date.now, undefined, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());

  const preview = await actions.run("room.down.preview", { request_id: "p", args: { room_id: room } });
  expect(preview).toMatchObject({ status: 200 });
  if (!preview.body.ok) throw Error(preview.body.message);
  const { confirmation } = preview.body.result as { confirmation: string };
  expect(await actions.run("room.down", { request_id: "s", confirmed: true, args: { room_id: room, confirmation } }))
    .toMatchObject({ status: 200 });
  const started = service.getRoomDown(room)!;
  expect(started.attempt_id.startsWith("portal:")).toBe(true);
  expect(started.members[0].identity?.stop_fence?.worker?.id).toBe(workerId);

  // Interrupt the portal runner during closing before any stop runs.
  await actions.close();

  if (mode === "version") store.db.prepare("UPDATE workers SET desired_version = desired_version + 1").run();
  if (mode === "moved") store.db.prepare("UPDATE workers SET spec_json = json_set(spec_json, '$.cwd', ?)").run(dataDir);
  if (mode === "missing_fence") {
    service.db.prepare("UPDATE room_down_members SET identity_json = json_remove(identity_json, '$.stop_fence') WHERE attempt_id = ?")
      .run(started.attempt_id);
  }

  service.parkRoomDown({ room_id: room, agent_id: WORKER, attempt_id: started.attempt_id,
    report: { git_state: "clean", unpushed: [] } });

  // Resume through the CLI startRoomDown + finishRoomDown path (no portal guard arg).
  const commands = new TalkingStickCommands(service);
  const roomState = commands.getRoomState({ room_id: room, read_only: true }).room;
  const resumed = commands.startRoomDown({ room_id: room, agent_id: OPERATOR, timeout_ms: 600_000 });
  expect(resumed.attempt_id).toBe(started.attempt_id);
  const final = await finishRoomDown({ commands }, roomState, OPERATOR, resumed);
  expect(final.phase).toBe("down");
  expect(final.members[0].stop_status).toBe(mode === "unchanged" ? "queued" : "unverified");
  expect(store.worker(workerId)?.desired).toBe(mode === "unchanged" ? "stopped" : "running");
  expect(child.exitCode).toBeNull();
});

test.skipIf(process.platform === "win32")("CLI resume never replays an already-claimed portal stop", async () => {
  const { dataDir, service, room, store, workerId } = await setupManagedPortalRoom();
  const actions = new PortalActions(dataDir, new Set(["room.down.preview", "room.down"]), Date.now, undefined, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());

  const preview = await actions.run("room.down.preview", { request_id: "p", args: { room_id: room } });
  if (!preview.body.ok) throw Error(preview.body.message);
  const { confirmation } = preview.body.result as { confirmation: string };
  expect(await actions.run("room.down", { request_id: "s", confirmed: true, args: { room_id: room, confirmation } }))
    .toMatchObject({ status: 200 });
  const attempt = service.getRoomDown(room)!.attempt_id;
  await actions.close();

  service.parkRoomDown({ room_id: room, agent_id: WORKER, attempt_id: attempt,
    report: { git_state: "clean", unpushed: [] } });
  service.prepareRoomDownStops(room, OPERATOR, attempt, []);
  expect(service.claimRoomDownStop(room, OPERATOR, attempt, WORKER, "999999:dead-owner")).toBe(true);

  const commands = new TalkingStickCommands(service);
  const roomState = commands.getRoomState({ room_id: room, read_only: true }).room;
  const resumed = commands.startRoomDown({ room_id: room, agent_id: OPERATOR, timeout_ms: 600_000 });
  const final = await finishRoomDown({ commands }, roomState, OPERATOR, resumed);
  expect(final.phase).toBe("down");
  expect(final.members[0].stop_status).toBe("unverified");
  expect(store.worker(workerId)?.desired).toBe("running");
});

test.skipIf(process.platform === "win32")("portal shutdown refuses symlink retarget during collection and guards requestGenerationStop in-tx", async () => {
  let workerLink = "";
  let retargetDir = "";
  const { root, dataDir, project, service, room, store, workerId, pid, processStart, child } = await setupManagedPortalRoom(ctx => {
    workerLink = path.join(ctx.root, "worker-cwd-link");
    retargetDir = path.join(ctx.root, "other-folder");
    fs.mkdirSync(retargetDir);
    fs.symlinkSync(ctx.project, workerLink);
    return workerLink;
  });
  expect(root).toBeTruthy();
  const actions = new PortalActions(dataDir, new Set(["room.down.preview", "room.down"]), Date.now, undefined, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());

  const preview = await actions.run("room.down.preview", { request_id: "p", args: { room_id: room } });
  expect(preview).toMatchObject({ status: 200, body: { result: { members: [{ worker: workerId, method: "server" }] } } });
  if (!preview.body.ok) throw Error(preview.body.message);
  const { confirmation } = preview.body.result as { confirmation: string };
  expect(await actions.run("room.down", { request_id: "s", confirmed: true, args: { room_id: room, confirmation } }))
    .toMatchObject({ status: 200 });

  // Retarget the symlink to another folder after confirmation and start, before park.
  fs.unlinkSync(workerLink);
  fs.symlinkSync(retargetDir, workerLink);

  service.parkRoomDown({ room_id: room, agent_id: WORKER, attempt_id: service.getRoomDown(room)!.attempt_id,
    report: { git_state: "clean", unpushed: [] } });
  await expect.poll(() => service.getRoomDown(room)?.phase, { timeout: 5000 }).toBe("down");
  expect(service.getRoomDown(room)?.members[0].stop_status).toBe("unverified");
  expect(store.worker(workerId)?.desired).toBe("running");
  expect(child.exitCode).toBeNull();

  // Direct write-transaction enforcement in requestGenerationStop:
  const worker = store.worker(workerId)!;
  const canonicalProject = fs.realpathSync(project);
  const baseTarget = {
    worker_id: workerId, generation: 1, pid, process_started_at: processStart,
    desired_version: worker.desired_version, created_at: worker.created_at,
    cwd: workerLink, owner_path: canonicalProject, room_path: project
  };
  expect(store.requestGenerationStop(baseTarget, OPERATOR, new Date().toISOString(),
    { reason: "room_down", room_id: room, agent_id: WORKER })).toBe(false);
  // Restore symlink, then verify created_at and cwd mismatches are still rejected inside the tx.
  fs.unlinkSync(workerLink);
  fs.symlinkSync(project, workerLink);
  expect(store.requestGenerationStop({ ...baseTarget, created_at: "1999-01-01T00:00:00.000Z" }, OPERATOR,
    new Date().toISOString(), { reason: "room_down", room_id: room, agent_id: WORKER })).toBe(false);
  expect(store.requestGenerationStop({ ...baseTarget, cwd: project }, OPERATOR,
    new Date().toISOString(), { reason: "room_down", room_id: room, agent_id: WORKER })).toBe(false);
  expect(store.worker(workerId)?.desired).toBe("running");
});

test.skipIf(process.platform === "win32")("portal shutdown refuses unsafe human targets while excluding human_chat observers", async () => {
  const { dataDir, project, service, room } = setup();
  const { pid, processStart, child } = await startTestProcess();
  const host = os.hostname();
  const actions = new PortalActions(dataDir, new Set(["room.down.preview", "room.down"]), Date.now, undefined, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  const commands = new TalkingStickCommands(service);

  // 1. Another active human_guardian with a live local process must never be offered a process stop.
  service.joinPath({ agent_id: "human:second", context_path: project, process_metadata: {
    session_kind: "human_guardian", host_id: host, pid, process_started_at: processStart
  } });
  service.leaveRoom({ room_id: room, agent_id: WORKER });
  expect(previewKickStop({ commands }, room, "human:second", OPERATOR, dataDir).method).toBe("none");
  const guardianPreview = await actions.run("room.down.preview", { request_id: "h1", args: { room_id: room } });
  expect(guardianPreview).toMatchObject({ status: 409, body: { ok: false, code: "stale_down_attempt" } });
  expect(service.getRoomDown(room)).toBeNull();
  expect(child.exitCode).toBeNull();

  // 2. Another human_guardian holding the stick is also refused before any park/wake.
  const secondTurn = await service.waitForTurn({ room_id: room, agent_id: "human:second", max_wait_ms: 0 });
  if (secondTurn.status !== "your_turn") throw Error(`Expected your_turn, got ${secondTurn.status}`);
  const holderPreview = await actions.run("room.down.preview", { request_id: "h2", args: { room_id: room } });
  expect(holderPreview).toMatchObject({ status: 409, body: { ok: false, code: "stale_down_attempt" } });
  service.releaseStick({ room_id: room, agent_id: "human:second", lease_id: secondTurn.lease_id,
    expected_turn_id: secondTurn.turn_id, handoff: { status: "done", next_action: "none" } });
  // 3. Same-actor operator holding the stick is refused cleanly with 409 (never 500).
  service.joinPath({ agent_id: OPERATOR, context_path: project });
  service.leaveRoom({ room_id: room, agent_id: "human:second" });
  const opTurn = await service.waitForTurn({ room_id: room, agent_id: OPERATOR, max_wait_ms: 0 });
  if (opTurn.status !== "your_turn") throw Error(`Expected your_turn, got ${opTurn.status}`);
  const selfHolderPreview = await actions.run("room.down.preview", { request_id: "h3", args: { room_id: room } });
  expect(selfHolderPreview).toMatchObject({ status: 409, body: { ok: false, code: "stale_down_attempt" } });
  service.releaseStick({ room_id: room, agent_id: OPERATOR, lease_id: opTurn.lease_id,
    expected_turn_id: opTurn.turn_id, handoff: { status: "done", next_action: "none" } });

  // 4. human_chat observer stays excluded and allows preview and start.
  service.joinPath({ agent_id: "human:operator:chat:obs", context_path: project,
    process_metadata: { session_kind: "human_chat" } });
  const observerPreview = await actions.run("room.down.preview", { request_id: "h4", args: { room_id: room } });
  expect(observerPreview).toMatchObject({ status: 200, body: { ok: true, result: { members: [] } } });
  if (!observerPreview.body.ok) throw Error(observerPreview.body.message);
  const { confirmation } = observerPreview.body.result as { confirmation: string };
  expect(await actions.run("room.down", { request_id: "h5", confirmed: true, args: { room_id: room, confirmation } }))
    .toMatchObject({ status: 200 });
  await expect.poll(() => service.getRoomDown(room)?.phase, { timeout: 5000 }).toBe("down");
  expect(service.getRecentRoomEvents({ room_id: room, limit: 20, event_types: ["down_requested"] })).toEqual([]);
});

test("portal shutdown fails fast on launch lock contention with no leaked paths and succeeds on fresh retry", async () => {
  const { dataDir, project, service, room } = setup();
  const actions = new PortalActions(dataDir, new Set(["room.down.preview", "room.down"]), Date.now, undefined, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());

  const preview = await actions.run("room.down.preview", { request_id: "lock-p", args: { room_id: room } });
  expect(preview).toMatchObject({ status: 200 });
  if (!preview.body.ok) throw Error(preview.body.message);
  const { confirmation } = preview.body.result as { confirmation: string };

  const canonicalProject = service.getRoomState({ room_id: room, read_only: true }).room.canonical_path;
  const release = acquireLaunchLock(dataDir, canonicalProject);
  let released = false;
  cleanup.push(() => { if (!released) release(); });

  const startedAt = Date.now();
  const busy = await actions.run("room.down", { request_id: "lock-busy", confirmed: true, args: { room_id: room, confirmation } });
  const elapsed = Date.now() - startedAt;
  expect(elapsed).toBeLessThan(1500);
  expect(busy).toMatchObject({ status: 409, body: { ok: false, code: "target_active" } });
  if (busy.body.ok) throw Error("Expected lock contention failure");
  expect(busy.body.message).not.toContain(dataDir);
  expect(busy.body.message).not.toContain(project);
  expect(busy.body.message).not.toContain(".lock");
  expect(service.getRoomDown(room)).toBeNull();
  expect(service.getRecentRoomEvents({ room_id: room, limit: 10, event_types: ["down_requested"] })).toEqual([]);

  release();
  released = true;
  const retry = await actions.run("room.down", { request_id: "lock-retry", confirmed: true, args: { room_id: room, confirmation } });
  expect(retry).toMatchObject({ status: 200, body: { ok: true, result: { phase: "closing" } } });
});

test("portal shutdown ignores unrelated starting workers with null pid when a member has no pid", async () => {
  const { root, dataDir, service, env, room } = setup();
  const otherDir = path.join(root, "other");
  fs.mkdirSync(otherDir);
  const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  const now = new Date().toISOString();
  store.addWorker({ worker_id: "starting-elsewhere", harness: "claude", cwd: otherDir, env: [],
    permissions: { harness: "claude", mode: "default" } }, OPERATOR, now);
  store.recordGeneration({ worker_id: "starting-elsewhere", generation: 1, state: "starting", started_at: now,
    pid: null, pgid: null, process_started_at: null, session_id: null, delivery_token_hash: null });
  vi.stubEnv("TT_SERVER_STATE_DIR", env.TT_SERVER_STATE_DIR);
  cleanup.push(() => { vi.unstubAllEnvs(); });

  const actions = new PortalActions(dataDir, new Set(["room.down.preview"]), Date.now, undefined, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());
  const preview = await actions.run("room.down.preview", { request_id: "null-pid", args: { room_id: room } });
  expect(preview).toMatchObject({ status: 200, body: { ok: true, result: { members: [{ agent: WORKER, method: "none", worker: null }] } } });
});

test("PortalShutdown.close bounds wait when an in-flight wake hangs", async () => {
  const { dataDir, service, room } = setup();
  const commands = new TalkingStickCommands(service);
  const shutdown = new PortalShutdown(dataDir, { agent_id: OPERATOR, process_metadata: {} });
  const preview = shutdown.preview(commands, room);
  vi.spyOn(commands, "flushWakes").mockImplementation(() => new Promise(() => {}));
  shutdown.start(commands, room, preview.confirmation);

  const startedAt = Date.now();
  await shutdown.close(50);
  expect(Date.now() - startedAt).toBeLessThan(1000);
});

test.skipIf(process.platform === "win32")("stopRoomMember forwards symlink and creation pins into requestGenerationStop after latest()", async () => {
  let workerLink = "";
  let retargetDir = "";
  const { dataDir, service, room, store, workerId, child } = await setupManagedPortalRoom(ctx => {
    workerLink = path.join(ctx.root, "worker-tx-link");
    retargetDir = path.join(ctx.root, "tx-retarget");
    fs.mkdirSync(retargetDir);
    fs.symlinkSync(ctx.project, workerLink);
    return workerLink;
  });
  const actions = new PortalActions(dataDir, new Set(["room.down.preview", "room.down"]), Date.now, undefined, undefined,
    { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => actions.close());

  const preview = await actions.run("room.down.preview", { request_id: "tx-p", args: { room_id: room } });
  if (!preview.body.ok) throw Error(preview.body.message);
  const { confirmation } = preview.body.result as { confirmation: string };
  expect(await actions.run("room.down", { request_id: "tx-s", confirmed: true, args: { room_id: room, confirmation } }))
    .toMatchObject({ status: 200 });
  const started = service.getRoomDown(room)!;
  await actions.close();

  service.parkRoomDown({ room_id: room, agent_id: WORKER, attempt_id: started.attempt_id,
    report: { git_state: "clean", unpushed: [] } });
  const stopping = service.prepareRoomDownStops(room, OPERATOR, started.attempt_id, []);
  const member = stopping.members[0];

  // Retarget the symlink AFTER prepareKickStop's latest() passes and right BEFORE requestGenerationStop's write tx.
  const commands = new TalkingStickCommands(service);
  const origWithPeers = commands.withKickProcessPeers.bind(commands);
  vi.spyOn(commands, "withKickProcessPeers").mockImplementationOnce((host, pid, startedAt, roomId, agentId, fn) => {
    fs.unlinkSync(workerLink);
    fs.symlinkSync(retargetDir, workerLink);
    return origWithPeers(host, pid, startedAt, roomId, agentId, fn);
  });

  const retargetResult = await stopRoomMember({ commands }, room, WORKER, OPERATOR,
    member.identity!, member.server_address, started.attempt_id, dataDir, member.identity!.stop_fence!);
  expect(retargetResult.status).toBe("unverified");
  expect(store.worker(workerId)?.desired).toBe("running");

  // Restore symlink, then mutate created_at in that same post-latest() gap before the write tx.
  fs.unlinkSync(workerLink);
  fs.symlinkSync(service.getRoomState({ room_id: room, read_only: true }).room.canonical_path, workerLink);
  vi.spyOn(commands, "withKickProcessPeers").mockImplementationOnce((host, pid, startedAt, roomId, agentId, fn) => {
    store.db.prepare("UPDATE workers SET created_at = '1999-01-01T00:00:00.000Z' WHERE worker_id = ?").run(workerId);
    return origWithPeers(host, pid, startedAt, roomId, agentId, fn);
  });

  const createdResult = await stopRoomMember({ commands }, room, WORKER, OPERATOR,
    member.identity!, member.server_address, started.attempt_id, dataDir, member.identity!.stop_fence!);
  expect(createdResult.status).toBe("unverified");
  expect(store.worker(workerId)?.desired).toBe("running");
  expect(child.exitCode).toBeNull();
});

test("PortalShutdown.start rejects room state drift between prepare() and startRoomDown write transaction", async () => {
  const { dataDir, service, room } = setup();
  const commands = new TalkingStickCommands(service);
  const shutdown = new PortalShutdown(dataDir, { agent_id: OPERATOR, process_metadata: {} });
  cleanup.push(() => shutdown.close());

  const preview = shutdown.preview(commands, room);
  const origStart = commands.startRoomDown.bind(commands);
  // Mutate the room's stick ownership AFTER prepare() confirms the preview and
  // BEFORE startRoomDown's write tx, keeping the exact same member/fence set.
  let raced = false;
  vi.spyOn(commands, "startRoomDown").mockImplementationOnce(input => {
    raced = true;
    service.db.prepare("UPDATE path_rooms SET owner = ?, turn_id = turn_id + 1, lease_id = 'race-lease' WHERE room_id = ?")
      .run(WORKER, room);
    return origStart(input);
  });

  expect(() => shutdown.start(commands, room, preview.confirmation))
    .toThrow(expect.objectContaining({ code: "stale_down_attempt" }));
  expect(raced).toBe(true);
  expect(service.getRoomDown(room)).toBeNull();
  expect(service.getRecentRoomEvents({ room_id: room, limit: 10, event_types: ["down_requested"] })).toEqual([]);
});

test("finishRoomDown stops claiming remaining members immediately when aborted during stopping", async () => {
  const { dataDir, project, service, room } = setup();
  const second = "codex:second-member";
  service.joinPath({ agent_id: second, context_path: project });
  const closing = service.startRoomDown({ room_id: room, agent_id: OPERATOR, timeout_ms: 0 });
  const stopping = service.prepareRoomDownStops(room, OPERATOR, closing.attempt_id, []);
  expect(stopping.phase).toBe("stopping");
  expect(stopping.members).toHaveLength(2);

  const commands = new TalkingStickCommands(service);
  const roomState = commands.getRoomState({ room_id: room, read_only: true }).room;
  const abort = new AbortController();
  const origRecord = commands.recordRoomDownStop.bind(commands);
  vi.spyOn(commands, "recordRoomDownStop").mockImplementation((...args) => {
    origRecord(...args);
    abort.abort();
  });

  const partial = await finishRoomDown({ commands }, roomState, OPERATOR, stopping, undefined, undefined, {
    dataDir, signal: abort.signal
  });
  expect(partial.phase).toBe("stopping");
  const latest = service.getRoomDown(room)!;
  expect(latest.phase).toBe("stopping");
  const settled = latest.members.filter(m => m.stop_status !== "pending");
  const untouched = latest.members.filter(m => m.stop_status === "pending");
  expect(settled).toHaveLength(1);
  expect(untouched).toHaveLength(1);
  expect(untouched[0].stop_owner).toBeNull();
});
