import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleKeeperCommand, serverKeeper, serverKeeperRemote } from "../src/cli/room-admin.js";
import type { Runtime } from "../src/cli/runtime.js";
import {
  listServerKeepers, renameKeeperRecord, restartServerKeeper, serverKeeperLine, serverKeeperWorkerId,
  setServerKeeperRemoteControl, startServerKeeper, stopServerKeeper
} from "../src/keeper-server.js";
import { keeperRenameNoticeLine, renameKeeper, tellRenamedKeeper } from "../src/keeper-rename.js";
import { renameKeeperCommand } from "../src/cli/room-admin.js";
import { createChatIdentity } from "../src/identity.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import type { WorkerSpec } from "../src/server/adapter.js";
import { acquireOwnerLock } from "../src/server/daemon.js";
import { inspectKeeperProfile } from "../src/server/adapters/codex-keeper-profile.js";
import { prepareServerRoot, workerStateDirectory } from "../src/server/root.js";
import { serverPaths, systemProcessLiveness } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { TalkingStickService } from "../src/service.js";

// The server counts a registration as its own only on this machine, so the fixture is this machine.
const HOST = os.hostname();
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function setup(options: { serverRunning?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-keeper-server-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const bin = path.join(root, "bin");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanup.push(() => service.close());
  const runtime: Runtime = { commands: new TalkingStickCommands(service), close: () => service.close() };
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: bin, TALKING_STICK_DATA_DIR: dataDir, TT_SERVER_STATE_DIR: path.join(root, "state") };
  const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  if (options.serverRunning !== false) {
    cleanup.push(acquireOwnerLock(paths.lock, { pid: process.pid, process_started_at: getCurrentProcessStartedAt() }, systemProcessLiveness()));
  }
  const start = (alias: string, extra: Partial<Parameters<typeof startServerKeeper>[1]> = {}) => startServerKeeper(dataDir, {
    alias, actor: "human:op", registration: null, roomCovers: () => false, env, homeDir: home, now: () => "2026-11-02T10:00:00.000Z", ...extra });
  const spec = (alias: string) => JSON.parse(store.worker(serverKeeperWorkerId(alias))!.spec_json) as WorkerSpec;
  return { root, home, dataDir, bin, env, service, runtime, store, start, spec };
}

/** Runs a CLI handler with the fixture's environment and captures what it printed. */
async function cli(f: ReturnType<typeof setup>, fn: () => Promise<void>): Promise<string> {
  const previous = Object.fromEntries(Object.keys(f.env).map((name) => [name, process.env[name]]));
  // The fixture's claude comes first; the system folders stay so the server's liveness check can run.
  Object.assign(process.env, f.env, { PATH: [f.bin, "/usr/bin", "/bin"].join(path.delimiter) });
  const chunks: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { chunks.push(String(chunk)); return true; });
  try { await fn(); } finally {
    stdout.mockRestore();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  return chunks.join("");
}

