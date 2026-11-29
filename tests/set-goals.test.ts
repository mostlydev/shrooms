import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { TalkingStickService } from "../src/service.js";
import { isProtocolError } from "../src/errors.js";
import { deriveHumanCliIdentity } from "../src/identity.js";
import { runChatConsole } from "../src/cli/chat.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleGoalCommand, handleRoomCommand } from "../src/cli/room-admin.js";
import { handleHealthCommand } from "../src/cli/room-commands.js";
import { handleSetCommand } from "../src/cli/room-sets.js";
import type { Runtime } from "../src/cli/runtime.js";
import { readSetStatus, renderSetStatusText, setStatusReader, type SetStatusView } from "../src/cli/set-status.js";
import { renderSetPanel, setPanelKey, setPanelText, type SetPanel } from "../src/cli/set-panel.js";
import type { ChatFormatContext } from "../src/cli/chat-format.js";
import { openSqlite } from "../src/sqlite.js";
import type { SetGoalWithRollup } from "../src/types.js";

const dirs: string[] = [];
const services: TalkingStickService[] = [];

afterEach(() => {
  process.exitCode = undefined;
  while (services.length) {
    try { services.pop()!.close(); } catch { /* already closed */ }
  }
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

async function withEnv<T>(overrides: NodeJS.ProcessEnv, fn: () => Promise<T> | T): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function captureAsync(fn: () => Promise<void> | void): Promise<string> {
  const chunks: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  try { await fn(); } finally { stdout.mockRestore(); }
  return chunks.join("");
}

function createFixture() {
  const root = tempDir("tt-set-goals-");
  const dataDir = path.join(root, "data");
  const stateDir = path.join(root, "server-state");
  const home = path.join(root, "home");
  const workspaces = path.join(root, "workspaces");
  for (const dir of [dataDir, stateDir, home, workspaces]) fs.mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = { TALKING_STICK_DATA_DIR: dataDir, TT_SERVER_STATE_DIR: stateDir };

  const service = new TalkingStickService({ dataDir });
  services.push(service);
  const commands = new TalkingStickCommands(service);
  const runtime: Runtime = { commands, close: () => service.close() };

  const makeRepo = (name: string) => {
    const dir = path.join(workspaces, name);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir]);
    return dir;
  };
  const api = makeRepo("api");
  const ops = makeRepo("ops");
  const docs = makeRepo("docs");
  const outside = makeRepo("outside");

  const apiRoom = service.joinPath({ agent_id: "claude:api", context_path: api }).room_id;
  const opsRoom = service.joinPath({ agent_id: "codex:ops", context_path: ops }).room_id;
  const outsideRoom = service.joinPath({ agent_id: "claude:out", context_path: outside }).room_id;

  service.saveRoomSet({
    name: "flux",
    members: [
      { canonical_path: api, room_id: apiRoom },
      { canonical_path: ops, room_id: opsRoom },
      { canonical_path: docs, room_id: null }
    ]
  });

  return { root, dataDir, stateDir, home, workspaces, env, service, commands, runtime, api, ops, docs, outside, apiRoom, opsRoom, outsideRoom };
}

type Fixture = ReturnType<typeof createFixture>;

const runGoalCli = (f: Fixture, args: string[], agent = "human:test") =>
  withEnv(f.env, () => captureAsync(() => handleGoalCommand(f.runtime, parseCommand(["goal", ...args, "--agent", agent]))));

const plainContext: ChatFormatContext = { self_agent_id: "human:test", name_of: (id) => id, color: false, show_turn_events: false };

function fingerprint(file: string): string {
  const db = openSqlite(file, { readonly: true });
  try {
    const tables = db.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  } finally {
    db.close();
  }
}

