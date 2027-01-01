import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleKeeperCommand, openKeeper } from "../src/cli/room-admin.js";
import type { Runtime } from "../src/cli/runtime.js";
import {
  keeperOpenChoices, keeperOpenLine, keeperOpenLines, keeperOpenUrl, keepersFolder, openKeeperSession, planKeeperOpen, type KeeperOpenPlan
} from "../src/keeper-open.js";
import { TalkingStickService } from "../src/service.js";

const HOST = "fixture-host";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-keeper-open-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(home);
  const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanup.push(() => service.close());
  const runtime: Runtime = { commands: new TalkingStickCommands(service), close: () => service.close() };
  const previous = { HOME: process.env.HOME, TALKING_STICK_DATA_DIR: process.env.TALKING_STICK_DATA_DIR };
  process.env.HOME = home;
  process.env.TALKING_STICK_DATA_DIR = dataDir;
  cleanup.push(() => { process.env.HOME = previous.HOME; process.env.TALKING_STICK_DATA_DIR = previous.TALKING_STICK_DATA_DIR; });
  const register = (alias: string) => service.registerKeeper({ alias, agent_id: `codex:${alias}`, endpoint: {
    transport: "codex_queue", address: alias, secret: null, harness_session_id: `harness:${alias}`, host_id: HOST,
    pid: 4242, process_started_at: "exact start" } });
  return { root, home, dataDir, service, runtime, register, folder: keepersFolder(home) };
}

async function capture(fn: () => Promise<void> | void): Promise<string> {
  const chunks: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { chunks.push(String(chunk)); return true; });
  try { await fn(); } finally { stdout.mockRestore(); }
  return chunks.join("");
}

const free = { aliasTaken: () => false, roomCovers: () => false };
const plan = (overrides: Partial<Parameters<typeof planKeeperOpen>[0]> = {}): KeeperOpenPlan =>
  planKeeperOpen({ alias: "night-keeper", dataDir: "/profile/data", homeDir: "/home/op", ...free, ...overrides });
const desktop = { platform: "darwin" as const, env: {}, consoleUid: () => process.getuid?.() };

describe("keeper open plan", () => {
  test("builds each app's link from the checked alias and the one keepers folder", () => {
    const claude = plan();
    expect(claude).toEqual({
      alias: "night-keeper", harness: "claude", app: "Claude", folder: "/home/op/.local/share/rooms-keepers",
      line: "Use the rooms-keeper skill. Run: rooms keeper register night-keeper",
      url: "claude://code/new?folder=%2Fhome%2Fop%2F.local%2Fshare%2Frooms-keepers" +
        "&q=Use%20the%20rooms-keeper%20skill.%20Run%3A%20rooms%20keeper%20register%20night-keeper"
    });
    const codex = plan({ harness: "codex" });
    expect(codex.url).toBe("codex://new?path=%2Fhome%2Fop%2F.local%2Fshare%2Frooms-keepers" +
      "&prompt=Use%20the%20rooms-keeper%20skill.%20Run%3A%20rooms%20keeper%20register%20night-keeper");
    expect(plan({ alias: "  Night-Keeper " }).alias).toBe("night-keeper");
    expect(keeperOpenUrl("claude", "a", "/k eepers&x=1")).toBe(
      `claude://code/new?folder=%2Fk%20eepers%26x%3D1&q=${encodeURIComponent(keeperOpenLine("a"))}`);
  });

  test("refuses names that could carry anything but an alias", () => {
    for (const alias of ["", "-lead", "a b", "a&q=rm", "a;b", "a/b", "a%20b", "é", "x".repeat(49), "a\nb"]) {
      expect(() => plan({ alias }), alias).toThrow(/keeper alias of up to 48/);
    }
    expect(() => keeperOpenLine("a b")).toThrow(/keeper alias/);
  });

  test("refuses a name in use, an unknown app, and a folder inside a room or the data folder", () => {
    expect(() => plan({ aliasTaken: alias => alias === "night-keeper" })).toThrow(expect.objectContaining({ code: "keeper_alias_in_use" }));
    expect(() => plan({ harness: "grok" })).toThrow(/Choose one of claude, codex, antigravity/);
    expect(plan({ harness: "agy" }).harness).toBe("antigravity");
    expect(() => plan({ roomCovers: () => true })).toThrow(/inside a room/);
    expect(() => plan({ dataDir: "/home/op/.local/share/rooms-keepers/data" })).toThrow(/overlaps the rooms data folder/);
    expect(() => plan({ dataDir: "/home/op/.local" })).toThrow(/overlaps the rooms data folder/);
  });
});

