import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { TalkingStickService } from "../src/service.js";
import { formatChatEvent } from "../src/cli/chat-format.js";
import { workerState } from "../src/cli/chat-server.js";
import { parseCommand } from "../src/cli/parser.js";
import { briefTarget } from "../src/cli/room-admin.js";
import { handleInviteCommand, type InviteCommandOptions } from "../src/cli/room-invite.js";
import type { Runtime } from "../src/cli/runtime.js";
import { handleUpCommand } from "../src/cli/up.js";
import type { HeadlessUpOptions } from "../src/cli/up-headless.js";
import { joinWindowLine } from "../src/cli/up-panes.js";
import { launchRecordPath, readLaunchRecord, writeLaunchRecord } from "../src/launch-record.js";
import { findOccupiedSeat } from "../src/seat-census.js";
import { Server } from "../src/server/daemon.js";
import { launchAgentPath } from "../src/server/launchd.js";
import { appendPaneHandoff, latestPaneHandoff, requestPaneHandoffStop, type PaneHandoffRecord } from "../src/server/pane-handoff.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore } from "../src/server/state.js";
import type { RoomMember } from "../src/types.js";
import { paneResumeSupport, paneStartArgs, planWorkspaceLaunch, type LaunchAgent } from "../src/workspace-launch.js";
import { FakeHerdr } from "./fixtures/fake-herdr.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  process.exitCode = undefined;
});

const CODEX_SESSION = "019a7c2e-1111-7222-8333-444455556666";
const CLAUDE_SESSION = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab";

type Harness = "claude" | "codex" | "grok" | "antigravity" | "opencode";

function permissions(harness: Harness) {
  return harness === "codex" ? { harness, sandbox: "workspace-write" as const, approval: "on-request" as const }
    : { harness, mode: "default" as const };
}