describe("starting a keeper on the server", () => {
  test("records a restricted Claude worker in the keepers folder with remote access on", () => {
    const f = setup();
    const result = f.start("Night-Desk");
    expect(result.status).toBe("started");
    expect(result.keeper).toEqual({
      alias: "night-desk", harness: "claude", worker_id: "keeper-night-desk", desired: "running", desired_version: 1,
      registered: false, hold_reason: null, state: null, generation: null, session_id: null, restricted: true,
      remote_desired: true, remote_supported: true, remote: "pending", remote_url: null, remote_title: null
    });
    const folder = path.join(f.home, ".local", "share", "rooms-keepers");
    expect(f.spec("night-desk")).toEqual({ worker_id: "keeper-night-desk", harness: "claude", cwd: folder,
      permissions: { harness: "claude", mode: "default" }, env: [{ name: "PATH", from: "literal", value: f.bin }],
      keeper: { alias: "night-desk", remote_control: true } });
    expect(fs.statSync(folder).isDirectory()).toBe(true);
    expect(listServerKeepers(f.dataDir, f.env).map((keeper) => keeper.alias)).toEqual(["night-desk"]);
    expect(serverKeeperLine(result.keeper)).toBe("server-run · starting · restricted · Remote Control pending");
  });

  test("takes full access and no remote access only when asked", () => {
    const f = setup();
    const result = f.start("lead", { full: true, remote: false });
    expect(f.spec("lead").permissions).toEqual({ harness: "claude", mode: "bypassPermissions" });
    expect(f.spec("lead").keeper).toEqual({ alias: "lead", remote_control: false });
    expect(serverKeeperLine(result.keeper)).toBe("server-run · starting · full access · Remote Control off");
  });

  test("refuses when the server is not running, and names the desktop route", () => {
    const f = setup({ serverRunning: false });
    expect(() => f.start("lead")).toThrow(/rooms server is not running.*rooms keeper open <name>/s);
    expect(f.store.workers()).toEqual([]);
  });

  test("refuses a name another session holds, a bad name, and a folder inside a room", () => {
    const f = setup();
    expect(() => f.start("lead", { registration: { reachable: true } })).toThrow("already registered and reachable");
    expect(() => f.start("lead", { registration: { reachable: false } })).toThrow("rooms keeper unregister lead");
    expect(() => f.start("no spaces")).toThrow();
    expect(() => f.start("lead", { harness: "codex", full: true })).toThrow("do not support full access");
    expect(f.start("claude-named", { harness: "claude" }).keeper.harness).toBe("claude");
    f.store.removeWorker("keeper-claude-named");
    expect(() => f.start("k".repeat(42))).toThrow("holds up to 41 characters");
    expect(() => f.start("lead", { roomCovers: () => true })).toThrow();
    expect(() => f.start("lead", { env: { ...f.env, PATH: path.join(f.root, "empty") } })).toThrow();
    expect(f.store.workers()).toEqual([]);
  });

  test.skipIf(process.platform !== "darwin")("starts a private Codex profile held until operator sign-in", () => {
    const f = setup();
    const start = () => f.start("lead", { harness: "codex" });
    expect(start()).toMatchObject({ status: "sign_in_needed", keeper: { harness: "codex", hold_reason: "auth_required" } });
    const spec = f.spec("lead");
    expect(spec).toMatchObject({ keeper: { remote_control: false }, permissions: { sandbox: "read-only" }, env: [] });
    expect(fs.readdirSync(spec.cwd)).toEqual([]);
    expect(start().status).toBe("sign_in_needed");
    expect(f.spec("lead")).toEqual(spec);
    expect(() => f.start("lead")).toThrow("another harness");
    expect(f.store.latestGeneration("keeper-lead")).toBeFalsy();
  });

  test("answers running for one it already runs, and continues a paused or held one in its session", () => {
    const f = setup();
    f.start("lead");
    expect(f.start("lead").status).toBe("running");
    // A registration is expected here: it is this keeper's own.
    expect(f.start("lead", { registration: { reachable: true } }).status).toBe("running");
    f.store.hold("keeper-lead", "bootstrap_failed", "t");
    expect(f.start("lead").status).toBe("resumed");
    expect(f.store.worker("keeper-lead")).toMatchObject({ desired: "running", hold_reason: null });
    expect(f.store.workers()).toHaveLength(1);
  });

  test("reports the remote link only for the generation that turned it on", () => {
    const f = setup();
    f.start("lead");
    f.store.recordKeeperRemote("keeper-lead", "lead", 1, "t", { remote_session_id: "remote_1", remote_url: "https://remote.example/code/remote_1" });
    // No generation runs yet, so an entry recorded earlier is not offered as a live link.
    expect(listServerKeepers(f.dataDir, f.env)[0]).toMatchObject({ remote: "pending", remote_url: null });
    f.store.db.prepare(`INSERT INTO generations (worker_id, generation, state, started_at) VALUES ('keeper-lead', 1, 'idle', 't')`).run();
    expect(listServerKeepers(f.dataDir, f.env)[0]).toMatchObject({ remote: "on", remote_url: "https://remote.example/code/remote_1", state: "idle" });
    f.store.recordKeeperRemote("keeper-lead", "lead", 1, "t", { remote_error: "unavailable" });
    expect(listServerKeepers(f.dataDir, f.env)[0]).toMatchObject({ remote: "unavailable", remote_url: null });
  });
});

describe("stopping and restarting a server-run keeper", () => {
  test("asks the server to stop it, or to restart it in the same session", () => {
    const f = setup();
    f.start("lead");
    expect(restartServerKeeper(f.dataDir, { alias: "lead", actor: "human:op", env: f.env }).alias).toBe("lead");
    expect(stopServerKeeper(f.dataDir, { alias: "Lead", actor: "human:op", env: f.env })).toMatchObject({ alias: "lead", desired: "stopped" });
    expect(f.store.db.prepare("SELECT action FROM audit WHERE worker_id = 'keeper-lead' ORDER BY id").all().map((row) => (row as { action: string }).action))
      .toEqual(["add", "restart", "stop"]);
    expect(f.store.worker("keeper-lead")?.desired).toBe("stopped");
  });

  test("refuses to restart or start a keeper that is being stopped", () => {
    const f = setup();
    f.start("lead");
    stopServerKeeper(f.dataDir, { alias: "lead", actor: "human:op", env: f.env });
    expect(() => restartServerKeeper(f.dataDir, { alias: "lead", actor: "human:op", env: f.env })).toThrow("Keeper lead is stopping.");
    expect(() => f.start("lead")).toThrow("still stopping");
    expect(f.store.worker("keeper-lead")?.desired).toBe("stopped");
  });

  test("names the desktop route for a keeper the server does not run", () => {
    const f = setup();
    expect(() => stopServerKeeper(f.dataDir, { alias: "desk", actor: "human:op", env: f.env })).toThrow("The server runs no keeper named desk");
    expect(() => restartServerKeeper(f.dataDir, { alias: "desk", actor: "human:op", env: f.env })).toThrow("The server runs no keeper named desk");
  });
});