describe("set goals (SG<N>)", () => {
  test("creates global SG<N> ids across sets, links room goals without set prefix, and computes deterministic rollups", async () => {
    const f = createFixture();
    f.service.saveRoomSet({
      name: "shared",
      members: [{ canonical_path: f.api, room_id: f.apiRoom }]
    });

    const sg1 = JSON.parse(await runGoalCli(f, [
      "add", "Ship synchronized release", "--done-when", "api and ops goals closed", "--set", "flux", "--json"
    ])) as SetGoalWithRollup;
    const sg2 = JSON.parse(await runGoalCli(f, [
      "add", "Secondary shared goal", "--done-when", "shared check green", "--set", "shared", "--json"
    ])) as SetGoalWithRollup;

    expect(sg1.goal_id).toBe("SG1");
    expect(sg2.goal_id).toBe("SG2");
    expect(sg1.set_name).toBe("flux");
    expect(sg2.set_name).toBe("shared");
    expect(sg1.rollup).toMatchObject({ total: 0, open: 0, done: 0, rooms_in_set: 3, rooms_with_goals: 0 });

    // api belongs to BOTH "flux" and "shared" — global SG1/SG2 needs no set prefix.
    const apiG1 = JSON.parse(await runGoalCli(f, [
      "add", "Ship API endpoint", "--done-when", "API tests pass", "--in", f.apiRoom, "--set-goal", "SG1", "--json"
    ]));
    const apiG2 = JSON.parse(await runGoalCli(f, [
      "add", "Shared check", "--done-when", "shared passes", "--in", f.apiRoom, "--set-goal=SG2", "--json"
    ]));
    const opsG1 = JSON.parse(await runGoalCli(f, [
      "add", "Roll out ops config", "--done-when", "canary green", "--in", f.opsRoom, "--set-goal", "SG1", "--json"
    ]));
    expect(apiG1.set_goal_id).toBe("SG1");
    expect(apiG2.set_goal_id).toBe("SG2");
    expect(opsG1.set_goal_id).toBe("SG1");

    // Close api G1 done: SG1 must NOT auto-close and must roll up 1/2 done, 1 open.
    await runGoalCli(f, ["close", "G1", "done", "API suite green", "--in", f.apiRoom, "--json"], "claude:api");

    // Global `goal show SG1` works without --set.
    const shown = JSON.parse(await runGoalCli(f, ["show", "SG1", "--json"])) as SetGoalWithRollup;
    expect(shown.status).toBe("open");
    expect(shown.rollup).toMatchObject({
      total: 2,
      done: 1,
      open: 1,
      failed: 0,
      withdrawn: 0,
      outside_set: 0,
      rooms_in_set: 3,
      rooms_with_goals: 2
    });
    expect(shown.rollup.children.map((child) => [child.room_name, child.goal_id, child.status, child.in_set])).toEqual([
      ["api", "G1", "done", true],
      ["ops", "G1", "open", true]
    ]);

    const showText = await runGoalCli(f, ["show", "SG1", "--text"]);
    expect(showText).toContain("Set goal SG1 (set flux · open · 1/2 done, 1 open)  Ship synchronized release");
    expect(showText).toContain("Rollup: 1/2 done, 1 open (2/3 set rooms with linked goals)");
    expect(showText).toContain("api G1 (done)  Ship API endpoint");
    expect(showText).toContain("evidence: API suite green");
    expect(showText).toContain("ops G1 (open)  Roll out ops config");

    // `goal list --set flux` returns only flux's set goals.
    const listed = JSON.parse(await runGoalCli(f, ["list", "--set", "flux", "--json"])) as { set: string; goals: SetGoalWithRollup[] };
    expect(listed.set).toBe("flux");
    expect(listed.goals.map((g) => g.goal_id)).toEqual(["SG1"]);

    // Room goal list/show displays `→ SG1`.
    const roomListText = await runGoalCli(f, ["list", "--all", "--in", f.apiRoom, "--text"]);
    expect(roomListText).toContain("G1 → SG1 (done)");
    expect(roomListText).toContain("G2 → SG2 (open)");
  });

  test("validates room membership and open set-goal state when linking with --set-goal", async () => {
    const f = createFixture();
    const sg = f.service.addSetGoal({
      set_name: "flux",
      agent_id: "human:test",
      brief: "Flux goal",
      completion_criterion: "done"
    });

    // Room outside the set is refused.
    await expect(runGoalCli(f, [
      "add", "Stray work", "--done-when", "done", "--in", f.outsideRoom, "--set-goal", sg.goal_id
    ])).rejects.toThrow(/is not in saved set "flux"/);

    // Invalid id syntax & nonexistent id are refused.
    await expect(runGoalCli(f, [
      "add", "Bad link", "--done-when", "done", "--in", f.apiRoom, "--set-goal", "G1"
    ])).rejects.toThrow(/Expected SG<number>/);
    await expect(runGoalCli(f, [
      "add", "Missing link", "--done-when", "done", "--in", f.apiRoom, "--set-goal", "SG99"
    ])).rejects.toThrow(/No set goal SG99/);

    // Cannot pass both --set and --in, or --set with --set-goal.
    await expect(runGoalCli(f, [
      "add", "Conflict", "--done-when", "done", "--set", "flux", "--in", f.apiRoom
    ])).rejects.toThrow(/either --set or --in/);
    await expect(runGoalCli(f, [
      "add", "Nested", "--done-when", "done", "--set", "flux", "--set-goal", sg.goal_id
    ])).rejects.toThrow(/cannot use --set-goal/);

    // --set is rejected on show/close; --set-goal is rejected outside add.
    await expect(runGoalCli(f, ["show", sg.goal_id, "--set", "flux"]))
      .rejects.toThrow(/--set is only used with goal add or goal list/);
    await expect(runGoalCli(f, ["close", sg.goal_id, "done", "ok", "--set", "flux"]))
      .rejects.toThrow(/--set is only used with goal add or goal list/);
    await expect(runGoalCli(f, ["list", "--in", f.apiRoom, "--set-goal", sg.goal_id]))
      .rejects.toThrow(/--set-goal is only used with goal add/);
    await expect(runGoalCli(f, ["show", "G1", "--in", f.apiRoom, "--set-goal", sg.goal_id]))
      .rejects.toThrow(/--set-goal is only used with goal add/);
    await expect(runGoalCli(f, ["close", "G1", "done", "ok", "--in", f.apiRoom, "--set-goal", sg.goal_id]))
      .rejects.toThrow(/--set-goal is only used with goal add/);

    // Closed set goal refuses new links.
    f.service.closeSetGoal({ goal_id: sg.goal_id, agent_id: "human:test", status: "done", evidence: "complete" });
    await expect(runGoalCli(f, [
      "add", "Late link", "--done-when", "done", "--in", f.apiRoom, "--set-goal", sg.goal_id
    ])).rejects.toThrow(/SG1 is already done/);
  });

  test("closing a set goal refuses open children by default, closes with --force surfacing them, and never auto-closes", async () => {
    const f = createFixture();
    f.service.addSetGoal({ set_name: "flux", agent_id: "human:test", brief: "Ship S4", completion_criterion: "all green" });
    f.service.addGoal({ room_id: f.apiRoom, agent_id: "human:test", brief: "API task", completion_criterion: "done", set_goal_id: "SG1" });
    f.service.addGoal({ room_id: f.opsRoom, agent_id: "human:test", brief: "Ops task", completion_criterion: "done", set_goal_id: "SG1" });
    f.service.closeGoal({ room_id: f.apiRoom, agent_id: "claude:api", goal_id: "G1", status: "done", evidence: "api green" });

    // Refuses by default when ops G1 is still open, naming the open child.
    let refusal: unknown;
    try {
      await runGoalCli(f, ["close", "SG1", "done", "Trying early"]);
    } catch (error) {
      refusal = error;
    }
    expect(isProtocolError(refusal) && refusal.code).toBe("target_active");
    expect((refusal as Error).message).toContain("ops G1");
    expect((refusal as Error).message).toContain("--force");
    expect(f.service.getSetGoal({ goal_id: "SG1" }).status).toBe("open");

    // Non-member outsider cannot close a set goal.
    await expect(runGoalCli(f, ["close", "SG1", "withdrawn", "nope", "--force"], "claude:stranger"))
      .rejects.toThrow(/Only an operator, set-goal creator, room member, or designated keeper/);

    // --force closes the set goal, surfaces still-open ops G1, and leaves ops G1 open.
    const forcedText = await runGoalCli(f, ["close", "SG1", "withdrawn", "Superseded by v2", "--force", "--text"]);
    expect(forcedText).toContain("SG1 (set flux · withdrawn · 1/2 done, 1 open)");
    expect(forcedText).toContain("Superseded by v2");
    expect(forcedText).toContain("Note: 1 room goal remains open (left untouched): ops G1");
    expect(f.service.getGoal({ room_id: f.opsRoom, goal_id: "G1" }).status).toBe("open");

    // Idempotent re-close with same status + evidence succeeds; conflicting status fails.
    const idempotent = JSON.parse(await runGoalCli(f, ["close", "SG1", "withdrawn", "Superseded by v2", "--json"])) as SetGoalWithRollup;
    expect(idempotent.status).toBe("withdrawn");
    await expect(runGoalCli(f, ["close", "SG1", "done", "Actually done"])).rejects.toThrow(/SG1 is already withdrawn/);

    // Closing all child goals on a new SG2 still never auto-closes SG2.
    f.service.addSetGoal({ set_name: "flux", agent_id: "human:test", brief: "Second goal", completion_criterion: "done" });
    f.service.addGoal({ room_id: f.apiRoom, agent_id: "human:test", brief: "Subtask", completion_criterion: "done", set_goal_id: "SG2" });
    f.service.closeGoal({ room_id: f.apiRoom, agent_id: "claude:api", goal_id: "G2", status: "done", evidence: "done" });
    expect(f.service.getSetGoal({ goal_id: "SG2" }).status).toBe("open");
    await runGoalCli(f, ["close", "SG2", "done", "All rooms done", "--json"]);
    expect(f.service.getSetGoal({ goal_id: "SG2" }).status).toBe("done");
  });

  test("refuses set removal with open set goals, preserves closed set goals and links after removal, and isolates recreated sets of the same name", async () => {
    const f = createFixture();
    f.service.addSetGoal({ set_name: "flux", agent_id: "human:test", brief: "Original flux goal", completion_criterion: "done" });
    f.service.addGoal({ room_id: f.apiRoom, agent_id: "human:test", brief: "Original API work", completion_criterion: "done", set_goal_id: "SG1" });
    f.service.closeGoal({ room_id: f.apiRoom, agent_id: "claude:api", goal_id: "G1", status: "done", evidence: "original proof" });

    // Removing set while SG1 is open refuses and names SG1.
    let removeErr: unknown;
    try {
      handleSetCommand(f.runtime, parseCommand(["set", "remove", "flux"]));
    } catch (error) {
      removeErr = error;
    }
    expect(isProtocolError(removeErr) && removeErr.code).toBe("target_active");
    expect((removeErr as Error).message).toContain("SG1");
    expect(f.service.getRoomSet("flux")).not.toBeNull();

    // Close SG1, then remove the set: succeeds, preserves SG1 + room goal + evidence.
    f.service.closeSetGoal({ goal_id: "SG1", agent_id: "human:test", status: "done", evidence: "flux v1 shipped" });
    expect(f.service.removeRoomSet("flux")).toBe(true);
    expect(f.service.getRoomSet("flux")).toBeNull();

    const oldSg1 = f.service.getSetGoal({ goal_id: "SG1" });
    expect(oldSg1.set_removed_at).not.toBeNull();
    expect(oldSg1.evidence).toBe("flux v1 shipped");
    expect(oldSg1.rollup.children).toHaveLength(1);
    expect(oldSg1.rollup.children[0]).toMatchObject({ room_id: f.apiRoom, goal_id: "G1", evidence: "original proof", in_set: false });
    expect(f.service.getGoal({ room_id: f.apiRoom, goal_id: "G1" })).toMatchObject({ set_goal_id: "SG1", evidence: "original proof" });
    expect(await runGoalCli(f, ["show", "SG1", "--text"])).toContain("SG1 (set flux, removed · done");

    // Recreate a brand-new set named "flux": starts clean, gets SG2, and old api G1 does NOT attach to SG2!
    f.service.saveRoomSet({
      name: "flux",
      members: [{ canonical_path: f.api, room_id: f.apiRoom }]
    });
    expect(f.service.listSetGoals({ set_name: "flux", all: true })).toEqual([]);
    const newSg = f.service.addSetGoal({ set_name: "flux", agent_id: "human:test", brief: "Recreated flux goal", completion_criterion: "done" });
    expect(newSg.goal_id).toBe("SG2");
    expect(newSg.rollup.children).toEqual([]);
    expect(f.service.getGoal({ room_id: f.apiRoom, goal_id: "G1" }).set_goal_id).toBe("SG1");
  });

  test("re-saving a set without a room keeps linked room goals and marks them room no longer in set in rollups", async () => {
    const f = createFixture();
    f.service.addSetGoal({ set_name: "flux", agent_id: "human:test", brief: "Keep history", completion_criterion: "done" });
    f.service.addGoal({ room_id: f.apiRoom, agent_id: "human:test", brief: "API part", completion_criterion: "done", set_goal_id: "SG1" });
    f.service.addGoal({ room_id: f.opsRoom, agent_id: "human:test", brief: "Ops part", completion_criterion: "done", set_goal_id: "SG1" });

    // Re-save flux without ops.
    f.service.saveRoomSet({
      name: "flux",
      members: [{ canonical_path: f.api, room_id: f.apiRoom }]
    });

    const shown = f.service.getSetGoal({ goal_id: "SG1" });
    expect(shown.rollup).toMatchObject({ total: 2, open: 2, outside_set: 1, rooms_in_set: 1, rooms_with_goals: 1 });
    expect(shown.rollup.children.map((c) => [c.room_name, c.goal_id, c.in_set])).toEqual([
      ["api", "G1", true],
      ["ops", "G1", false]
    ]);

    const showText = await runGoalCli(f, ["show", "SG1", "--text"]);
    expect(showText).toContain("0/2 done, 2 open, 1 outside set");
    expect(showText).toContain("ops G1 (open, room no longer in set)  Ops part");

    // Adding a NEW goal in dropped room ops with --set-goal SG1 is refused.
    expect(() => f.service.addGoal({
      room_id: f.opsRoom,
      agent_id: "human:test",
      brief: "New ops part",
      completion_criterion: "done",
      set_goal_id: "SG1"
    })).toThrow(/is not in saved set "flux"/);

    // Status view and /set panel surface the outside-set marker cleanly too.
    const view = readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!, { kind: "none" });
    expect(renderSetStatusText(view)).toContain("ops G1 (open, room no longer in set) · Ops part");
    const panelLines = renderSetPanel({ mode: "view", view, selected: 0, notice: null, picked: false }, 15, 99, plainContext);
    expect(panelLines.join("\n")).toContain("SG1 · 0/2 done, 2 open, 1 outside set · Keep history");
  });

  test("rooms status <set>, chat /set panel, chat /goals, and tt room brief show set goals and → SG<N> links without writing", async () => {
    const f = createFixture();
    f.service.addSetGoal({ set_name: "flux", agent_id: "human:test", brief: "Ship S4 rollup", completion_criterion: "verified" });
    f.service.addGoal({ room_id: f.apiRoom, agent_id: "human:test", brief: "API piece", completion_criterion: "green", set_goal_id: "SG1" });
    f.service.closeGoal({ room_id: f.apiRoom, agent_id: "claude:api", goal_id: "G1", status: "done", evidence: "API green" });
    f.service.addGoal({ room_id: f.apiRoom, agent_id: "human:test", brief: "Unlinked cleanup", completion_criterion: "clean" });
    f.service.addGoal({ room_id: f.opsRoom, agent_id: "human:test", brief: "Ops piece", completion_criterion: "green", set_goal_id: "SG1" });

    // rooms status flux is read-only and prints set_goals + rollup + → SG1.
    const roomsDb = path.join(f.dataDir, "rooms.sqlite");
    const before = fingerprint(roomsDb);
    const statusJsonOut = await withEnv(f.env, () => captureAsync(() =>
      handleHealthCommand(f.runtime, parseCommand(["status", "flux", "--json", "--agent", "human:test"]))
    ));
    const statusTextOut = await withEnv(f.env, () => captureAsync(() =>
      handleHealthCommand(f.runtime, parseCommand(["status", "flux", "--text", "--agent", "human:test"]))
    ));
    expect(fingerprint(roomsDb)).toBe(before);

    const view = JSON.parse(statusJsonOut) as SetStatusView;
    expect(view.set_goals).toHaveLength(1);
    expect(view.set_goals[0].goal_id).toBe("SG1");
    expect(view.summary.open_set_goals).toBe(1);
    expect(statusTextOut).toContain("· 1 set goal");
    expect(statusTextOut).toContain("Set goals: 1 open");
    expect(statusTextOut).toContain("SG1 · 1/2 done, 1 open · Ship S4 rollup");
    expect(statusTextOut).toContain("api G1 (done) · API piece");
    expect(statusTextOut).toContain("ops G1 (open) · Ops piece");
    expect(statusTextOut).toContain("G1 → SG1 · Ops piece");

    // Chat /set panel: wide, narrow (54 cols), and very short (height 4).
    const wide = renderSetPanel({ mode: "view", view, selected: 1, notice: null, picked: false }, 20, 99, plainContext);
    expect(wide[0]).toContain("1 set goal");
    expect(wide[1]).toBe("Keeper: no keeper approved");
    expect(wide[2]).toBe("  SG1 · 1/2 done, 1 open · Ship S4 rollup");
    expect(wide).toContain("     G1 → SG1 · Ops piece");

    const narrow = renderSetPanel({ mode: "view", view, selected: 1, notice: null, picked: false }, 20, 54, plainContext);
    expect(narrow[0]).toBe("Set flux · 2/3 open · 2 live · 0 held · 0 blockers");
    expect(narrow[0].length).toBeLessThanOrEqual(54);
    expect(narrow[2]).toBe("  SG1 · 1/2 done · Ship S4 rollup");

    const short = renderSetPanel({ mode: "view", view, selected: 1, notice: null, picked: false }, 5, 54, plainContext);
    expect(short).toHaveLength(5);
    expect(short[0]).toContain("Set flux");
    expect(short[1]).toBe("Keeper: no keeper approved");
    expect(short[2]).toBe("  SG1 · 1/2 done · Ship S4 rollup");
    expect(short[3]).toContain("› 2. ops");

    // tt room brief shows G1 → SG1 in Open goals and recent goal events.
    const opsBrief = await withEnv(f.env, () => captureAsync(() =>
      handleRoomCommand(f.runtime, parseCommand(["room", "brief", f.opsRoom, "--text", "--agent", "human:test"]))
    ));
    expect(opsBrief).toContain("G1 → SG1 · opened");
    expect(opsBrief).toContain("G1 → SG1 · Ops piece");

    // Chat /goals and /goals all show → SG1 on linked goals.
    const chatTranscript = async (contextPath: string, typed: string) => {
      const input = new PassThrough();
      const output = new PassThrough();
      let transcript = "";
      output.on("data", (chunk) => { transcript += chunk.toString("utf8"); });
      const identity = deriveHumanCliIdentity({ username: "test", sessionKind: "human_chat" });
      await withEnv({ ...f.env, HOME: f.home }, async () => {
        const run = runChatConsole({
          runtime: f.runtime, identity, context_path: contextPath, input, output,
          terminal: false, color: false, history: 10, show_turn_events: false, poll_ms: 5
        });
        input.write(typed);
        input.end();
        await run;
      });
      return transcript;
    };

    const opsChat = await chatTranscript(f.ops, "/goals\n/quit\n");
    expect(opsChat).toContain("Open goals (1):");
    expect(opsChat).toContain("G1 → SG1 (open) · Ops piece");

    const apiChat = await chatTranscript(f.api, "/goals\n/goals all\n/quit\n");
    expect(apiChat).toContain("Open goals (1):");
    expect(apiChat).toContain("G2 (open) · Unlinked cleanup");
    expect(apiChat).toContain("Goals (2):");
    expect(apiChat).toContain("G1 → SG1 (done) · API piece");
  });

  test("preserves closed linked child evidence across sole-member leave and idle room purge", () => {
    const root = tempDir("tt-set-goals-archive-");
    const dataDir = path.join(root, "data");
    const api = path.join(root, "api");
    const ops = path.join(root, "ops");
    for (const dir of [dataDir, api, ops]) fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", api]);
    execFileSync("git", ["init", "-q", ops]);

    let nowMs = Date.parse("2026-11-29T10:00:00.000Z");
    const service = new TalkingStickService({ dataDir, now: () => new Date(nowMs) });
    services.push(service);

    const apiRoom = service.joinPath({ agent_id: "claude:sole", context_path: api }).room_id;
    const opsRoom = service.joinPath({ agent_id: "codex:idle", context_path: ops }).room_id;
    service.saveRoomSet({
      name: "flux",
      members: [
        { canonical_path: api, room_id: apiRoom },
        { canonical_path: ops, room_id: opsRoom }
      ]
    });
    service.addSetGoal({ set_name: "flux", agent_id: "human:test", brief: "Survive room cleanup", completion_criterion: "evidence kept" });
    service.addGoal({ room_id: apiRoom, agent_id: "claude:sole", brief: "Sole-member task", completion_criterion: "done", set_goal_id: "SG1" });
    service.closeGoal({ room_id: apiRoom, agent_id: "claude:sole", goal_id: "G1", status: "done", evidence: "sole-member proof" });

    // Sole member leaves api -> path_rooms row is deleted, yet SG1 retains the archived child + evidence!
    service.leaveRoom({ room_id: apiRoom, agent_id: "claude:sole" });
    expect(service.listRooms({ read_only: true }).rooms.some((r) => r.room_id === apiRoom)).toBe(false);

    const afterLeave = service.getSetGoal({ goal_id: "SG1" });
    expect(afterLeave.rollup).toMatchObject({ total: 1, done: 1, open: 0, outside_set: 0, rooms_in_set: 2, rooms_with_goals: 1 });
    expect(afterLeave.rollup.children).toEqual([
      expect.objectContaining({ room_id: apiRoom, room_name: "api", goal_id: "G1", status: "done", evidence: "sole-member proof", in_set: true })
    ]);

    // Link ops G1, close it, then trigger idle-room purge far in the future.
    service.addGoal({ room_id: opsRoom, agent_id: "codex:idle", brief: "Idle room task", completion_criterion: "done", set_goal_id: "SG1" });
    service.closeGoal({ room_id: opsRoom, agent_id: "codex:idle", goal_id: "G1", status: "done", evidence: "idle-purge proof" });
    nowMs += 40 * 24 * 60 * 60 * 1000;
    service.listRooms({});
    expect(service.listRooms({ read_only: true }).rooms.some((r) => r.room_id === opsRoom)).toBe(false);

    const afterPurge = service.getSetGoal({ goal_id: "SG1" });
    expect(afterPurge.rollup).toMatchObject({ total: 2, done: 2, open: 0, rooms_in_set: 2, rooms_with_goals: 2 });
    expect(afterPurge.rollup.children.map((c) => [c.room_name, c.status, c.evidence, c.in_set])).toEqual([
      ["api", "done", "sole-member proof", true],
      ["ops", "done", "idle-purge proof", true]
    ]);

    // Reopening api and adding another linked goal still counts api once in rooms_with_goals.
    const reopenedApi = service.joinPath({ agent_id: "claude:new", context_path: api }).room_id;
    service.addGoal({ room_id: reopenedApi, agent_id: "claude:new", brief: "Follow-up API task", completion_criterion: "done", set_goal_id: "SG1" });
    const afterReopen = service.getSetGoal({ goal_id: "SG1" });
    expect(afterReopen.rollup).toMatchObject({ total: 3, done: 2, open: 1, rooms_in_set: 2, rooms_with_goals: 2 });
  });

  test("narrow-height /set panel with many open set goals keeps a usable room viewport, shows explicit overflow, and opens all goals with g", () => {
    const f = createFixture();
    for (let i = 1; i <= 5; i++) {
      f.service.addSetGoal({
        set_name: "flux",
        agent_id: "human:test",
        brief: `Set goal number ${i}`,
        completion_criterion: `criterion ${i}`
      });
    }
    f.service.addGoal({ room_id: f.apiRoom, agent_id: "human:test", brief: "API task", completion_criterion: "done", set_goal_id: "SG1" });
    f.service.addBlocker({ room_id: f.apiRoom, agent_id: "claude:api", body: "Need decision on API" });

    const view = readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!, { kind: "none" });
    const panel: SetPanel = { mode: "view", view, selected: 0, notice: null, picked: false };

    // At height 9, width 60: the keeper line, then 2 rows for goals (SG1 + overflow), leaving 4 full rows for the selected room (header, members, goal, blocker).
    const lines = renderSetPanel(panel, 9, 60, plainContext);
    expect(lines).toHaveLength(9);
    expect(lines[0]).toBe("Set flux · 2/3 open · 2 live · 0 held · 1 blocker");
    expect(lines[1]).toBe("Keeper: no keeper approved");
    expect(lines[2]).toContain("SG1 · 0/1 done · Set goal number 1");
    expect(lines[3]).toContain("+4 more set goals · g view all · rooms goal list --set flux");
    expect(lines[4]).toContain("› 1. api");
    expect(lines.some((line) => line.includes("G1 → SG1 · API task"))).toBe(true);
    expect(lines.some((line) => line.includes("B1 · Need decision on API"))).toBe(true);
    expect(lines.at(-1)).toContain("g goals");

    // Pressing `g` opens the scrollable set-goals view and reaches SG5; Esc returns to rooms without closing.
    expect(setPanelText(panel, "g")).toBe(true);
    expect(panel.goalsView).toBe(true);
    for (let step = 0; step < 4; step++) setPanelKey(panel, "down");
    const goalsLines = renderSetPanel(panel, 8, 60, plainContext);
    expect(goalsLines[0]).toBe("Set flux · Set goals (5 open)");
    expect(goalsLines.some((line) => line.includes("› SG5 · 0 linked · Set goal number 5"))).toBe(true);
    expect(goalsLines.some((line) => line.includes("done when: criterion 5"))).toBe(true);
    expect(goalsLines.at(-1)).toBe("↑↓ select · g/Esc back to rooms");

    expect(setPanelKey(panel, "escape")).toEqual({ kind: "none" });
    expect(panel.goalsView).toBe(false);
    expect(setPanelKey(panel, "escape")).toEqual({ kind: "close" });
  });
});
