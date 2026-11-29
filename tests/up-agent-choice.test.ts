import type { ApprovalPrompter } from "../src/keeper-approval.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AgentPicker, pickerFits, renderAgentPicker } from "../src/cli/agent-picker.js";
import { parseCommand } from "../src/cli/parser.js";
import type { Runtime } from "../src/cli/runtime.js";
import { handleUpCommand, type AgentPickerPrompt } from "../src/cli/up.js";
import {
  launchDefaultsPath,
  readLaunchDefaults,
  resolveAgentChoice,
  saveAgentChoice
} from "../src/launch-defaults.js";
import type { LaunchAgent } from "../src/workspace-launch.js";
import { acquireLaunchLock, launchRecordPath, writeLaunchRecord } from "../src/launch-record.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import { FakeHerdr } from "./fixtures/fake-herdr.js";

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  process.exitCode = undefined;
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

const rows = (unavailable: Partial<Record<LaunchAgent, string>> = {}) =>
  (["claude", "codex", "grok", "opencode", "antigravity"] as const).map((agent) => ({ agent, unavailable: unavailable[agent] }));

describe("agent picker", () => {
  test("moves over launchable rows, toggles, picks a scope and refuses an empty start", () => {
    const picker = new AgentPicker(rows({ opencode: "not installed" }), ["claude", "codex"]);
    expect(picker.rows.map((row) => row.agent)).toEqual(["claude", "codex", "grok", "antigravity", "opencode"]);
    picker.key("down");
    picker.key("down");
    picker.key("toggle");
    picker.key("down");
    picker.key("down");
    // The unavailable row is never reached.
    expect(picker.rows[picker.cursor].agent).toBe("antigravity");
    picker.key("right");
    expect(picker.key("enter")).toEqual({ kind: "done", agents: ["claude", "codex", "grok"], scope: "room" });

    const empty = new AgentPicker(rows(), []);
    expect(empty.key("enter")).toEqual({ kind: "pending" });
    expect(empty.key("cancel")).toEqual({ kind: "cancel" });
  });

  test("a saved but unavailable agent is never preselected", () => {
    const picker = new AgentPicker(rows({ grok: "saved but not installed" }), ["grok", "claude"]);
    expect([...picker.checked]).toEqual(["claude"]);
  });

  test("renders every agent, dims unavailable ones and keeps a blank row before the hints", () => {
    const lines = renderAgentPicker(new AgentPicker(rows({ opencode: "not installed" }), ["claude", "codex"]), "talking-stick", false);
    expect(lines[0]).toBe("Start which agents in talking-stick?");
    expect(lines).toContain("  ❯ [x] Claude Code");
    expect(lines).toContain("    [ ] Grok         experimental");
    expect(lines).toContain("    -   OpenCode     not installed");
    expect(lines.at(-3)).toContain("‹ every room ›");
    expect(lines.at(-2)).toBe("");
    expect(lines.at(-1)).toContain("Enter start");
  });
});

test("fits a narrow, short terminal and never prints control characters from the room name", () => {
  const picker = new AgentPicker(rows({ opencode: "skill missing · tt install opencode" }), ["claude"]);
  const plain = (line: string) => line.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const narrow = renderAgentPicker(picker, "evil\u001b[2Jroom\u0007", true, "256", { columns: 20, rows: 24 });
  expect(narrow.every((line) => plain(line).length <= 19)).toBe(true);
  const wide = renderAgentPicker(picker, "evil\u001b[2Jroom\u0007", true, "256", { columns: 80, rows: 24 });
  expect(wide[0]).not.toContain("\u001b[2J");
  expect(plain(wide[0])).toContain("evil?[2Jroom?");
  const short = renderAgentPicker(picker, "room", false, "256", { columns: 80, rows: 7 });
  expect(short).toHaveLength(7);
  expect(short).not.toContain("");
  expect(short[0]).toContain("Start which agents");
  // Too small to show every row and the remember line whole: a notice, never a hidden choice.
  expect(pickerFits(picker, { columns: 80, rows: 5 })).toBe(false);
  expect(pickerFits(picker, { columns: 40, rows: 24 })).toBe(false);
  expect(pickerFits(picker, { columns: 50, rows: 6 })).toBe(true);
  expect(renderAgentPicker(picker, "room", false, "256", { columns: 40, rows: 24 }))
    .toEqual(["Terminal too small to choose agents.", "Enlarge it, or press Esc to cancel."]);
});

