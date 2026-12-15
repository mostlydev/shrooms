import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { TalkingStickService } from "../src/service.js";
import type { DerivedIdentity } from "../src/identity.js";
import { promptKeeperInBrowser, type ApprovalPrompter } from "../src/keeper-approval.js";
import { approveSetKeeper } from "../src/cli/keeper-approval.js";
import { parseCommand } from "../src/cli/parser.js";
import { handleKeeperCommand } from "../src/cli/room-admin.js";
import type { SetKeeperState } from "../src/types.js";
import { handleSetCommand } from "../src/cli/room-sets.js";
import type { Runtime } from "../src/cli/runtime.js";
import { readSetStatus, renderSetStatusText, setStatusReader, setKeeperLines, setKeeperLabel } from "../src/cli/set-status.js";
import { renderSetPanel } from "../src/cli/set-panel.js";
import { handleUpCommand } from "../src/cli/up.js";
import type { ChatFormatContext } from "../src/cli/chat-format.js";
import { RoomSetStore } from "../src/room-sets.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import type { KeeperApprovalRequest, VisitorReturnAddressInput } from "../src/types.js";

const HOST = "fixture-host";
const OPERATOR = "human:operator";
const cleanup: Array<() => void> = [];
afterEach(() => {
  process.exitCode = undefined;
  for (const fn of cleanup.splice(0).reverse()) fn();
});

// The harness markers of whoever runs this suite must not leak into the operator shell checks.
const HARNESS_MARKERS = ["CLAUDECODE", "CODEX_THREAD_ID", "CMUX_AGENT_LAUNCH_KIND", "OPENCODE", "TT_HARNESS_AGENT_ID",
  "TT_HARNESS_EXPORT", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_TRAJECTORY_ID", "GROK_SESSION_ID"];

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

const operatorShell = <T>(fn: () => Promise<T> | T) =>
  withEnv(Object.fromEntries(HARNESS_MARKERS.map((name) => [name, undefined])), fn);

async function capture(fn: () => Promise<void> | void): Promise<string> {
  const chunks: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { chunks.push(String(chunk)); return true; });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try { await fn(); } finally { stdout.mockRestore(); stderr.mockRestore(); }
  return chunks.join("");
}

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-set-keeper-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const gone = new Set<string>();
  const dataDir = path.join(root, "data");
  const service = new TalkingStickService({ dataDir, hostId: HOST,
    processLivenessChecker: (proc) => gone.has(proc.harness_session_id ?? "") ? "gone" : "alive" });
  cleanup.push(() => service.close());
  const commands = new TalkingStickCommands(service);
  const runtime: Runtime = { commands, close: () => service.close() };
  const repo = (name: string) => {
    const dir = path.join(root, "workspaces", name);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir]);
    return dir;
  };
  const [api, web, docs] = ["api", "web", "docs"].map(repo);
  const endpoint = (name: string, pid = 4242): VisitorReturnAddressInput => ({
    transport: "codex_queue", address: name, secret: null, harness_session_id: `harness:${name}`, host_id: HOST,
    pid, process_started_at: "exact start"
  });
  // A native Codex session, pinned rather than read from whoever runs the suite.
  const identity = (name: string, pid = 4242) => ({
    agent_id: `codex:${name}`,
    process_metadata: { harness_name: "codex", harness_session_id: `harness:${name}`, host_id: HOST, harness_host_id: HOST,
      pid, harness_pid: pid, process_started_at: "exact start", harness_process_started_at: "exact start" }
  }) as unknown as DerivedIdentity;
  const approve = (name: string, prompt: ApprovalPrompter, alias?: string, setName = "flux") =>
    approveSetKeeper(runtime, setName, identity(name), { CODEX_THREAD_ID: name }, alias, prompt);
  const open = (dir: string) => service.openRoom({ context_path: dir }).room_id;
  const save = (dirs: string[], name = "flux") => service.saveRoomSet({ name, members: dirs.map((canonical_path) => ({ canonical_path })) });
  const keeperOf = (dir: string) => service.getRoomKeeper(service.listRooms({ read_only: true }).rooms
    .find((room) => room.canonical_path === dir)!.room_id)?.alias ?? null;
  const register = (alias: string, name = alias) => service.registerKeeper({ alias, agent_id: `codex:${name}`, endpoint: endpoint(name) });
  const never = vi.fn<ApprovalPrompter>(async () => { throw new Error("unexpected prompt"); });
  return { root, dataDir, service, commands, runtime, repo, api, web, docs, endpoint, identity, approve, open, save, keeperOf,
    register, never, gone };
}

type Fixture = ReturnType<typeof setup>;

/** api open and keeperless, web open with keeper beta, docs not open yet. */
function seedFlux(f: Fixture) {
  const apiRoom = f.open(f.api);
  const webRoom = f.open(f.web);
  f.register("beta");
  f.service.setRoomKeeper({ room_id: webRoom, agent_id: OPERATOR, alias: "beta" });
  f.save([f.api, f.web, f.docs]);
  return { apiRoom, webRoom };
}

