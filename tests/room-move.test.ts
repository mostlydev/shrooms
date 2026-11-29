import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { TalkingStickService } from "../src/service.js";
import { TalkingStickCommands } from "../src/commands.js";
import { runChatSession } from "../src/cli/chat.js";
import { deriveHumanCliIdentity } from "../src/identity.js";
import { acquireOwnerLock } from "../src/supervisor/daemon.js";
import { deliveryTokenHash } from "../src/supervisor/membership-gc.js";
import { prepareSupervisorRoot } from "../src/supervisor/root.js";
import { supervisorPaths, systemProcessLiveness } from "../src/supervisor/run.js";
import { SupervisorStore } from "../src/supervisor/state.js";
import { createSystemProcessInspector, getCurrentProcessStartedAt } from "../src/process-utils.js";
import { acquireLaunchLock, launchRecordPath, writeLaunchRecord } from "../src/launch-record.js";
import { ROOM_DECLARATION_FILE } from "../src/path-resolution.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function setup(sameBasename = false) {
  const root = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "tt-move-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source", ...(sameBasename ? ["project"] : []));
  const destination = path.join(root, "destination", ...(sameBasename ? ["project"] : []));
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const dataDir = path.join(root, "data");
  const env = { ...process.env, TALKING_STICK_DATA_DIR: dataDir,
    TT_SUPERVISOR_STATE_DIR: path.join(root, "supervisor"),
    TALKING_STICK_DISABLE_SKILL_SYNC: "1", TT_NO_AUTO_UPDATE: "1" };
  for (const key of ["TT_ROOM", "TT_SUPERVISOR_ENDPOINT", "TT_SUPERVISOR_TOKEN", "TT_HARNESS_AGENT_ID", "CODEX_THREAD_ID", "CODEX_MANAGED_BY_NPM", "TMUX", "TMUX_PANE", "HERDR_PANE_ID", "HERDR_WORKSPACE_ID"]) {
    delete (env as NodeJS.ProcessEnv)[key];
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "ignore" });
  git("init", "-q", source);
  git("-C", source, "-c", "user.name=Move fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "Base");
  git("clone", "-q", source, destination);
  const service = new TalkingStickService({ dataDir });
  cleanup.push(() => service.close());
  const room = service.openRoom({ context_path: source });
  const argumentsFor = (args: string[]) => [path.join(process.cwd(), "dist/cli.js"),
    ...args, "--agent", "human:operator", "--json"];
  const cli = (...args: string[]) => spawnSync(process.execPath, argumentsFor(args), { cwd: source, env, encoding: "utf8" });
  const cliAsync = (...args: string[]) => promisify(execFile)(process.execPath, argumentsFor(args), { cwd: source, env });
  return { source: fs.realpathSync(source), destination: fs.realpathSync(destination), room, service, cli, cliAsync, dataDir, env };
}

test("moves a room, exposes the pinned logbook in chat, and records the transition once", async () => {
  const { source, destination, room, service, cli } = setup();
  service.joinPath({ context_path: source, agent_id: "human:operator" });
  const logbook = service.startRoomHandoff(room.room_id, "human:operator");
  for (let attempt = 0; attempt < 2; attempt++) {
    service.addRoomHandoffStory(room.room_id, "human:operator", "Handoff story from the source room.", logbook.snapshot_id);
  }
  expect(service.getRoomEvents({ room_id: room.room_id, include_all: true })
    .filter(event => event.event_type === "room_handoff_saved")).toHaveLength(1);
  service.registerOverseer({ alias: "fixture-overseer", agent_id: "codex:fixture-overseer", endpoint: {
    transport: "codex_queue", address: "fixture-overseer", secret: null, harness_session_id: "harness:fixture-overseer",
    host_id: os.hostname(), pid: process.pid, process_started_at: getCurrentProcessStartedAt()
  } });
  service.setRoomOverseer({ room_id: room.room_id, agent_id: "human:operator", alias: "fixture-overseer" });
  const preview = cli("move", destination, "--print");
  expect(preview.status, preview.stderr).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({ status: "preview", source, destination });
  expect(service.getRoomMove(room.room_id)).toBeNull();
  expect(fs.existsSync(path.join(destination, ROOM_DECLARATION_FILE))).toBe(false);

  const moved = cli("move", destination, "--timeout", "0ms");
  expect(moved.status, moved.stderr).toBe(0);
  const result = JSON.parse(moved.stdout);
  expect(result).toMatchObject({ status: "moved", source, destination, handoff: logbook.snapshot_id });
  expect(fs.readFileSync(path.join(destination, ROOM_DECLARATION_FILE), "utf8"))
    .toBe(fs.readFileSync(path.join(source, ROOM_DECLARATION_FILE), "utf8"));
  expect(service.getRoomDown(room.room_id)?.phase).toBe("down");
  const joined = service.joinPath({ context_path: destination, agent_id: "claude:new" });
  expect(joined.room_id).toBe(result.room_id);
  expect(joined.room_handoff).toMatchObject({ snapshot_id: logbook.snapshot_id, inherited: true });
  expect(service.showRoomHandoff(result.room_id)?.snapshot_id).toBe(logbook.snapshot_id);
  expect(service.getRoomOverseer(result.room_id)?.alias).toBe("fixture-overseer");
  expect(service.getRoomOverseer(room.room_id)?.alias).toBe("fixture-overseer");

  const input = new PassThrough();
  const output = new PassThrough();
  let transcript = "";
  output.on("data", chunk => { transcript += chunk.toString(); });
  const chat = runChatSession({ runtime: { commands: new TalkingStickCommands(service), close() {} },
    identity: deriveHumanCliIdentity({ agentId: "human:operator", sessionKind: "human_chat" }),
    context_path: destination, input, output, terminal: false, color: false, history: 20, show_turn_events: false, poll_ms: 5 });
  try {
    await expect.poll(() => transcript).toContain("/handoff for the inherited logbook");
    expect(transcript).toContain("no agents to relaunch");
    input.write("/handoff\n");
    await expect.poll(() => transcript).toContain("Handoff story from the source room.");
    expect(transcript).toContain("Room logbook · source");
  } finally {
    input.write("/quit\n");
    await chat;
  }

  const repeat = cli("room", "move", destination, "--timeout", "0ms");
  expect(repeat.status, repeat.stderr).toBe(0);
  expect(JSON.parse(repeat.stdout).room_id).toBe(result.room_id);
  for (const id of [room.room_id, result.room_id]) {
    expect(service.getRoomEvents({ room_id: id, include_all: true }).filter(event => event.event_type === "room_moved")).toHaveLength(1);
  }
});