test("the menu offers Claude, Codex, and Antigravity Desktop, and says when only the line is shown", () => {
  expect(keeperOpenChoices("darwin")).toEqual([
    { args: { harness: "claude" }, label: "Claude desktop", enabled: true, reason: null },
    { args: { harness: "codex" }, label: "Codex desktop", enabled: true, reason: null },
    { args: { harness: "antigravity" }, label: "Antigravity Desktop", enabled: true, reason: null, effect: "Shows a line to paste" }
  ]);
  expect(keeperOpenChoices("linux").map(choice => "effect" in choice ? choice.effect : null))
    .toEqual(["Shows a line to paste", "Shows a line to paste", "Shows a line to paste"]);
});

describe("opening the keeper session", () => {
  test("creates the folder and hands the launcher only the planned link", async () => {
    const f = setup();
    const open = vi.fn(async () => {});
    const planned = plan({ homeDir: f.home, dataDir: f.dataDir });
    expect(await openKeeperSession(planned, { ...desktop, open })).toEqual({ opened: true });
    expect(open.mock.calls).toEqual([[planned.url]]);
    expect(fs.statSync(f.folder).isDirectory()).toBe(true);
    expect(keeperOpenLines(planned, { opened: true })[0])
      .toBe("Opened a new Claude session for keeper night-keeper. Press Enter there to register it.");
  });

  test("falls back to the pasted line off macOS, over SSH, without a desktop, when disabled and when the app refuses", async () => {
    const f = setup();
    const open = vi.fn(async () => {});
    const planned = plan({ homeDir: f.home, dataDir: f.dataDir });
    const attempts: Array<[Parameters<typeof openKeeperSession>[1], RegExp]> = [
      [{ ...desktop, platform: "linux" }, /unsupported on linux/],
      [{ ...desktop, env: { SSH_CONNECTION: "1 2 3 4" } }, /over SSH/],
      [{ ...desktop, consoleUid: () => 0 }, /no local macOS desktop session/],
      [{ ...desktop, consoleUid: () => { throw new Error("no console"); } }, /could not verify/],
      [{ ...desktop, env: { TT_DISABLE_KEEPER_OPEN: "1" } }, /disabled by TT_DISABLE_KEEPER_OPEN/]
    ];
    for (const [options, reason] of attempts) {
      const outcome = await openKeeperSession(planned, { ...options, open });
      expect(outcome).toMatchObject({ opened: false, reason: expect.stringMatching(reason) });
    }
    expect(open).not.toHaveBeenCalled();
    expect(fs.existsSync(f.folder)).toBe(false);

    // A rehearsal reports an open and launches nothing; the off switch wins over it.
    expect(await openKeeperSession(planned, { ...desktop, platform: "linux", env: { TT_KEEPER_OPEN_REHEARSAL: "1" }, open })).toEqual({ opened: true });
    expect(await openKeeperSession(planned, { ...desktop, env: { TT_KEEPER_OPEN_REHEARSAL: "1", TT_DISABLE_KEEPER_OPEN: "1" }, open }))
      .toMatchObject({ opened: false });
    expect(open).not.toHaveBeenCalled();
    expect(fs.existsSync(f.folder)).toBe(false);

    // A link under the folder's name could lead into a room; a file there is no folder at all.
    const elsewhere = path.join(f.root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.dirname(f.folder), { recursive: true });
    fs.symlinkSync(elsewhere, f.folder);
    expect(await openKeeperSession(planned, { ...desktop, open })).toEqual({ opened: false, reason: `${f.folder} is not a plain folder` });
    fs.unlinkSync(f.folder);
    fs.writeFileSync(f.folder, "");
    expect(await openKeeperSession(planned, { ...desktop, open })).toEqual({ opened: false, reason: `${f.folder} is not a plain folder` });
    fs.unlinkSync(f.folder);
    expect(open).not.toHaveBeenCalled();

    const refused = await openKeeperSession(planned, { ...desktop, open: async () => { throw new Error("LSOpenURLsWithRole() failed"); } });
    expect(refused).toEqual({ opened: false, reason: "the Claude desktop app did not accept the link" });
    expect(keeperOpenLines(planned, refused)).toEqual([
      "Could not open a Claude session (the Claude desktop app did not accept the link).",
      "Start a session outside every room and paste this line:",
      "  Use the rooms-keeper skill. Run: rooms keeper register night-keeper"
    ]);
  });
});