const plainContext: ChatFormatContext = { self_agent_id: "human:test", name_of: (id) => id, color: false, show_turn_events: false };

describe("set-wide keeper approval", () => {
  test("one approval covers the full roster, designates every keeperless room and leaves another keeper's room alone", async () => {
    const f = setup();
    seedFlux(f);
    let seen: KeeperApprovalRequest | undefined;
    const prompt = vi.fn<ApprovalPrompter>(async (request) => { seen = request; return "approved"; });
    const result = await f.approve("alpha", prompt);
    expect(prompt).toHaveBeenCalledOnce();
    expect(seen?.caller).toMatchObject({ agent_id: "codex:alpha", pid: 4242, transport: "codex_queue" });
    expect(seen?.set?.folders.map((folder) => [folder.canonical_path, folder.action, folder.approved, folder.keeper_alias ?? null])).toEqual([
      [f.api, "designate", false, null], [f.web, "kept", false, "beta"], [f.docs, "not_open", false, null]
    ]);
    const alias = seen!.caller.alias;
    expect(alias).toMatch(/^codex-[0-9a-f]{12}$/);
    expect(result).toMatchObject({ keeper_approval: "approved" });
    expect(result?.keeper_message).toContain(`Designated keeper ${alias} for 1 room of set flux: ${f.api}.`);
    expect(result?.keeper_message).toContain(`Left unchanged (another keeper): ${f.web} (beta).`);
    expect(result?.keeper_message).toContain("1 folder not open yet; it gets the keeper on a later rooms up flux.");
    expect([f.keeperOf(f.api), f.keeperOf(f.web)]).toEqual([alias, "beta"]);
    expect(f.service.getSetKeeper("flux")).toMatchObject({
      status: "approved", keeper: { alias }, approved_paths: [f.api, f.docs, f.web].sort(), new_paths: [],
      other_keeper_rooms: [{ canonical_path: f.web, alias: "beta" }]
    });
  });

  test("the same or a narrower roster does not ask; a folder within the approval is designated when it opens", async () => {
    const f = setup();
    seedFlux(f);
    await f.approve("alpha", async () => "approved");
    const alias = f.service.getSetKeeper("flux")!.keeper!.alias;
    f.open(f.docs);
    const again = await f.approve("alpha", f.never);
    expect(f.never).not.toHaveBeenCalled();
    expect(again).toMatchObject({ keeper_approval: "covered" });
    expect(again?.keeper_message).toContain(`Designated keeper ${alias} for 1 room of set flux: ${f.docs}.`);
    expect(f.keeperOf(f.docs)).toBe(alias);

    f.save([f.api, f.docs]);
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "approved", approved_paths: [f.api, f.docs].sort() });
    expect(await f.approve("alpha", f.never)).toMatchObject({ keeper_approval: "covered" });
    // Narrowing shrank the approval, so putting a folder back is a widening again.
    f.save([f.api, f.docs, f.web]);
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "needs_renewal", new_paths: [f.web] });
    expect(f.never).not.toHaveBeenCalled();
  });

  test("widening asks again, shows new versus approved, and new paths get nothing until approved", async () => {
    const f = setup();
    f.open(f.api);
    f.save([f.api, f.docs]);
    await f.approve("alpha", async () => "approved");
    const alias = f.service.getSetKeeper("flux")!.keeper!.alias;
    const extra = f.repo("extra");
    f.open(extra);
    f.open(f.docs);
    f.save([f.api, f.docs, extra]);
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "needs_renewal", new_paths: [extra] });

    let seen: KeeperApprovalRequest | undefined;
    const decline = vi.fn<ApprovalPrompter>(async (request) => { seen = request; return "declined"; });
    const declined = await f.approve("alpha", decline);
    expect(decline).toHaveBeenCalledOnce();
    expect(seen?.set?.folders.map((folder) => [folder.canonical_path, folder.approved, folder.action])).toEqual([
      [f.api, true, "already"], [f.docs, true, "already"], [extra, false, "designate"]
    ]);
    expect(declined).toMatchObject({ keeper_approval: "declined" });
    // docs was approved already, so it got the keeper; the new folder did not.
    expect(declined?.keeper_message).toContain(`Designated keeper ${alias} for 1 room of set flux: ${f.docs}.`);
    expect([f.keeperOf(f.api), f.keeperOf(f.docs), f.keeperOf(extra)]).toEqual([alias, alias, null]);

    // The same session is not asked twice for the same roster.
    expect(await f.approve("alpha", f.never)).toMatchObject({ keeper_approval: "declined",
      keeper_message: `Set keeper approval was already declined for these folders. Run rooms keeper set ${alias} --set flux explicitly to request it again.` });
    expect(f.never).not.toHaveBeenCalled();

    // An explicit request from the same session asks again, and approving renews the approval.
    const explicit = await f.approve("alpha", async () => "approved", alias);
    expect(explicit).toMatchObject({ keeper_approval: "approved" });
    expect(f.keeperOf(extra)).toBe(alias);
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "approved", new_paths: [] });
  });

  test("a slot moved to a new path needs renewing and asks again", async () => {
    const f = setup();
    f.open(f.api);
    f.save([f.api, f.web]);
    await f.approve("alpha", async () => "approved");
    const moved = f.repo("web-moved");
    const movedRoom = f.open(moved);
    // The exact update rooms move makes to every set holding the source path.
    new RoomSetStore(f.service.db).relocateMember(f.web, moved, movedRoom);
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "needs_renewal", new_paths: [moved] });
    const prompt = vi.fn<ApprovalPrompter>(async (request) => {
      expect(request.set?.folders.find((folder) => folder.canonical_path === moved)).toMatchObject({ approved: false, action: "designate" });
      return "timed_out";
    });
    const result = await f.approve("alpha", prompt);
    expect(prompt).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ keeper_approval: "needs_operator" });
    expect(f.keeperOf(moved)).toBeNull();
  });

  test.each(["declined", "timed_out", "unavailable"] as const)("%s designates nothing and names the operator command", async (decision) => {
    const f = setup();
    seedFlux(f);
    const prompt = vi.fn<ApprovalPrompter>(async () => decision);
    const result = await f.approve("alpha", prompt);
    expect(prompt).toHaveBeenCalledOnce();
    expect(f.keeperOf(f.api)).toBeNull();
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "none", keeper: null });
    if (decision === "declined") {
      expect(result).toMatchObject({ keeper_approval: "declined", keeper_message: "Keeper approval declined." });
      return;
    }
    expect(result?.keeper_approval).toBe("needs_operator");
    expect(result?.keeper_message).toMatch(/Run rooms keeper set codex-[0-9a-f]{12} --set flux from the operator shell\.$/);
    // The inbox is registered, so the operator shell command works without a browser.
    const name = /rooms keeper set (\S+) --set flux/.exec(result!.keeper_message)![1];
    const outcome = f.service.setSetKeeper({ set_name: "flux", agent_id: OPERATOR, alias: name });
    expect(outcome.folders.map((folder) => folder.action)).toEqual(["designated", "kept", "not_open"]);
    expect(f.keeperOf(f.api)).toBe(name);
    expect(await f.approve("alpha", f.never)).toMatchObject({ keeper_approval: "covered" });
  });

  test("with browser prompts disabled the launch result names the operator command", async () => {
    const f = setup();
    seedFlux(f);
    expect(process.env.TT_DISABLE_KEEPER_PROMPTS).toBe("1");
    const result = await approveSetKeeper(f.runtime, "flux", f.identity("alpha"), { CODEX_THREAD_ID: "alpha" });
    expect(result?.keeper_approval).toBe("needs_operator");
    expect(result?.keeper_message).toContain("Browser prompts are disabled by TT_DISABLE_KEEPER_PROMPTS.");
    expect(result?.keeper_message).toMatch(/Run rooms keeper set codex-[0-9a-f]{12} --set flux from the operator shell\.$/);
    expect(f.keeperOf(f.api)).toBeNull();
  });

  test("a different inbox does not inherit the approval and is not asked automatically", async () => {
    const f = setup();
    seedFlux(f);
    await f.approve("alpha", async () => "approved");
    const holder = f.service.getSetKeeper("flux")!.keeper!.alias;
    const other = await f.approve("gamma", f.never);
    expect(f.never).not.toHaveBeenCalled();
    expect(other).toMatchObject({ keeper_approval: "preserved",
      keeper_message: `Keeping set keeper ${holder} for set flux. The operator can replace it with rooms keeper set <alias> --set flux.` });
    expect(f.service.getSetKeeper("flux")!.keeper!.alias).toBe(holder);
    // An explicit request from the other session asks, naming who it replaces.
    let seen: KeeperApprovalRequest | undefined;
    await f.approve("gamma", async (request) => { seen = request; return "declined"; }, "gamma");
    expect(seen?.previous).toMatchObject({ agent_id: "codex:alpha" });
    expect(f.service.getSetKeeper("flux")!.keeper!.alias).toBe(holder);
  });

  test("a folder dropped in the same re-save that adds another leaves the approval, so putting it back asks again", async () => {
    const f = setup();
    seedFlux(f);
    const extra = f.repo("extra");
    await f.approve("alpha", async () => "approved");
    // Drop web and add extra in one re-save; the operator never approves extra.
    f.save([f.api, f.docs, extra]);
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "needs_renewal", new_paths: [extra],
      approved_paths: [f.api, f.docs].sort() });
    // Swap extra back out for web: web was removed, so it is new again.
    f.save([f.api, f.docs, f.web]);
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "needs_renewal", new_paths: [f.web],
      approved_paths: [f.api, f.docs].sort() });
  });

  test("a room move drops the old path from the approval", async () => {
    const f = setup();
    seedFlux(f);
    await f.approve("alpha", async () => "approved");
    const moved = f.repo("moved");
    // What finishRoomMove does to the set, followed by its narrowing step.
    const narrow = (f.service as unknown as { narrowSetApproval: (name: string) => void }).narrowSetApproval.bind(f.service);
    f.service.db.prepare("UPDATE room_set_members SET canonical_path = ? WHERE set_name = 'flux' AND canonical_path = ?").run(moved, f.api);
    narrow("flux");
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "needs_renewal", new_paths: [moved] });
    expect(f.service.getSetKeeper("flux")!.approved_paths).not.toContain(f.api);
    // Moving back does not restore the approval for the old path.
    f.service.db.prepare("UPDATE room_set_members SET canonical_path = ? WHERE set_name = 'flux' AND canonical_path = ?").run(f.api, moved);
    narrow("flux");
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "needs_renewal", new_paths: [f.api] });
  });

  test("replacing a set keeper fails if that keeper changed session while the approval was pending", async () => {
    const f = setup();
    // A set whose only folder is not open: no room revision changes when its keeper moves session.
    f.save([f.docs], "s2");
    await f.approve("alpha", async () => "approved", undefined, "s2");
    const holder = f.service.getSetKeeper("s2")!.keeper!;
    const result = await f.approve("gamma", async (request) => {
      expect(request.previous).toMatchObject({ agent_id: "codex:alpha" });
      f.service.prepareKeeperTakeover({ alias: holder.alias, agent_id: "codex:alpha2", endpoint: f.endpoint("alpha2", 5151) }).commit();
      return "approved";
    }, "gamma", "s2");
    expect(result?.keeper_approval).toBe("changed");
    expect(f.service.getSetKeeper("s2")!.keeper).toMatchObject({ alias: holder.alias, agent_id: "codex:alpha2" });
  });

  test("the keeper line has a compact form that fits a narrow panel and leads with what needs doing", () => {
    const base = { set_name: "flux", approved_paths: [], new_paths: [], other_keeper_rooms: [] };
    const keeper = { alias: "codex-0123456789ab", agent_id: "codex:alpha", transport: "codex_queue", reachable: true,
      approved_at: "2026-11-29T09:00:00.000Z" } as const;
    const other = [{ canonical_path: "/w/web", room_id: "r", alias: "beta" }];
    const cases = [
      [{ ...base, status: "approved", keeper, other_keeper_rooms: other }, "Keeper: codex-0123456789ab approved · 1 with other keeper"],
      [{ ...base, status: "needs_renewal", keeper, new_paths: ["/w/x", "/w/y"], other_keeper_rooms: other },
        "Keeper: renew, 2 new · codex-0123456789ab · 1 with other keeper"],
      [{ ...base, status: "none", keeper: null }, "Keeper: no keeper approved"]
    ] as const;
    for (const [state, expected] of cases) {
      const compact = setKeeperLabel(state as unknown as SetKeeperState, undefined, true);
      expect(compact).toBe(expected);
      // The part that needs the operator sits within a 55-column panel even with a generated alias.
      expect(compact.split(" · ")[0].length).toBeLessThanOrEqual(54);
    }
    expect(setKeeperLabel(cases[1][0] as unknown as SetKeeperState))
      .toBe("Keeper: codex-0123456789ab · approval needs renewing: 2 new folders · 1 room kept by another keeper");
  });

  test("keeper register and unregister reject --set", async () => {
    const f = setup();
    seedFlux(f);
    for (const action of ["register", "unregister"]) {
      await expect(withEnv({ TALKING_STICK_DATA_DIR: f.dataDir }, () =>
        handleKeeperCommand(f.runtime, parseCommand(["keeper", action, "beta", "--set", "flux", "--agent", "human:test"]))))
        .rejects.toThrow(/--set <set>/);
    }
  });

  test.each([
    ["the roster", (f: Fixture) => f.save([f.api, f.web])],
    ["a room opening", (f: Fixture) => f.open(f.docs)],
    ["a room's keeper", (f: Fixture) => f.service.setRoomKeeper({ room_id: f.service.listRooms({ read_only: true }).rooms
      .find((room) => room.canonical_path === f.api)!.room_id, agent_id: OPERATOR, alias: "beta" })],
    ["the inbox's process", (f: Fixture) => f.gone.add("harness:alpha")]
  ] as const)("a change to %s during review invalidates the approval", async (_label, change) => {
    const f = setup();
    seedFlux(f);
    const keeperBefore = () => f.keeperOf(f.api);
    const result = await f.approve("alpha", async () => { change(f); return "approved"; });
    expect(result?.keeper_approval).toBe("changed");
    expect(result?.keeper_message).toContain("changed while approval was pending");
    expect(f.service.getSetKeeper("flux")!.status).toBe("none");
    expect(String(keeperBefore())).not.toMatch(/^codex-/);
  });

  test("an inbox transfer carries the set approval, and unregistering drops it", async () => {
    const f = setup();
    f.open(f.api);
    f.save([f.api]);
    f.register("alpha");
    f.service.setSetKeeper({ set_name: "flux", agent_id: OPERATOR, alias: "alpha" });
    const takeover = f.service.prepareKeeperTakeover({ alias: "alpha", agent_id: "codex:restarted", endpoint: f.endpoint("restarted") });
    expect(takeover.request.sets).toEqual(["flux"]);
    takeover.commit();
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "approved", keeper: { alias: "alpha", agent_id: "codex:restarted" } });
    expect(await approveSetKeeper(f.runtime, "flux", f.identity("restarted"), { CODEX_THREAD_ID: "restarted" }, undefined, f.never))
      .toMatchObject({ keeper_approval: "covered" });

    // A set approval that changes during the transfer review invalidates the transfer.
    const second = f.service.prepareKeeperTakeover({ alias: "alpha", agent_id: "codex:third", endpoint: f.endpoint("third") });
    f.service.clearSetKeeper({ set_name: "flux", agent_id: OPERATOR });
    f.service.setRoomKeeper({ room_id: f.service.listRooms({ read_only: true }).rooms[0].room_id, agent_id: OPERATOR, alias: "alpha" });
    expect(() => second.commit()).toThrow("changed while approval was pending");

    f.service.setSetKeeper({ set_name: "flux", agent_id: OPERATOR, alias: "alpha" });
    expect(f.service.unregisterKeeper({ alias: "alpha", agent_id: OPERATOR })).toBe(true);
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "none", keeper: null });
  });
});

