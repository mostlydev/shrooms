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
import { handleHealthCommand } from "../src/cli/room-commands.js";
import { handleSetCommand, statusSetTarget } from "../src/cli/room-sets.js";
import type { Runtime } from "../src/cli/runtime.js";
import { readSetStatus, renderSetStatusText, setStatusReader, stickLabel, type SetStatusView } from "../src/cli/set-status.js";
import { refreshSetPanelView, renderSetPanel, setPanelKey, setRoomTarget, type SetPanel } from "../src/cli/set-panel.js";
import { themeStyle } from "../src/cli/theme.js";
import { openSqlite } from "../src/sqlite.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { ServerStore, type HoldReason } from "../src/server/state.js";
import type { ChatFormatContext } from "../src/cli/chat-format.js";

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

function capture(fn: () => void): string {
  const chunks: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  try { fn(); } finally { stdout.mockRestore(); }
  return chunks.join("");
}

const AT = "2026-11-01T10:00:00.000Z";

/**
 * Set "flux": api is open with claude:fixture holding the stick, one goal and
 * one blocker; ops is open with a held and a stopped worker; docs is a folder
 * whose room is not open yet.
 */
function createFixture() {
  const root = tempDir("tt-set-status-");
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

  return { root, dataDir, stateDir, home, workspaces, env, service, commands, runtime, makeRepo, api, ops, docs };
}

type Fixture = ReturnType<typeof createFixture>;

async function seedFlux(f: Fixture): Promise<{ apiRoom: string; opsRoom: string }> {
  const agent_id = "claude:fixture";
  const { room_id } = f.service.joinPath({ agent_id, context_path: f.api });
  await f.service.waitForTurn({ agent_id, room_id, max_wait_ms: 0, auto_claim: true, allow_solo_claim: true });
  f.service.addGoal({ room_id, agent_id, brief: "Ship the set view", completion_criterion: "it shows every room" });
  f.service.addBlocker({ room_id, agent_id, body: "Sort held workers first?\nSecond line." });
  const opsRoom = f.service.openRoom({ context_path: f.ops }).room_id;
  f.service.saveRoomSet({
    name: "flux",
    members: [
      { canonical_path: f.api, room_id },
      { canonical_path: f.ops, room_id: opsRoom },
      { canonical_path: f.docs, room_id: null }
    ]
  });
  return { apiRoom: room_id, opsRoom };
}

function withStore(f: Fixture, fn: (store: ServerStore) => void): void {
  const serverRoot = prepareServerRoot(f.dataDir, f.env);
  const store = new ServerStore(serverPaths(serverRoot.dir).database);
  try { fn(store); } finally { store.close(); }
}

function addWorker(store: ServerStore, workerId: string, cwd: string, harness: "claude" | "codex" = "claude"): void {
  store.addWorker({
    worker_id: workerId, harness, cwd, env: [],
    permissions: harness === "claude" ? { harness, mode: "default" } : { harness, sandbox: "workspace-write", approval: "on-request" }
  }, "human:test", AT);
}

function seedOpsWorkers(f: Fixture): void {
  withStore(f, (store) => {
    addWorker(store, "ops-claude", f.ops);
    store.hold("ops-claude", "crash_loop", AT);
    addWorker(store, "ops-codex", f.ops, "codex");
    store.setDesired("ops-codex", "stopped", "human:test", AT);
  });
}

/** ops gains a running worker and a held one whose folder is gone; docs, whose room is not open, a held one. */
function seedStaleWorkers(f: Fixture): void {
  const gone = path.join(f.ops, "gone");
  fs.mkdirSync(gone);
  withStore(f, (store) => {
    addWorker(store, "ops-ok", f.ops);
    addWorker(store, "ops-gone", gone);
    store.hold("ops-gone", "auth_required", AT);
    addWorker(store, "docs-held", f.docs);
    store.hold("docs-held", "crash_loop", AT);
  });
  fs.rmSync(gone, { recursive: true });
}

const runStatus = (f: Fixture, args: string[]) => withEnv(f.env, () =>
  capture(() => handleHealthCommand(f.runtime, parseCommand(["status", ...args, "--agent", "human:test"]))));

const statusJson = async (f: Fixture, args: string[]) => JSON.parse(await runStatus(f, [...args, "--json"])) as SetStatusView;