test("the end of input cancels and restores the terminal", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(raw: boolean) { input.isRaw = raw; return input; } });
  const written: string[] = [];
  const output = Object.assign(new EventEmitter(), { columns: 40, rows: 20, write: (chunk: string) => { written.push(chunk); return true; } });
  const { runAgentPicker } = await import("../src/cli/agent-picker.js");
  const pending = runAgentPicker(new AgentPicker(rows(), ["claude"]), "room",
    { input: input as unknown as NodeJS.ReadStream, output: output as unknown as NodeJS.WriteStream, env: {} });
  output.emit("resize");
  // Too narrow: Enter is ignored until the terminal fits.
  output.columns = 30;
  output.emit("resize");
  input.write("\r");
  await new Promise((resolve) => setImmediate(resolve));
  input.end();
  await expect(pending).resolves.toBeNull();
  expect(input.isRaw).toBe(false);
  expect(input.listenerCount("keypress")).toBe(0);
  expect(output.listenerCount("resize")).toBe(0);
  expect(written.join("")).toMatch(/\u001b\[\?1049h[\s\S]*\u001b\[\?25h\u001b\[\?1049l$/);
});

describe("saved agent choice", () => {
  test("--agents, then the room override, then the default, then the installed pair", () => {
    const launchable: LaunchAgent[] = ["claude", "codex", "grok"];
    const defaults = { agents: ["claude"] as LaunchAgent[], rooms: { "/repo/api": ["grok", "codex"] as LaunchAgent[] } };
    expect(resolveAgentChoice({ requested: ["codex"], defaults, roomKey: "/repo/api", launchable }).source).toBe("flag");
    expect(resolveAgentChoice({ defaults, roomKey: "/repo/api", launchable })).toEqual({ agents: ["grok", "codex"], source: "room", unavailable: [] });
    expect(resolveAgentChoice({ defaults, roomKey: "/repo", launchable })).toEqual({ agents: ["claude"], source: "default", unavailable: [] });
    expect(resolveAgentChoice({ defaults: {}, roomKey: "/repo", launchable: ["codex", "grok"] }))
      .toEqual({ agents: ["codex"], source: "pair", unavailable: [] });
    // A saved agent that cannot start is reported, not replaced.
    expect(resolveAgentChoice({ defaults, roomKey: "/repo/api", launchable: ["claude", "codex"] }))
      .toEqual({ agents: ["codex"], source: "room", unavailable: ["grok"] });
  });

  test("saves keep other rooms' overrides and refuse to overwrite a malformed file", () => {
    const dataDir = tempDir("tt-launch-defaults-");
    saveAgentChoice(dataDir, ["claude", "codex"], "/repo/a", "every");
    saveAgentChoice(dataDir, ["grok"], "/repo/a", "room");
    saveAgentChoice(dataDir, ["codex"], "/repo/b", "room");
    expect(readLaunchDefaults(dataDir)).toEqual({ agents: ["claude", "codex"], rooms: { "/repo/a": ["grok"], "/repo/b": ["codex"] } });

    // Saving for every room drops this room's override and keeps the others.
    saveAgentChoice(dataDir, ["codex"], "/repo/a", "every");
    expect(readLaunchDefaults(dataDir)).toEqual({ agents: ["codex"], rooms: { "/repo/b": ["codex"] } });

    fs.writeFileSync(launchDefaultsPath(dataDir), "{ not json");
    expect(() => readLaunchDefaults(dataDir)).toThrow(/launch\.json is not a valid tt up agent choice.*Fix or delete it/);
    expect(() => saveAgentChoice(dataDir, ["claude"], "/repo/a", "every")).toThrow(/Fix or delete it/);
    expect(fs.readFileSync(launchDefaultsPath(dataDir), "utf8")).toBe("{ not json");
    fs.writeFileSync(launchDefaultsPath(dataDir), JSON.stringify({ agents: ["claude", "aider"] }));
    expect(() => readLaunchDefaults(dataDir)).toThrow(/distinct agents/);
  });
});

function setup(installed: string[] = ["claude", "codex", "grok", "opencode", "agy"]) {
  const root = tempDir("tt-up-choice-");
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ["tt", ...installed]) {
    fs.writeFileSync(path.join(bin, process.platform === "win32" ? `${name}.cmd` : name), "#!/bin/sh\n", { mode: 0o755 });
  }
  for (const dir of [[".claude", "skills"], [".agents", "skills"]]) {
    const skill = path.join(home, ...dir, "rooms");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
  }
  const herdr = new FakeHerdr();
  const room = { canonical_path: repo, room_id: "room-1", state: "idle",
    lifecycle: undefined as "down" | "closing" | "stopping" | undefined };
  const runtime = { commands: {
    listRooms: () => ({ rooms: [room] }),
    activateRoom: () => { room.lifecycle = undefined; },
    getRoomState: () => ({ members: herdr.members() })
  } } as unknown as Runtime;
  const up = async (args: string[], options: { tty?: boolean; markers?: NodeJS.ProcessEnv; pick?: AgentPickerPrompt; approvalPrompter?: ApprovalPrompter } = {}) => {
    const output: string[] = [];
    const progress: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output.push(String(chunk)); return true; });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { progress.push(String(chunk)); return true; });
    try {
      await handleUpCommand(runtime, parseCommand(["up", "--path", repo, ...args]), {
        env: { PATH: bin, TALKING_STICK_DATA_DIR: dataDir, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1", ...options.markers },
        homeDir: home, runner: herdr.runner, readStartTime: (pid) => herdr.startTimes.get(pid) ?? null,
        stdinIsTTY: options.tty ?? false, stdoutIsTTY: options.tty ?? false,
        startLocalChat: async () => {},
        pickAgents: options.pick, approvalPrompter: options.approvalPrompter
      });
    } finally { stdout.mockRestore(); stderr.mockRestore(); }
    return { output: output.join(""), progress: progress.join("") };
  };
  const launched = () => herdr.calls.filter((call) => call[1] === "split").length;
  return { up, dataDir, repo, launched, room, herdr, runtime };
}