// Every identity and path is pinned: the suite runs inside agent sessions with harness markers set.
function setup(options: { herdr?: boolean; ticking?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-panes-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const repo = path.join(root, "shrooms");
  const other = path.join(root, "other");
  const bin = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  for (const dir of [home, repo, other, bin, dataDir]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ["tt", "claude", "codex", "grok", "agy"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\necho opencode 2.4.1\n", { mode: 0o755 });
  for (const dir of [[".claude", "skills"], [".agents", "skills"], [".gemini", "config", "skills"]]) {
    const skill = path.join(home, ...dir, "rooms");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
  }
  const env: NodeJS.ProcessEnv = {
    PATH: bin, HOME: home, TALKING_STICK_DATA_DIR: dataDir, TT_SERVER_STATE_DIR: path.join(root, "server"),
    ...(options.herdr === false ? {} : { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" })
  };
  const service = new TalkingStickService({ dataDir });
  const commands = new TalkingStickCommands(service);
  cleanup.push(() => commands.close());
  const room = commands.openRoom({ context_path: repo });
  const herdr = new FakeHerdr();
  const workerMembers: RoomMember[] = [];
  // The room's own members, plus each headless worker's membership and whatever joined from a fake pane.
  const roomCommands = Object.create(commands) as TalkingStickCommands;
  roomCommands.getRoomState = ((input: Parameters<TalkingStickCommands["getRoomState"]>[0]) => {
    const state = commands.getRoomState(input);
    return input.room_id === room.room_id ? { ...state, members: [...state.members, ...workerMembers, ...herdr.members()] } : state;
  }) as TalkingStickCommands["getRoomState"];
  const runtime = { commands: roomCommands, close() {} } as unknown as Runtime;
  const store = new ServerStore(serverPaths(prepareServerRoot(dataDir, env).dir).database);
  cleanup.push(() => store.close());

  const live = new Map<number, "alive" | "gone" | "unknown">();
  const liveness = vi.fn((pid: number) => live.get(pid) ?? "gone");
  let clock = Date.parse("2026-11-29T10:00:00.000Z");
  // A ticking clock moves on every read, as real time does between a launch and the row written after it.
  const now = () => options.ticking ? clock++ : clock;
  // The stand-in server: a stopped worker's process exits on the next poll unless the test holds it.
  const holding = new Set<string>();
  const serverTick = () => {
    for (const row of store.workers()) {
      const gen = store.latestGeneration(row.worker_id);
      if (row.desired !== "stopped" || !gen || gen.ended_at || holding.has(row.worker_id)) continue;
      store.endGeneration(row.worker_id, gen.generation, new Date(clock).toISOString(), { reason: "stopped" });
      if (gen.pid !== null) live.set(gen.pid, "gone");
    }
  };
  const sleep = async (ms: number) => { clock += Math.max(ms, 1); serverTick(); };
  const steps: string[] = [];

  let nextPid = 4200;
  const addWorker = (workerId: string, harness: Harness, extra: { cwd?: string; session?: string | null; generation?: boolean;
    member?: boolean; model?: string } = {}) => {
    const cwd = extra.cwd ?? repo;
    store.addWorker({ worker_id: workerId, harness, cwd, env: [], permissions: permissions(harness),
      ...(extra.model ? { model: extra.model } : {}) }, "human:operator", new Date(clock).toISOString());
    if (extra.generation === false) return { pid: null };
    const pid = nextPid++;
    const session = extra.session === undefined ? `${harness}-session-${pid}` : extra.session;
    store.recordGeneration({ worker_id: workerId, generation: 1, pid, process_started_at: `start-${pid}`, pgid: pid,
      session_id: session, state: "idle", started_at: new Date(clock).toISOString() });
    live.set(pid, "alive");
    if (extra.member !== false) {
      workerMembers.push({ agent_id: `${harness}:headless-${pid}`, harness_name: harness, status: "active",
        session_kind: "harness_cli", process_liveness: "alive", harness_session_id: `harness:${session}`,
        harness_pid: pid, harness_process_started_at: `start-${pid}` } as RoomMember);
    }
    return { pid };
  };

  const up = async (args: string[], extra: { path?: string } = {}) => {
    const output: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output.push(String(chunk)); return true; });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await handleUpCommand(runtime, parseCommand(["up", "--panes", "--path", extra.path ?? repo, "--agent", "human:operator", ...args]), {
        env, homeDir: home, runner: herdr.runner, readStartTime: (pid) => herdr.startTimes.get(pid) ?? null, sleep, now,
        panes: { liveness, onStep: (step) => steps.push(step) }
      });
    } finally { stdout.mockRestore(); stderr.mockRestore(); }
    const text = output.join("");
    return args.includes("--text") ? text : JSON.parse(text);
  };
  const herdrWrites = () => herdr.calls.filter((call) => (call[0] === "pane" && ["split", "run"].includes(call[1])) ||
    (call[0] === "agent" && call[1] === "start"));
  const audit = (workerId: string) => store.auditRows(workerId);
  const handoff = (workerId: string) => latestPaneHandoff(store.db, workerId);
  const events = () => commands.getRoomEvents({ room_id: room.room_id, limit: 500 })
    .filter((event) => event.event_type === "pane_handoff");
  return { root, home, repo, other, bin, dataDir, env, service, commands, runtime, room, herdr, store, live, liveness, holding,
    workerMembers, steps, addWorker, up, herdrWrites, audit, handoff, events, now, advance: (ms: number) => { clock += ms; } };
}

describe("rooms up --panes", () => {
  test("a real handoff marks the folder trusted for the harness before its pane opens", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    const result = await t.up(["--json"]);
    const codex = result.agents.find((agent: { agent: string }) => agent.agent === "codex");
    expect(codex.pre_trust).toMatchObject({ status: "marked" });
    const config = fs.readFileSync(path.join(t.home, ".codex", "config.toml"), "utf8");
    expect(config).toContain(t.repo);
    expect(config).toContain('trust_level = "trusted"');
  });

  test("--print previews every stop, pre-trust mark and pane launch, and changes nothing", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.addWorker("shrooms-grok", "grok");
    const before = t.audit("shrooms-codex").length;
    const preview = await t.up(["--print", "--json"]);
    expect(preview.status).toBe("preview");
    expect(preview.agents).toMatchObject([
      { agent: "codex", worker_id: "shrooms-codex", mode: "resume", session_id: CODEX_SESSION, state: "planned" },
      { agent: "grok", worker_id: "shrooms-grok", mode: "fresh", state: "planned",
        fresh_reason: expect.stringContaining("not proven") }
    ]);
    const descriptions = preview.steps.map((item: { description: string }) => item.description);
    expect(descriptions).toContainEqual(expect.stringContaining("then stop it with reason pane_handoff"));
    expect(descriptions).toContainEqual(expect.stringMatching(/^Pre-trust .* for codex: (would mark|already trusted)/));
    // The preview only reads the harness config: nothing is written for the folder.
    expect(fs.existsSync(path.join(t.home, ".codex", "config.toml"))).toBe(false);
    const start = preview.steps.find((item: { argv?: string[] }) => item.argv?.[1] === "agent" && item.argv.includes("codex"));
    expect(start.argv).toEqual(expect.arrayContaining(["--", "resume", "--no-daemon", CODEX_SESSION]));
    // Nothing moved: no record, no stop, no lock, no pane, no launch record.
    expect(t.audit("shrooms-codex")).toHaveLength(before);
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
    expect(t.handoff("shrooms-codex")).toBeNull();
    expect(t.herdrWrites()).toEqual([]);
    expect(fs.existsSync(`${launchRecordPath(t.dataDir, t.room.canonical_path)}.lock`)).toBe(false);
    expect(fs.existsSync(launchRecordPath(t.dataDir, t.room.canonical_path))).toBe(false);
    expect(t.events()).toEqual([]);

    const text = await t.up(["--print", "--text"]);
    expect(text).toContain("Pane handoff preview for");
    expect(text).toContain("Steps (nothing has been run):");
  });

  test("a pane host that fails preflight stops nothing", async () => {
    const t = setup({ herdr: false });
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    const result = await t.up(["--json"]);
    expect(result.status).toBe("blocked");
    expect(result.checks).toContainEqual(expect.objectContaining({ name: "herdr", status: "failed" }));
    expect(result.next_steps).toContain("Nothing was stopped. Fix the failed checks above, then run rooms up --panes again.");
    expect(process.exitCode).toBe(1);
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
    expect(t.handoff("shrooms-codex")).toBeNull();
    expect(t.audit("shrooms-codex").map((row) => row.action)).toEqual(["add"]);
  });

  test("a missing skill for one harness blocks the whole handoff before any stop", async () => {
    const t = setup();
    fs.rmSync(path.join(t.home, ".claude"), { recursive: true });
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.addWorker("shrooms-claude", "claude", { session: CLAUDE_SESSION });
    const result = await t.up(["--json"]);
    expect(result.status).toBe("blocked");
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
    expect(t.store.worker("shrooms-claude")!.desired).toBe("running");
    expect(t.herdrWrites()).toEqual([]);
  });

  test("only proves ownership for this room's workers and their latest session", async () => {
    const t = setup();
    const otherRoom = t.commands.openRoom({ context_path: t.other });
    t.addWorker("other-codex", "codex", { cwd: t.other, session: "other-session" });
    // A stopped claude worker whose handoff record names an older generation's session.
    t.addWorker("shrooms-claude", "claude", { session: "old-session" });
    const old = t.handoff("shrooms-claude");
    expect(old).toBeNull();
    const at = new Date(t.now()).toISOString();
    const stale: PaneHandoffRecord = { handoff_id: "stale", state: "recorded", room_id: t.room.room_id, room_path: t.room.canonical_path,
      harness: "claude", generation: 1, pid: 4201, process_started_at: "start-4201", session_id: "old-session", mode: "resume", at };
    const stopped = requestPaneHandoffStop(t.store, "shrooms-claude", appendPaneHandoff(t.store, "shrooms-claude", stale, "human:operator"),
      t.store.worker("shrooms-claude")!.desired_version, "human:operator", at)!;
    t.store.endGeneration("shrooms-claude", 1, at, { reason: "stopped" });
    t.store.recordGeneration({ worker_id: "shrooms-claude", generation: 2, pid: 4300, process_started_at: "start-4300", pgid: 4300,
      session_id: "new-session", state: "idle", started_at: at });
    expect(stopped.state).toBe("stop_requested");
    const result = await t.up(["--json"]);
    expect(result.status).toBe("nothing_to_do");
    expect(result.agents).toMatchObject([{ agent: "claude", state: "skipped", worker_id: "shrooms-claude" }]);
    expect(t.store.worker("other-codex")!.desired).toBe("running");
    expect(t.handoff("other-codex")).toBeNull();
    expect(t.handoff("shrooms-claude")!.handoff_id).toBe("stale");
    expect(t.herdrWrites()).toEqual([]);
    expect(otherRoom.room_id).not.toBe(t.room.room_id);
  });

  test("a handoff record whose session differs from the latest generation is not touched", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    const at = new Date(t.now()).toISOString();
    const forged: PaneHandoffRecord = { handoff_id: "forged", state: "exited", room_id: t.room.room_id, room_path: t.room.canonical_path,
      harness: "codex", generation: 1, pid: 4200, process_started_at: "start-4200", session_id: "someone-else", mode: "resume", at };
    t.store.setDesired("shrooms-codex", "stopped", "human:operator", at);
    appendPaneHandoff(t.store, "shrooms-codex", forged, "human:operator");
    const result = await t.up(["--json"]);
    expect(result.agents).toMatchObject([{ agent: "codex", state: "skipped",
      detail: expect.stringContaining(`names session someone-else, but generation 1 has ${CODEX_SESSION}`) }]);
    expect(t.herdrWrites()).toEqual([]);
  });

  test("stops with the handoff reason, waits for the exact process to be gone, then resumes the session in a pane", async () => {
    const t = setup();
    const { pid } = t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION, model: "gpt-5.5" });
    t.herdr.startSessions.codex = CODEX_SESSION;
    // The row ends at once, but the process lingers for two more polls: the row alone is not proof.
    t.holding.add("shrooms-codex");
    let polls = 0;
    const order: string[] = [];
    t.liveness.mockImplementation((candidate: number) => {
      if (candidate !== pid) return "gone";
      polls++;
      if (polls === 1) {
        t.store.endGeneration("shrooms-codex", 1, new Date(t.now()).toISOString(), { reason: "stopped" });
      }
      const state = polls <= 3 ? "alive" : "gone";
      order.push(`liveness:${state}`);
      return state;
    });
    const result = await t.up(["--json"]);
    expect(result).toMatchObject({ status: "handed_off", agents: [{ agent: "codex", state: "joined", mode: "resume",
      session_id: CODEX_SESSION, worker_id: "shrooms-codex" }] });
    // The stop is an ordinary operator stop with the handoff reason, never a membership stop.
    const rows = t.audit("shrooms-codex");
    const stop = rows.find((row) => row.action === "stop")!;
    expect(JSON.parse(stop.detail!)).toMatchObject({ reason: "pane_handoff", generation: 1 });
    expect(rows.some((row) => row.action === "membership_stop")).toBe(false);
    expect(readServerWorkers(t.store.db).find((worker) => worker.worker_id === "shrooms-codex")!.stop_reason).toBeUndefined();
    expect(rows.filter((row) => row.action === "pane_handoff").map((row) => JSON.parse(row.detail!).state))
      .toEqual(["recorded", "stop_requested", "exited", "pane_opening", "joined"]);
    // Ordering: every alive reading precedes the first pane split.
    expect(order).toEqual(["liveness:alive", "liveness:alive", "liveness:alive", "liveness:gone"]);
    expect(t.steps.findIndex((step) => step.includes("has exited"))).toBeLessThan(t.steps.findIndex((step) => step.includes("opening a pane")));
    const start = t.herdr.calls.find((call) => call[0] === "agent" && call[1] === "start")!;
    expect(start.slice(start.indexOf("--"))).toEqual(["--", "resume", "--no-daemon", "--model", "gpt-5.5", CODEX_SESSION,
      expect.stringContaining("Your headless session was reopened in a terminal pane")]);
    const split = t.herdr.calls.find((call) => call[1] === "split")!;
    expect(split).toEqual(expect.arrayContaining(["--cwd", t.repo, "--env", `TT_ROOM=${t.room.room_id}`]));
    expect(t.events().map((event) => event.payload?.body)).toEqual([
      `codex moved from headless worker shrooms-codex to pane ${result.agents[0].pane_id} (same session)`]);
  });

  test("a stuck or unknown generation aborts that harness with zero panes and names the recovery command", async () => {
    for (const reading of ["alive", "unknown"] as const) {
      const t = setup();
      const { pid } = t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
      t.holding.add("shrooms-codex");
      t.liveness.mockImplementation((candidate: number) => candidate === pid ? reading : "gone");
      const result = await t.up(["--timeout", "5s", "--json"]);
      expect(result.status).toBe("partial");
      expect(result.agents).toMatchObject([{ agent: "codex", state: "aborted",
        detail: expect.stringContaining(`did not exit within 5s (process ${pid} reads ${reading})`),
        next: "Run rooms up --panes again once it has exited, or tt server resume shrooms-codex to keep it headless." }]);
      expect(t.herdrWrites()).toEqual([]);
      expect(t.handoff("shrooms-codex")!.state).toBe("stop_requested");
      expect(t.events().map((event) => event.payload?.body))
        .toEqual(["codex did not move: headless worker shrooms-codex has not exited, and no pane was opened"]);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    }
  });

  test("after an abort, an operator resume ends the handoff and a later run starts over", async () => {
    const t = setup();
    const { pid } = t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.holding.add("shrooms-codex");
    t.liveness.mockImplementation((candidate: number) => candidate === pid ? "alive" : "gone");
    await t.up(["--timeout", "1s", "--json"]);
    t.store.setDesired("shrooms-codex", "running", "human:operator", new Date(t.now()).toISOString());
    expect(readServerWorkers(t.store.db)[0].pane_handoff).toBeUndefined();
    t.holding.delete("shrooms-codex");
    t.liveness.mockImplementation((candidate: number) => t.live.get(candidate) ?? "gone");
    const result = await t.up(["--json"]);
    expect(result.agents).toMatchObject([{ agent: "codex", state: "joined", mode: "resume" }]);
    expect(new Set(t.audit("shrooms-codex").filter((row) => row.action === "pane_handoff")
      .map((row) => JSON.parse(row.detail!).handoff_id)).size).toBe(2);
    expect(t.audit("shrooms-codex").filter((row) => row.action === "stop")).toHaveLength(2);
  });

  test("the handoff holds the seat against up --headless, invite and pane up", async () => {
    const t = setup();
    const { pid } = t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.holding.add("shrooms-codex");
    t.liveness.mockImplementation((candidate: number) => candidate === pid ? "alive" : "gone");
    await t.up(["--timeout", "1s", "--json"]);
    // The process then exits and the server ends the row: only the handoff record holds the seat now.
    t.store.endGeneration("shrooms-codex", 1, new Date(t.now()).toISOString(), { reason: "stopped" });
    t.live.set(pid!, "gone");
    t.workerMembers.splice(0);
    const workers = readServerWorkers(t.store.db);
    expect(workers[0]).toMatchObject({ desired: "stopped", pane_handoff: { state: "stop_requested" } });
    expect(workerState(workers[0], "running").state).toBe("moving to a pane");
    const seat = findOccupiedSeat({ harness: "codex", roomCanonicalPath: t.room.canonical_path, members: [], workers });
    expect(seat?.detail).toBe(`codex already has a headless worker shrooms-codex (moving to a pane) for this room (${t.repo}). Next: rooms up --panes finishes or reports the move.`);

    const capture = async (fn: () => Promise<void>) => {
      const output: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output.push(String(chunk)); return true; });
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try { await fn(); } finally { stdout.mockRestore(); stderr.mockRestore(); }
      return JSON.parse(output.join(""));
    };
    const pane = await capture(() => handleUpCommand(t.runtime, parseCommand(["up", "--path", t.repo, "--agents", "codex",
      "--agent", "human:operator", "--json"]), { env: t.env, homeDir: t.home, runner: t.herdr.runner,
      readStartTime: (candidate) => t.herdr.startTimes.get(candidate) ?? null, startLocalChat: async () => {} }));
    expect(pane.agents).toMatchObject([{ agent: "codex", state: "skipped", detail: seat!.detail }]);

    const headless: HeadlessUpOptions = { platform: "darwin", liveness: () => "gone",
      launchctl: (args) => { if (args[0] === "print") throw new Error("not loaded"); },
      installService: () => launchAgentPath(t.home) };
    const added = await capture(() => handleUpCommand(t.runtime, parseCommand(["up", "--headless", "--path", t.repo, "--agents", "codex",
      "--agent", "human:operator", "--json"]), { env: t.env, homeDir: t.home, headless }));
    expect(added.workers).toEqual([]);
    expect(added.skipped).toContain(seat!.detail);
    expect(t.store.worker("shrooms-codex")!.desired).toBe("stopped");

    const inviteOptions: InviteCommandOptions = { ...headless, env: t.env, homeDir: t.home };
    const parsed = parseCommand(["invite", "codex", "--headless", "--in", t.room.room_id, "--agent", "human:operator", "--json"]);
    await expect(handleInviteCommand(t.runtime, parsed, () => briefTarget(t.runtime, parsed, undefined), inviteOptions))
      .rejects.toThrow(seat!.detail);
    expect(t.herdrWrites()).toEqual([]);
  });

  test("a live pane member of a harness skips it and leaves its headless worker running", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.addWorker("shrooms-claude", "claude", { session: CLAUDE_SESSION });
    const paneAgent = t.herdr.addAgent("w1:p9", "codex");
    const result = await t.up(["--json"]);
    expect(result.agents.find((agent: { agent: string }) => agent.agent === "codex")).toMatchObject({ state: "skipped",
      detail: `codex is already live in this room as codex:${paneAgent.pid}; headless worker shrooms-codex was left running.` });
    expect(result.agents.find((agent: { agent: string }) => agent.agent === "claude")).toMatchObject({ state: "joined" });
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
    expect(t.herdr.calls.filter((call) => call[1] === "start").map((call) => call[call.indexOf("--kind") + 1])).toEqual(["claude"]);
  });

  test("resumes each verified harness with its own command and falls back to fresh only when it must, saying so", async () => {
    const t = setup();
    t.addWorker("shrooms-claude", "claude", { session: CLAUDE_SESSION });
    t.addWorker("shrooms-codex", "codex", { session: null });
    t.addWorker("shrooms-grok", "grok", { session: "grok-acp-session" });
    t.addWorker("shrooms-agy", "antigravity", { session: "agy-acp-session" });
    t.addWorker("shrooms-opencode", "opencode", { session: "ses_abc123" });
    const result = await t.up(["--new-tab", "--json"]);
    const byAgent = (agent: string) => result.agents.find((candidate: { agent: string }) => candidate.agent === agent);
    expect(byAgent("claude")).toMatchObject({ mode: "resume", state: "joined" });
    expect(byAgent("codex")).toMatchObject({ mode: "fresh", fresh_reason: "the headless worker has no saved session yet" });
    expect(byAgent("grok")).toMatchObject({ mode: "fresh", fresh_reason: expect.stringContaining("grok --resume is not proven") });
    expect(byAgent("antigravity")).toMatchObject({ mode: "fresh", fresh_reason: expect.stringContaining("agy --conversation is not proven") });
    expect(byAgent("opencode")).toMatchObject({ mode: "resume" });
    const startOf = (kind: string) => {
      const call = t.herdr.calls.find((candidate) => candidate[1] === "start" && candidate[candidate.indexOf("--kind") + 1] === kind)!;
      return call.slice(call.indexOf("--") + 1);
    };
    expect(startOf("claude").slice(0, 2)).toEqual(["--resume", CLAUDE_SESSION]);
    expect(startOf("codex")[0]).toBe("--no-daemon");
    expect(startOf("grok")).not.toContain("--resume");
    expect(startOf("agy")[0]).toBe("--prompt-interactive");
    const opencode = t.herdr.calls.find((call) => call[0] === "pane" && call[1] === "run")!;
    expect(opencode[3]).toContain("'--standalone' '--session' 'ses_abc123'");
    const bodies = t.events().map((event) => event.payload?.body);
    expect(bodies).toContainEqual(expect.stringMatching(/^grok moved from headless worker shrooms-grok to pane .* \(fresh session: grok --resume is not proven/));
    // A rerun reports what already moved and opens nothing more.
    const writes = t.herdrWrites().length;
    const text = (await t.up(["--text"])) as string;
    expect(text).toContain(`claude [shrooms-claude]: skipped — Already moved to pane ${byAgent("claude").pane_id} as ${byAgent("claude").member_id}.`);
    expect(t.herdrWrites()).toHaveLength(writes);
  });

  test("a definitively failed pane open restores the same worker, and the next server start resumes the original session", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.herdr.failSplit = true;
    const result = await t.up(["--json"]);
    expect(result.agents).toMatchObject([{ agent: "codex", state: "restored",
      detail: expect.stringContaining("Headless worker shrooms-codex runs again with the same session.") }]);
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
    expect(t.handoff("shrooms-codex")!.state).toBe("restored");
    expect(t.events().map((event) => event.payload?.body))
      .toEqual(["codex stayed headless: the pane did not open, so worker shrooms-codex runs again"]);

    const adapter = new FakeAdapter("codex");
    const server = new Server({ store: t.store, adapters: { codex: adapter }, processLiveness: () => "gone" });
    server.reconcileStartup();
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(adapter.handles[0].spec.resume_session_id).toBe(CODEX_SESSION);
    expect(t.store.latestGeneration("shrooms-codex")).toMatchObject({ generation: 2, session_id: CODEX_SESSION });
    await server.shutdown(0);
  });

  test("an uncertain pane launch leaves the worker stopped and names the check", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.herdr.startBehavior.codex = "timeout";
    const result = await t.up(["--json"]);
    const [codex] = result.agents;
    expect(codex).toMatchObject({ state: "uncertain", pane_id: expect.any(String) });
    expect(codex.next).toBe(`Check pane ${codex.pane_id}: if codex is not running there, close it and run rooms up --panes again to restore shrooms-codex.`);
    expect(t.store.worker("shrooms-codex")!.desired).toBe("stopped");
    expect(t.handoff("shrooms-codex")).toMatchObject({ state: "pane_opened", pane_id: codex.pane_id });
    // Closing that pane makes the failure definite: the rerun restores the worker, never a second pane.
    t.herdr.panes.delete(codex.pane_id);
    const writes = t.herdrWrites().length;
    const again = await t.up(["--json"]);
    expect(again.agents).toMatchObject([{ agent: "codex", state: "restored" }]);
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
    expect(t.herdrWrites()).toHaveLength(writes);
  });

  test("under an advancing clock, closing an unconfirmed pane still restores the worker", async () => {
    const t = setup({ ticking: true });
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.herdr.startBehavior.codex = "timeout";
    const [codex] = (await t.up(["--json"])).agents;
    expect(codex).toMatchObject({ state: "uncertain", pane_id: expect.any(String) });
    // The row written after the launch is later than the launch record, and says the agent never proved it ran.
    expect(t.handoff("shrooms-codex")).toMatchObject({ state: "pane_opened", pane_ran: false, opening_at: expect.any(String) });
    t.advance(60_000);
    t.herdr.panes.delete(codex.pane_id);
    const again = await t.up(["--json"]);
    expect(again.agents).toMatchObject([{ agent: "codex", state: "restored" }]);
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
  });

  test("a held worker is not moved and its repair command is named", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.store.hold("shrooms-codex", "prior_generation_alive", new Date(t.now()).toISOString());
    const before = t.audit("shrooms-codex").length;
    const result = await t.up(["--json"]);
    expect(result.agents).toMatchObject([{ agent: "codex", worker_id: "shrooms-codex", state: "skipped",
      detail: "Headless worker shrooms-codex is held (prior_generation_alive); it was not moved." }]);
    expect(result.agents[0].next).toContain("then run rooms up --panes again");
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
    expect(t.audit("shrooms-codex")).toHaveLength(before);
    expect(t.herdrWrites()).toHaveLength(0);
  });

  test("a session that is live in another room is not reopened here", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    const elsewhere = path.join(t.root, "elsewhere");
    fs.mkdirSync(elsewhere);
    execFileSync("git", ["init", "-q", elsewhere]);
    const other = t.runtime.commands.openRoom({ context_path: elsewhere });
    const readState = t.runtime.commands.getRoomState.bind(t.runtime.commands);
    t.runtime.commands.getRoomState = ((input: Parameters<typeof readState>[0]) => {
      const state = readState(input);
      return input.room_id !== other.room_id ? state : { ...state, members: [...state.members,
        { agent_id: "codex:elsewhere", harness_name: "codex", status: "active", session_kind: "harness_cli",
          process_liveness: "alive", harness_session_id: `harness:${CODEX_SESSION}` } as RoomMember] };
    }) as typeof t.runtime.commands.getRoomState;
    const result = await t.up(["--json"]);
    expect(result.agents).toMatchObject([{ agent: "codex", state: "skipped",
      detail: expect.stringContaining("is live in another room") }]);
    expect(t.store.worker("shrooms-codex")!.desired).toBe("running");
    expect(t.herdrWrites()).toHaveLength(0);
  });

  test("a pane agent that rejoins without a recorded start time counts as joined, not as an unconfirmed launch", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    // The pane's process has no readable start time, so its join cannot be proven, only matched.
    t.herdr.startTimes.set = () => t.herdr.startTimes;
    const [codex] = (await t.up(["--json"])).agents;
    expect(codex).toMatchObject({ state: "joined", pane_id: expect.any(String) });
    expect(codex.detail).toContain("not verified");
    expect(t.handoff("shrooms-codex")).toMatchObject({ state: "joined", pane_ran: true });
    expect(t.store.worker("shrooms-codex")!.desired).toBe("stopped");
  });

  test("a marked folder trust is shown with its undo in the text output", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    const text = (await t.up(["--text"])) as string;
    expect(text).toMatch(/folder trust: marked — .*Undo: /);
  });

  test("a resumed pane that does not join is reported with the move's join-window line", async () => {
    const t = setup();
    t.addWorker("shrooms-claude", "claude", { session: CLAUDE_SESSION });
    t.herdr.startBehavior.claude = "never_joins";
    const result = await t.up(["--timeout", "4s", "--json"]);
    const [claude] = result.agents;
    expect(claude).toMatchObject({ state: "opened", detail: joinWindowLine("claude", claude.pane_id) });
    expect(claude.detail).toBe(`claude in pane ${claude.pane_id} did not enroll within the join window. A first-time folder trust prompt is a likely cause.`);
    expect(t.handoff("shrooms-claude")).toMatchObject({ state: "pane_opened", pane_id: claude.pane_id });
  });
});