/** Every row of every table, so any write shows up. */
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

const plainContext: ChatFormatContext = { self_agent_id: "human:test", name_of: (id) => id, color: false, show_turn_events: false };

describe("rooms status <set>", () => {
  test("shows each room of the set in saved order: open with stick, goal and blocker; held and stopped workers; not open yet", async () => {
    const f = createFixture();
    const { apiRoom, opsRoom } = await seedFlux(f);
    seedOpsWorkers(f);

    const view = await statusJson(f, ["flux"]);
    expect(view.kind).toBe("set_status");
    expect(view.set).toBe("flux");
    expect(view.rooms.map((room) => [room.name, room.state, room.room_id])).toEqual([
      ["api", "open", apiRoom], ["ops", "open", opsRoom], ["docs", "not_open", null]
    ]);
    const [api, ops, docs] = view.rooms;
    expect(api.stick.owner).toBe("claude:fixture");
    expect(api.members).toEqual([expect.objectContaining({ agent_id: "claude:fixture", kind: "agent", harness: "claude", live: true })]);
    expect(api.goals).toEqual([expect.objectContaining({ goal_id: "G1", brief: "Ship the set view", status: "open" })]);
    expect(api.blockers).toEqual([expect.objectContaining({ blocker_id: "B1", body: "Sort held workers first?\nSecond line." })]);
    expect(api.workers).toEqual([]);
    expect(ops.stick.owner).toBeNull();
    expect(ops.workers).toEqual([
      expect.objectContaining({ worker_id: "ops-claude", harness: "claude", desired: "running", hold_reason: "crash_loop",
        state: "held: crash_loop", remedy: "tt server resume ops-claude" }),
      expect.objectContaining({ worker_id: "ops-codex", harness: "codex", desired: "stopped", hold_reason: null, state: "stopped" })
    ]);
    expect(docs).toMatchObject({ folder_exists: true, members: [], goals: [], blockers: [], workers: [] });
    expect(view.workers_problem).toBeNull();
    expect(view.summary).toEqual({ rooms_total: 3, rooms_open: 2, agents_live: 1, workers: 2, workers_running: 0, workers_held: 1,
      workers_stale: 0, workers_folder_missing: 0, open_set_goals: 0, open_goals: 1, open_blockers: 1 });

    const text = await runStatus(f, ["flux", "--text"]);
    expect(text).toContain("Set flux · 2/3 rooms open · 1 agent live · 0 workers running · 1 held · 1 open blocker");
    expect(text).toContain(`1. api  ${f.api}\n   room: ${apiRoom} · open\n   stick: claude:fixture`);
    expect(text).toContain("     G1 · Ship the set view");
    expect(text).toContain("     B1 · Sort held workers first? Second line.");
    expect(text).toContain("     ops-claude (claude) · desired running · no generation · held: crash_loop\n       fix: tt server resume ops-claude");
    expect(text).toContain("     ops-codex (codex) · desired stopped · no generation · stopped");
    expect(text).toContain(`3. docs  ${f.docs}\n   room: none · not open yet`);
    expect(text.indexOf("1. api")).toBeLessThan(text.indexOf("2. ops"));
    expect(text.indexOf("2. ops")).toBeLessThan(text.indexOf("3. docs"));
    expect(process.exitCode).toBeUndefined();
  });

  test("matches a member saved without a room id to the room later opened at its path", async () => {
    const f = createFixture();
    await seedFlux(f);
    const docsRoom = f.commands.openRoom({ context_path: f.docs }).room_id;
    expect(f.commands.getRoomSet("flux")!.members[2].room_id).toBeNull();
    const view = await statusJson(f, ["--set", "flux"]);
    expect(view.rooms[2]).toMatchObject({ state: "open", room_id: docsRoom });
  });

  test.each<[HoldReason, string]>([
    ["bootstrap_failed", "tt server restart w-hold --fresh"],
    ["auth_required", "sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w-hold"],
    ["wrong_auth_mode", "sign in to claude with a subscription (not an API key or another provider); after signing in, run tt server resume w-hold"],
    ["resume_failed", "tt server restart w-hold --fresh"],
    ["crash_loop", "tt server resume w-hold"],
    ["folder_missing", "restore the folder; the server starts it again"]
  ])("a worker held for %s shows its first repair step", async (reason, remedy) => {
    const f = createFixture();
    await seedFlux(f);
    withStore(f, (store) => {
      addWorker(store, "w-hold", f.ops);
      store.hold("w-hold", reason, AT);
    });
    const view = await statusJson(f, ["flux"]);
    expect(view.rooms[1].workers).toEqual([expect.objectContaining({ worker_id: "w-hold", hold_reason: reason, remedy })]);
    expect(await runStatus(f, ["flux", "--text"])).toContain(`held: ${reason}\n       fix: ${remedy}`);
  });

  test("an unreadable roster still shows rooms, members, goals and blockers, says so once, and exits 0", async () => {
    const f = createFixture();
    await seedFlux(f);
    seedOpsWorkers(f);
    const database = serverPaths(prepareServerRoot(f.dataDir, f.env).dir).database;
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(database + suffix, { force: true });
    fs.writeFileSync(database, "not a database");

    const view = await statusJson(f, ["flux"]);
    expect(view.workers_problem).toBe("Headless workers could not be read. Server database is unreadable; see tt server status.");
    expect(view.rooms.map((room) => room.workers)).toEqual([null, null, null]);
    expect(view.rooms[0].blockers).toHaveLength(1);
    expect(view.summary).toMatchObject({ workers: null, workers_held: null, open_blockers: 1 });
    const text = await runStatus(f, ["flux", "--text"]);
    expect(text.split("\n").filter((line) => line.includes("could not be read"))).toHaveLength(1);
    expect(text).toContain("stick: claude:fixture");
    expect(text).toContain("workers unknown");
    expect(process.exitCode).toBeUndefined();
  });

  test("a roster that needs migration names tt server migrate", async () => {
    const f = createFixture();
    await seedFlux(f);
    const set = f.commands.getRoomSet("flux")!;
    const view = readSetStatus(setStatusReader(f.commands), set, { kind: "needs_migration" });
    expect(view.workers_problem).toBe("Headless workers could not be read. Server state must move first: stop the server, then run tt server migrate.");
    expect(renderSetStatusText(view)).toContain("tt server migrate");
    expect(view.rooms[0].stick.owner).toBe("claude:fixture");
  });

  test("a folder removed from disk reads as missing and Enter in chat has nowhere to go", async () => {
    const f = createFixture();
    await seedFlux(f);
    fs.rmSync(f.docs, { recursive: true, force: true });
    const view = await statusJson(f, ["flux"]);
    expect(view.rooms[2]).toMatchObject({ state: "missing", folder_exists: false, room_id: null });
    expect(await runStatus(f, ["flux", "--text"])).toContain("room: none · folder missing on disk");
    expect(setRoomTarget(view.rooms[2])).toEqual({ kind: "none" });
  });

  test("the same state renders the same bytes", async () => {
    const f = createFixture();
    await seedFlux(f);
    seedOpsWorkers(f);
    expect(await runStatus(f, ["flux", "--json"])).toBe(await runStatus(f, ["flux", "--json"]));
    expect(await runStatus(f, ["flux", "--text"])).toBe(await runStatus(f, ["flux", "--text"]));
  });

  test("writes nothing and never opens the not-open room", async () => {
    const f = createFixture();
    await seedFlux(f);
    seedOpsWorkers(f);
    const roomsDb = path.join(f.dataDir, "rooms.sqlite");
    const serverDb = serverPaths(prepareServerRoot(f.dataDir, f.env).dir).database;
    expect(fs.existsSync(roomsDb)).toBe(true);
    const before = [fingerprint(roomsDb), fingerprint(serverDb)];
    await runStatus(f, ["flux", "--json"]);
    await runStatus(f, ["flux", "--text"]);
    expect([fingerprint(roomsDb), fingerprint(serverDb)]).toEqual(before);
    expect(f.commands.listRooms({ read_only: true }).rooms.some((room) => room.canonical_path === f.docs)).toBe(false);
  });

  test("the built CLI writes nothing either", async () => {
    const f = createFixture();
    await seedFlux(f);
    seedOpsWorkers(f);
    const roomsDb = path.join(f.dataDir, "rooms.sqlite");
    const serverDb = serverPaths(prepareServerRoot(f.dataDir, f.env).dir).database;
    const before = [fingerprint(roomsDb), fingerprint(serverDb)];
    const mtimes = () => fs.readdirSync(f.dataDir).filter((name) => name.includes(".sqlite"))
      .map((name) => [name, fs.statSync(path.join(f.dataDir, name)).mtimeMs]);
    const filesBefore = mtimes();
    const cli = path.resolve("dist/cli.js");
    const out = execFileSync(process.execPath, [cli, "status", "flux", "--json"], {
      cwd: f.workspaces, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: f.home, ...f.env, TALKING_STICK_DISABLE_SKILL_SYNC: "1", TT_NO_AUTO_UPDATE: "1", TT_HARNESS_AGENT_ID: "human:test" }
    });
    expect((JSON.parse(out) as SetStatusView).rooms.map((room) => room.state)).toEqual(["open", "open", "not_open"]);
    expect([fingerprint(roomsDb), fingerprint(serverDb)]).toEqual(before);
    expect(mtimes()).toEqual(filesBefore);
  });
});