describe("tt up agent choice", () => {
  test("a person's first plain tt up asks, saves the choice and launches it", async () => {
    const { up, dataDir, launched } = setup();
    const pick = vi.fn<AgentPickerPrompt>(async (picker) => {
      expect([...picker.checked]).toEqual(["claude", "codex"]);
      return { agents: ["claude", "grok"], scope: "every" };
    });
    const { progress } = await up(["--text"], { tty: true, pick });
    expect(pick).toHaveBeenCalledOnce();
    expect(readLaunchDefaults(dataDir)).toEqual({ agents: ["claude", "grok"] });
    expect(progress).toContain("Saved claude, grok for every room");
    expect(launched()).toBe(2);
    // The saved choice answers the next run without asking.
    await up(["--text"], { tty: true, pick });
    expect(pick).toHaveBeenCalledOnce();
  });

  test("the room scope saves under the selected room's path, and cancelling saves nothing", async () => {
    const { up, dataDir, repo, launched } = setup();
    await up(["--text"], { tty: true, pick: async () => ({ agents: ["codex"], scope: "room" }) });
    expect(readLaunchDefaults(dataDir)).toEqual({ rooms: { [repo]: ["codex"] } });

    const other = setup();
    await other.up(["--text"], { tty: true, pick: async () => null });
    expect(process.exitCode).toBe(130);
    expect(fs.existsSync(launchDefaultsPath(other.dataDir))).toBe(false);
    expect(other.launched()).toBe(0);
    expect(launched()).toBe(1);
  });

  test.each([
    ["--json", ["--json"], true, {}],
    ["--print", ["--print", "--text"], true, {}],
    ["a pipe", ["--text"], false, {}],
    ["a harness shell", ["--text"], true, { CLAUDECODE: "1" }]
  ] as const)("%s never prompts and starts the default pair", async (_label, args, tty, markers) => {
    const { up, dataDir } = setup();
    const pick = vi.fn<AgentPickerPrompt>();
    const { output, progress } = await up([...args], { tty, markers, pick });
    expect(pick).not.toHaveBeenCalled();
    expect(fs.existsSync(launchDefaultsPath(dataDir))).toBe(false);
    if ((args as readonly string[]).includes("--print")) expect(output).toContain("agent choice: claude, codex (default pair");
    expect(progress.includes("Not asking which agents to start")).toBe(Object.keys(markers).length > 0);
  });

  test("--choose asks even in a harness shell, preselecting the saved choice; without a terminal it fails", async () => {
    const { up, dataDir, repo } = setup();
    saveAgentChoice(dataDir, ["codex"], repo, "every");
    const pick = vi.fn<AgentPickerPrompt>(async (picker) => {
      expect([...picker.checked]).toEqual(["codex"]);
      return { agents: ["claude"], scope: "every" };
    });
    await up(["--choose", "--text"], { tty: true, markers: { CLAUDECODE: "1" }, pick });
    expect(pick).toHaveBeenCalledOnce();
    expect(readLaunchDefaults(dataDir).agents).toEqual(["claude"]);
    await expect(up(["--choose", "--text"], { tty: false, pick })).rejects.toThrow(/--choose needs an interactive terminal/);
  });

  test("--agents --save stores a default or a room override without asking", async () => {
    const { up, dataDir, repo } = setup();
    await up(["--agents", "codex,grok", "--save", "--json"]);
    await up(["--agents", "claude", "--save", "--room", "--json"]);
    expect(readLaunchDefaults(dataDir)).toEqual({ agents: ["codex", "grok"], rooms: { [repo]: ["claude"] } });
    await expect(up(["--save", "--json"])).rejects.toThrow(/--save stores the agents named with --agents/);
    await expect(up(["--agents", "claude", "--choose"])).rejects.toThrow(/mutually exclusive/);
    await expect(up(["--agents", "claude", "--save", "--print"])).rejects.toThrow(/--print changes nothing/);
  });

  test("a room override beats the default and a saved agent that is gone is reported, not replaced", async () => {
    const { up, dataDir, repo } = setup(["claude", "codex"]);
    saveAgentChoice(dataDir, ["claude", "codex"], repo, "every");
    saveAgentChoice(dataDir, ["grok", "codex"], repo, "room");
    const { output } = await up(["--print", "--json"]);
    const plan = JSON.parse(output);
    expect(plan.agents.map((agent: { agent: string }) => agent.agent)).toEqual(["codex"]);
    expect(plan.checks).toContainEqual(expect.objectContaining({ name: "saved agents", status: "uncertain", detail: "grok is saved but cannot start here." }));
    expect(plan.checks.find((check: { name: string }) => check.name === "agent choice").detail).toContain("saved for this room");

    saveAgentChoice(dataDir, ["grok"], repo, "room");
    await expect(up(["--print", "--json"])).rejects.toThrow(/None of the saved agents \(grok\) can start here/);
  });

  test("a saved agent that cannot start asks a person again, even when it was the only one", async () => {
    const { up, dataDir, repo } = setup(["claude", "codex"]);
    saveAgentChoice(dataDir, ["grok"], repo, "room");
    const pick = vi.fn<AgentPickerPrompt>(async (picker) => {
      expect(picker.rows.find((row) => row.agent === "grok")?.unavailable).toBe("saved but not installed");
      expect(picker.checked.size).toBe(0);
      expect(picker.scope).toBe("room");
      return { agents: ["codex"], scope: "room" };
    });
    await up(["--text"], { tty: true, pick });
    expect(pick).toHaveBeenCalledOnce();
    expect(readLaunchDefaults(dataDir).rooms).toEqual({ [repo]: ["codex"] });
  });

  test.each(["text", "json"])("a non-interactive %s launch reports a skipped saved agent", async (format) => {
    const { up, dataDir, repo, launched } = setup(["claude", "codex"]);
    saveAgentChoice(dataDir, ["grok", "codex"], repo, "every");
    const { output, progress } = await up([`--${format}`]);
    expect(launched()).toBe(1);
    if (format === "json") {
      expect(JSON.parse(output).next_steps[0]).toMatch(/^Skipped grok: saved but cannot start here/);
      expect(progress).not.toContain("Skipped grok");
    } else {
      expect(progress).toContain("[tt up] Skipped grok: saved but cannot start here. Run tt up --choose");
    }
  });

  test("an only-Grok machine does not launch Grok on its own", async () => {
    const { up } = setup(["grok"]);
    await expect(up(["--print", "--json"])).rejects.toThrow(/Neither Claude nor Codex/);
  });
});