describe("rooms up --panes retries after an interruption", () => {
  const seed = (t: ReturnType<typeof setup>, workerId: string, pid: number, session: string): PaneHandoffRecord =>
    appendPaneHandoff(t.store, workerId, { handoff_id: `h-${workerId}`, state: "recorded", room_id: t.room.room_id,
      room_path: t.room.canonical_path, harness: "codex", generation: 1, pid, process_started_at: `start-${pid}`, session_id: session,
      mode: "resume", at: new Date(t.now()).toISOString() }, "human:operator");

  test("after the record: the same handoff stops the worker once and opens one pane", async () => {
    const t = setup();
    const { pid } = t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    seed(t, "shrooms-codex", pid!, CODEX_SESSION);
    const result = await t.up(["--json"]);
    expect(result.agents).toMatchObject([{ agent: "codex", state: "joined" }]);
    expect(t.audit("shrooms-codex").filter((row) => row.action === "stop")).toHaveLength(1);
    expect(new Set(t.audit("shrooms-codex").filter((row) => row.action === "pane_handoff")
      .map((row) => JSON.parse(row.detail!).handoff_id))).toEqual(new Set(["h-shrooms-codex"]));
    expect(t.herdr.calls.filter((call) => call[1] === "split")).toHaveLength(1);
  });

  test("after the stop: no second stop, and one pane", async () => {
    const t = setup();
    const { pid } = t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    const record = seed(t, "shrooms-codex", pid!, CODEX_SESSION);
    requestPaneHandoffStop(t.store, "shrooms-codex", record, t.store.worker("shrooms-codex")!.desired_version, "human:operator",
      new Date(t.now()).toISOString());
    const result = await t.up(["--json"]);
    expect(result.agents).toMatchObject([{ agent: "codex", state: "joined" }]);
    expect(t.audit("shrooms-codex").filter((row) => row.action === "stop")).toHaveLength(1);
    expect(t.herdr.calls.filter((call) => call[1] === "split")).toHaveLength(1);
  });

  test("after the pane opened: reruns inspect it, never resume twice, and record the join", async () => {
    const t = setup();
    t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    t.herdr.startBehavior.codex = "never_joins";
    t.herdr.startSessions.codex = CODEX_SESSION;
    const first = await t.up(["--timeout", "2s", "--json"]);
    expect(first.agents).toMatchObject([{ state: "opened" }]);
    const writes = t.herdrWrites().length;
    const second = await t.up(["--json"]);
    expect(second.agents).toMatchObject([{ state: "opened", pane_id: first.agents[0].pane_id,
      detail: `codex runs in pane ${first.agents[0].pane_id} but has not rejoined the room yet.` }]);
    // The agent now rejoins: the record ends, and the room member holds the seat.
    for (const pane of t.herdr.panes.values()) if (pane.agent) pane.agent.joins = true;
    const third = await t.up(["--json"]);
    expect(third.agents).toMatchObject([{ state: "joined", pane_id: first.agents[0].pane_id }]);
    expect(t.handoff("shrooms-codex")!.state).toBe("joined");
    expect(t.herdrWrites()).toHaveLength(writes);
    expect(t.audit("shrooms-codex").filter((row) => row.action === "stop")).toHaveLength(1);
  });

  test("killed while opening: no recorded launch opens it once; a recorded start in a live pane is left alone", async () => {
    const t = setup();
    const { pid } = t.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    const record = seed(t, "shrooms-codex", pid!, CODEX_SESSION);
    const stopped = requestPaneHandoffStop(t.store, "shrooms-codex", record, t.store.worker("shrooms-codex")!.desired_version,
      "human:operator", new Date(t.now()).toISOString())!;
    t.store.endGeneration("shrooms-codex", 1, new Date(t.now()).toISOString(), {});
    t.live.set(pid!, "gone");
    appendPaneHandoff(t.store, "shrooms-codex", { ...stopped, state: "exited" }, "human:operator");
    appendPaneHandoff(t.store, "shrooms-codex", { ...stopped, state: "pane_opening", at: new Date(t.now()).toISOString() }, "human:operator");
    const result = await t.up(["--json"]);
    expect(result.agents).toMatchObject([{ state: "joined" }]);
    expect(t.herdr.calls.filter((call) => call[1] === "split")).toHaveLength(1);

    const u = setup();
    const second = u.addWorker("shrooms-codex", "codex", { session: CODEX_SESSION });
    const pending = requestPaneHandoffStop(u.store, "shrooms-codex", seed(u, "shrooms-codex", second.pid!, CODEX_SESSION),
      u.store.worker("shrooms-codex")!.desired_version, "human:operator", new Date(u.now()).toISOString())!;
    u.store.endGeneration("shrooms-codex", 1, new Date(u.now()).toISOString(), {});
    u.live.set(second.pid!, "gone");
    const opening = appendPaneHandoff(u.store, "shrooms-codex", { ...pending, state: "pane_opening", at: new Date(u.now()).toISOString() }, "human:operator");
    u.herdr.panes.set("w1:p7", { id: "w1:p7", chat: false, agent: null });
    writeLaunchRecord(u.dataDir, { canonical_path: u.room.canonical_path, chat_pane_id: null, updated_at: opening.at,
      agents: { codex: { herdr_name: "codex-shrooms", pane_id: "w1:p7", state: "starting", updated_at: opening.at } } });
    const inspected = await u.up(["--json"]);
    expect(inspected.agents).toMatchObject([{ state: "uncertain", pane_id: "w1:p7" }]);
    expect(u.herdrWrites()).toEqual([]);
    expect(u.store.worker("shrooms-codex")!.desired).toBe("stopped");
    expect(readLaunchRecord(u.dataDir, u.room.canonical_path)!.agents.codex.pane_id).toBe("w1:p7");
  });
});

