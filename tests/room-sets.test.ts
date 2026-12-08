import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { TalkingStickService } from "../src/service.js";
import { isProtocolError } from "../src/errors.js";
import { deriveHarnessCliIdentity, deriveHumanCliIdentity } from "../src/identity.js";
import type { ApprovalPrompter } from "../src/keeper-approval.js";
import { runChatConsole } from "../src/cli/chat.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleRoomDown } from "../src/cli/room-down.js";
import { handleInviteCommand } from "../src/cli/room-invite.js";
import { handleRoomMove } from "../src/cli/room-move.js";
import { handleSetCommand } from "../src/cli/room-sets.js";
import type { Runtime } from "../src/cli/runtime.js";
import { handleUpCommand } from "../src/cli/up.js";
import { inspectServerState, prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore } from "../src/server/state.js";

const dirs: string[] = [];
const services: TalkingStickService[] = [];

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  process.exitCode = undefined;
  while (services.length) {
    try { services.pop()!.close(); } catch { /* already closed */ }
  }
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function withEnv<T>(overrides: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    prev[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function createFixture(installed: string[] = ["claude", "codex"]) {
  const root = tempDir("tt-sets-");
  const dataDir = path.join(root, "data");
  const stateDir = path.join(root, "server-state");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspaces = path.join(root, "workspaces");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(workspaces, { recursive: true });

  for (const name of ["tt", ...installed]) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  for (const skillDir of [[".claude", "skills"], [".agents", "skills"]]) {
    const target = path.join(home, ...skillDir, "rooms");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "SKILL.md"), "# rooms skill\n");
  }

  const service = new TalkingStickService({ dataDir });
  services.push(service);
  const commands = new TalkingStickCommands(service);
  const runtime: Runtime = { commands, close: () => service.close() };

  const env: NodeJS.ProcessEnv = {
    PATH: bin,
    HOME: home,
    TALKING_STICK_DATA_DIR: dataDir,
    TT_SERVER_STATE_DIR: stateDir,
    TT_DISABLE_KEEPER_PROMPTS: "1"
  };

  const makeRepo = (name: string): string => {
    const dir = path.join(workspaces, name);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir]);
    return dir;
  };

  const openStore = () => {
    const serverRoot = prepareServerRoot(dataDir, env);
    return new ServerStore(serverPaths(serverRoot.dir).database);
  };

  const readWorkers = () => {
    const state = inspectServerState(dataDir, env);
    if (state.kind !== "ready") return [];
    const dbPath = serverPaths(state.root.dir).database;
    if (!fs.existsSync(dbPath)) return [];
    const store = new ServerStore(dbPath);
    try { return readServerWorkers(store.db); }
    finally { store.close(); }
  };

  const seedRunningDaemon = () => {
    const serverRoot = prepareServerRoot(dataDir, env);
    const paths = serverPaths(serverRoot.dir);
    new ServerStore(paths.database).close();
    fs.writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, process_started_at: "now" }));
  };

  const captureJson = async <T>(fn: () => Promise<void> | void): Promise<T> => {
    const chunks: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      await fn();
    } finally {
      stdout.mockRestore();
    }
    return JSON.parse(chunks.join("")) as T;
  };

  const captureText = async (fn: () => Promise<void> | void): Promise<string> => {
    const chunks: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      await fn();
    } finally {
      stdout.mockRestore();
    }
    return chunks.join("");
  };

  const runUp = <T = Record<string, unknown>>(
    args: string[],
    opts: { cwd?: string; approvalPrompter?: ApprovalPrompter; env?: NodeJS.ProcessEnv;
      confirmFullAccess?: (dataDir: string) => void | Promise<void> } = {}
  ) =>
    captureJson<T>(() =>
      handleUpCommand(runtime, parseCommand(["up", ...args, "--json"]), {
        cwd: opts.cwd ?? workspaces,
        env: opts.env ?? env,
        homeDir: home,
        approvalPrompter: opts.approvalPrompter,
        headless: { platform: "linux", liveness: () => "alive", confirmFullAccess: opts.confirmFullAccess }
      })
    );

  return {
    root,
    dataDir,
    stateDir,
    home,
    bin,
    workspaces,
    service,
    commands,
    runtime,
    env,
    makeRepo,
    openStore,
    readWorkers,
    seedRunningDaemon,
    captureJson,
    captureText,
    runUp
  };
}