describe("tt up recovers stale room launches", () => {
  test.each(["down", "closing", "stopping"] as const)("reopens %s and launches beside an unjoined pane", async (phase) => {
    const { up, dataDir, repo, launched, room, herdr } = setup();
    room.lifecycle = phase;
    const leftover = herdr.addAgent("w1:p99", "claude");
    leftover.joins = false;
    herdr.addAgent("w1:p98", "codex");
    const at = new Date().toISOString();
    writeLaunchRecord(dataDir, { canonical_path: repo, chat_pane_id: "w1:p99", chat_state: "ambiguous",
      updated_at: at, agents: { claude: { herdr_name: "old", pane_id: "w1:p99", state: "started", updated_at: at } } });
    const preview = await up(["--agents", "claude,codex", "--new-tab", "--print", "--text"]);
    expect(preview.output).toContain("Earlier claude pane w1:p99 has no live room member.");
    expect(room.lifecycle).toBe(phase);
    expect(launched()).toBe(0);
    const result = await up(["--agents", "claude,codex", "--new-tab", "--json"]);
    expect(room.lifecycle).toBeUndefined();
    expect(JSON.parse(result.output)).toMatchObject({ status: "launched", agents: [
      { agent: "claude", state: "confirmed" }, { agent: "codex", state: "skipped" }
    ], next_steps: expect.arrayContaining(["Earlier claude pane w1:p99 has no live room member."]) });
    expect(herdr.members().filter(member => member.harness_name === "codex")).toHaveLength(1);
    expect(herdr.panes.get("w1:p99")?.agent).toBe(leftover);
  });

  const recordCases = (["pane_created", "confirmed", "ambiguous", "failed", null] as const)
    .flatMap(state => [false, true].map(paneAlive => ({ state, paneAlive })));
  const launchMatrix = ([undefined, "down", "closing", "stopping"] as const)
    .flatMap(phase => recordCases.map(entry => ({ phase, ...entry })));
  test.each(launchMatrix)("recovers phase $phase, record $state, pane alive $paneAlive", async ({ phase, state, paneAlive }) => {
    const { up, dataDir, repo, room, launched, herdr } = setup();
    room.lifecycle = phase;
    const paneId = "w1:p99";
    if (paneAlive) herdr.addAgent(paneId, "claude").joins = state === "confirmed";
    if (state) {
      const at = new Date().toISOString();
      writeLaunchRecord(dataDir, { canonical_path: repo, chat_pane_id: null, updated_at: at,
        agents: { claude: { herdr_name: "old", pane_id: paneId, state, updated_at: at } } });
    }
    const result = await up(["--agents", "claude", "--json"]);
    const alreadyLive = paneAlive && state === "confirmed";
    expect(JSON.parse(result.output).agents[0].state).toBe(alreadyLive ? "skipped" : "confirmed");
    expect(room.lifecycle).toBeUndefined();
    expect(launched()).toBe(alreadyLive ? 0 : 1);
    expect(herdr.members().filter(member => member.harness_name === "claude")).toHaveLength(1);
  });

  test.each([null, "w1:p99"])("recovers a crashed launch record (pane %s)", async (pane) => {
    const { up, dataDir, repo, room, launched } = setup();
    room.lifecycle = "down";
    const at = new Date().toISOString();
    writeLaunchRecord(dataDir, { canonical_path: repo, chat_pane_id: null, updated_at: at,
      agents: { claude: { herdr_name: "old", pane_id: pane, state: "ambiguous", updated_at: at } } });
    const result = await up(["--agents", "claude", "--text", "--forget"]);
    expect(result.progress).toContain("--forget is deprecated");
    expect(result.output).toContain("claude: confirmed");
    expect(room.lifecycle).toBeUndefined();
    expect(launched()).toBe(1);
  });

  test("ignores a corrupt launch record", async () => {
    const { up, dataDir, repo, room } = setup();
    room.lifecycle = "down";
    const recordPath = launchRecordPath(dataDir, repo);
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, "{");
    const result = await up(["--agents", "claude", "--text"]);
    expect(result.progress).toContain("The previous launch record could not be read.");
    expect(result.output).toContain("claude: confirmed");
    expect(room.lifecycle).toBeUndefined();
  });
});