describe("pane flags", () => {
  test("--panes and --pane are one boolean on up and invite, and never consume a positional", () => {
    for (const flag of ["--panes", "--pane"]) {
      expect(parseCommand(["up", flag, "/tmp/dir"])).toMatchObject({ positionals: ["/tmp/dir"] });
      expect(parseCommand(["up", flag, "/tmp/dir"]).options.get("pane")).toBe(true);
      expect(parseCommand(["invite", "codex", flag]).options.get("pane")).toBe(true);
    }
    expect(parseCommand(["invite", "codex"]).options.has("pane")).toBe(false);
  });

  test("--panes and --headless are mutually exclusive on up and invite", async () => {
    const t = setup();
    await expect(t.up(["--headless", "--json"])).rejects.toThrow("--panes and --headless are mutually exclusive.");
    const parsed = parseCommand(["invite", "codex", "--panes", "--headless", "--in", t.room.room_id, "--agent", "human:operator"]);
    await expect(handleInviteCommand(t.runtime, parsed, () => briefTarget(t.runtime, parsed, undefined), { env: t.env }))
      .rejects.toThrow("--headless and --pane are mutually exclusive.");
  });

  test("a saved set with --panes is refused in one line", async () => {
    const t = setup();
    t.service.saveRoomSet({ name: "flux", members: [{ canonical_path: t.repo, room_id: t.room.room_id }] });
    const run = (args: string[]) => handleUpCommand(t.runtime, parseCommand(["up", ...args, "--panes", "--agent", "human:operator"]),
      { env: t.env, homeDir: t.home, cwd: t.root });
    const refusal = "rooms up --panes moves one room at a time; saved sets are not supported. Run it in each room with --path DIR.";
    await expect(run(["flux"])).rejects.toThrow(refusal);
    await expect(run(["--set", "flux"])).rejects.toThrow(refusal);
    await expect(run([t.repo, t.other])).rejects.toThrow(refusal);
  });
});