describe("tt status target selection", () => {
  test("only a saved set name or --set selects the set view; paths and other words keep the room card", async () => {
    const f = createFixture();
    await seedFlux(f);
    const target = (args: string[]) => statusSetTarget(f.runtime, parseCommand(["status", ...args]), f.workspaces);
    expect(target([])).toBeNull();
    expect(target([f.api])).toBeNull();
    expect(target(["./flux"])).toBeNull();
    expect(target(["api"])).toBeNull();
    expect(target(["nope"])).toBeNull();
    expect(target(["flux"])?.name).toBe("flux");
    expect(target(["--set", "flux"])?.name).toBe("flux");
    expect(() => target(["--set", "nope"])).toThrow(/No saved set named "nope"/);
    expect(() => target(["flux", "--all"])).toThrow(/--all applies to a single room/);
  });

  test("refuses a name that is both a saved set and a directory, and --set picks the set", async () => {
    const f = createFixture();
    await seedFlux(f);
    fs.mkdirSync(path.join(f.workspaces, "flux"));
    let error: unknown;
    try {
      statusSetTarget(f.runtime, parseCommand(["status", "flux"]), f.workspaces);
    } catch (caught) { error = caught; }
    expect(isProtocolError(error) && error.code).toBe("ambiguous_target");
    expect((error as Error).message).toContain("Use ./flux for the folder or --set flux for the set.");
    expect(statusSetTarget(f.runtime, parseCommand(["status", "--set", "flux"]), f.workspaces)?.name).toBe("flux");
  });

  test("rooms set show points at the live view", async () => {
    const f = createFixture();
    await seedFlux(f);
    const text = capture(() => handleSetCommand(f.runtime, parseCommand(["set", "show", "flux", "--text"])));
    expect(text.trimEnd().split("\n").at(-1)).toBe("Live view: rooms status flux");
  });
});

