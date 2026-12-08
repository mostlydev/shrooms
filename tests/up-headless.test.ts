import { acquireLaunchLock } from "../src/launch-record.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parseCommand } from "../src/cli/parser.js";
import type { Runtime } from "../src/cli/runtime.js";
import { handleUpCommand } from "../src/cli/up.js";
import { RESTRICTED_WORKER_NOTE } from "../src/cli/server-commands.js";
import { headlessPrefix, renderHeadless, workerSearchPath, type HeadlessUpOptions } from "../src/cli/up-headless.js";
import { installLaunchAgent, launchAgentPath } from "../src/server/launchd.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  process.exitCode = undefined;
});

function setup(options: { installed?: string[]; ttOnPath?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-headless-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const repo = path.join(root, "shrooms");
  const other = path.join(root, "elsewhere");
  const bin = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  for (const dir of [home, repo, other, bin]) fs.mkdirSync(dir, { recursive: true });
  const executables = [...(options.ttOnPath === false ? [] : ["tt"]), ...(options.installed ?? ["claude", "codex", "grok", "agy"])];
  for (const name of executables) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  for (const dir of [[".claude", "skills"], [".agents", "skills"], [".gemini", "config", "skills"]]) {
    const skill = path.join(home, ...dir, "rooms");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
  }
  const env: NodeJS.ProcessEnv = { PATH: bin, TALKING_STICK_DATA_DIR: dataDir,
    TT_SERVER_STATE_DIR: process.env.TT_SERVER_STATE_DIR };
  const runtime = { commands: {
    listRooms: () => ({ rooms: [{ canonical_path: repo, room_id: "room-1", state: "idle" }] }),
    getRoomState: () => ({ members: [] })
  } } as unknown as Runtime;

  const launchctl: string[][] = [];
  let loaded = false;
  const installs: Array<{ searchPath?: string; replace: false }> = [];
  const headless: HeadlessUpOptions = {
    platform: "darwin",
    launchctl: (args) => {
      launchctl.push(args);
      if (args[0] === "print" && !loaded) throw new Error("not loaded");
    },
    liveness: () => "gone",
    installService: (installDataDir, installRoot, installOptions) => {
      installs.push(installOptions);
      const plist = launchAgentPath(home);
      fs.mkdirSync(path.dirname(plist), { recursive: true });
      fs.writeFileSync(plist, `<key>TALKING_STICK_DATA_DIR</key>\n    <string>${installDataDir}</string>\n` +
        `<key>TT_SERVER_STATE_DIR</key>\n    <string>${path.dirname(installRoot.dir)}</string>\n`);
      loaded = true;
      return plist;
    }
  };

  const up = async (args: string[], overrides: Partial<HeadlessUpOptions> = {}) => {
    const output: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output.push(String(chunk)); return true; });
    try {
      await handleUpCommand(runtime, parseCommand(["up", "--headless", "--path", repo, "--json", ...args]),
        { env, homeDir: home, headless: { ...headless, ...overrides } });
    } finally { stdout.mockRestore(); }
    return JSON.parse(output.join(""));
  };
  const store = () => {
    const opened = new ServerStore(serverPaths(prepareServerRoot(dataDir, env).dir).database);
    cleanup.push(() => opened.close());
    return opened;
  };
  const spec = (worker: string) => {
    const row = store().worker(worker);
    return row ? JSON.parse(row.spec_json) : null;
  };
  return { root, home, repo, other, bin, dataDir, env, up, store, spec, launchctl, installs, runtime,
    setLoaded: (value: boolean) => { loaded = value; } };
}

