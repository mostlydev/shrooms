import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleKeeperCommand, serverKeeper } from "../src/cli/room-admin.js";
import type { Runtime } from "../src/cli/runtime.js";
import {
  listServerKeepers, restartServerKeeper, serverKeeperLine, serverKeeperWorkerId, startServerKeeper, stopServerKeeper
} from "../src/keeper-server.js";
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
      state: null, restricted: true, remote: "pending", remote_url: null });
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