describe("chat /set panel", () => {
  async function fluxView(): Promise<{ f: Fixture; view: SetStatusView; apiRoom: string; opsRoom: string }> {
    const f = createFixture();
    const rooms = await seedFlux(f);
    seedOpsWorkers(f);
    const view = await withEnv(f.env, () => readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!,
      { kind: "ready", daemon: "running", workers: [] }));
    return { f, view, ...rooms };
  }

  test("held, stale and folder-missing workers are counted apart from running ones in text, JSON and the /set panel", async () => {
    const f = createFixture();
    await seedFlux(f);
    seedStaleWorkers(f);

    const view = await statusJson(f, ["flux"]);
    expect(view.summary).toMatchObject({ workers: 3, workers_running: 1, workers_held: 2, workers_stale: 2, workers_folder_missing: 1 });
    const [, ops, docs] = view.rooms;
    expect(ops.workers).toEqual([
      expect.objectContaining({ worker_id: "ops-gone", hold_reason: "auth_required", folder_missing: true, stale: true,
        stale_reason: "folder_missing",
        remedy: "restore the folder, then sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume ops-gone; or remove it: tt server stop ops-gone, then tt server remove ops-gone" }),
      expect.objectContaining({ worker_id: "ops-ok", hold_reason: null, folder_missing: false, stale: false })
    ]);
    // The docs room is not open, so its held worker has no open room.
    expect(docs.workers).toEqual([expect.objectContaining({ worker_id: "docs-held", stale_reason: "room_missing",
      remedy: "tt server resume docs-held; or remove it: tt server stop docs-held, then tt server remove docs-held" })]);

    const text = await runStatus(f, ["flux", "--text"]);
    expect(text).toContain("Set flux · 2/3 rooms open · 1 agent live · 1 worker running · 2 held · 2 stale · 1 folder missing · 1 open blocker");
    expect(text).toContain("     ops-gone (claude) · desired running · no generation · held: auth_required · folder missing · stale: folder missing\n" +
      "       fix: restore the folder, then sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume ops-gone; or remove it: tt server stop ops-gone, then tt server remove ops-gone");
    expect(text).toContain("     docs-held (claude) · desired running · no generation · held: crash_loop · stale: no open room");

    const panel: SetPanel = { mode: "view", view, selected: 1, notice: null, picked: false };
    const lines = renderSetPanel(panel, 30, 200, plainContext);
    expect(lines[0]).toBe("Set flux · 2/3 rooms open · 1 agent live · 1 worker running · 2 held · 2 stale · 1 folder missing · 1 open blocker");
    expect(lines).toContain("› 2. ops · open · 1 held · 1 stale · 1 folder missing · stick nobody · 0 live · 2 workers");
    expect(lines).toContain("     ! ops-gone (claude) held: auth_required · folder missing → restore the folder, then sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume ops-gone; " +
      "or remove it: tt server stop ops-gone, then tt server remove ops-gone");
    expect(lines).toContain("     ! docs-held (claude) held: crash_loop · stale: no open room → tt server resume docs-held; " +
      "or remove it: tt server stop docs-held, then tt server remove docs-held");
    expect(renderSetPanel(panel, 30, 54, plainContext)[0]).toBe("Set flux · 2/3 open · 1 live · 2 held · 2 stale · 1 blocker");
  });

  test("one selectable row per room; Enter switches to an open room and opens a not-open one by path", async () => {
    const f = createFixture();
    const { apiRoom, opsRoom } = await seedFlux(f);
    seedOpsWorkers(f);
    const { readSeatSnapshot } = await import("../src/seat-census.js");
    const view = readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!, readSeatSnapshot(f.dataDir, { env: f.env }));
    const panel: SetPanel = { mode: "view", view, selected: 0, notice: null, picked: false };

    const lines = renderSetPanel(panel, 20, 99, plainContext);
    expect(lines[0]).toBe("Set flux · 2/3 rooms open · 1 agent live · 0 workers running · 1 held · 1 open blocker");
    expect(lines.filter((line) => /^[› ] \d\. /.test(line))).toEqual([
      "› 1. api · open · 1 blocker · 1 goal · stick claude:fixture · 1 live",
      "  2. ops · open · 1 held · stick nobody · 0 live · 2 workers",
      "  3. docs · not open yet"
    ]);
    expect(lines).toContain("     ! ops-claude (claude) held: crash_loop → tt server resume ops-claude");
    expect(lines.at(-1)).toBe("↑↓ select · Enter open room · Esc close");
    expect(setPanelKey(panel, "enter")).toEqual({ kind: "room", id: apiRoom, path: f.api });

    setPanelKey(panel, "down");
    expect(panel.selected).toBe(1);
    const opsLines = renderSetPanel(panel, 20, 99, plainContext);
    expect(opsLines).toContain("› 2. ops · open · 1 held · stick nobody · 0 live · 2 workers");
    expect(opsLines).toContain("     ops-codex (codex) · stopped");
    expect(setPanelKey(panel, "enter")).toEqual({ kind: "room", id: opsRoom, path: f.ops });

    setPanelKey(panel, "down");
    setPanelKey(panel, "down");
    expect(panel.selected).toBe(2);
    expect(setPanelKey(panel, "enter")).toEqual({ kind: "go", path: f.docs });
    expect(setPanelKey(panel, "escape")).toEqual({ kind: "close" });
  });

  test("narrow panels keep the held worker's fix on its own line and fit the height", async () => {
    const f = createFixture();
    await seedFlux(f);
    seedOpsWorkers(f);
    const { readSeatSnapshot } = await import("../src/seat-census.js");
    const view = readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!, readSeatSnapshot(f.dataDir, { env: f.env }));
    const panel: SetPanel = { mode: "view", view, selected: 0, notice: null, picked: false };
    const narrow = renderSetPanel(panel, 20, 54, plainContext);
    expect(narrow[0]).toBe("Set flux · 2/3 open · 1 live · 1 held · 1 blocker");
    const held = narrow.findIndex((line) => line.includes("ops-claude (claude) held: crash_loop"));
    expect(held).toBeGreaterThan(0);
    expect(narrow[held]).not.toContain("tt server resume");
    expect(narrow[held + 1].trim()).toBe("→ tt server resume ops-claude");
    const short = renderSetPanel({ ...panel, selected: 1 }, 4, 54, plainContext);
    expect(short).toHaveLength(4);
  });

  test("room rows count live agents like the summary, not the operator's console", async () => {
    const { view } = await fluxView();
    const api = view.rooms[0];
    const withConsole = { ...view, rooms: [{ ...api, members: [...api.members,
      { agent_id: "human:op:chat:1", kind: "console" as const, harness: null, live: true, status: "active" as const, process_liveness: "alive" as const }] },
      ...view.rooms.slice(1)] };
    const lines = renderSetPanel({ mode: "view", view: withConsole, selected: 1, notice: null, picked: false }, 20, 100, plainContext);
    expect(lines[0]).toContain("1 agent live");
    expect(lines[1]).toBe("Keeper: no keeper approved");
    expect(lines[2]).toContain("· 1 live");
  });

  test("a refresh that shrinks the set keeps a valid selection, and a removed set leaves a notice", async () => {
    const { view } = await fluxView();
    const panel: Extract<SetPanel, { mode: "view" }> = { mode: "view", view, selected: 2, notice: null, picked: false };
    refreshSetPanelView(panel, { ...view, rooms: view.rooms.slice(0, 1) });
    expect(panel.selected).toBe(0);
    expect(setPanelKey(panel, "enter").kind).not.toBe("none");
    refreshSetPanelView(panel, { ...view, rooms: [] });
    expect(panel.selected).toBe(0);
    expect(setPanelKey(panel, "enter")).toEqual({ kind: "none" });
    refreshSetPanelView(panel, null);
    expect(panel.notice).toBe("Saved set flux no longer exists.");
  });

  test("a stick holder whose process is gone is marked", async () => {
    const { view } = await fluxView();
    const api = view.rooms[0];
    expect(stickLabel({ ...api, stick: { ...api.stick, room_state: "owner_gone" } })).toBe(`${api.stick.owner} (gone)`);
    expect(stickLabel({ ...api, stick: { ...api.stick, room_state: "stale_owner" } })).toBe(`${api.stick.owner} (stale)`);
  });

  test("selected and held rows use the selection and warn styles", async () => {
    const f = createFixture();
    await seedFlux(f);
    seedOpsWorkers(f);
    const { readSeatSnapshot } = await import("../src/seat-census.js");
    const view = readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!, readSeatSnapshot(f.dataDir, { env: f.env }));
    const lines = renderSetPanel({ mode: "view", view, selected: 0, notice: null, picked: false }, 20, 60,
      { ...plainContext, color: true, color_mode: "256" });
    expect(lines[1]).toContain(themeStyle("muted", "256"));
    expect(lines[2]).toContain(themeStyle("selection", "256", true));
    const held = lines.find((line) => line.includes("ops-claude"))!;
    expect(held).toContain(themeStyle("warn", "256"));
    expect(lines.find((line) => line.includes("tt server resume ops-claude"))).toContain(themeStyle("warn", "256"));
  });

  test("the picker shows a chosen set and Esc returns to it", () => {
    const panel: SetPanel = { mode: "pick", sets: [{ name: "flux", rooms: 3 }, { name: "ops", rooms: 1 }], selected: 0, notice: null };
    expect(renderSetPanel(panel, 10, 80, plainContext)).toEqual([
      "Saved sets · 2", "› flux · 3 rooms", "  ops · 1 room", "↑↓ select · Enter show · Esc close"
    ]);
    setPanelKey(panel, "down");
    expect(setPanelKey(panel, "enter")).toEqual({ kind: "show", name: "ops" });
    const picked: SetPanel = { mode: "view", view: { kind: "set_status", set: "ops", set_goals: [], rooms: [], workers_problem: null,
      summary: { rooms_total: 0, rooms_open: 0, agents_live: 0, workers: 0, workers_running: 0, workers_held: 0, workers_stale: 0, workers_folder_missing: 0, open_set_goals: 0, open_goals: 0, open_blockers: 0 } },
    selected: 0, notice: null, picked: true };
    expect(setPanelKey(picked, "escape")).toEqual({ kind: "back" });
  });

  test("a missing folder leaves a notice instead of opening anything", async () => {
    const { f, view } = await fluxView();
    fs.rmSync(f.docs, { recursive: true, force: true });
    const fresh = readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!, { kind: "none" });
    const panel: SetPanel = { mode: "view", view: fresh, selected: 2, notice: null, picked: false };
    expect(view.rooms[2].state).toBe("not_open");
    expect(setPanelKey(panel, "enter")).toEqual({ kind: "none" });
    expect(renderSetPanel(panel, 20, 99, plainContext).at(-1)).toBe(`${f.docs} is missing on disk.`);
  });

  async function chatTranscript(f: Fixture, contextPath: string, typed: string): Promise<string> {
    const input = new PassThrough();
    const output = new PassThrough();
    let transcript = "";
    output.on("data", (chunk) => { transcript += chunk.toString("utf8"); });
    const identity = deriveHumanCliIdentity({ username: "test", sessionKind: "human_chat" });
    await withEnv({ ...f.env, HOME: f.home }, async () => {
      const run = runChatConsole({ runtime: f.runtime, identity, context_path: contextPath, input, output,
        terminal: false, color: false, history: 10, show_turn_events: false, poll_ms: 5 });
      input.write(typed);
      input.end();
      await run;
    });
    return transcript;
  }

  test("chat /set and /who show the original hold beside a missing folder, stale states and their choices", async () => {
    const f = createFixture();
    await seedFlux(f);
    seedStaleWorkers(f);
    const set = await chatTranscript(f, f.api, "/set flux\n/quit\n");
    expect(set).toContain("Set flux · 2/3 rooms open · 1 agent live · 1 worker running · 2 held · 2 stale · 1 folder missing · 1 open blocker");
    expect(set).toContain("ops-gone (claude) · desired running · no generation · held: auth_required · folder missing · stale: folder missing");
    expect(set).toContain("docs-held (claude) · desired running · no generation · held: crash_loop · stale: no open room");
    const who = await chatTranscript(f, f.ops, "/who\n/quit\n");
    expect(who).toContain("ops-gone (claude) · held: auth_required · not joined · folder missing · stale: folder missing → " +
      "restore the folder, then sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume ops-gone; or remove it: tt server stop ops-gone, then tt server remove ops-gone");
    expect(who).toContain("ops-ok (claude) · ");
    const rooms = await chatTranscript(f, f.api, "/rooms\n/quit\n");
    // /rooms counts running workers apart from held, stale and folder-missing ones.
    expect(rooms).toMatch(/#docs .* not open · 1 held · 1 stale · 1 blocked ·/);
    expect(rooms).toMatch(/1 held · 1 stale · 1 folder missing · 1 blocked ·/);
    expect(rooms).toMatch(/#ops .* not open · 1 headless · 1 blocked ·/);
  });

  test("without a terminal, /set prints the view, lists several sets, or says how to save one", async () => {
    const f = createFixture();
    expect(await chatTranscript(f, f.api, "/set\n/quit\n")).toContain("No saved sets. Save one with: rooms up <dir1> <dir2> --save <name>");
    await seedFlux(f);
    seedOpsWorkers(f);
    const one = await chatTranscript(f, f.api, "/set\n/quit\n");
    expect(one).toContain("Set flux · 2/3 rooms open");
    expect(one).toContain("fix: tt server resume ops-claude");
    f.commands.saveRoomSet({ name: "solo", members: [{ canonical_path: f.ops }] });
    expect(await chatTranscript(f, f.api, "/set\n/quit\n")).toContain("Saved sets: flux, solo. Use /set <name>.");
    expect(await chatTranscript(f, f.api, "/set solo\n/quit\n")).toContain("Set solo · 1/1 rooms open");
    expect(f.commands.listRooms({ read_only: true }).rooms.some((room) => room.canonical_path === f.docs)).toBe(false);
  });
});