test("pane up finishes launching and drops its lock before requesting approval", async () => {
  const { up, dataDir, repo, launched, runtime } = setup();
  const room = { room_id: "room-1", canonical_path: repo };
  const commit = vi.fn();
  runtime.commands.prepareKeeperDesignation = () => ({ request: {
    caller: { alias: "fixture", agent_id: "codex:fixture", transport: "codex_queue", pid: 1234 },
    rooms: [room]
  }, commit });
  const prompt = vi.fn<ApprovalPrompter>(async () => {
    expect(launched()).toBe(1);
    acquireLaunchLock(dataDir, repo, { timeoutMs: 10 })();
    return "declined";
  });
  const result = await up(["--agents", "claude", "--json"], {
    markers: { CODEX_THREAD_ID: "b906826a-c8a9-4e27-ad16-1bdfc68fa212" }, approvalPrompter: prompt
  });
  expect(prompt).toHaveBeenCalledOnce();
  expect(commit).not.toHaveBeenCalled();
  expect(JSON.parse(result.output)).toMatchObject({ status: "launched", keeper_approval: "declined" });
});

describe("tt up and headless workers share one seat per harness", () => {
  const stateEnv = () => ({ TT_SERVER_STATE_DIR: process.env.TT_SERVER_STATE_DIR });
  const openStore = (dataDir: string) => {
    const store = new ServerStore(serverPaths(prepareServerRoot(dataDir, { TALKING_STICK_DATA_DIR: dataDir, ...stateEnv() }).dir).database);
    return store;
  };
  const addWorker = (store: ServerStore, workerId: string, harness: "claude" | "codex", cwd: string) =>
    store.addWorker({ worker_id: workerId, harness, cwd, env: [],
      permissions: harness === "codex" ? { harness, sandbox: "workspace-write", approval: "on-request" } : { harness, mode: "default" } },
      "human:test", new Date().toISOString());

  test.each([
    ["starting", undefined, "starting"],
    ["running", "busy", "busy"]
  ] as const)("a %s headless worker skips that harness in preview and launch alike", async (_label, generationState, shown) => {
    const { up, dataDir, repo, launched } = setup();
    const store = openStore(dataDir);
    try {
      addWorker(store, "repo-codex", "codex", repo);
      if (generationState) {
        store.recordGeneration({ worker_id: "repo-codex", generation: 1, pid: 12, process_started_at: "started",
          pgid: 12, session_id: "native-1", state: generationState, started_at: new Date().toISOString() });
      }
      const detail = `codex already has a headless worker repo-codex (${shown}) for this room (${repo}).`;
      const preview = JSON.parse((await up(["--agents", "claude,codex", "--print", "--json"], { markers: stateEnv() })).output);
      expect(preview.agents.find((agent: { agent: string }) => agent.agent === "codex")).toMatchObject({ action: "skip", reason: detail });
      expect(preview.checks.some((check: { name: string }) => check.name === "codex skill")).toBe(false);
      const result = JSON.parse((await up(["--agents", "claude,codex", "--json"], { markers: stateEnv() })).output);
      expect(result.agents).toMatchObject([{ agent: "claude", state: "confirmed" }, { agent: "codex", state: "skipped", detail }]);
      expect(launched()).toBe(1);
    } finally { store.close(); }
  });

  test("a held running worker blocks a pane launch and names the resume command", async () => {
    const { up, dataDir, repo, launched } = setup();
    const store = openStore(dataDir);
    try {
      addWorker(store, "repo-codex", "codex", repo);
      store.db.prepare("UPDATE workers SET hold_reason = 'crash_loop' WHERE worker_id = 'repo-codex'").run();
      const { output } = await up(["--agents", "codex", "--text"], { markers: stateEnv() });
      expect(output).toContain(`codex: skipped — codex already has a headless worker repo-codex (held: crash_loop) for this room (${repo}). Next: tt server resume repo-codex.`);
      expect(launched()).toBe(0);
      expect(process.exitCode).toBeUndefined();
    } finally { store.close(); }
  });

  test("a stopped worker whose session ended frees the seat", async () => {
    const { up, dataDir, repo, launched } = setup();
    const store = openStore(dataDir);
    try {
      addWorker(store, "repo-claude", "claude", repo);
      const at = new Date().toISOString();
      store.recordGeneration({ worker_id: "repo-claude", generation: 1, pid: 12, process_started_at: "started",
        pgid: 12, session_id: "native-1", state: "idle", started_at: at });
      store.setDesired("repo-claude", "stopped", "human:test", at);
      store.endGeneration("repo-claude", 1, at, { reason: "stopped" });
      const result = JSON.parse((await up(["--agents", "claude", "--json"], { markers: stateEnv() })).output);
      expect(result.agents).toMatchObject([{ agent: "claude", state: "confirmed" }]);
      expect(launched()).toBe(1);
    } finally { store.close(); }
  });

  test("a worker in a subdirectory of the same room holds the seat", async () => {
    const { up, dataDir, repo, launched } = setup();
    execFileSync("git", ["init", "-q", repo]);
    const sub = path.join(repo, "pkg");
    fs.mkdirSync(sub);
    const store = openStore(dataDir);
    try {
      addWorker(store, "pkg-claude", "claude", sub);
      const result = JSON.parse((await up(["--agents", "claude", "--json"], { markers: stateEnv() })).output);
      expect(result.agents).toMatchObject([{ agent: "claude", state: "skipped",
        detail: `claude already has a headless worker pkg-claude (starting) for this room (${sub}).` }]);
      expect(launched()).toBe(0);
    } finally { store.close(); }
  });

  test.each([
    ["an unreadable worker database", "Server database is unreadable; see tt server status.", "tt server status"],
    ["server state that needs migrating", "Server state must move first: stop the server, then run tt server migrate.", "tt server migrate"]
  ] as const)("%s blocks the launch in preview and for real", async (label, problem, remedy) => {
    const { up, dataDir, launched } = setup();
    if (label.startsWith("an unreadable")) {
      const store = openStore(dataDir);
      try {
        addWorker(store, "broken-codex", "codex", path.join(dataDir, "elsewhere"));
        store.db.prepare("UPDATE workers SET spec_json = '{' WHERE worker_id = 'broken-codex'").run();
      } finally { store.close(); }
    } else {
      fs.mkdirSync(path.join(dataDir, "supervisor", "logs"), { recursive: true });
    }
    const check = { name: "headless workers", status: "failed",
      detail: `Cannot tell which headless workers hold seats here. ${problem}`, remedy };
    const preview = await up(["--agents", "claude", "--print", "--text"], { markers: stateEnv() });
    expect(preview.output).toContain(`failed    headless workers: ${check.detail} (fix: ${remedy})`);
    expect(preview.output).toContain("Chat console: blocked — nothing will launch until failed checks pass");
    expect(preview.output).toContain("claude: blocked — nothing will launch until failed checks pass");
    expect(preview.output).not.toContain("claude: launch");
    expect(preview.output).not.toContain("Steps (nothing has been run)");
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    const result = JSON.parse((await up(["--agents", "claude", "--json"], { markers: stateEnv() })).output);
    expect(result.status).toBe("blocked");
    expect(result.chat.state).toBe("not_started");
    expect(launched()).toBe(0);
    expect(process.exitCode).toBe(1);
    const plan = JSON.parse((await up(["--agents", "claude", "--print", "--json"], { markers: stateEnv() })).output);
    expect(plan.checks).toContainEqual(check);
    expect(plan.steps).toEqual([]);
  });

  test("a server that was never set up has no workers and launches normally", async () => {
    const { up, launched } = setup();
    const result = JSON.parse((await up(["--agents", "claude", "--json"], { markers: stateEnv() })).output);
    expect(result).toMatchObject({ status: "launched", agents: [{ agent: "claude", state: "confirmed" }] });
    expect(launched()).toBe(1);
  });

  test("re-reads the census under the launch lock", async () => {
    const { up, dataDir, repo, launched, runtime } = setup();
    const store = openStore(dataDir);
    try {
      const listRooms = runtime.commands.listRooms;
      let added = false;
      // A headless launch records its worker after this launch resolved the room but before it locks.
      runtime.commands.listRooms = ((...args: Parameters<typeof listRooms>) => {
        if (!added) { added = true; addWorker(store, "repo-codex", "codex", repo); }
        return listRooms(...args);
      }) as never;
      const result = JSON.parse((await up(["--agents", "claude,codex", "--json"], { markers: stateEnv() })).output);
      expect(result.agents).toMatchObject([{ agent: "claude", state: "confirmed" }, { agent: "codex", state: "skipped" }]);
      expect(launched()).toBe(1);
    } finally { store.close(); }
  });
});