describe("rooms keeper open", () => {
  const shell = { insideHarness: () => false };

  test("opens from an operator shell and reports the link, folder and line", async () => {
    const f = setup();
    const open = vi.fn(async (_plan: KeeperOpenPlan) => ({ opened: true as const }));
    const out = JSON.parse(await capture(() =>
      openKeeper(f.runtime, parseCommand(["keeper", "open", "Night-Keeper", "--harness", "codex", "--json"]), "Night-Keeper", [], { ...shell, open })));
    expect(out).toMatchObject({ alias: "night-keeper", harness: "codex", folder: f.folder, opened: true,
      line: "Use the rooms-keeper skill. Run: rooms keeper register night-keeper" });
    expect(open).toHaveBeenCalledOnce();
    expect(open.mock.calls[0]![0].url).toBe(out.url);
    // Opening registers nothing: only the session itself can.
    expect(f.runtime.commands.listKeepers()).toEqual([]);
  });

  test("prints the pasted line when the app cannot be opened", async () => {
    const f = setup();
    const text = await capture(() => openKeeper(f.runtime, parseCommand(["keeper", "open", "lead", "--text"]), "lead", [],
      { ...shell, open: async () => ({ opened: false, reason: "over SSH" }) }));
    expect(text).toBe([
      "Could not open a Claude session (over SSH).",
      "Start a session outside every room and paste this line:",
      "  Use the rooms-keeper skill. Run: rooms keeper register lead",
      ""
    ].join("\n"));
  });

  test("refuses a registered alias, a keepers folder inside a room and an agent session; --print opens nothing", async () => {
    const f = setup();
    const open = vi.fn(async () => ({ opened: true as const }));
    f.register("taken");
    await expect(openKeeper(f.runtime, parseCommand(["keeper", "open", "taken"]), "taken", [], { ...shell, open }))
      .rejects.toMatchObject({ code: "keeper_alias_in_use" });
    await expect(openKeeper(f.runtime, parseCommand(["keeper", "open", "lead"]), "lead", [], { insideHarness: () => true, open }))
      .rejects.toThrow(/from an operator shell, not inside an agent session/);
    await expect(openKeeper(f.runtime, parseCommand(["keeper", "open", "lead", "--in", "x"]), "lead", [], { ...shell, open }))
      .rejects.toThrow(/takes no --in/);
    await expect(handleKeeperCommand(f.runtime, parseCommand(["keeper", "open"]))).rejects.toThrow(/tt keeper open <alias>/);
    for (const extra of [["--model", "opus"], ["--folder", "/tmp/x"], ["--no-open"]]) {
      await expect(openKeeper(f.runtime, parseCommand(["keeper", "open", "lead", ...extra]), "lead", [], { ...shell, open }))
        .rejects.toThrow(`Unknown option ${extra[0]}.`);
    }
    await expect(openKeeper(f.runtime, parseCommand(["keeper", "open", "lead", "--harness"]), "lead", [], { ...shell, open }))
      .rejects.toThrow(/--harness needs claude or codex/);

    const printed = JSON.parse(await capture(() => openKeeper(f.runtime, parseCommand(["keeper", "open", "lead", "--print", "--json"]), "lead", [],
      { insideHarness: () => true, open })));
    expect(printed).toMatchObject({ alias: "lead", harness: "claude", opened: false, folder: f.folder });
    expect(fs.existsSync(f.folder)).toBe(false);

    fs.mkdirSync(f.folder, { recursive: true });
    f.service.openRoom({ context_path: f.folder });
    await expect(openKeeper(f.runtime, parseCommand(["keeper", "open", "lead"]), "lead", [], { ...shell, open }))
      .rejects.toThrow(/inside a room/);
    expect(open).not.toHaveBeenCalled();
  });
});
