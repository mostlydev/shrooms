import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleKeeperCommand, serverKeeper } from "../src/cli/room-admin.js";
import type { Runtime } from "../src/cli/runtime.js";
import {
  listServerKeepers, renameServerKeeper, restartServerKeeper, serverKeeperLine, serverKeeperWorkerId, startServerKeeper, stopServerKeeper
} from "../src/keeper-server.js";
import { renameKeeper } from "../src/keeper-rename.js";
import { renameKeeperCommand } from "../src/cli/room-admin.js";
import { createChatIdentity } from "../src/identity.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import type { WorkerSpec } from "../src/server/adapter.js";
import { acquireOwnerLock } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths, systemProcessLiveness } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { TalkingStickService } from "../src/service.js";

const HOST = "fixture-host";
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
    expect(result.keeper).toEqual({ alias: "night-desk", harness: "claude", worker_id: "keeper-night-desk", desired: "running", hold_reason: null,
      state: null, restricted: true, remote: "pending", remote_url: null, remote_title: null });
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
    expect(() => f.start("lead", { harness: "codex" })).toThrow("rooms keeper open lead --harness codex");
    expect(f.start("claude-named", { harness: "claude" }).keeper.harness).toBe("claude");
    f.store.removeWorker("keeper-claude-named");
    expect(() => f.start("k".repeat(42))).toThrow("holds up to 41 characters");
    expect(() => f.start("lead", { roomCovers: () => true })).toThrow();
    expect(() => f.start("lead", { env: { ...f.env, PATH: path.join(f.root, "empty") } })).toThrow();
    expect(f.store.workers()).toEqual([]);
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
  const register = (f: ReturnType<typeof setup>, alias: string, session = alias) => f.service.registerKeeper({ alias, agent_id: `claude:${session}`,
    endpoint: { transport: "codex_queue", address: session, secret: null, harness_session_id: `harness:${session}`, host_id: HOST,
      pid: 4242, process_started_at: "exact start" } });
  const operator = createChatIdentity("human:op");
  const rename = (f: ReturnType<typeof setup>, alias: string, newAlias: string) => {
    const previous = Object.fromEntries(Object.keys(f.env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, f.env, { PATH: [f.bin, "/usr/bin", "/bin"].join(path.delimiter) });
    try { return renameKeeper(f.dataDir, f.runtime.commands, operator, { alias, newAlias }); } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  };

  test("keeps a server-run keeper's record, session entry, rooms and conversation under the new name", () => {
    const f = setup();
    f.start("night-desk");
    register(f, "night-desk");
    const room = f.service.joinPath({ context_path: fs.mkdtempSync(path.join(f.root, "room-")), agent_id: "claude:member" });
    f.service.setRoomKeeper({ room_id: room.room_id, alias: "night-desk", agent_id: "human:op" });
    f.store.db.prepare("INSERT INTO generations (worker_id, generation, state, started_at) VALUES ('keeper-night-desk', 1, 'idle', 't')").run();
    f.store.recordKeeperRemote("keeper-night-desk", "night-desk", 1, "t", { remote_session_id: "entry_1", remote_url: "https://remote.example/code/entry_1" });
    const before = f.service.listKeepers({ conversationTokens: true })[0]!.conversation_inbox;

    expect(rename(f, "night-desk", "Day-Desk")).toEqual({ alias: "day-desk", previous_alias: "night-desk", server_run: true, remote_title: "keeper day-desk" });
    // The same worker record and remote entry, under the new name; the old title is on record until the harness takes the new one.
    expect(f.store.worker("keeper-night-desk")).toMatchObject({ desired: "running" });
    expect((JSON.parse(f.store.worker("keeper-night-desk")!.spec_json) as WorkerSpec).keeper).toEqual({ alias: "day-desk", remote_control: true });
    expect(f.store.keeperSession("keeper-night-desk")).toMatchObject({ alias: "day-desk", remote_session_id: "entry_1", remote_title: "keeper night-desk" });
    const [listed] = listServerKeepers(f.dataDir, f.env);
    expect(listed).toMatchObject({ alias: "day-desk", worker_id: "keeper-night-desk", remote: "on", remote_title: "keeper night-desk" });
    expect(serverKeeperLine(listed!)).toContain(`Claude's session list still shows "keeper night-desk"`);
    // The registration, its conversation and its room follow.
    expect(f.service.listKeepers({ conversationTokens: true })).toMatchObject([{ alias: "day-desk", conversation_inbox: before }]);
    expect(f.service.getRoomKeeper(room.room_id)?.alias).toBe("day-desk");
    // Stop and restart find it by its new name; the old name is no longer a keeper, and cannot be started over the same record.
    expect(restartServerKeeper(f.dataDir, { alias: "day-desk", actor: "human:op", env: f.env }).alias).toBe("day-desk");
    expect(() => stopServerKeeper(f.dataDir, { alias: "night-desk", actor: "human:op", env: f.env })).toThrow("runs no keeper named night-desk");
    expect(() => f.start("night-desk")).toThrow("already has a record named keeper-night-desk");
  });

  test("leaves everything as it was when the name is taken, unchanged, not registered yet or being stopped", () => {
    const f = setup();
    f.start("night-desk");
    // Not registered yet: its session is about to register under the old name.
    expect(() => rename(f, "night-desk", "day-desk")).toThrow("has not registered yet");
    register(f, "night-desk");
    register(f, "desk", "other");
    expect(() => rename(f, "night-desk", "desk")).toThrow("Another keeper is already called desk");
    expect(() => rename(f, "night-desk", "night-desk")).toThrow("already called night-desk");
    expect(() => rename(f, "night-desk", "not a name")).toThrow("up to 48 letters");
    // A refusal on the rooms side undoes the server's half of the rename.
    expect(() => renameServerKeeper(f.dataDir, { alias: "night-desk", newAlias: "day-desk", actor: "human:op", env: f.env,
      renameRegistration: () => { throw new Error("no"); } })).toThrow("no");
    expect(listServerKeepers(f.dataDir, f.env).map(keeper => keeper.alias)).toEqual(["night-desk"]);
    expect(f.service.listKeepers().map(keeper => keeper.alias).sort()).toEqual(["desk", "night-desk"]);
    stopServerKeeper(f.dataDir, { alias: "night-desk", actor: "human:op", env: f.env });
    expect(() => rename(f, "night-desk", "day-desk")).toThrow("is stopping and cannot be renamed");
    // Only the operator renames.
    expect(() => f.service.renameKeeper({ alias: "desk", new_alias: "bureau", agent_id: "claude:other" })).toThrow("Only the operator renames");
  });

  test("rooms keeper rename renames a keeper in the operator's own session and says what does not follow", async () => {
    const f = setup();
    register(f, "desk");
    const run = (argv: string[], deps = { insideHarness: () => false }) =>
      cli(f, () => renameKeeperCommand(f.runtime, parseCommand(argv), argv[2], argv.slice(3).filter(word => !word.startsWith("--") && word !== "human:op"), deps));
    const text = await run(["keeper", "rename", "desk", "bureau", "--agent", "human:op", "--text"]);
    expect(text).toContain("Keeper desk is now bureau. Its rooms and conversation are unchanged.");
    expect(text).toContain("Its own session keeps the title it has in its app; shrooms cannot change that.");
    expect(f.service.listKeepers().map(keeper => keeper.alias)).toEqual(["bureau"]);
    // The keeper's own session is told its new name, in its private conversation.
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
});