describe("tt up --headless", () => {
  test("requires the full-access acknowledgment before adding anyone, without affecting preview or restricted mode", async () => {
    const t = setup();
    const confirmFullAccess = vi.fn(() => { throw new Error("Launch cancelled"); });
    await t.up(["--agents", "claude", "--print"], { confirmFullAccess });
    expect(confirmFullAccess).not.toHaveBeenCalled();
    await expect(t.up(["--agents", "claude"], { confirmFullAccess })).rejects.toThrow("Launch cancelled");
    expect(confirmFullAccess).toHaveBeenCalledExactlyOnceWith(t.dataDir);
    expect(t.installs).toEqual([]);
    expect(t.store().workers()).toEqual([]);
    confirmFullAccess.mockClear();
    await t.up(["--agents", "claude", "--restricted"], { confirmFullAccess });
    expect(confirmFullAccess).not.toHaveBeenCalled();
    expect(t.spec("shrooms-claude").permissions.mode).toBe("default");
  });

  test("adds an auto-approving worker per agent, named after the room, and installs the server", async () => {
    const t = setup();
    const result = await t.up(["--agents", "claude,codex,grok,agy"]);
    expect(result).toMatchObject({ status: "started", room: "shrooms", canonical_path: t.repo, new_workers: "unrestricted",
      service: { state: "installed", plist: launchAgentPath(t.home) } });
    expect(result.workers.map((worker: { worker: string; action: string; unrestricted: boolean }) =>
      [worker.worker, worker.action, worker.unrestricted])).toEqual([
      ["shrooms-claude", "added", true], ["shrooms-codex", "added", true],
      ["shrooms-grok", "added", true], ["shrooms-agy", "added", true]]);
    expect(t.spec("shrooms-claude")).toMatchObject({ harness: "claude", cwd: t.repo,
      permissions: { harness: "claude", mode: "bypassPermissions" }, env: [{ name: "PATH", from: "literal", value: t.bin }] });
    expect(t.spec("shrooms-codex").permissions).toEqual({ harness: "codex", sandbox: "danger-full-access", approval: "never" });
    expect(t.spec("shrooms-grok").permissions).toEqual({ harness: "grok", mode: "bypassPermissions" });
    expect(t.spec("shrooms-agy")).toMatchObject({ harness: "antigravity", permissions: { harness: "antigravity", mode: "bypassPermissions" } });
    expect(t.installs).toEqual([{ searchPath: t.bin, replace: false }]);
    expect(result.next_steps).toContain(`Watch and direct the room: tt chat ${t.repo}`);
    expect(result.next_steps).toContain(`From another session: tt room brief ${t.repo}`);
  });

  test("a second run leaves the same-folder workers alone and never restarts a loaded user agent", async () => {
    const t = setup();
    await t.up(["--agents", "claude,codex"]);
    const again = await t.up(["--agents", "claude,codex"]);
    expect(again.status).toBe("nothing_to_add");
    expect(again.workers.map((worker: { action: string }) => worker.action)).toEqual(["exists", "exists"]);
    // Installed a moment ago and loaded, but its owner lock isn't written yet.
    expect(again.service).toEqual({ state: "starting", plist: launchAgentPath(t.home) });
    expect(t.installs).toHaveLength(1);
  });

  test("queues a fresh session for a worker stopped after room departure", async () => {
    const t = setup();
    await t.up(["--agents", "claude,codex", "--restricted"]);
    const db = t.store();
    const now = new Date().toISOString();
    const generation = { worker_id: "shrooms-claude", generation: 1, pid: 12, process_started_at: "started",
      pgid: 12, session_id: "native-1", state: "idle" as const, started_at: now };
    db.recordGeneration(generation);
    expect(db.requestGenerationStop({ ...generation, desired_version: 1 }, "server", now,
      { reason: "kicked", room_id: "room", agent_id: "claude:test" })).toBe(true);
    db.endGeneration("shrooms-claude", 1, now, { reason: "stopped" });
    db.setDesired("shrooms-codex", "stopped", "human:test", now);
    const before = db.worker("shrooms-claude");
    expect((await t.up(["--agents", "claude,codex", "--prefix", "other", "--print"])).workers.map(
      (worker: { worker: string; action: string }) => [worker.worker, worker.action]))
      .toEqual([["shrooms-claude", "restart"], ["shrooms-codex", "exists"]]);
    expect(db.worker("shrooms-claude")).toEqual(before);
    const started = await t.up(["--agents", "claude,codex", "--prefix", "other"]);
    expect(started).toMatchObject({ status: "started", workers: [
      { worker: "shrooms-claude", action: "restart_queued", unrestricted: false },
      { worker: "shrooms-codex", action: "exists", desired: "stopped" }
    ] });
    expect(db.worker("shrooms-claude")).toMatchObject({ desired: "running", fresh_next: 1, restart_next: 1,
      spec_json: before!.spec_json });
    expect((await t.up(["--agents", "claude"])).workers[0].action).toBe("exists");
    expect(t.installs).toHaveLength(1);
  });

  test("an existing worker for the folder is reused under any name and keeps its own permissions", async () => {
    const t = setup();
    t.store().addWorker({ worker_id: "mine", harness: "codex", cwd: t.repo, env: [],
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" } }, "human:test", new Date().toISOString());
    const result = await t.up(["--agents", "codex"]);
    expect(result.workers).toEqual([{ agent: "codex", worker: "mine", action: "exists", unrestricted: false,
      desired: "running", hold_reason: null }]);
    expect(t.spec("shrooms-codex")).toBeNull();
  });

  test("a name taken by a worker in another folder is refused, adds nothing, and --prefix picks another", async () => {
    const t = setup();
    t.store().addWorker({ worker_id: "shrooms-claude", harness: "claude", cwd: t.other, env: [],
      permissions: { harness: "claude", mode: "default" } }, "human:test", new Date().toISOString());
    await expect(t.up(["--agents", "claude,codex"])).rejects.toThrow(
      new RegExp(`shrooms-claude already runs claude in ${t.other}.*Nothing was added.*--prefix shrooms-2`));
    expect(t.spec("shrooms-codex")).toBeNull();
    expect(t.installs).toHaveLength(0);

    const result = await t.up(["--agents", "claude,codex", "--prefix", "shrooms-2"]);
    expect(result.workers.map((worker: { worker: string }) => worker.worker)).toEqual(["shrooms-2-claude", "shrooms-2-codex"]);
    expect(t.spec("shrooms-claude").cwd).toBe(t.other);
  });

  test("--restricted adds workers under each harness's own rules", async () => {
    const t = setup();
    const result = await t.up(["--agents", "claude,codex,grok,agy", "--restricted"]);
    expect(result.new_workers).toBe("restricted");
    expect(result.workers.every((worker: { unrestricted: boolean }) => !worker.unrestricted)).toBe(true);
    expect(t.spec("shrooms-claude").permissions).toEqual({ harness: "claude", mode: "default" });
    expect(t.spec("shrooms-codex").permissions).toEqual({ harness: "codex", sandbox: "workspace-write", approval: "on-request" });
    expect(t.spec("shrooms-grok").permissions).toEqual({ harness: "grok", mode: "default" });
    expect(t.spec("shrooms-agy").permissions).toEqual({ harness: "antigravity", mode: "default" });
    // A restricted worker never stops to ask, and the summary says so.
    const text = renderHeadless(result);
    expect(text).toContain(RESTRICTED_WORKER_NOTE);
    expect(text).not.toContain("approve their own tool use");
  });

  test("an unrestricted launch does not print the restricted note", async () => {
    const t = setup();
    const text = renderHeadless(await t.up(["--agents", "claude"]));
    expect(text).toContain("approve their own tool use");
    expect(text).not.toContain(RESTRICTED_WORKER_NOTE);
  });

  test("--print previews the workers and the service and changes nothing", async () => {
    const t = setup();
    const result = await t.up(["--agents", "claude", "--print"]);
    expect(result).toMatchObject({ status: "preview", workers: [{ worker: "shrooms-claude", action: "add", unrestricted: true }],
      service: { state: "would_install" } });
    expect(t.installs).toHaveLength(0);
    expect(fs.existsSync(launchAgentPath(t.home))).toBe(false);
    expect(t.spec("shrooms-claude")).toBeNull();
  });

  test("without --agents it starts the installed default pair", async () => {
    const t = setup({ installed: ["codex", "grok"] });
    const result = await t.up([]);
    expect(result.workers.map((worker: { agent: string }) => worker.agent)).toEqual(["codex"]);
  });

  test("a live server is left alone", async () => {
    const t = setup();
    const root = prepareServerRoot(t.dataDir, t.env);
    fs.writeFileSync(serverPaths(root.dir).lock, JSON.stringify({ pid: process.pid, process_started_at: "now" }));
    const result = await t.up(["--agents", "claude"], { liveness: () => "alive" });
    expect(result.service).toEqual({ state: "running" });
    expect(t.installs).toHaveLength(0);
  });

  test("a user agent serving another data directory is not repointed", async () => {
    const t = setup();
    const plist = launchAgentPath(t.home);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, "<key>TALKING_STICK_DATA_DIR</key>\n    <string>/somewhere/else</string>\n");
    const result = await t.up(["--agents", "claude"]);
    expect(result.service).toMatchObject({ state: "not_started", detail: expect.stringContaining("/somewhere/else") });
    expect(t.installs).toHaveLength(0);
    expect(t.spec("shrooms-claude")).not.toBeNull();
    expect(process.exitCode).toBe(1);
  });

  test("a user agent that can't be identified is reported as unknown and never booted out", async () => {
    const t = setup();
    // Loaded under the label, but with no plist to say which profile it serves.
    t.setLoaded(true);
    const loadedWithoutPlist = await t.up(["--agents", "claude"]);
    expect(loadedWithoutPlist.service).toMatchObject({ state: "unknown", remedy: expect.stringContaining("tt server status") });
    // A plist that names no data directory.
    t.setLoaded(false);
    const plist = launchAgentPath(t.home);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, "<plist/>\n");
    const unreadable = await t.up(["--agents", "codex"]);
    expect(unreadable.service.state).toBe("unknown");
    // This data directory, but from before the state folder was recorded.
    fs.writeFileSync(plist, `<key>TALKING_STICK_DATA_DIR</key>\n    <string>${t.dataDir}</string>\n`);
    expect((await t.up(["--agents", "grok"])).service.state).toBe("unknown");
    // This data directory with its workers registered in another state folder.
    fs.writeFileSync(plist, `<key>TALKING_STICK_DATA_DIR</key>\n    <string>${t.dataDir}</string>\n` +
      "<key>TT_SERVER_STATE_DIR</key>\n    <string>/other/state</string>\n");
    expect((await t.up(["--agents", "agy"])).service).toMatchObject({ state: "not_started",
      detail: expect.stringContaining("/other/state") });
    expect(t.installs).toHaveLength(0);
    expect(t.launchctl.every((args) => args[0] === "print")).toBe(true);
  });

  test("a bootstrap that fails because an agent loaded meanwhile reports it starting", async () => {
    const t = setup();
    const result = await t.up(["--agents", "claude"], { installService: () => {
      t.setLoaded(true);
      throw new Error("Bootstrap failed: 5: Input/output error");
    } });
    expect(result.service).toEqual({ state: "starting", plist: launchAgentPath(t.home) });
    expect(process.exitCode).toBeUndefined();
  });

  test("the automatic install never boots out a loaded agent; an explicit one replaces it", () => {
    const t = setup();
    const calls: string[][] = [];
    let loaded = false;
    const launchctl = (args: string[]) => {
      calls.push(args);
      if (args[0] === "bootout") loaded = false;
      else if (args[0] === "bootstrap") loaded = true;
      else if (args[0] === "print" && !loaded) throw new Error("Could not find service");
    };
    const install = (replace?: boolean) => installLaunchAgent({ program: [process.execPath, "server", "run"],
      dataDir: t.dataDir, logPath: path.join(t.root, "logs", "launchd.log"), homeDir: t.home,
      launchctl, sleep: () => {}, ...(replace === undefined ? {} : { replace }) });
    install(false);
    expect(calls.map((args) => args[0])).toEqual(["bootstrap"]);
    calls.length = 0;
    install();
    expect(calls.map((args) => args[0])).toEqual(["bootout", "print", "bootstrap"]);
  });

  test("a failed install keeps the workers and names the remedy", async () => {
    const t = setup();
    const result = await t.up(["--agents", "claude"], { installService: () => { throw new Error("launchctl: Operation not permitted"); } });
    expect(result.service).toMatchObject({ state: "not_started", detail: expect.stringContaining("Operation not permitted"),
      remedy: expect.stringContaining("tt server install") });
    expect(result.next_steps[0]).toContain("tt server install");
    expect(t.spec("shrooms-claude")).not.toBeNull();
    expect(process.exitCode).toBe(1);
  });

  test("pins the OpenCode 2.4+ executable for a restricted worker", async () => {
    const t = setup({ installed: [] });
    const binary = path.join(t.bin, "opencode");
    fs.writeFileSync(binary, "#!/bin/sh\necho 2.4.1\n", { mode: 0o755 });
    const result = await t.up(["--agents", "opencode", "--restricted"]);
    expect(result.workers).toMatchObject([{ agent: "opencode", action: "added", unrestricted: false }]);
    expect(t.spec("shrooms-opencode")).toMatchObject({ harness: "opencode", permissions: { harness: "opencode", mode: "default" },
      env: expect.arrayContaining([{ name: "OPENCODE_EXECUTABLE", from: "literal", value: binary }]) });
  });

  test("uses the matching server plist PATH when caller PATH lacks a harness and inherits daemon PATH", async () => {
    const t = setup({ installed: [] });
    const daemonBin = path.join(t.root, "daemon-bin");
    fs.mkdirSync(daemonBin, { recursive: true });
    for (const name of ["tt", "codex"]) fs.writeFileSync(path.join(daemonBin, name), "#!/bin/sh\n", { mode: 0o755 });
    const stateRoot = prepareServerRoot(t.dataDir, t.env);
    t.store();
    fs.writeFileSync(serverPaths(stateRoot.dir).lock, JSON.stringify({ pid: process.pid, process_started_at: "now" }));
    const plist = launchAgentPath(t.home);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, `<key>TALKING_STICK_DATA_DIR</key>\n    <string>${t.dataDir}</string>\n` +
      `<key>TT_SERVER_STATE_DIR</key>\n    <string>${path.dirname(stateRoot.dir)}</string>\n` +
      `<key>PATH</key>\n    <string>${daemonBin}:/usr/bin:/bin</string>\n`);
    t.setLoaded(true);

    const preview = await t.up(["--agents", "codex", "--print"], { liveness: () => "alive" });
    expect(preview).toMatchObject({ status: "preview", workers: [{ agent: "codex", worker: "shrooms-codex", action: "add" }],
      service: { state: "running" } });

    const started = await t.up(["--agents", "codex"], { liveness: () => "alive" });
    expect(started).toMatchObject({ status: "started", workers: [{ agent: "codex", worker: "shrooms-codex", action: "added" }],
      service: { state: "running" } });
    // Daemon PATH covers both tt and codex, so the worker inherits the daemon's PATH instead of pinning the caller's.
    expect(t.spec("shrooms-codex").env).toEqual([]);
  });

  test("pins merged daemon + caller PATH when the harness exists only on the caller PATH", async () => {
    const t = setup({ installed: ["claude"] });
    const daemonBin = path.join(t.root, "daemon-bin");
    fs.mkdirSync(daemonBin, { recursive: true });
    fs.writeFileSync(path.join(daemonBin, "tt"), "#!/bin/sh\n", { mode: 0o755 });
    const stateRoot = prepareServerRoot(t.dataDir, t.env);
    t.store();
    fs.writeFileSync(serverPaths(stateRoot.dir).lock, JSON.stringify({ pid: process.pid, process_started_at: "now" }));
    const plist = launchAgentPath(t.home);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, `<key>TALKING_STICK_DATA_DIR</key>\n    <string>${t.dataDir}</string>\n` +
      `<key>TT_SERVER_STATE_DIR</key>\n    <string>${path.dirname(stateRoot.dir)}</string>\n` +
      `<key>PATH</key>\n    <string>${daemonBin}:/usr/bin:/bin</string>\n`);
    t.setLoaded(true);

    const started = await t.up(["--agents", "claude"], { liveness: () => "alive" });
    expect(started).toMatchObject({ status: "started", workers: [{ agent: "claude", worker: "shrooms-claude", action: "added" }] });
    expect(t.spec("shrooms-claude").env).toEqual([
      { name: "PATH", from: "literal", value: `${daemonBin}:/usr/bin:/bin:${t.bin}` }
    ]);
  });

  test("ignores plist PATH when the installed user agent serves another data directory", async () => {
    const t = setup({ installed: [] });
    const daemonBin = path.join(t.root, "daemon-bin");
    fs.mkdirSync(daemonBin, { recursive: true });
    fs.writeFileSync(path.join(daemonBin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
    const plist = launchAgentPath(t.home);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, `<key>TALKING_STICK_DATA_DIR</key>\n    <string>/somewhere/else</string>\n` +
      `<key>TT_SERVER_STATE_DIR</key>\n    <string>/somewhere/state</string>\n` +
      `<key>PATH</key>\n    <string>${daemonBin}</string>\n`);

    await expect(t.up(["--agents", "codex", "--print"])).rejects.toThrow("Cannot start codex (not installed) here.");
  });

  test("Linux prints how to run the server instead of installing one", async () => {
    const t = setup();
    const result = await t.up(["--agents", "claude"], { platform: "linux" });
    expect(result.service).toMatchObject({ state: "not_started", remedy: expect.stringContaining("tt server run") });
    expect(t.installs).toHaveLength(0);
  });

  test("refuses pane-only flags, older OpenCode, Windows, a missing folder and an agent that is not installed", async () => {
    const t = setup({ installed: ["claude", "codex"] });
    await expect(t.up(["--new-tab"])).rejects.toThrow("--new-tab is for panes");
    await expect(t.up(["--agents", "opencode"])).rejects.toThrow("OpenCode 2.4+ is required");
    await expect(t.up([], { platform: "win32" })).rejects.toThrow("macOS and Linux");
    await expect(t.up(["--agents", "grok"])).rejects.toThrow("Cannot start grok (not installed) here.");
    await expect(t.up(["--prefix", "Bad Name"])).rejects.toThrow("--prefix is lowercase");
    for (const flag of ["--agents", "--prefix"]) await expect(t.up([flag])).rejects.toThrow(`${flag} needs a value.`);
    await expect(handleUpCommand({} as Runtime, parseCommand(["up", "--headless", "--path", "--json"]),
      { env: t.env, homeDir: t.home })).rejects.toThrow("--path needs a value.");
    await expect(handleUpCommand({} as Runtime, parseCommand(["up", "--headless", "--path", path.join(t.root, "missing")]),
      { env: t.env, homeDir: t.home })).rejects.toThrow("is not a directory");
    expect(t.installs).toHaveLength(0);
  });

  test("plain tt up refuses the headless-only flags", async () => {
    const t = setup();
    await expect(handleUpCommand({} as Runtime, parseCommand(["up", "--restricted"]), { env: t.env, homeDir: t.home }))
      .rejects.toThrow("add --headless");
  });

  test("workers get tt's folder on PATH when the caller's PATH lacks it", async () => {
    const t = setup({ ttOnPath: false });
    const local = path.join(t.home, ".local", "bin");
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(path.join(local, "tt"), "#!/bin/sh\n", { mode: 0o755 });
    expect(workerSearchPath(t.env, t.home, "darwin")).toBe(`${local}:${t.bin}`);
    await t.up(["--agents", "claude"]);
    expect(t.spec("shrooms-claude").env).toEqual([{ name: "PATH", from: "literal", value: `${local}:${t.bin}` }]);
    expect(t.installs[0]).toEqual({ searchPath: `${local}:${t.bin}`, replace: false });
    // A PATH that already finds tt is kept as it is.
    expect(workerSearchPath({ PATH: `${t.bin}:${local}` }, t.home, "darwin")).toBe(`${t.bin}:${local}`);
  });

  test("agents installed next to tt count as installed when the caller's PATH lacks that folder", async () => {
    // The standard layout: tt from install.sh and native Claude Code both in ~/.local/bin.
    const t = setup({ ttOnPath: false, installed: ["codex"] });
    const local = path.join(t.home, ".local", "bin");
    fs.mkdirSync(local, { recursive: true });
    for (const name of ["tt", "claude"]) fs.writeFileSync(path.join(local, name), "#!/bin/sh\n", { mode: 0o755 });
    const preview = await t.up(["--print"]);
    expect(preview.workers.map((worker: { agent: string }) => worker.agent)).toEqual(["claude", "codex"]);
    const result = await t.up(["--agents", "claude"]);
    expect(result.workers).toMatchObject([{ agent: "claude", worker: "shrooms-claude", action: "added" }]);
    expect(t.spec("shrooms-claude").env).toEqual([{ name: "PATH", from: "literal", value: `${local}:${t.bin}` }]);
  });

  test("a live pane member keeps its seat: preview and launch skip it and start the rest", async () => {
    const t = setup();
    const member = { agent_id: "claude:pane-1", harness_name: "claude", status: "active", process_liveness: "alive" };
    t.runtime.commands.getRoomState = (() => ({ members: [member] })) as never;
    const preview = await t.up(["--agents", "claude,codex", "--print"]);
    const started = await t.up(["--agents", "claude,codex"]);
    for (const result of [preview, started]) {
      expect(result.workers.map((worker: { agent: string }) => worker.agent)).toEqual(["codex"]);
      expect(result.skipped).toEqual(["claude is already live in this room as claude:pane-1."]);
    }
    expect(t.spec("shrooms-claude")).toBeNull();
  });

  test("a worker another folder of the room runs keeps its seat, even when held", async () => {
    const t = setup();
    const sub = path.join(t.repo, "pkg");
    fs.mkdirSync(sub);
    const at = new Date().toISOString();
    const store = t.store();
    store.addWorker({ worker_id: "mine-claude", harness: "claude", cwd: t.repo, env: [],
      permissions: { harness: "claude", mode: "default" } }, "human:test", at);
    store.addWorker({ worker_id: "mine-codex", harness: "codex", cwd: t.repo, env: [],
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" } }, "human:test", at);
    store.db.prepare("UPDATE workers SET hold_reason = 'crash_loop' WHERE worker_id = 'mine-codex'").run();
    const run = (extra: string[]) => handleUpCommand(t.runtime,
      parseCommand(["up", "--headless", "--path", sub, "--json", "--agents", "claude,codex,grok", ...extra]),
      { env: t.env, homeDir: t.home, headless: { platform: "linux", liveness: () => "gone" } });
    const results: Array<{ workers: Array<{ agent: string; worker: string; action: string }>; skipped: string[] }> = [];
    for (const extra of [["--print"], []]) {
      const output: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output.push(String(chunk)); return true; });
      try { await run(extra); } finally { stdout.mockRestore(); }
      results.push(JSON.parse(output.join("")));
    }
    const [preview, started] = results;
    expect(preview.skipped).toEqual(started.skipped);
    expect(started.skipped).toEqual([
      `claude already has a headless worker mine-claude (starting) for this room (${t.repo}).`,
      `codex already has a headless worker mine-codex (held: crash_loop) for this room (${t.repo}). Next: tt server resume mine-codex.`
    ]);
    expect(started.workers).toMatchObject([{ agent: "grok", worker: "shrooms-grok", action: "added" }]);
    expect(t.spec("shrooms-claude")).toBeNull();
    expect(t.spec("shrooms-codex")).toBeNull();
  });

  test("a stopped ended worker in another folder of the same room is restarted or reused instead of duplicated", async () => {
    const t = setup();
    const sub = path.join(t.repo, "pkg");
    fs.mkdirSync(sub);
    const at = new Date().toISOString();
    const db = t.store();
    db.addWorker({ worker_id: "mine-claude", harness: "claude", cwd: t.repo, env: [],
      permissions: { harness: "claude", mode: "default" } }, "human:test", at);
    db.addWorker({ worker_id: "mine-codex", harness: "codex", cwd: t.repo, env: [],
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" } }, "human:test", at);
    db.addWorker({ worker_id: "mine-grok", harness: "grok", cwd: t.repo, env: [],
      permissions: { harness: "grok", mode: "default" } }, "human:test", at);
    // claude: stopped after room departure and generation ended -> restart existing worker.
    const claudeGen = { worker_id: "mine-claude", generation: 1, pid: 12, process_started_at: "started",
      pgid: 12, session_id: "native-1", state: "idle" as const, started_at: at };
    db.recordGeneration(claudeGen);
    expect(db.requestGenerationStop({ ...claudeGen, desired_version: 1 }, "server", at,
      { reason: "room_down", room_id: "room-1", agent_id: "claude:test" })).toBe(true);
    db.endGeneration("mine-claude", 1, at, { reason: "stopped" });
    // codex: manually stopped with ended generation -> reported as exists (stopped), never duplicated.
    const codexGen = { worker_id: "mine-codex", generation: 1, pid: 13, process_started_at: "started",
      pgid: 13, session_id: "native-2", state: "idle" as const, started_at: at };
    db.recordGeneration(codexGen);
    db.setDesired("mine-codex", "stopped", "human:test", at);
    db.endGeneration("mine-codex", 1, at, { reason: "stopped" });
    // grok: stopped with generation still live (not ended) -> seat stays occupied (stopping).
    const grokGen = { worker_id: "mine-grok", generation: 1, pid: 14, process_started_at: "started",
      pgid: 14, session_id: "native-3", state: "idle" as const, started_at: at };
    db.recordGeneration(grokGen);
    db.setDesired("mine-grok", "stopped", "human:test", at);

    const run = async (extra: string[]) => {
      const output: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output.push(String(chunk)); return true; });
      try {
        await handleUpCommand(t.runtime,
          parseCommand(["up", "--headless", "--path", sub, "--json", "--agents", "claude,codex,grok", ...extra]),
          { env: t.env, homeDir: t.home, headless: { platform: "linux", liveness: () => "gone" } });
      } finally { stdout.mockRestore(); }
      return JSON.parse(output.join(""));
    };

    const preview = await run(["--print"]);
    expect(preview.workers).toMatchObject([
      { agent: "claude", worker: "mine-claude", action: "restart" },
      { agent: "codex", worker: "mine-codex", action: "exists", desired: "stopped" }
    ]);
    expect(preview.skipped).toEqual([
      `grok already has a headless worker mine-grok (stopping) for this room (${t.repo}). Next: wait for it to exit, then try again.`
    ]);

    const started = await run([]);
    expect(started.status).toBe("started");
    expect(started.workers).toMatchObject([
      { agent: "claude", worker: "mine-claude", action: "restart_queued", desired: "running" },
      { agent: "codex", worker: "mine-codex", action: "exists", desired: "stopped" }
    ]);
    expect(started.skipped).toEqual(preview.skipped);
    expect(started.next_steps).toContain("mine-codex is stopped; tt server resume mine-codex starts it again.");
    expect(db.worker("mine-claude")).toMatchObject({ desired: "running", fresh_next: 1, restart_next: 1 });
    expect(t.spec("shrooms-claude")).toBeNull();
    expect(t.spec("shrooms-codex")).toBeNull();
    expect(t.spec("shrooms-grok")).toBeNull();
  });

  test("this folder's own held worker is reported as set up, with its remedy", async () => {
    const t = setup();
    await t.up(["--agents", "codex"]);
    t.store().db.prepare("UPDATE workers SET hold_reason = 'crash_loop' WHERE worker_id = 'shrooms-codex'").run();
    const again = await t.up(["--agents", "codex"]);
    expect(again).toMatchObject({ status: "nothing_to_add", skipped: [],
      workers: [{ worker: "shrooms-codex", action: "exists", hold_reason: "crash_loop" }] });
    expect(again.next_steps).toContain("shrooms-codex is held (crash_loop); tt server resume shrooms-codex.");
  });

  test("re-reads the census under the room lock", async () => {
    const t = setup();
    const listRooms = t.runtime.commands.listRooms;
    let added = false;
    // A pane launcher records a member after this launch resolved the room but before it locks.
    t.runtime.commands.listRooms = ((...args: Parameters<typeof listRooms>) => {
      if (!added) {
        added = true;
        t.runtime.commands.getRoomState = (() => ({ members: [
          { agent_id: "codex:pane-2", harness_name: "codex", status: "active", process_liveness: "alive" }
        ] })) as never;
      }
      return listRooms(...args);
    }) as never;
    const result = await t.up(["--agents", "claude,codex"]);
    expect(result.workers.map((worker: { agent: string }) => worker.agent)).toEqual(["claude"]);
    expect(result.skipped).toEqual(["codex is already live in this room as codex:pane-2."]);
  });

  test("an unreadable worker roster refuses the preview and the launch alike", async () => {
    const t = setup();
    const store = t.store();
    store.addWorker({ worker_id: "broken-claude", harness: "claude", cwd: t.other, env: [],
      permissions: { harness: "claude", mode: "default" } }, "human:test", new Date().toISOString());
    store.db.prepare("UPDATE workers SET spec_json = '{' WHERE worker_id = 'broken-claude'").run();
    const message = "Cannot tell which headless workers hold seats here. Server database is unreadable; see tt server status. Nothing was added.";
    await expect(t.up(["--agents", "codex", "--print"])).rejects.toThrow(message);
    await expect(t.up(["--agents", "codex"])).rejects.toThrow(message);
    expect(t.spec("shrooms-codex")).toBeNull();
    expect(t.installs).toHaveLength(0);
  });

  test("worker-name prefixes are lowercase and worker-id safe", () => {
    expect(headlessPrefix("Talking Stick")).toBe("talking-stick");
    expect(headlessPrefix("__api")).toBe("api");
    expect(headlessPrefix("!!!")).toBe("room");
    expect(headlessPrefix("a".repeat(60))).toHaveLength(40);
  });
});

test("headless up keeps the launched worker when the approval waits for the operator", async () => {
  const f = setup();
  f.env.CODEX_THREAD_ID = "b906826a-c8a9-4e27-ad16-1bdfc68fa212";
  const commit = vi.fn();
  f.runtime.commands.prepareKeeperDesignation = () => ({ request: {
    caller: { alias: "fixture", agent_id: "codex:fixture", transport: "codex_queue", pid: 1234 },
    rooms: [{ room_id: "room-1", canonical_path: f.repo }]
  }, commit });
  let sawRunning = false;
  const result = await f.up(["--agents", "claude"], {
    approvalPrompter: async () => {
      const running = f.store().worker("shrooms-claude")?.desired === "running";
      acquireLaunchLock(f.dataDir, f.repo, { timeoutMs: 10 })();
      sawRunning = running;
      return "timed_out";
    }
  });
  expect(sawRunning).toBe(true);
  expect(result).toMatchObject({ status: "started", keeper_approval: "needs_operator" });
  expect(result.keeper_message).toContain("tt keeper set fixture --in room-1");
  expect(commit).not.toHaveBeenCalled();
});