test("refuses a mismatched destination declaration before putting the source down", () => {
  const { destination, room, service, cli } = setup();
  service.startRoomHandoff(room.room_id, "human:operator");
  const file = path.join(destination, ROOM_DECLARATION_FILE);
  fs.mkdirSync(path.dirname(file));
  const content = 'id = "682636d6-a073-4ccc-a3fd-f1d47dffd39a"\n';
  fs.writeFileSync(file, content);
  const result = cli("move", destination, "--timeout", "0ms");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("different room ID");
  expect(service.getRoomDown(room.room_id)).toBeNull();
  expect(service.getRoomMove(room.room_id)).toBeNull();
  expect(fs.readFileSync(file, "utf8")).toBe(content);
});

test("a pane roster without a pane host leaves the source active", () => {
  const { destination, room, source, service, cli, dataDir } = setup();
  service.joinPath({ context_path: source, agent_id: "claude:pane-fixture", process_metadata: {
    harness_name: "claude", harness_session_id: "harness:pane-fixture"
  } });
  writeLaunchRecord(dataDir, { canonical_path: source, chat_pane_id: null, updated_at: new Date().toISOString(),
    agents: { claude: { herdr_name: "fixture", pane_id: "%123", state: "confirmed",
      member_id: "claude:pane-fixture", updated_at: new Date().toISOString() } } });
  const result = cli("move", destination, "--timeout", "0ms");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Herdr or tmux pane");
  expect(service.getRoomDown(room.room_id)).toBeNull();
  expect(service.getRoomMove(room.room_id)).toBeNull();
});

test("a second checkout cannot shadow a live room's logbook", () => {
  const { source, destination, room, service } = setup();
  service.joinPath({ context_path: source, agent_id: "claude:live" });
  const original = service.startRoomHandoff(room.room_id, "human:operator");
  const file = path.join(destination, ROOM_DECLARATION_FILE);
  fs.mkdirSync(path.dirname(file));
  fs.copyFileSync(path.join(source, ROOM_DECLARATION_FILE), file);
  const clone = service.joinPath({ context_path: destination, agent_id: "codex:clone" });
  expect(() => service.startRoomHandoff(clone.room_id, "human:operator")).toThrow("already owns this logbook");
  expect(service.showRoomHandoff(room.room_id)?.snapshot_id).toBe(original.snapshot_id);
});


async function startFixtureProcess() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 100)"], { stdio: "ignore" });
  const exited = once(child, "exit");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  await once(child, "spawn");
  const pid = child.pid!;
  const started = createSystemProcessInspector({ cacheTtlMs: 0 }).inspect(pid)?.startTime;
  if (!started) throw new Error("Missing fixture process start time.");
  return { child, exited, pid, started };
}