describe("operator shell and views", () => {
  test("keeper set --set and keeper clear --set from the operator shell", async () => {
    const f = setup();
    seedFlux(f);
    f.register("alpha");
    const set = await operatorShell(() => capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "set", "alpha", "--set", "flux"]))));
    expect(set).toBe([
      "Approved keeper alpha for every folder of set flux.",
      `Designated keeper alpha for 1 room of set flux: ${f.api}.`,
      `Left unchanged (another keeper): ${f.web} (beta).`,
      "1 folder not open yet; it gets the keeper on a later rooms up flux.", ""
    ].join("\n"));
    expect(f.service.getSetKeeper("flux")).toMatchObject({ status: "approved", keeper: { alias: "alpha" } });
    const shown = await capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "show", "--set", "flux", "--text"])));
    expect(shown).toMatch(/^Keeper: alpha approved since \S+ · 1 room kept by another keeper\n  kept by beta: /);

    const cleared = await operatorShell(() => capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "clear", "--set", "flux"]))));
    expect(cleared).toBe([
      "Dropped keeper alpha's approval for set flux.",
      `Cleared alpha from 1 room: ${f.api}.`,
      `Left unchanged (another keeper): ${f.web} (beta).`, ""
    ].join("\n"));
    expect([f.keeperOf(f.api), f.keeperOf(f.web)]).toEqual([null, "beta"]);
    expect(f.service.getSetKeeper("flux")!.status).toBe("none");
    await expect(operatorShell(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "set", "alpha", "--set", "flux", "--in", "x"]))))
      .rejects.toThrow("Use either --in or --set, not both.");
    expect(() => f.service.setSetKeeper({ set_name: "flux", agent_id: "codex:alpha", alias: "alpha" })).toThrow("Only the operator");
  });

  test("removing a set drops its approval but leaves room designations, and says so", async () => {
    const f = setup();
    seedFlux(f);
    f.register("alpha");
    f.service.setSetKeeper({ set_name: "flux", agent_id: OPERATOR, alias: "alpha" });
    const out = await capture(() => handleSetCommand(f.runtime, parseCommand(["set", "remove", "flux", "--text"])));
    expect(out).toContain("Dropped its keeper approval for alpha. Rooms keep their designated keepers; clear one with rooms keeper clear --in <room>.");
    expect(f.service.db.prepare("SELECT COUNT(*) AS n FROM set_keepers").get()).toEqual({ n: 0 });
    expect(f.keeperOf(f.api)).toBe("alpha");
  });

  test("set show, status <set> and the /set panel show approved, needs renewing and no keeper", async () => {
    const f = setup();
    seedFlux(f);
    const views = () => {
      const show = (() => { let text = ""; const stdout = vi.spyOn(process.stdout, "write").mockImplementation((c) => { text += String(c); return true; });
        try { handleSetCommand(f.runtime, parseCommand(["set", "show", "flux", "--text"])); } finally { stdout.mockRestore(); } return text; })();
      const view = readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!, { kind: "none" });
      return { show, status: renderSetStatusText(view), panel: renderSetPanel({ mode: "view", view, selected: 0, notice: null, picked: false }, 20, 99, plainContext) };
    };
    const none = views();
    expect(none.show).toContain("Keeper: no keeper approved · 1 room kept by another keeper\n  kept by beta: ");
    expect(none.status.split("\n")[1]).toBe("Keeper: no keeper approved · 1 room kept by another keeper");
    expect(none.panel[1]).toBe("Keeper: no keeper approved · 1 room kept by another keeper");

    f.register("alpha");
    f.service.setSetKeeper({ set_name: "flux", agent_id: OPERATOR, alias: "alpha" });
    const approved = views();
    expect(approved.show).toMatch(/Keeper: alpha approved since \d{4}-\d\d-\d\dT[^ ]+ · 1 room kept by another keeper/);
    expect(approved.status.split("\n")[1]).toMatch(/^Keeper: alpha approved since /);
    expect(approved.panel[1]).toMatch(/^Keeper: alpha approved (just now|\d+[smhd] ago) · 1 room kept by another keeper$/);

    const extra = f.repo("extra");
    f.save([f.api, f.web, f.docs, extra]);
    const renew = views();
    expect(renew.show).toContain(`Keeper: alpha · approval needs renewing: 1 new folder · 1 room kept by another keeper\n  new: ${extra}\n  renew: start the set from alpha's session, or rooms keeper set alpha --set flux`);
    expect(renew.status).toContain("Keeper: alpha · approval needs renewing: 1 new folder");
    expect(renew.panel[1]).toBe("Keeper: alpha · approval needs renewing: 1 new folder · 1 room kept by another keeper");
    expect(renderSetPanel({ mode: "view", view: readSetStatus(setStatusReader(f.commands), f.commands.getRoomSet("flux")!, { kind: "none" }),
      selected: 0, notice: null, picked: false }, 20, 99, { ...plainContext, color: true, color_mode: "256" })[1]).toContain("\u001b[");
  });

  test("the approval page lists every folder with its full path and what approving does", async () => {
    const request: KeeperApprovalRequest = {
      caller: { alias: "codex-0123456789ab", agent_id: "codex:alpha", transport: "codex_queue", pid: 4242 },
      rooms: [{ room_id: "room-api", canonical_path: "/work/api" }],
      set: { name: "flux", folders: [
        { canonical_path: "/work/api", room_id: "room-api", approved: true, action: "designate" },
        { canonical_path: "/work/<web>", room_id: "room-web", approved: true, action: "kept", keeper_alias: "beta" },
        { canonical_path: "/work/extra", room_id: null, approved: false, action: "not_open" }
      ] }
    };
    let html = "";
    let csp = "";
    let declinedHtml = "";
    let check: Promise<void> | undefined;
    const outcome = await promptKeeperInBrowser(request, async (url) => {
      check = (async () => {
        const page = await fetch(url);
        csp = page.headers.get("Content-Security-Policy") ?? "";
        html = await page.text();
        const token = /name="token" value="([a-f0-9]+)"/.exec(html)![1];
        const post = await fetch(url, { method: "POST", headers: { origin: new URL(url).origin }, body: new URLSearchParams({ token, decision: "decline" }) });
        declinedHtml = await post.text();
      })();
      await check;
    }, { timeoutMs: 5_000 });
    await check;
    expect(outcome).toBe("declined");
    const nonce = /style-src 'nonce-([a-f0-9]+)'/.exec(csp)?.[1];
    expect(nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).toContain("<h1>Designate a keeper for set flux</h1>");
    expect(html).toContain("codex-0123456789ab");
    expect(html).toContain("Codex");
    expect(html).toContain("codex:alpha");
    expect(html).toContain("PID 4242");
    expect(html).toContain("Set flux · 3 folders · 1 new, 2 already approved");
    expect(html).toContain("/work/api");
    expect(html).toContain("room-api");
    expect(html).toContain("already approved");
    expect(html).toContain("gets this keeper");
    expect(html).toContain("/work/&lt;web&gt;");
    expect(html).toContain("room-web");
    expect(html).toContain("keeps keeper beta (left unchanged)");
    expect(html).toContain("/work/extra");
    expect(html).toContain("no room yet");
    expect(html).toContain(">NEW<");
    expect(html).toContain("not open yet; gets this keeper when a set start opens it");
    expect(html).toContain("Adding a folder or moving one to a new path asks again.");
    expect(html).not.toMatch(/https?:\/\/|<script|<link\b| style=/i);
    expect(declinedHtml).toContain("Declined. You can close this page.");
  });
});