describe("parser --save scoping and --set support", () => {
  test("scopes optional --save value strictly to up without breaking other commands", () => {
    // Legacy pane default-agent save on up (no dir args).
    const legacy1 = parseCommand(["up", "--agents", "claude,codex", "--save"]);
    expect(legacy1.options.get("save")).toBe(true);
    expect(legacy1.positionals).toEqual([]);

    const legacy2 = parseCommand(["up", "--agents", "claude,codex", "--save", "--room"]);
    expect(legacy2.options.get("save")).toBe(true);
    expect(legacy2.options.get("room")).toBe(true);
    expect(legacy2.positionals).toEqual([]);

    // Both `--save flux` and `--save=flux` on up.
    const setSpace = parseCommand(["up", "d1", "d2", "--save", "flux"]);
    expect(setSpace.positionals).toEqual(["d1", "d2"]);
    expect(setSpace.options.get("save")).toBe("flux");

    const setEq = parseCommand(["up", "d1", "d2", "--save=flux"]);
    expect(setEq.positionals).toEqual(["d1", "d2"]);
    expect(setEq.options.get("save")).toBe("flux");

    // `d1 --save d2` parses d2 as set name.
    const d1SaveD2 = parseCommand(["up", "d1", "--save", "d2"]);
    expect(d1SaveD2.positionals).toEqual(["d1"]);
    expect(d1SaveD2.options.get("save")).toBe("d2");

    // Bare `--save` with dir args leaves save=true so up refuses explicitly.
    const bareSave = parseCommand(["up", "d1", "d2", "--save"]);
    expect(bareSave.positionals).toEqual(["d1", "d2"]);
    expect(bareSave.options.get("save")).toBe(true);

    // Non-`up` commands NEVER consume following positionals with `--save`.
    const msg = parseCommand(["msg", "send", "room", "--save", "hello"]);
    expect(msg.options.get("save")).toBe(true);
    expect(msg.positionals).toEqual(["send", "room", "hello"]);

    // `--set` supports both space and `=` forms.
    expect(parseCommand(["down", "--set", "flux"]).options.get("set")).toBe("flux");
    expect(parseCommand(["down", "--set=flux"]).options.get("set")).toBe("flux");
  });
});