test.skipIf(process.platform === "win32").each([false, true])(
  "resumes a one-time headless move and verifies the destination joined (same basename %s)", async (sameBasename) => {
  const { source, destination, room, service, cliAsync, dataDir, env } = setup(sameBasename);
  const state = prepareSupervisorRoot(dataDir, env);
  const paths = supervisorPaths(state.dir);
  const unlock = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: getCurrentProcessStartedAt() }, systemProcessLiveness());
  cleanup.push(unlock);
  const store = new SupervisorStore(paths.database);
  cleanup.push(() => store.close());
  const previous = await startFixtureProcess();
  const next = await startFixtureProcess();
  const operator = "human:operator";
  const now = new Date().toISOString();
  const sourceWorker = sameBasename ? "project-codex" : "source-codex";
  const destinationWorker = sameBasename ? sourceWorker : "destination-codex";
  const destinationGeneration = sameBasename ? 2 : 1;
  store.addWorker({ worker_id: sourceWorker, harness: "codex", cwd: source, model: "fixture-model",
    permissions: { harness: "codex", sandbox: "read-only", approval: "never" },
    resume_session_id: "old-native-session", env: [{ name: "PATH", from: "inherit" }] }, operator, now);
  const join = (id: string, directory: string, process: Awaited<ReturnType<typeof startFixtureProcess>>, worker: string, session: string, generation = 1) => {
    const secret = "fixture-token";
    store.recordGeneration({ worker_id: worker, generation, pgid: process.pid,
      pid: process.pid, process_started_at: process.started, session_id: session,
      started_at: now, state: "idle", delivery_token_hash: deliveryTokenHash(secret) });
    const member = service.joinPath({ context_path: directory, agent_id: id, process_metadata: {
      harness_name: "codex", harness_host_id: os.hostname(), harness_pid: process.pid,
      harness_process_started_at: process.started, harness_session_id: `harness:${session}`, session_kind: "harness_cli"
    } });
    service.registerNativeWakeEndpoint({ room_id: member.room_id, agent_id: id, transport: "supervisor",
      address: `${paths.socket}#${worker}@${generation}`, secret, host_id: os.hostname(),
      harness_session_id: `harness:${session}` });
  };
  join("codex:source", source, previous, sourceWorker, "old-native-session");

  const first = cliAsync("move", destination, "--timeout", "400ms").catch(error => error);
  await Promise.race([
    expect.poll(() => store.worker(sourceWorker)?.desired, { timeout: 8_000 }).toBe("stopped"),
    first.then(result => { throw new Error(`Move exited before the source stop was observed: ${result.stderr}`); })
  ]);
  previous.child.kill("SIGTERM");
  await previous.exited;
  store.endGeneration(sourceWorker, 1, new Date().toISOString(), { reason: "stopped" });
  const incomplete = await first;
  expect(incomplete.stderr).toContain("Destination workers have not joined");
  const saved = service.getRoomMove(room.room_id);
  expect(saved?.destination_room_id).toBeTruthy();
  expect(saved?.completed_at).toBeNull();
  expect(JSON.parse(store.worker(destinationWorker)!.spec_json)).toEqual({
    worker_id: destinationWorker, harness: "codex", cwd: destination, model: "fixture-model",
    permissions: { harness: "codex", sandbox: "read-only", approval: "never" }, env: [{ name: "PATH", from: "inherit" }]
  });

  const queued = store.worker(destinationWorker)!;
  if (sameBasename) {
    expect(queued).toMatchObject({ created_at: now, desired: "running", fresh_next: 1 });
    expect(store.generation(sourceWorker, 1)?.ended_at).toBeTruthy();
  }
  join("codex:destination", destination, next, destinationWorker, "fresh-native-session", destinationGeneration);
  const complete = await cliAsync("move", destination, "--timeout", "400ms");
  expect(JSON.parse(complete.stdout)).toMatchObject({ status: "moved", room_id: saved?.destination_room_id,
    roster: { panes: [], headless: [{ harness: "codex", worker: destinationWorker }] } });
  expect(store.workers()).toHaveLength(sameBasename ? 1 : 2);
  expect(store.latestGeneration(destinationWorker)?.generation).toBe(destinationGeneration);
  expect(store.worker(destinationWorker)?.desired_version).toBe(queued.desired_version);
}, 20_000);