describe("rooms up <set> from a native session", () => {
  test("asks once after every launch, then a later start with the same roster does not ask", async () => {
    const f = setup();
    const home = path.join(f.root, "home");
    const bin = path.join(f.root, "bin");
    const stateDir = path.join(f.root, "server-state");
    for (const dir of [home, bin, stateDir]) fs.mkdirSync(dir, { recursive: true });
    for (const name of ["tt", "claude", "codex"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    for (const skill of [[".claude", "skills"], [".agents", "skills"]]) {
      fs.mkdirSync(path.join(home, ...skill, "rooms"), { recursive: true });
      fs.writeFileSync(path.join(home, ...skill, "rooms", "SKILL.md"), "# rooms skill\n");
    }
    const thread = "b906826a-c8a9-4e27-ad16-1bdfc68fa212";
    const env: NodeJS.ProcessEnv = { PATH: bin, HOME: home, TALKING_STICK_DATA_DIR: f.dataDir, TT_SERVER_STATE_DIR: stateDir,
      TT_DISABLE_KEEPER_PROMPTS: "1", CODEX_THREAD_ID: thread };
    const serverRoot = prepareServerRoot(f.dataDir, env);
    new ServerStore(serverPaths(serverRoot.dir).database).close();
    fs.writeFileSync(serverPaths(serverRoot.dir).lock, JSON.stringify({ pid: process.pid, process_started_at: "now" }));
    // The CLI derives this test process's real identity; route it to the pinned native session.
    const real = f.commands.prepareSetKeeperDesignation.bind(f.commands);
    const prepare = vi.fn((input: Parameters<typeof real>[0]) => real({ ...input, agent_id: `codex:${thread}`, endpoint: f.endpoint(thread) }));
    f.commands.prepareSetKeeperDesignation = prepare;
    const roomPrepare = vi.fn(() => { throw new Error("per-room keeper request"); });
    f.commands.prepareKeeperDesignation = roomPrepare;
    const up = (args: string[], prompt: ApprovalPrompter) => capture(() => handleUpCommand(f.runtime, parseCommand(["up", ...args, "--json"]), {
      cwd: f.root, env, homeDir: home, approvalPrompter: prompt, headless: { platform: "linux", liveness: () => "alive" }
    })).then((text) => JSON.parse(text) as Record<string, unknown>);

    const prompt = vi.fn<ApprovalPrompter>(async (request) => {
      expect(request.set?.folders.map((folder) => folder.canonical_path)).toEqual([f.api, f.web, f.docs]);
      expect(request.set?.folders.every((folder) => folder.action === "designate")).toBe(true);
      return "approved";
    });
    const first = await up([f.api, f.web, f.docs, "--save", "flux", "--agents", "claude"], prompt);
    expect(first).toMatchObject({ status: "started", set: "flux", keeper_approval: "approved" });
    expect(prompt).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    expect(roomPrepare).not.toHaveBeenCalled();
    const alias = f.service.getSetKeeper("flux")!.keeper!.alias;
    expect([f.api, f.web, f.docs].map(f.keeperOf)).toEqual([alias, alias, alias]);

    const second = await up(["flux"], f.never);
    expect(f.never).not.toHaveBeenCalled();
    expect(second).toMatchObject({ set: "flux", keeper_approval: "covered" });
    expect(roomPrepare).not.toHaveBeenCalled();
  });
});

describe("keeper list", () => {
  /** alpha keeps api and set flux, beta keeps web and is gone, gamma keeps nothing. */
  function seedInventory(f: Fixture) {
    const { apiRoom } = seedFlux(f);
    f.register("alpha");
    f.register("gamma");
    f.service.setSetKeeper({ set_name: "flux", agent_id: OPERATOR, alias: "alpha" });
    f.service.db.prepare(`INSERT INTO keeper_deliveries
      (event_seq, token, room_id, inbox_id, agent_id, harness_session_id, host_id, transport, status, acknowledged_at)
      SELECT 900, 'fixture-token', ?, inbox_id, agent_id, harness_session_id, host_id, transport, 'queued', ?
      FROM keeper_inboxes WHERE alias = 'alpha'`).run(apiRoom, "2026-01-02T03:04:05.000Z");
    f.gone.add("harness:beta");
    return { apiRoom };
  }

  test("the service lists every inbox, reachable first, with its rooms, sets and last acknowledgement", () => {
    const f = setup();
    const { apiRoom } = seedInventory(f);
    const webRoom = f.service.listRooms({ read_only: true }).rooms.find((room) => room.canonical_path === f.web)!.room_id;
    expect(f.commands.listKeepers()).toEqual([
      { alias: "alpha", incarnation: expect.stringMatching(/^[0-9a-f]{64}$/), agent_id: "codex:alpha", harness: "codex", transport: "codex_queue", reachable: true,
        last_acknowledged_at: "2026-01-02T03:04:05.000Z", rooms: [{ room_id: apiRoom, path: f.api, name: "api" }], sets: ["flux"] },
      { alias: "gamma", incarnation: expect.stringMatching(/^[0-9a-f]{64}$/), agent_id: "codex:gamma", harness: "codex", transport: "codex_queue", reachable: true,
        last_acknowledged_at: null, rooms: [], sets: [] },
      { alias: "beta", incarnation: expect.stringMatching(/^[0-9a-f]{64}$/), agent_id: "codex:beta", harness: "codex", transport: "codex_queue", reachable: false,
        last_acknowledged_at: null, rooms: [{ room_id: webRoom, path: f.web, name: "web" }], sets: [] }
    ]);
  });

  test("a stale inbox is removed only if it is still the same registration and still unreachable", () => {
    const f = setup();
    seedInventory(f);
    const pick = (alias: string) => f.commands.listKeepers().find((keeper) => keeper.alias === alias)!;
    const beta = pick("beta");
    expect(() => f.service.unregisterStaleKeeper({ alias: "beta", incarnation: beta.incarnation, agent_id: "codex:alpha" })).toThrow("Only the operator");
    // Its process comes back while the operator's confirmation is open.
    f.gone.delete("harness:beta");
    expect(f.service.unregisterStaleKeeper({ alias: "beta", incarnation: beta.incarnation, agent_id: OPERATOR })).toBe("reachable");
    expect(pick("beta")).toMatchObject({ reachable: true, rooms: [expect.objectContaining({ name: "web" })] });
    // Another session takes the alias: the old confirmation no longer names this inbox.
    f.service.unregisterKeeper({ alias: "beta", agent_id: OPERATOR });
    f.register("beta", "beta2");
    expect(pick("beta").incarnation).not.toBe(beta.incarnation);
    f.gone.add("harness:beta2");
    expect(f.service.unregisterStaleKeeper({ alias: "beta", incarnation: beta.incarnation, agent_id: OPERATOR })).toBe("replaced");
    expect(pick("beta").agent_id).toBe("codex:beta2");
    expect(f.service.unregisterStaleKeeper({ alias: "beta", incarnation: pick("beta").incarnation, agent_id: OPERATOR })).toBe("removed");
    expect(f.commands.listKeepers().map((keeper) => keeper.alias)).toEqual(["alpha", "gamma"]);
    expect(f.service.unregisterStaleKeeper({ alias: "beta", incarnation: beta.incarnation, agent_id: OPERATOR })).toBe("gone");
  });

  test("a confirmation taken before an approved transfer does not remove the session that took the alias over", () => {
    const f = setup();
    seedInventory(f);
    const pick = (alias: string) => f.commands.listKeepers().find((keeper) => keeper.alias === alias)!;
    const stale = pick("beta");
    // The transfer keeps the inbox row and gives it a new session and process.
    f.service.prepareKeeperTakeover({ alias: "beta", agent_id: "codex:beta2", endpoint: f.endpoint("beta2", 5252) }).commit();
    f.gone.add("harness:beta2");
    expect(pick("beta")).toMatchObject({ agent_id: "codex:beta2", reachable: false });
    expect(pick("beta").incarnation).not.toBe(stale.incarnation);
    expect(f.service.unregisterStaleKeeper({ alias: "beta", incarnation: stale.incarnation, agent_id: OPERATOR })).toBe("replaced");
    expect(pick("beta").agent_id).toBe("codex:beta2");
    // A fresh look at the list is a fresh confirmation, and that one does remove it.
    expect(f.service.unregisterStaleKeeper({ alias: "beta", incarnation: pick("beta").incarnation, agent_id: OPERATOR })).toBe("removed");
  });

  test("stale room and set keepers point to approved Codex recovery without disclosing aliases on refusal", async () => {
    const f = setup();
    const { apiRoom } = seedInventory(f);
    f.gone.add("harness:alpha");
    const show = await capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "show", "--in", apiRoom, "--text"])));
    for (const text of [show, setKeeperLines(f.service.getSetKeeper("flux")!).join("\n")]) {
      expect(text).toContain("Resume the same Codex thread and run rooms keeper register alpha with operator approval");
      expect(text).toContain("rooms keeper inbox --json");
      expect(text).toContain("rooms keeper unregister alpha from the operator shell");
    }
    const read = () => f.service.keeperInboxCatchUp({ agent_id: "codex:unknown" });
    expect(read).toThrow(/rooms keeper list/);
    expect(read).not.toThrow(/alpha|beta|gamma/);
  });

  test("rooms keeper list prints one line per inbox and one hint naming the unreachable ones", async () => {
    const f = setup();
    seedInventory(f);
    const text = await capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--text"])));
    const lines = text.trimEnd().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^alpha · codex:alpha · codex\/codex_queue · live · last ack \d+[smhd] ago · keeps api · set flux$/);
    expect(lines.slice(1)).toEqual([
      "gamma · codex:gamma · codex/codex_queue · live · no ack yet · keeps nothing",
      "beta · codex:beta · codex/codex_queue · UNREACHABLE · no ack yet · keeps web",
      "Unreachable: beta. Resume the same Codex thread and run rooms keeper register <alias> with operator approval. Then check rooms keeper inbox --json for items and delivery gaps. To remove a stale inbox, run rooms keeper unregister <alias> from the operator shell."
    ]);

    const json = JSON.parse(await capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--json"]))));
    expect(json).toEqual({ keepers: f.commands.listKeepers() });
    expect(json.keepers.map((keeper: { alias: string; reachable: boolean }) => [keeper.alias, keeper.reachable]))
      .toEqual([["alpha", true], ["gamma", true], ["beta", false]]);
  });

  test("no hint when every inbox is reachable, one line when none is registered, and list takes no alias, --in or --set", async () => {
    const f = setup();
    expect(await capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--text"]))))
      .toBe("No keeper inboxes are registered. From a harness session run rooms keeper register <alias>.\n");
    expect(JSON.parse(await capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--json"]))))).toEqual({ keepers: [] });
    f.register("alpha");
    expect(await capture(() => handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "--text"]))))
      .toBe("alpha · codex:alpha · codex/codex_queue · live · no ack yet · keeps nothing\n");
    for (const flag of [["--in", "api"], ["--set", "flux"]]) {
      await expect(handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", ...flag])))
        .rejects.toThrow("keeper list shows every inbox with all its rooms and sets; it takes no --in or --set.");
    }
    await expect(handleKeeperCommand(f.runtime, parseCommand(["keeper", "list", "alpha"]))).rejects.toThrow("tt keeper list | register");
  });
});