describe("pane resume commands", () => {
  test("only Claude, Codex and OpenCode are verified; the others name why", () => {
    const verified = (["claude", "codex", "opencode", "grok", "antigravity"] as LaunchAgent[]).filter((agent) => paneResumeSupport(agent).verified);
    expect(verified).toEqual(["claude", "codex", "opencode"]);
    expect(paneStartArgs("claude", { resumeSessionId: "s1", model: "opus" })).toEqual(["--model", "opus", "--resume", "s1"]);
    expect(paneStartArgs("codex", { resumeSessionId: "s2" })).toEqual(["resume", "--no-daemon", "s2"]);
    expect(paneStartArgs("antigravity", { resumeSessionId: "s3" })).toEqual(["--conversation", "s3", "--prompt-interactive"]);
    expect(paneStartArgs("grok", { resumeSessionId: "s4" })).toEqual(["--resume", "s4"]);
    // Without a session the pane launch is exactly the ordinary one.
    expect(paneStartArgs("codex")).toEqual(["--no-daemon"]);
    expect(paneStartArgs("antigravity", { model: "m" })).toEqual(["--model", "m", "--prompt-interactive"]);
  });

  test("an OpenCode older than 2.4 cannot resume in a pane and fails the plan instead of starting fresh", () => {
    const t = setup();
    fs.writeFileSync(path.join(t.bin, "opencode"), "#!/bin/sh\necho 1.9.0\n", { mode: 0o755 });
    const herdr = new FakeHerdr();
    const plan = planWorkspaceLaunch({ agents: ["opencode"], context_path: t.repo, topology: "here",
      herdr: { pane_id: "w1:p1", workspace_id: "w1", tab_id: null } as never, runner: herdr.runner,
      room: { room_id: t.room.room_id, members: [] }, readStartTime: () => null, recover_stale_launches: true, skip_chat: true,
      agent_resume: { opencode: "ses_x" }, env: t.env, homeDir: t.home });
    expect(plan.status).toBe("blocked");
    expect(plan.checks).toContainEqual(expect.objectContaining({ name: "opencode resume", status: "failed" }));
  });

  test("the room line renders in chat", () => {
    const line = formatChatEvent({ event_seq: 1, event_id: "e", room_id: "r", turn_id: 1, event_type: "pane_handoff",
      from_agent_id: "human:operator", to_agent_id: null, handoff: null, reason: null, created_at: "2026-11-29T10:00:00.000Z",
      payload: { body: "codex moved from headless worker shrooms-codex to pane w1:p2 (same session)", delivery_hint: "normal" } } as never,
    { show_turn_events: false } as never);
    expect(JSON.stringify(line)).toContain("codex moved from headless worker shrooms-codex to pane w1:p2 (same session) · /who");
  });
});