describe("renaming a keeper", () => {
  const operator = createChatIdentity("human:op");
  const desktop = (f: ReturnType<typeof setup>, alias: string, session = alias) => f.service.registerKeeper({ alias, agent_id: `codex:${session}`,
    endpoint: { transport: "codex_queue", address: session, secret: null, harness_session_id: `harness:${session}`, host_id: HOST,
      pid: 4242, process_started_at: "exact start" } });
  /** A keeper the server started, with the process that registered its inbox: the tie between the two stores. */
  const serverRun = (f: ReturnType<typeof setup>, alias: string, pid: number) => {
    f.start(alias);
    const workerId = serverKeeperWorkerId(alias);
    f.store.db.prepare(`INSERT INTO generations (worker_id, generation, pid, process_started_at, session_id, state, started_at)
      VALUES (?, 1, ?, 'exact start', ?, 'idle', 't')`).run(workerId, pid, `session-${alias}`);
    f.service.registerKeeper({ alias, agent_id: `claude:${alias}`, endpoint: { transport: "claude_inbox", address: `/tmp/fixture-${alias}.sock`,
      secret: "fixture", harness_session_id: `harness:session-${alias}`, host_id: HOST, pid, process_started_at: "exact start" } });
    return workerId;
  };
  const withEnv = <T>(f: ReturnType<typeof setup>, fn: () => T): T => {
    const previous = Object.fromEntries(Object.keys(f.env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, f.env, { PATH: [f.bin, "/usr/bin", "/bin"].join(path.delimiter) });
    try { return fn(); } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  };
  const rename = (f: ReturnType<typeof setup>, alias: string, newAlias: string) =>
    withEnv(f, () => renameKeeper(f.dataDir, f.runtime.commands, operator, { alias, newAlias }));
  const recorded = (f: ReturnType<typeof setup>, workerId: string) => (JSON.parse(f.store.worker(workerId)!.spec_json) as WorkerSpec).keeper?.alias;

  test("keeps a server-run keeper's record, session entry, rooms and conversation under the new name", () => {
    const f = setup();
    const workerId = serverRun(f, "night-desk", 4301);
    const room = f.service.joinPath({ context_path: fs.mkdtempSync(path.join(f.root, "room-")), agent_id: "claude:member" });
    f.service.setRoomKeeper({ room_id: room.room_id, alias: "night-desk", agent_id: "human:op" });
    f.store.recordKeeperRemote(workerId, "night-desk", 1, "t", { remote_session_id: "entry_1", remote_url: "https://remote.example/code/entry_1" });
    f.store.recordKeeperRemoteTitle(workerId, "https://remote.example/code/entry_1", "keeper night-desk", "taken");
    const before = f.service.listKeepers({ conversationTokens: true })[0]!.conversation_inbox;

    expect(rename(f, "night-desk", "Day-Desk")).toEqual({ alias: "day-desk", previous_alias: "night-desk", inbox: before,
      server_run: true, remote_title: "keeper day-desk" });
    // The same worker record and remote entry; the old title is on record until the harness takes the new one.
    expect(recorded(f, workerId)).toBe("day-desk");
    expect(f.store.keeperSession(workerId)).toMatchObject({ alias: "day-desk", remote_session_id: "entry_1", remote_title: "keeper night-desk" });
    const [listed] = listServerKeepers(f.dataDir, f.env);
    expect(listed).toMatchObject({ alias: "day-desk", worker_id: workerId, registered: true, remote: "on", remote_title: "keeper night-desk" });
    expect(serverKeeperLine(listed!)).toContain(`Claude's session list still shows "keeper night-desk"`);
    // The registration, its conversation and its room follow.
    expect(f.service.listKeepers({ conversationTokens: true })).toMatchObject([{ alias: "day-desk", conversation_inbox: before }]);
    expect(f.service.getRoomKeeper(room.room_id)?.alias).toBe("day-desk");
    // Stop and restart find it by its new name; the old name is no longer a keeper.
    expect(restartServerKeeper(f.dataDir, { alias: "day-desk", actor: "human:op", env: f.env }).alias).toBe("day-desk");
    expect(() => stopServerKeeper(f.dataDir, { alias: "night-desk", actor: "human:op", env: f.env })).toThrow("runs no keeper named night-desk");
  });

  test("the registration is the keeper's one name: a rename cut short after the rooms commit shows nothing split", () => {
    const f = setup();
    const workerId = serverRun(f, "night-desk", 4301);
    const room = f.service.joinPath({ context_path: fs.mkdtempSync(path.join(f.root, "room-")), agent_id: "claude:member" });
    f.service.setRoomKeeper({ room_id: room.room_id, alias: "night-desk", agent_id: "human:op" });
    // The rename's one commit, with the process gone before the server's copy was written.
    expect(() => renameKeeperRecord(f.dataDir, { alias: "night-desk", newAlias: "day-desk", actor: "human:op", env: f.env,
      renameRegistration: (from, to) => {
        f.service.renameKeeper({ alias: from, new_alias: to, agent_id: "human:op" });
        throw new Error("interrupted");
      } })).toThrow("interrupted");
    expect(recorded(f, workerId)).toBe("night-desk");
    expect(f.service.getRoomKeeper(room.room_id)?.alias).toBe("day-desk");
    // Every reader already shows the keeper under its one name, and nothing under the old one.
    expect(listServerKeepers(f.dataDir, f.env).map(keeper => [keeper.alias, keeper.worker_id])).toEqual([["day-desk", workerId]]);
    // The next server write finishes the copy; nothing can be started or addressed under the old name meanwhile.
    expect(() => stopServerKeeper(f.dataDir, { alias: "night-desk", actor: "human:op", env: f.env })).toThrow("runs no keeper named night-desk");
    expect(restartServerKeeper(f.dataDir, { alias: "day-desk", actor: "human:op", env: f.env })).toMatchObject({ alias: "day-desk", worker_id: workerId });
    expect(recorded(f, workerId)).toBe("day-desk");

    // A refusal before the commit changes neither store.
    expect(() => renameKeeperRecord(f.dataDir, { alias: "day-desk", newAlias: "dusk-desk", actor: "human:op", env: f.env,
      renameRegistration: () => { throw new Error("no"); } })).toThrow("no");
    expect(listServerKeepers(f.dataDir, f.env).map(keeper => keeper.alias)).toEqual(["day-desk"]);
    expect(f.service.listKeepers().map(keeper => keeper.alias)).toEqual(["day-desk"]);
  });

  test("a name the server holds is refused for every keeper, and Start cannot take a name a rename just took", () => {
    const f = setup();
    desktop(f, "desktop-desk");
    // A keeper the server is still starting has no inbox yet, and its name is taken all the same.
    f.start("night-desk");
    expect(() => rename(f, "desktop-desk", "night-desk")).toThrow("Another keeper is already called night-desk");
    expect(() => rename(f, "night-desk", "dawn-desk")).toThrow("has not registered yet");
    expect(f.service.listKeepers().map(keeper => keeper.alias)).toEqual(["desktop-desk"]);

    // A renamed keeper keeps the record it started with, so its first name stays reserved for it.
    const first = serverRun(f, "alpha", 4301);
    serverRun(f, "gamma", 4302);
    expect(rename(f, "alpha", "beta").alias).toBe("beta");
    expect(() => rename(f, "gamma", "alpha")).toThrow("The server keeps the name alpha for keeper beta, which started with it");
    expect(() => rename(f, "desktop-desk", "alpha")).toThrow("The server keeps the name alpha for keeper beta");
    expect(() => f.start("alpha")).toThrow("already has a record named keeper-alpha");
    // Its own first name is its to take back.
    expect(rename(f, "beta", "alpha")).toMatchObject({ alias: "alpha", server_run: true });
    expect(recorded(f, first)).toBe("alpha");

    // Start reads the registration inside its own write, so a name a rename took after the caller looked is refused.
    expect(rename(f, "desktop-desk", "fresh-desk").server_run).toBe(false);
    expect(() => f.start("fresh-desk", { registration: null })).toThrow("A keeper named fresh-desk is already registered");
    expect(f.store.worker("keeper-fresh-desk")).toBeNull();

    // Other refusals leave everything as it was.
    expect(() => rename(f, "alpha", "gamma")).toThrow("Another keeper is already called gamma");
    expect(() => rename(f, "alpha", "alpha")).toThrow("already called alpha");
    expect(() => rename(f, "alpha", "not a name")).toThrow("up to 48 letters");
    stopServerKeeper(f.dataDir, { alias: "gamma", actor: "human:op", env: f.env });
    expect(() => rename(f, "gamma", "delta")).toThrow("is stopping and cannot be renamed");
    expect(() => f.service.renameKeeper({ alias: "fresh-desk", new_alias: "bureau", agent_id: "claude:other" })).toThrow("Only the operator renames");
  });

  test("a renamed keeper that is held is taken up again by Start under its new name, however long that name is", () => {
    const f = setup();
    const workerId = serverRun(f, "night-desk", 4301);
    const long = "a-keeper-name-that-is-forty-eight-characters-lon";
    expect(long.length).toBeGreaterThan(41);
    expect(rename(f, "night-desk", long).alias).toBe(long);
    f.store.hold(workerId, "bootstrap_failed", "t");
    expect(listServerKeepers(f.dataDir, f.env)[0]).toMatchObject({ alias: long, hold_reason: "bootstrap_failed" });
    // Start finds the record the keeper started with; it neither looks for one named after the new alias nor measures it as a new one.
    const resumed = f.start(long);
    expect(resumed).toMatchObject({ status: "resumed", keeper: { alias: long, worker_id: workerId } });
    expect(f.store.worker(workerId)).toMatchObject({ desired: "running", hold_reason: null });
    expect(f.store.worker(`keeper-${long}`)).toBeNull();
    // A new keeper's name still has to fit a worker name.
    expect(() => f.start("another-keeper-name-of-forty-five-characters-")).toThrow("holds up to 41 characters");
  });

  test("a registration from another machine is never the server's own, and its name still counts as taken", () => {
    const f = setup();
    const workerId = serverRun(f, "night-desk", 4301);
    // The same Claude session, pid and start stamp, registered on another machine under another name.
    f.service.db.prepare("UPDATE keeper_inboxes SET host_id = 'another-machine', alias = 'elsewhere' WHERE alias = 'night-desk'").run();
    expect(f.service.serverKeeperAlias(f.store.generationProcesses(workerId))).toBeNull();
    expect(listServerKeepers(f.dataDir, f.env)).toMatchObject([{ alias: "night-desk", registered: false }]);
    // A server write does not copy the foreign name into the record either.
    expect(restartServerKeeper(f.dataDir, { alias: "night-desk", actor: "human:op", env: f.env })).toMatchObject({ alias: "night-desk", registered: false });
    expect(recorded(f, workerId)).toBe("night-desk");
    expect(() => rename(f, "night-desk", "day-desk")).toThrow("has not registered yet");
    // The foreign registration's name is still a keeper's name: nothing is started under it or renamed to it.
    expect(() => f.start("elsewhere")).toThrow("A keeper named elsewhere is already registered");
    desktop(f, "desk");
    expect(() => rename(f, "desk", "elsewhere")).toThrow("Another keeper is already called elsewhere");
  });

  test("server records that cannot be read refuse the rename instead of passing for no server", () => {
    const f = setup();
    desktop(f, "desk");
    const database = serverPaths(prepareServerRoot(f.dataDir, f.env).dir).database;
    f.store.close();
    const good = fs.readFileSync(database);
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(database + suffix, { force: true });
    fs.writeFileSync(database, "not a database");
    expect(() => rename(f, "desk", "bureau")).toThrow("records cannot be read right now");
    expect(f.service.listKeepers().map(keeper => keeper.alias)).toEqual(["desk"]);
    fs.writeFileSync(database, good);
  });

  test("the notice goes to the renamed registration only, and only a delivery its inbox took counts as told", async () => {
    const f = setup();
    desktop(f, "desk");
    const renamed = rename(f, "desk", "bureau");
    expect(keeperRenameNoticeLine(await tellRenamedKeeper(f.runtime.commands, operator, renamed))).not.toContain("has been told");
    expect(f.service.readKeeperConversation("bureau", 5).messages.map(message => message.body).join(" ")).toContain("renamed this keeper from desk to bureau");
    // Another session takes the name after the commit: it is not sent the note.
    f.service.unregisterKeeper({ alias: "bureau", agent_id: "human:op" });
    desktop(f, "bureau", "someone-else");
    expect(await tellRenamedKeeper(f.runtime.commands, operator, renamed)).toBe("unsent");
    expect(f.service.readKeeperConversation("bureau", 5).messages).toEqual([]);
  });

  test("rooms keeper rename renames a keeper in the operator's own session and says what does not follow", async () => {
    const f = setup();
    desktop(f, "desk");
    const run = (argv: string[], deps = { insideHarness: () => false }) =>
      cli(f, () => renameKeeperCommand(f.runtime, parseCommand(argv), argv[2], argv.slice(3).filter(word => !word.startsWith("--") && word !== "human:op"), deps));
    const text = await run(["keeper", "rename", "desk", "bureau", "--agent", "human:op", "--text"]);
    expect(text).toContain("Keeper desk is now bureau. Its rooms and conversation are unchanged.");
    expect(text).toContain("Its own session keeps the title it has in its app; shrooms cannot change that.");
    expect(text).not.toContain("has been told");
    expect(f.service.listKeepers().map(keeper => keeper.alias)).toEqual(["bureau"]);
    expect(f.service.readKeeperConversation("bureau", 5).messages.map(message => message.body).join(" "))
      .toContain("renamed this keeper from desk to bureau");
    await expect(run(["keeper", "rename", "bureau", "desk", "--agent", "human:op"], { insideHarness: () => true })).rejects.toThrow("from an operator shell");
    await expect(run(["keeper", "rename", "bureau", "--agent", "human:op"])).rejects.toThrow("rename <alias> <new-alias>");
  });
});

describe("rooms keeper start, stop and list", () => {
  const shell = { insideHarness: () => false };

  test("starts from an operator shell and lists the keeper before it has registered", async () => {
    const f = setup();
    const started = JSON.parse(await cli(f, () =>
      serverKeeper(f.runtime, parseCommand(["keeper", "start", "lead", "--json"]), "start", "lead", [], shell)));
    expect(started).toMatchObject({ status: "started", keeper: { alias: "lead", restricted: true, remote: "pending" } });
    const text = await cli(f, () => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--text"])));
    expect(text).toContain("lead · not registered yet · server-run · starting · restricted · Remote Control pending");
    const listed = JSON.parse(await cli(f, () => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--json"]))));
    expect(listed).toMatchObject({ keepers: [], starting: [{ alias: "lead", worker_id: "keeper-lead" }] });
    const stopped = await cli(f, () => serverKeeper(f.runtime, parseCommand(["keeper", "stop", "lead", "--text"]), "stop", "lead", [], shell));
    expect(stopped).toContain("Keeper lead is stopping.");
    expect(stopped).toContain('Its "keeper lead" entry stays in Claude\'s session list until you archive it there.');
  });

  test("marks a registered keeper the server runs", async () => {
    const f = setup();
    await cli(f, () => serverKeeper(f.runtime, parseCommand(["keeper", "start", "lead", "--full", "--no-remote", "--json"]), "start", "lead", [], shell));
    f.service.registerKeeper({ alias: "lead", agent_id: "claude:lead", endpoint: {
      transport: "codex_queue", address: "lead", secret: null, harness_session_id: "harness:lead", host_id: HOST,
      pid: 4242, process_started_at: "exact start" } });
    const text = await cli(f, () => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--text"])));
    expect(text).toMatch(/^lead · .*\n {2}server-run · starting · full access · Remote Control off/);
    const listed = JSON.parse(await cli(f, () => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--json"]))));
    expect(listed.keepers[0]).toMatchObject({ alias: "lead", server_run: true, server: { worker_id: "keeper-lead" } });
    expect(listed.starting).toBeUndefined();
  });

  test("refuses inside an agent session, with both access flags, and with stray flags or words", async () => {
    const f = setup();
    const run = (argv: string[], deps = shell) =>
      serverKeeper(f.runtime, parseCommand(argv), argv[1] as "start" | "stop" | "restart", argv[2], [], deps);
    await expect(run(["keeper", "start", "lead"], { insideHarness: () => true })).rejects.toThrow("from an operator shell");
    await expect(run(["keeper", "stop", "lead"], { insideHarness: () => true })).rejects.toThrow("from an operator shell");
    await expect(run(["keeper", "start", "lead", "--restricted", "--full"])).rejects.toThrow("not both");
    await expect(run(["keeper", "stop", "lead", "--full"])).rejects.toThrow("keeper stop takes no --full");
    await expect(serverKeeper(f.runtime, parseCommand(["keeper", "start"]), "start", undefined, [], shell)).rejects.toThrow("tt keeper start");
    expect(f.store.workers()).toEqual([]);
  });

  test("validates starting model before writes, persists through Codex sign-in, preserves on omission, and refuses mismatches under lock", async () => {
    const f = setup();
    const keepersStateDir = path.join(f.root, "state", "server", "workers");
    // Invalid model IDs are rejected BEFORE creating any worker or private profile!
    for (const bad of ["", " ", "gpt 5", " gpt-5", "gpt-5\n", "-bad", "--dangerously-skip", "gpt\u202e5", "x".repeat(257)]) {
      expect(() => f.start("bad-claude", { model: bad }), JSON.stringify(bad)).toThrow(/Model ID/);
      if (process.platform === "darwin") {
        expect(() => f.start("bad-codex", { harness: "codex", remote: false, model: bad }), JSON.stringify(bad)).toThrow(/Model ID/);
      }
    }
    expect(f.store.workers()).toEqual([]);
    expect(fs.existsSync(keepersStateDir)).toBe(false);

    // Claude keeper persists spec.model, exposes configured_model (never as observed without generation proof), preserves on omission, and refuses mismatch without suggesting live switching.
    const c1 = f.start("desk", { model: "claude-opus-4-6" });
    expect(c1.status).toBe("started");
    expect(c1.keeper.configured_model).toBe("claude-opus-4-6");
    expect(c1.keeper.observed_model).toBeUndefined();
    expect(f.spec("desk").model).toBe("claude-opus-4-6");
    expect(f.start("desk").keeper.configured_model).toBe("claude-opus-4-6"); // omission preserves stored model
    expect(f.start("desk", { model: "claude-opus-4-6" }).status).toBe("running"); // exact match allowed
    f.store.hold("keeper-desk", "bootstrap_failed", "2026-12-15T10:01:00.000Z");
    let mismatchMsg = "";
    try {
      f.start("desk", { model: "claude-sonnet-4-6" });
    } catch (error) {
      mismatchMsg = error instanceof Error ? error.message : String(error);
    }
    expect(mismatchMsg).toContain("already has configured model claude-opus-4-6");
    expect(mismatchMsg).not.toMatch(/switch|catalog|models/i);
    expect(f.store.worker("keeper-desk")!.hold_reason).toBe("bootstrap_failed"); // refused BEFORE resume!
    expect(f.start("desk").status).toBe("resumed");
    expect(f.spec("desk").model).toBe("claude-opus-4-6");

    // Pin configured X with observed Y vs observed unknown on reuse!
    f.store.recordGeneration({
      worker_id: "keeper-desk", generation: 1, session_id: "s-desk-1", state: "idle",
      pid: 4242, process_started_at: "t0", pgid: 4242, started_at: "2026-12-15T10:02:00.000Z"
    });
    // Unknown observed model: never claims configured X as observed!
    f.store.updateGeneration("keeper-desk", 1, { thread_model: null, thread_model_source: "unknown" });
    const reuseUnknown = f.start("desk");
    expect(reuseUnknown.keeper.configured_model).toBe("claude-opus-4-6");
    expect(reuseUnknown.keeper.observed_model).toBeUndefined();
    const unknownOut = await cli(f, () => serverKeeper(f.runtime, parseCommand(["keeper", "start", "desk", "--text"]), "start", "desk", [], shell));
    expect(unknownOut).toContain("configured model claude-opus-4-6");
    expect(unknownOut).not.toContain("observed model");

    // K11: non-null thread_model with source "configured" or "unknown" MUST NOT be surfaced as observed_model!
    f.store.updateGeneration("keeper-desk", 1, { thread_model: "claude-configured-only", thread_model_source: "configured" });
    expect(f.start("desk").keeper.observed_model).toBeUndefined();
    f.store.updateGeneration("keeper-desk", 1, { thread_model: "claude-unknown-only", thread_model_source: "unknown" });
    expect(f.start("desk").keeper.observed_model).toBeUndefined();

    // K05/K06: effectiveSpecModel respects model_override_reset > model_override > spec.model on both view and existing-alias compare!
    const baseDeskSpec = f.spec("desk");
    f.store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = 'keeper-desk'")
      .run(JSON.stringify({ ...baseDeskSpec, model: "claude-opus-4-6", model_override: "claude-override-1" }));
    expect(f.start("desk").keeper.configured_model).toBe("claude-override-1");
    expect(f.start("desk", { model: "claude-override-1" }).status).toBe("running");
    expect(() => f.start("desk", { model: "claude-opus-4-6" }))
      .toThrow("already has configured model claude-override-1");
    f.store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = 'keeper-desk'")
      .run(JSON.stringify({ ...baseDeskSpec, model: "claude-opus-4-6", model_override: "claude-override-1", model_override_reset: true }));
    expect(f.start("desk").keeper.configured_model).toBeUndefined();
    expect(() => f.start("desk", { model: "claude-override-1" }))
      .toThrow("already has the configured harness default model");
    expect(() => f.start("desk", { model: "claude-opus-4-6" }))
      .toThrow("already has the configured harness default model");
    // Restore original spec for subsequent assertions.
    f.store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = 'keeper-desk'")
      .run(JSON.stringify(baseDeskSpec));

    // Observed live model Y differs from configured X: reports both truthfully and names both on mismatch refusal!
    f.store.updateGeneration("keeper-desk", 1, { thread_model: "claude-live-actual", thread_model_source: "observed" });
    const reuseObserved = f.start("desk");
    expect(reuseObserved.keeper.configured_model).toBe("claude-opus-4-6");
    expect(reuseObserved.keeper.observed_model).toBe("claude-live-actual");
    const observedOut = await cli(f, () => serverKeeper(f.runtime, parseCommand(["keeper", "start", "desk", "--text"]), "start", "desk", [], shell));
    expect(observedOut).toContain("configured model claude-opus-4-6, observed model claude-live-actual");
    expect(() => f.start("desk", { model: "claude-sonnet-4-6" }))
      .toThrow("already has configured model claude-opus-4-6 (observed live model claude-live-actual)");

    // CLI --model works and refuses missing value.
    await expect(serverKeeper(f.runtime, parseCommand(["keeper", "start", "cli-miss", "--model"]), "start", "cli-miss", [], shell))
      .rejects.toThrow("--model needs a model ID");
    const cliOut = await cli(f, () => serverKeeper(f.runtime, parseCommand(["keeper", "start", "cli-desk", "--model", "claude-sonnet-4-6", "--text"]), "start", "cli-desk", [], shell));
    expect(cliOut).toContain("configured model claude-sonnet-4-6");
    expect(f.spec("cli-desk").model).toBe("claude-sonnet-4-6");

    // Codex keeper (macOS) persists spec.model through sign-in hold, preserves on omission, and refuses mismatch before sign-in/resume.
    if (process.platform === "darwin") {
      const k1 = f.start("priv", { harness: "codex", remote: false, model: "gpt-5.3-codex" });
      expect(k1.status).toBe("sign_in_needed");
      expect(k1.keeper.configured_model).toBe("gpt-5.3-codex");
      expect(k1.keeper.observed_model).toBeUndefined();
      expect(f.spec("priv").model).toBe("gpt-5.3-codex");
      // Mismatch while still awaiting sign-in is refused under lock!
      expect(() => f.start("priv", { harness: "codex", remote: false, model: "gpt-other" }))
        .toThrow(/already has configured model gpt-5\.3-codex/);
      // Omission during sign-in continuation preserves spec.model!
      const k2 = f.start("priv", { harness: "codex", remote: false });
      expect(k2.status).toBe("sign_in_needed");
      expect(k2.keeper.configured_model).toBe("gpt-5.3-codex");
      expect(f.spec("priv").model).toBe("gpt-5.3-codex");
      // After sign-in marker exists, omission resumes while preserving spec.model; mismatch refuses before resuming!
      const profileId = f.spec("priv").keeper!.profile_id!;
      const profileDir = inspectKeeperProfile(workerStateDirectory(prepareServerRoot(f.dataDir, f.env)), profileId).profile;
      fs.writeFileSync(path.join(profileDir, "auth.json"), "{}", { mode: 0o600 });
      expect(() => f.start("priv", { harness: "codex", remote: false, model: "gpt-other" }))
        .toThrow(/already has configured model gpt-5\.3-codex/);
      expect(f.store.worker("keeper-priv")!.hold_reason).toBe("auth_required");
      const k3 = f.start("priv", { harness: "codex", remote: false });
      expect(k3.status).toBe("resumed");
      expect(k3.keeper.configured_model).toBe("gpt-5.3-codex");
      expect(f.spec("priv").model).toBe("gpt-5.3-codex");
      // Pin Codex reuse with observed Y != configured X!
      f.store.recordGeneration({
        worker_id: "keeper-priv", generation: 1, session_id: "codex-t1", state: "idle",
        pid: 4343, process_started_at: "t1", pgid: 4343, started_at: "2026-12-15T10:03:00.000Z"
      });
      f.store.updateGeneration("keeper-priv", 1, { thread_model: "gpt-live-y", thread_model_source: "observed" });
      const codexOut = await cli(f, () => serverKeeper(f.runtime, parseCommand(["keeper", "start", "priv", "--harness", "codex", "--text"]), "start", "priv", [], shell));
      expect(codexOut).toContain("configured model gpt-5.3-codex, observed model gpt-live-y");
    }
  });
});

describe("toggling keeper remote control", () => {
  test("fences desired vs confirmed live state, enforces operator/target guards, and works from CLI", async () => {
    const f = setup();
    const shell = { insideHarness: () => false };
    f.start("lead");
    f.store.recordGeneration({
      worker_id: "keeper-lead", generation: 1, state: "idle", started_at: "2026-11-02T10:00:01.000Z",
      pid: 4242, pgid: 4242, process_started_at: "exact-start", session_id: "sess-lead", delivery_token_hash: null
    });
    f.store.recordKeeperRemote("keeper-lead", "lead", 1, "2026-11-02T10:00:02.000Z", {
      state: "on", remote_session_id: "rem-1", remote_url: "https://remote.example/code/rem-1", version: 1
    });
    // Also add a regular room member and an unsupported Codex keeper record.
    f.store.addWorker({
      worker_id: "member-claude", harness: "claude", cwd: f.root,
      permissions: { harness: "claude", mode: "default" }, env: []
    }, "human:op", "2026-11-02T10:00:00.000Z");
    f.store.addWorker({
      worker_id: "keeper-codex-k", harness: "codex", cwd: f.root,
      permissions: { harness: "codex", approval: "on-request", sandbox: "workspace-write" }, env: [],
      keeper: { alias: "codex-k", remote_control: false }
    }, "human:op", "2026-11-02T10:00:00.000Z");
    f.store.recordGeneration({
      worker_id: "keeper-codex-k", generation: 1, state: "idle", started_at: "2026-11-02T10:00:01.000Z",
      pid: 4343, pgid: 4343, process_started_at: "exact-start-2", session_id: "sess-codex", delivery_token_hash: null
    });
    f.store.recordKeeperRemote("keeper-codex-k", "codex-k", 1, "2026-11-02T10:00:02.000Z", { state: "off", version: 1 });

    // Non-operator, room member, external keeper, unsupported harness, and stale fences are rejected.
    const base = {
      alias: "lead", worker_id: "keeper-lead", generation: 1, session_id: "sess-lead",
      expected_version: 1, enabled: false, actor: "human:op", env: f.env
    };
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, actor: "claude:agent" }))
      .toThrow(/Only an operator/);
    expect(() => f.store.setKeeperRemoteControl({
      worker_id: "member-claude", alias: "member", generation: 1, session_id: "s", expected_version: 1,
      enabled: true, actor: "human:op", at: "t"
    })).toThrow(/only available for server-run keepers/);
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, alias: "external" }))
      .toThrow(/runs no keeper/);
    expect(() => setServerKeeperRemoteControl(f.dataDir, {
      ...base, alias: "codex-k", worker_id: "keeper-codex-k", session_id: "sess-codex", enabled: true
    })).toThrow(/not supported/);
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, worker_id: "keeper-other" }))
      .toThrow(/replaced/i);
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, expected_version: 99 }))
      .toThrow(/changed/);
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, generation: 2 }))
      .toThrow(/restarted|changed/);
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, session_id: "wrong" }))
      .toThrow(/restarted|changed/);
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, enabled: true }))
      .toThrow(/already on/);

    // Request disable: desired flips false, live status becomes pending (NOT off) until confirmed.
    const requested = setServerKeeperRemoteControl(f.dataDir, base);
    expect(requested).toMatchObject({ remote_desired: false, remote: "pending", desired_version: 2, remote_url: null });
    expect(serverKeeperLine(requested)).toContain("Remote Control pending (turning off)");

    // Stale expected_version (1 after bump to 2) is refused and leaves version/state untouched.
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, expected_version: 1, enabled: false }))
      .toThrow(/changed/i);
    expect(f.store.worker("keeper-lead")?.desired_version).toBe(2);

    // Second toggle while pending is rejected.
    expect(() => setServerKeeperRemoteControl(f.dataDir, { ...base, expected_version: 2, enabled: true }))
      .toThrow(/already in progress/);

    // Confirm off in store, then toggle on via CLI (rejecting inside harness first).
    f.store.recordKeeperRemote("keeper-lead", "lead", 1, "2026-11-02T10:00:05.000Z", { state: "off", version: 2 });
    await expect(serverKeeperRemote(f.runtime, parseCommand(["keeper", "remote", "lead", "on"]), "lead", ["on"],
      { insideHarness: () => true })).rejects.toThrow("from an operator shell");
    const out = await cli(f, () =>
      serverKeeperRemote(f.runtime, parseCommand(["keeper", "remote", "lead", "on", "--text"]), "lead", ["on"], shell));
    expect(out).toContain("Requested remote control on for lead.");
    expect(out).not.toContain("https://remote.example");
    const afterCli = listServerKeepers(f.dataDir, f.env).find(k => k.alias === "lead")!;
    expect(afterCli).toMatchObject({ remote_desired: true, remote: "pending", desired_version: 3 });
  });
});