describe("saved sets: save, preview, validation, deduplication, and set helpers", () => {
  test("saves canonical realpath directories, launches headlessly, asks one set-wide keeper question, and supports set list/show/remove", async () => {
    const f = createFixture();
    const d1 = f.makeRepo("api");
    const d2 = f.makeRepo("web");
    const aliasD1 = path.join(f.workspaces, "api-link");
    fs.symlinkSync(d1, aliasD1);

    // A batch launch never asks per room; it asks once for the set, after every launch is done.
    const roomPrepare = vi.fn(() => { throw new Error("per-room keeper request during a set launch"); });
    f.runtime.commands.prepareKeeperDesignation = roomPrepare;
    const commit = vi.fn(() => ({ alias: "keeper-1", agent_id: "codex:keeper", transport: "codex_queue" as const, reachable: true }));
    const setPrepare = vi.fn((input: { set_name: string; automatic: boolean }) => ({
      kind: "pending" as const,
      outcome: { set_name: input.set_name, alias: "keeper-1", folders: [] },
      pending: {
        request: {
          caller: { alias: "keeper-1", agent_id: "codex:keeper", transport: "codex_queue" as const, pid: 1234 },
          rooms: [],
          set: { name: input.set_name, folders: [d1, d2].map((canonical_path) => ({
            canonical_path, room_id: null, approved: false, action: "designate" as const })) }
        },
        commit,
        rememberDecline: vi.fn()
      }
    }));
    f.runtime.commands.prepareSetKeeperDesignation = setPrepare as unknown as typeof f.runtime.commands.prepareSetKeeperDesignation;
    const prompt = vi.fn<ApprovalPrompter>(async (request) => {
      expect(f.readWorkers()).toHaveLength(2);
      expect(request.set?.folders.map((folder) => folder.canonical_path)).toEqual([d1, d2]);
      return "declined";
    });

    // --print with --save is strictly read-only (nothing saved, no rooms opened, no workers added).
    const preview = await f.runUp([aliasD1, d2, "--save", "flux", "--agents", "claude", "--restricted", "--print"], {
      approvalPrompter: prompt
    });
    expect(preview).toMatchObject({
      status: "preview",
      set: "flux",
      saved: false,
      directories: [d1, d2],
      restricted: true
    });
    expect(f.commands.getRoomSet("flux")).toBeNull();
    expect(f.commands.listRooms({}).rooms).toHaveLength(0);
    expect(f.readWorkers()).toEqual([]);
    expect(setPrepare).not.toHaveBeenCalled();

    // Real launch saves canonical paths, adds headless workers, then asks once for the whole set.
    f.seedRunningDaemon();
    const saved = await f.runUp([aliasD1, d2, "--save", "flux", "--agents", "claude", "--restricted"], {
      approvalPrompter: prompt,
      env: { ...f.env, CODEX_THREAD_ID: "b906826a-c8a9-4e27-ad16-1bdfc68fa212" }
    });
    expect(saved).toMatchObject({
      status: "started",
      set: "flux",
      saved: true,
      directories: [d1, d2],
      restricted: true,
      keeper_approval: "declined"
    });
    expect(prompt).toHaveBeenCalledOnce();
    expect(setPrepare).toHaveBeenCalledOnce();
    expect(setPrepare.mock.calls[0][0]).toMatchObject({ set_name: "flux", automatic: true });
    expect(roomPrepare).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();

    const stored = f.commands.getRoomSet("flux");
    expect(stored).not.toBeNull();
    expect(stored!.default_agents).toEqual(["claude"]);
    expect(stored!.restricted).toBe(true);
    expect(stored!.members.map((m) => m.canonical_path)).toEqual([d1, d2]);
    expect(stored!.members.every((m) => Boolean(m.room_id))).toBe(true);
    expect(f.readWorkers().map((w) => w.worker_id).sort()).toEqual(["api-claude", "web-claude"]);

    // `rooms set list` and `rooms set show`
    const listed = await f.captureJson<{ sets: Array<{ name: string }> }>(() =>
      handleSetCommand(f.runtime, parseCommand(["set", "list", "--json"]))
    );
    expect(listed.sets.map((s) => s.name)).toEqual(["flux"]);

    const shown = await f.captureJson<{ name: string; members: Array<{ canonical_path: string; exists: boolean }> }>(() =>
      handleSetCommand(f.runtime, parseCommand(["set", "show", "flux", "--json"]))
    );
    expect(shown.members.map((m) => [m.canonical_path, m.exists])).toEqual([[d1, true], [d2, true]]);

    // `rooms set remove` removes ONLY the saved definition; dirs, rooms, and workers remain untouched.
    const removed = await f.captureJson<{ status: string; name: string }>(() =>
      handleSetCommand(f.runtime, parseCommand(["set", "remove", "flux", "--json"]))
    );
    expect(removed).toEqual({ status: "removed", name: "flux", keeper_approval_dropped: null });
    expect(f.commands.getRoomSet("flux")).toBeNull();
    expect(fs.existsSync(d1)).toBe(true);
    expect(f.commands.listRooms({}).rooms).toHaveLength(2);
    expect(f.readWorkers()).toHaveLength(2);
  });

  test("deduplicates directories that resolve to the same room", async () => {
    const f = createFixture();
    const repo = f.makeRepo("mono");
    const sub = path.join(repo, "packages", "core");
    fs.mkdirSync(sub, { recursive: true });
    const other = f.makeRepo("other");

    const result = await f.runUp([repo, sub, other, "--save", "dedup", "--agents", "claude"]);
    expect(result.directories).toEqual([repo, other]);
    expect(result.rooms).toHaveLength(2);
    expect(result.deduplicated_notes).toEqual([
      expect.stringContaining(`Deduplicated ${sub}`)
    ]);
    expect(f.commands.getRoomSet("dedup")!.members.map((m) => m.canonical_path)).toEqual([repo, other]);
    expect(f.readWorkers().map((w) => w.worker_id).sort()).toEqual(["mono-claude", "other-claude"]);
  });

  test("confirms full access once for the set before saving or launching rooms", async () => {
    const f = createFixture();
    const a = f.makeRepo("api");
    const b = f.makeRepo("web");
    const args = [a, b, "--save", "s1", "--agents", "claude"];
    const confirmFullAccess = vi.fn(() => {
      expect(f.commands.getRoomSet("s1")).toBeNull();
      expect(f.commands.listRooms({ read_only: true }).rooms).toEqual([]);
      expect(f.readWorkers()).toEqual([]);
    });

    await f.runUp([...args, "--print"], { confirmFullAccess });
    expect(confirmFullAccess).not.toHaveBeenCalled();

    confirmFullAccess.mockImplementationOnce(() => { throw new Error("Launch cancelled"); });
    await expect(f.runUp(args, { confirmFullAccess })).rejects.toThrow("Launch cancelled");
    expect(confirmFullAccess).toHaveBeenCalledExactlyOnceWith(f.dataDir);
    expect(f.commands.getRoomSet("s1")).toBeNull();
    expect(f.commands.listRooms({ read_only: true }).rooms).toEqual([]);
    expect(f.readWorkers()).toEqual([]);

    confirmFullAccess.mockClear();
    f.seedRunningDaemon();
    expect(await f.runUp(args, { confirmFullAccess })).toMatchObject({ status: "started", set: "s1", saved: true });
    expect(confirmFullAccess).toHaveBeenCalledExactlyOnceWith(f.dataDir);
    expect(f.commands.getRoomSet("s1")?.members.map(member => member.canonical_path)).toEqual([a, b]);
    expect(f.readWorkers().map(worker => worker.worker_id).sort()).toEqual(["api-claude", "web-claude"]);

    confirmFullAccess.mockClear();
    await f.runUp([a, b, "--save", "restricted-set", "--agents", "claude", "--restricted"], { confirmFullAccess });
    expect(confirmFullAccess).not.toHaveBeenCalled();
  });

  test("refuses missing dirs before saving/launching, bare --save with dirs, d1 --save d2 collision, bare globs/multi-dirs, and >16 cap", async () => {
    const f = createFixture();
    const d1 = f.makeRepo("d1");
    const d2 = f.makeRepo("d2");
    const missing = path.join(f.workspaces, "does-not-exist");

    // Missing directory fails before saving or launching anything.
    await expect(f.runUp([d1, missing, "--save", "broken", "--agents", "claude"])).rejects.toThrow(/Missing directory/);
    expect(f.commands.getRoomSet("broken")).toBeNull();
    expect(f.readWorkers()).toEqual([]);

    // Bare `--save` with directories given refuses explicitly.
    await expect(f.runUp([d1, d2, "--save", "--agents", "claude"])).rejects.toThrow(/--save requires a set name/);

    // `rooms up d1 --save d2` refuses with ambiguous_target when d2 is an existing directory.
    try {
      await f.runUp(["d1", "--save", "d2", "--agents", "claude"]);
      expect.unreachable("should have thrown ambiguous_target");
    } catch (error) {
      expect(isProtocolError(error) && error.code).toBe("ambiguous_target");
    }
    expect(f.commands.getRoomSet("d2")).toBeNull();

    // Bare multi-dir or literal glob without --save or --print refuses.
    await expect(f.runUp([d1, d2, "--agents", "claude"])).rejects.toThrow(/requires --save <name> or --print/);
    await expect(f.runUp(["ws/*", "--agents", "claude"])).rejects.toThrow(/requires --save <name> or --print/);

    // Invalid set name rejected.
    await expect(f.runUp([d1, "--save", "bad/name", "--agents", "claude"])).rejects.toThrow(/Invalid set name/);

    // > 16 directories refused.
    const seventeen = Array.from({ length: 17 }, (_, i) => f.makeRepo(`r${i}`));
    await expect(f.runUp([...seventeen, "--save", "too-many", "--agents", "claude"])).rejects.toThrow(/at most 16/);
    expect(f.commands.getRoomSet("too-many")).toBeNull();
  });

  test("refuses ambiguous target naming both set and folder/room across up, down, and invite --in", async () => {
    const f = createFixture();
    const clash = f.makeRepo("flux");
    const other = f.makeRepo("other");

    // Save set named "flux" pointing at `other` (not `clash`), while `./flux` exists in cwd.
    f.commands.saveRoomSet({ name: "flux", members: [{ canonical_path: other }] });

    // `rooms up flux` -> ambiguous_target naming both and instructing `./flux` or `--set flux`.
    try {
      await f.runUp(["flux", "--agents", "claude"]);
      expect.unreachable("should have thrown ambiguous_target");
    } catch (error) {
      expect(isProtocolError(error) && error.code).toBe("ambiguous_target");
      expect((error as Error).message).toContain("./flux");
      expect((error as Error).message).toContain("--set flux");
    }

    // Disambiguated `--set flux` succeeds.
    const viaSet = await f.runUp(["--set", "flux", "--agents", "claude", "--print"]);
    expect(viaSet).toMatchObject({ status: "preview", set: "flux", directories: [other] });

    // Disambiguated `./flux` targets the folder, not the set.
    const viaPath = await f.runUp(["./flux", "--headless", "--agents", "claude", "--print"]);
    expect(viaPath).toMatchObject({ status: "preview", canonical_path: clash });

    // `rooms down flux` from workspaces cwd -> ambiguous_target.
    const prevCwd = process.cwd();
    process.chdir(f.workspaces);
    try {
      await expect(
        handleRoomDown(f.runtime, parseCommand(["room", "down", "flux", "--print", "--json"]), () => { throw new Error("unused"); })
      ).rejects.toThrow(/matches both saved set "flux" and directory/);

      // `rooms invite codex --in flux` -> ambiguous_target.
      await expect(
        handleInviteCommand(
          f.runtime,
          parseCommand(["invite", "codex", "--in", "flux", "--print", "--json"]),
          () => { throw new Error("unused"); },
          { cwd: f.workspaces, env: f.env, homeDir: f.home, platform: "linux" }
        )
      ).rejects.toThrow(/matches both saved set "flux" and directory/);
    } finally {
      process.chdir(prevCwd);
    }

    // Open room whose short name matches a saved set (even when no dir with that name is in cwd) -> ambiguous_target.
    const apiRepo = f.makeRepo("api");
    const apiRoom = f.commands.openRoom({ context_path: apiRepo });
    f.commands.saveRoomSet({ name: "api", members: [{ canonical_path: other }] });
    const neutralCwd = tempDir("tt-neutral-");
    await expect(
      handleInviteCommand(
        f.runtime,
        parseCommand(["invite", "codex", "--in", "api", "--print", "--json"]),
        () => { throw new Error("unused"); },
        { cwd: neutralCwd, env: f.env, homeDir: f.home, platform: "linux" }
      )
    ).rejects.toThrow(new RegExp(`matches both saved set "api" and open room.*--in ${apiRoom.room_id}.*--set api`));

    // Existing room ID selector still works cleanly without ambiguity.
    const byId = await f.captureJson<{ status: string; room_id: string }>(() =>
      handleInviteCommand(
        f.runtime,
        parseCommand(["invite", "codex", "--in", apiRoom.room_id, "--print", "--json"]),
        () => { throw new Error("unused"); },
        { cwd: neutralCwd, env: f.env, homeDir: f.home, platform: "linux" }
      )
    );
    expect(byId).toMatchObject({ status: "preview", room_id: apiRoom.room_id });

    // Unknown bare name fails cleanly.
    await expect(f.runUp(["nonexistent-name"])).rejects.toThrow(/No directory or saved set named "nonexistent-name"/);
  });

  test("unreadable or needs-migration server roster refuses the whole set upfront for both up and invite", async () => {
    const f = createFixture();
    const d1 = f.makeRepo("a");
    const d2 = f.makeRepo("b");
    f.commands.saveRoomSet({ name: "team", default_agents: ["claude"], members: [{ canonical_path: d1 }, { canonical_path: d2 }] });

    const store = f.openStore();
    store.addWorker(
      { worker_id: "broken-claude", harness: "claude", cwd: d1, env: [], permissions: { harness: "claude", mode: "default" } },
      "human:test",
      new Date().toISOString()
    );
    store.db.prepare("UPDATE workers SET spec_json = '{' WHERE worker_id = 'broken-claude'").run();
    store.close();

    await expect(f.runUp(["team"])).rejects.toThrow(/Cannot tell which headless workers hold seats here/);
    await expect(
      handleInviteCommand(
        f.runtime,
        parseCommand(["invite", "codex", "--in", "team", "--json"]),
        () => { throw new Error("unused"); },
        { cwd: f.workspaces, env: f.env, homeDir: f.home, platform: "linux" }
      )
    ).rejects.toThrow(/Cannot tell which headless workers hold seats here/);
    expect(f.commands.listRooms({}).rooms).toHaveLength(0);
  });

  test("rooms up <set> continues across partial failure, exits non-zero, and rerun starts only what is missing", async () => {
    const f = createFixture();
    f.seedRunningDaemon();
    const d1 = f.makeRepo("one");
    const d2 = f.makeRepo("two");
    const d3 = f.makeRepo("three");
    f.commands.saveRoomSet({
      name: "trio",
      default_agents: ["claude"],
      members: [{ canonical_path: d1 }, { canonical_path: d2 }, { canonical_path: d3 }]
    });

    // Remove d2 so room 2 of 3 fails while rooms 1 and 3 succeed.
    fs.rmSync(d2, { recursive: true, force: true });

    const first = await f.runUp<{ status: string; rooms: Array<{ canonical_path: string; status: string; error?: string }> }>(["trio"]);
    expect(first.status).toBe("partial");
    expect(process.exitCode).toBe(1);
    expect(first.rooms.map((r) => r.status)).toEqual(["started", "failed", "started"]);
    expect(first.rooms[1].error).toContain(d2);
    expect(f.readWorkers().map((w) => w.worker_id).sort()).toEqual(["one-claude", "three-claude"]);

    // Restore d2 and rerun: only d2 starts; d1 and d3 report nothing_to_add / exists.
    process.exitCode = undefined;
    fs.mkdirSync(d2, { recursive: true });
    execFileSync("git", ["init", "-q", d2]);

    const second = await f.runUp<{
      status: string;
      rooms: Array<{ canonical_path: string; status: string; workers: Array<{ action: string }> }>;
    }>(["trio"]);
    expect(second.status).toBe("started");
    expect(process.exitCode).toBeUndefined();
    expect(second.rooms.map((r) => r.status)).toEqual(["nothing_to_add", "started", "nothing_to_add"]);
    expect(second.rooms[0].workers[0].action).toBe("exists");
    expect(second.rooms[1].workers[0].action).toBe("added");
    expect(second.rooms[2].workers[0].action).toBe("exists");
    expect(f.readWorkers().map((w) => w.worker_id).sort()).toEqual(["one-claude", "three-claude", "two-claude"]);
  });

  test("same-basename folders in a set disambiguate worker names in both preview and launch", async () => {
    const f = createFixture();
    f.seedRunningDaemon();
    const aApp = f.makeRepo(path.join("a", "app"));
    const bApp = f.makeRepo(path.join("b", "app"));

    const preview = await f.runUp<{
      status: string;
      rooms: Array<{ canonical_path: string; workers: Array<{ worker: string; action: string }> }>;
    }>([aApp, bApp, "--save", "twin", "--agents", "claude", "--print"]);
    expect(preview.status).toBe("preview");
    expect(preview.rooms[0].workers[0]).toMatchObject({ worker: "app-claude", action: "add" });
    expect(preview.rooms[1].workers[0].worker).toMatch(/^app-claude-[0-9a-f]{6}$/);
    expect(preview.rooms[1].workers[0].action).toBe("add");

    const started = await f.runUp<{
      status: string;
      rooms: Array<{ canonical_path: string; status: string; workers: Array<{ worker: string; action: string }> }>;
    }>([aApp, bApp, "--save", "twin", "--agents", "claude"]);
    expect(started.status).toBe("started");
    expect(process.exitCode).toBeUndefined();
    expect(started.rooms.map((r) => r.workers[0].worker)).toEqual([
      preview.rooms[0].workers[0].worker,
      preview.rooms[1].workers[0].worker
    ]);
    expect(f.readWorkers().map((w) => w.worker_id).sort()).toEqual([
      preview.rooms[0].workers[0].worker,
      preview.rooms[1].workers[0].worker
    ].sort());
  });

  test("failed rooms up <set> reopens down rooms (matching 0.43.1 contract) and reports failed in both preview and launch", async () => {
    const f = createFixture(["claude"]);
    f.seedRunningDaemon();
    const d1 = f.makeRepo("down-a");
    const d2 = f.makeRepo("down-b");
    const r1 = f.commands.openRoom({ context_path: d1 });
    const r2 = f.commands.openRoom({ context_path: d2 });
    f.commands.saveRoomSet({
      name: "downset",
      members: [
        { canonical_path: d1, room_id: r1.room_id },
        { canonical_path: d2, room_id: r2.room_id }
      ]
    });

    await withEnv(
      { TALKING_STICK_DATA_DIR: f.dataDir, TT_SERVER_STATE_DIR: f.stateDir },
      () => f.captureJson(() =>
        handleRoomDown(
          f.runtime,
          parseCommand(["room", "down", "downset", "--agent", "human:test", "--timeout", "1s", "--json"]),
          () => { throw new Error("unused"); }
        )
      )
    );
    expect(f.commands.getRoomDown(r1.room_id)?.phase).toBe("down");
    expect(f.commands.getRoomDown(r2.room_id)?.phase).toBe("down");

    // Preview with an unusable agent reports "failed" without reopening down rooms.
    const preview = await f.runUp<{ status: string }>(["downset", "--agents", "opencode", "--agent", "human:test", "--print"]);
    expect(preview.status).toBe("failed");
    expect(process.exitCode).toBe(1);
    expect(f.commands.getRoomDown(r1.room_id)?.phase).toBe("down");
    expect(f.commands.getRoomDown(r2.room_id)?.phase).toBe("down");
    process.exitCode = undefined;

    // Real run fails for both rooms, reports "failed", and reopens the down rooms per the rooms-up contract.
    const failed = await f.runUp<{ status: string; rooms: Array<{ status: string }> }>(["downset", "--agents", "opencode", "--agent", "human:test"]);
    expect(failed.status).toBe("failed");
    expect(failed.rooms.map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(process.exitCode).toBe(1);
    expect(f.commands.getRoomDown(r1.room_id)?.phase).toBe("reopened");
    expect(f.commands.getRoomDown(r2.room_id)?.phase).toBe("reopened");
  });
});

describe("rooms down <set> partial-failure recovery and idempotent retry", () => {
  test("continues past an individual room failure and skips already-down rooms on retry without creating a second attempt", async () => {
    const f = createFixture();
    const d1 = f.makeRepo("alpha");
    const d2 = f.makeRepo("beta");
    const d3 = f.makeRepo("gamma");
    const r1 = f.commands.openRoom({ context_path: d1 });
    const r2 = f.commands.openRoom({ context_path: d2 });
    const r3 = f.commands.openRoom({ context_path: d3 });
    f.commands.saveRoomSet({
      name: "ops",
      members: [
        { canonical_path: d1, room_id: r1.room_id },
        { canonical_path: d2, room_id: r2.room_id },
        { canonical_path: d3, room_id: r3.room_id }
      ]
    });

    // Inject a failure on room 2 during the first run.
    const originalStartDown = f.commands.startRoomDown.bind(f.commands);
    let failBeta = true;
    const startSpy = vi.spyOn(f.commands, "startRoomDown").mockImplementation((input) => {
      if (failBeta && input.room_id === r2.room_id) {
        throw new Error("simulated beta failure");
      }
      return originalStartDown(input);
    });

    const first = await withEnv(f.env, () => f.captureJson<{
      set: string;
      status: string;
      rooms: Array<{ room_id: string | null; status: string; attempt_id?: string; error?: string }>;
    }>(() =>
      handleRoomDown(
        f.runtime,
        parseCommand(["room", "down", "ops", "--agent", "human:test", "--timeout", "1s", "--json"]),
        () => { throw new Error("unused"); }
      )
    ));
    expect(first.set).toBe("ops");
    expect(first.status).toBe("partial");
    expect(process.exitCode).toBe(1);
    expect(first.rooms.map((r) => r.status)).toEqual(["down", "failed", "down"]);
    expect(first.rooms[1].error).toContain("simulated beta failure");
    const r1Attempt1 = first.rooms[0].attempt_id;
    const r3Attempt1 = first.rooms[2].attempt_id;
    expect(r1Attempt1).toBeTruthy();
    expect(r3Attempt1).toBeTruthy();

    // Clear failure and retry: alpha and gamma are skipped as already_down with the SAME attempt_id; beta completes.
    failBeta = false;
    process.exitCode = undefined;
    const second = await withEnv(f.env, () => f.captureJson<{
      set: string;
      status: string;
      rooms: Array<{ room_id: string | null; status: string; attempt_id?: string }>;
    }>(() =>
      handleRoomDown(
        f.runtime,
        parseCommand(["room", "down", "ops", "--agent", "human:test", "--timeout", "1s", "--json"]),
        () => { throw new Error("unused"); }
      )
    ));
    const callsForR1 = startSpy.mock.calls.filter(([arg]) => arg.room_id === r1.room_id);
    const callsForR3 = startSpy.mock.calls.filter(([arg]) => arg.room_id === r3.room_id);
    startSpy.mockRestore();

    expect(second.status).toBe("down");
    expect(process.exitCode).toBeUndefined();
    expect(second.rooms.map((r) => r.status)).toEqual(["already_down", "down", "already_down"]);
    expect(second.rooms[0].attempt_id).toBe(r1Attempt1);
    expect(second.rooms[2].attempt_id).toBe(r3Attempt1);
    // Verify startRoomDown was NOT called a second time for alpha or gamma.
    expect(callsForR1).toHaveLength(1);
    expect(callsForR3).toHaveLength(1);
  });

  test("reports partial and exits non-zero if a room is reopened during set shutdown", async () => {
    const f = createFixture();
    const d1 = f.makeRepo("reopen-a");
    const d2 = f.makeRepo("reopen-b");
    const r1 = f.commands.openRoom({ context_path: d1 });
    const r2 = f.commands.openRoom({ context_path: d2 });
    f.commands.saveRoomSet({
      name: "reopenset",
      members: [
        { canonical_path: d1, room_id: r1.room_id },
        { canonical_path: d2, room_id: r2.room_id }
      ]
    });

    const originalStart = f.commands.startRoomDown.bind(f.commands);
    const spy = vi.spyOn(f.commands, "startRoomDown").mockImplementation((input) => {
      const progress = originalStart(input);
      if (input.room_id === r2.room_id) {
        f.commands.activateRoom(r2.room_id, input.agent_id, input.process_metadata);
        return f.commands.getRoomDown(r2.room_id)!;
      }
      return progress;
    });

    const result = await withEnv(
      { TALKING_STICK_DATA_DIR: f.dataDir, TT_SERVER_STATE_DIR: f.stateDir },
      () => f.captureJson<{ status: string; rooms: Array<{ status: string }> }>(() =>
        handleRoomDown(
          f.runtime,
          parseCommand(["room", "down", "reopenset", "--agent", "human:test", "--timeout", "1s", "--json"]),
          () => { throw new Error("unused"); }
        )
      )
    );
    spy.mockRestore();

    expect(result.status).toBe("partial");
    expect(result.rooms.map((r) => r.status)).toEqual(["down", "reopened"]);
    expect(process.exitCode).toBe(1);
  });
});

describe("rooms invite <harness> --in <set>", () => {
  test("invites across a set skipping rooms with an occupied seat, works when set name equals a harness name, and asks no keeper question when the set approval covers it", async () => {
    const f = createFixture();
    f.seedRunningDaemon();
    const d1 = f.makeRepo("svc-a");
    const d2 = f.makeRepo("svc-b");
    const r1 = f.commands.openRoom({ context_path: d1 });
    const r2 = f.commands.openRoom({ context_path: d2 });
    // Deliberately name the set "claude" to prove `--in claude` is unambiguous with positional harness `codex`.
    f.commands.saveRoomSet({
      name: "claude",
      members: [
        { canonical_path: d1, room_id: r1.room_id },
        { canonical_path: d2, room_id: r2.room_id }
      ]
    });

    // Occupy codex's seat in svc-a with a live room member.
    const liveCodex = deriveHarnessCliIdentity({ env: { CODEX_THREAD_ID: "live-codex-svc-a" } })!;
    f.commands.joinPath(liveCodex, { context_path: d1, room_id: r1.room_id });

    const prompt = vi.fn<ApprovalPrompter>(async () => "approved");
    const roomPrepare = vi.fn(() => { throw new Error("per-room keeper request during a set invite"); });
    f.runtime.commands.prepareKeeperDesignation = roomPrepare;
    const setPrepare = vi.fn((input: { set_name: string }) => ({
      kind: "covered" as const, outcome: { set_name: input.set_name, alias: "keeper-1", folders: [] }
    }));
    f.runtime.commands.prepareSetKeeperDesignation = setPrepare as unknown as typeof f.runtime.commands.prepareSetKeeperDesignation;
    const result = await f.captureJson<{
      status: string;
      set: string;
      harness: string;
      keeper_approval?: string;
      rooms: Array<{ canonical_path: string; status: string; worker_id?: string; detail?: string }>;
    }>(() =>
      handleInviteCommand(
        f.runtime,
        parseCommand(["invite", "codex", "--in", "claude", "--json"]),
        () => { throw new Error("unused"); },
        { cwd: f.workspaces, env: { ...f.env, CODEX_THREAD_ID: "b906826a-c8a9-4e27-ad16-1bdfc68fa212" }, homeDir: f.home, platform: "linux",
          liveness: () => "alive", approvalPrompter: prompt }
      )
    );
    // An approval that already covers the set is not asked again, and no room is asked on its own.
    expect(setPrepare).toHaveBeenCalledOnce();
    expect(setPrepare.mock.calls[0][0]).toMatchObject({ set_name: "claude", automatic: true });
    expect(roomPrepare).not.toHaveBeenCalled();
    expect(result.keeper_approval).toBe("covered");

    expect(result.status).toBe("invited");
    expect(result.set).toBe("claude");
    expect(result.harness).toBe("codex");
    expect(result.rooms).toEqual([
      expect.objectContaining({ canonical_path: d1, status: "skipped", detail: expect.stringMatching(/already live in this room/) }),
      expect.objectContaining({ canonical_path: d2, status: "invited", worker_id: "svc-b-codex" })
    ]);
    expect(prompt).not.toHaveBeenCalled();
    expect(f.readWorkers().map((w) => w.worker_id)).toEqual(["svc-b-codex"]);
    expect(f.commands.listRoomInvites({ room_id: r1.room_id })).toHaveLength(0);
    expect(f.commands.listRoomInvites({ room_id: r2.room_id })).toHaveLength(1);
  });

  test("does not open an unopened member room when set invite skips it on an occupied seat", async () => {
    const f = createFixture();
    f.seedRunningDaemon();
    const d1 = f.makeRepo("unopened-occupied");
    const d2 = f.makeRepo("unopened-free");
    // Pre-register an active headless worker for codex in d1 even though no room row exists yet.
    const store = f.openStore();
    store.addWorker(
      { worker_id: "existing-codex", harness: "codex", cwd: d1, env: [], permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" } },
      "human:test",
      new Date().toISOString()
    );
    store.close();
    f.commands.saveRoomSet({
      name: "lazy",
      members: [{ canonical_path: d1 }, { canonical_path: d2 }]
    });

    const result = await f.captureJson<{
      status: string;
      rooms: Array<{ canonical_path: string; status: string; room_id: string | null }>;
    }>(() =>
      handleInviteCommand(
        f.runtime,
        parseCommand(["invite", "codex", "--in", "lazy", "--json"]),
        () => { throw new Error("unused"); },
        { cwd: f.workspaces, env: f.env, homeDir: f.home, platform: "linux" }
      )
    );

    expect(result.status).toBe("invited");
    expect(result.rooms).toEqual([
      expect.objectContaining({ canonical_path: d1, status: "skipped", room_id: null }),
      expect.objectContaining({ canonical_path: d2, status: "invited" })
    ]);
    // Only d2 was opened; skipped d1 left zero room row behind and its set member room_id stayed null.
    const openPaths = f.commands.listRooms({}).rooms.map((r) => r.canonical_path);
    expect(openPaths).toEqual([d2]);
    const set = f.commands.getRoomSet("lazy")!;
    expect(set.members[0].room_id).toBeNull();
    expect(set.members[1].room_id).toBeTruthy();
  });
});

describe("rooms move and saved sets interaction", () => {
  function createClonePair(root: string, name: string) {
    const src = path.join(root, `${name}-src`);
    const dst = path.join(root, `${name}-dst`);
    fs.mkdirSync(src, { recursive: true });
    execFileSync("git", ["init", "-q", src]);
    execFileSync("git", ["-C", src, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "init"]);
    execFileSync("git", ["clone", "--quiet", src, dst]);
    return { src: fs.realpathSync(src), dst: fs.realpathSync(dst) };
  }

  test("rejects set name as move target, refuses colliding destination in preflight, fences concurrent set save, and updates set member on finishRoomMove", async () => {
    const f = createFixture();
    const { src, dst } = createClonePair(f.workspaces, "proj");
    const other = f.makeRepo("other");
    const srcRoom = f.commands.openRoom({ context_path: src });

    // 1. Set name as move target is rejected.
    f.commands.saveRoomSet({ name: "myfleet", members: [{ canonical_path: src, room_id: srcRoom.room_id }, { canonical_path: other }] });
    await expect(
      handleRoomMove(f.runtime, parseCommand(["room", "move", "myfleet", "--print", "--json"]), "myfleet", () => srcRoom)
    ).rejects.toThrow(/is a saved set, not a move destination/);

    // 2. Move preflight refuses when destination collides with another member of the same set (before taking source down).
    f.commands.saveRoomSet({
      name: "colliding",
      members: [{ canonical_path: src, room_id: srcRoom.room_id }, { canonical_path: dst }]
    });
    await expect(
      handleRoomMove(f.runtime, parseCommand(["room", "move", dst, "--print", "--json"]), dst, () => srcRoom)
    ).rejects.toThrow(/collides with another member already in saved set colliding/);
    expect(f.commands.getRoomDown(srcRoom.room_id)).toBeNull();

    // Remove the colliding set so move can begin.
    f.commands.removeRoomSet("colliding");

    // 3. Begin a move and prove saveRoomSet fences against introducing a source+destination collision while move is active.
    const operator = deriveHumanCliIdentity({ username: "wojtek" });
    f.commands.beginRoomMove({
      room_id: srcRoom.room_id,
      actor: operator.agent_id,
      destination: dst,
      plan: { panes: [], workers: [] },
      process_metadata: operator.process_metadata
    });
    expect(() =>
      f.commands.saveRoomSet({
        name: "racy",
        members: [{ canonical_path: src }, { canonical_path: dst }]
      })
    ).toThrow(/while a room move between them is in progress/);

    // 4. Complete the move through handleRoomMove and verify `myfleet` is atomically updated with destination path and room_id.
    const moved = await withEnv(
      { TALKING_STICK_DATA_DIR: f.dataDir, TT_SERVER_STATE_DIR: f.stateDir, TT_DISABLE_KEEPER_PROMPTS: "1" },
      () => f.captureJson<{ status: string; room_id: string; destination: string }>(() =>
        handleRoomMove(
          f.runtime,
          parseCommand(["room", "move", dst, "--agent", operator.agent_id, "--timeout", "1s", "--json"]),
          dst,
          () => srcRoom
        )
      )
    );
    expect(moved).toMatchObject({ status: "moved", destination: dst });
    const updatedSet = f.commands.getRoomSet("myfleet")!;
    expect(updatedSet.members.map((m) => [m.canonical_path, m.room_id])).toEqual([
      [dst, moved.room_id],
      [other, null]
    ]);
  });
});

describe("tt chat /rooms with saved sets", () => {
  test("lists saved sets in non-interactive /rooms output", async () => {
    const f = createFixture();
    const d1 = f.makeRepo("chat-a");
    const d2 = f.makeRepo("chat-b");
    const r1 = f.commands.openRoom({ context_path: d1 });
    f.commands.saveRoomSet({
      name: "flux",
      members: [{ canonical_path: d1, room_id: r1.room_id }, { canonical_path: d2 }]
    });

    const input = new PassThrough();
    const output = new PassThrough();
    let transcript = "";
    output.on("data", (chunk) => { transcript += chunk.toString("utf8"); });
    const identity = deriveHumanCliIdentity({ username: "wojtek", sessionKind: "human_chat" });

    await withEnv(f.env, async () => {
      const run = runChatConsole({
        runtime: f.runtime,
        identity,
        context_path: d1,
        input,
        output,
        terminal: false,
        color: false,
        history: 10,
        show_turn_events: false,
        poll_ms: 5
      });
      input.write("/rooms\n/quit\n");
      input.end();
      await run;
    });

    expect(transcript).toContain("Saved sets:");
    expect(transcript).toContain("set flux (2 rooms)");
    expect(transcript).toContain(d1);
    expect(transcript).toContain(d2);
  });
});