test("native designated-overseer identity reaches down, down --cancel, up and move", () => {
  const { source, destination, room, service, env } = setup();
  const thread = "a25fa278-2d10-49d0-81ca-36bd63e30000";
  const callerEnv: NodeJS.ProcessEnv = { ...env, CODEX_THREAD_ID: thread };
  for (const key of ["CLAUDECODE", "CLAUDE_SESSION_ID", "HERDR_ENV", "HERDR_PANE_ID", "TMUX", "TMUX_PANE",
    "TT_HARNESS_EXPORT", "TT_SUPERVISOR_PROCESS_FILE", "TT_SUPERVISOR_ENDPOINT", "TT_SUPERVISOR_TOKEN"]) delete callerEnv[key];
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.resolve("dist/cli.js"), ...args, "--json"],
    { cwd: source, env: callerEnv, encoding: "utf8" });
  const who = cli("whoami");
  expect(who.status, who.stderr).toBe(0);
  const { agent_id, process_metadata } = JSON.parse(who.stdout);
  expect(process_metadata.harness_session_id).toBe(`harness:${thread}`);
  service.registerOverseer({ alias: "fixture-manager", agent_id, endpoint: {
    transport: "codex_queue", address: thread, secret: null,
    harness_session_id: process_metadata.harness_session_id, host_id: process_metadata.harness_host_id,
    pid: process_metadata.harness_pid, process_started_at: process_metadata.harness_process_started_at
  } });
  const operator = "human:fixture-operator";
  service.setRoomOverseer({ room_id: room.room_id, agent_id: operator, alias: "fixture-manager" });

  for (const args of [["clear"], ["set", "fixture-manager"]]) {
    const denied = cli("overseer", ...args, "--agent", operator);
    expect(denied.stderr).toContain("without an --agent override");
  }
  expect(service.getRoomOverseer(room.room_id)?.alias).toBe("fixture-manager");

  service.startRoomDown({ room_id: room.room_id, agent_id: operator, timeout_ms: 10_000 });
  const cancelled = cli("down", "--cancel");
  expect(cancelled.status, cancelled.stderr).toBe(0);
  expect(JSON.parse(cancelled.stdout).phase).toBe("cancelled");

  const down = cli("down", "--timeout", "0ms");
  expect(down.status, down.stderr).toBe(0);
  expect(JSON.parse(down.stdout).phase).toBe("down");

  // The fixture has no pane host. Up must reopen before launch preflight.
  cli("up", "--agents", "claude", "--timeout", "0ms");
  expect(service.getRoomDown(room.room_id)?.phase).toBe("reopened");

  const moved = cli("move", destination, "--timeout", "0ms");
  expect(moved.status, moved.stderr).toBe(0);
  expect(service.getRoomOverseer(JSON.parse(moved.stdout).room_id)?.alias).toBe("fixture-manager");
  const events = service.getRecentRoomEvents({ room_id: room.room_id, limit: 40 });
  for (const type of ["room_down_cancelled", "room_down", "room_reopened", "room_moved"]) {
    expect(events.find(event => event.event_type === type)?.payload?.overseer_alias).toBe("fixture-manager");
  }
}, 30_000);

test("move waits for a launch lock before reading the source roster", async () => {
  const { source, destination, room, service, dataDir, cliAsync } = setup();
  const release = acquireLaunchLock(dataDir, source);
  const moving = cliAsync("move", destination, "--timeout", "0ms");
  const result = expect(moving).rejects.toMatchObject({ stderr: expect.stringContaining("This room uses panes.") });
  try {
    await expect.poll(() => fs.existsSync(`${launchRecordPath(dataDir, `move:${source}`)}.lock`)).toBe(true);
    const agent = "claude:late-launch";
    service.joinPath({ context_path: source, agent_id: agent, process_metadata: { harness_name: "claude" } });
    const at = new Date().toISOString();
    writeLaunchRecord(dataDir, { canonical_path: source, chat_pane_id: null, updated_at: at,
      agents: { claude: { herdr_name: "fixture", pane_id: "fixture-pane", state: "confirmed", member_id: agent, updated_at: at } } });
  } finally {
    release();
  }
  await result;
  expect(service.getRoomMove(room.room_id)).toBeNull();
  expect(service.getRoomDown(room.room_id)).toBeNull();
});

test("a worker ID belonging to another checkout still blocks a headless move before shutdown", () => {
  const { source, destination, dataDir, env, cli, room, service } = setup();
  const paths = supervisorPaths(prepareSupervisorRoot(dataDir, env).dir);
  const unlock = acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: getCurrentProcessStartedAt() }, systemProcessLiveness());
  cleanup.push(unlock);
  const store = new SupervisorStore(paths.database);
  cleanup.push(() => store.close());
  const at = new Date().toISOString();
  for (const [worker_id, cwd] of [["source-codex", source], ["destination-codex", path.dirname(destination)]]) {
    store.addWorker({ worker_id, cwd, harness: "codex", env: [],
      permissions: { harness: "codex", sandbox: "read-only", approval: "never" } }, "human:operator", at);
  }
  const move = cli("move", destination);
  expect(move.status).toBe(1);
  expect(move.stderr).toContain("The destination conflicts with existing worker destination-codex.");
  expect(service.getRoomDown(room.room_id)).toBeNull();
  expect(store.worker("source-codex")?.desired).toBe("running");
});
