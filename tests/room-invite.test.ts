import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PassThrough } from "node:stream";
import { Terminal } from "@xterm/headless";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { openDatabase } from "../src/db.js";
import { TalkingStickService } from "../src/service.js";
import { deriveHarnessCliIdentity, deriveHumanCliIdentity } from "../src/identity.js";
import { parseCommand } from "../src/cli/parser.js";
import { runChatSession } from "../src/cli/chat.js";
import { handleInviteCommand, renderHeadlessInvite, type InviteCommandOptions } from "../src/cli/room-invite.js";
import { handleUpCommand } from "../src/cli/up.js";
import { handleRoomCommand, briefTarget } from "../src/cli/room-admin.js";
import { formatChatEvent } from "../src/cli/chat-format.js";
import { formatEventLine } from "../src/cli/event-stream.js";
import { RESTRICTED_WORKER_NOTE } from "../src/cli/server-commands.js";
import { acquireLaunchLock, readLaunchRecord } from "../src/launch-record.js";
import { findOccupiedSeat } from "../src/seat-census.js";
import { launchAgentPath } from "../src/server/launchd.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";
import type { Runtime } from "../src/cli/runtime.js";
import { DEFAULT_JOIN_TIMEOUT_MS } from "../src/workspace-launch-run.js";
import { FakeHerdr } from "./fixtures/fake-herdr.js";

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  process.exitCode = undefined;
});

function createTestEnv(options: { installed?: string[]; withHerdr?: boolean; tempPrefix?: string } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), options.tempPrefix ?? "tt-invite-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const repo = path.join(root, "shrooms");
  const other = path.join(root, "other");
  const bin = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  for (const dir of [home, repo, other, bin, dataDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const executables = ["tt", ...(options.installed ?? ["claude", "codex", "grok", "agy"])];
  for (const name of executables) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\necho opencode 2.4.1\n", { mode: 0o755 });
  }
  for (const dir of [[".claude", "skills"], [".agents", "skills"], [".gemini", "config", "skills"]]) {
    const skill = path.join(home, ...dir, "rooms");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
  }

  const service = new TalkingStickService({ dataDir });
  const commands = new TalkingStickCommands(service);
  cleanup.push(() => commands.close());
  const runtime = { commands, close: () => commands.close() } as unknown as Runtime;
  const room = commands.openRoom({ context_path: repo });

  const env: NodeJS.ProcessEnv = {
    PATH: bin,
    HOME: home,
    TALKING_STICK_DATA_DIR: dataDir,
    TT_SERVER_STATE_DIR: process.env.TT_SERVER_STATE_DIR,
    ...(options.withHerdr ? { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_TAB_ID: "w1:t1", HERDR_WORKSPACE_ID: "w1" } : {})
  };

  let loaded = false;
  const inviteOptions: InviteCommandOptions = {
    env,
    homeDir: home,
    platform: "darwin",
    launchctl: (args) => {
      if (args[0] === "print" && !loaded) throw new Error("not loaded");
    },
    liveness: () => "gone",
    installService: (installDataDir, installRoot) => {
      const plist = launchAgentPath(home);
      fs.mkdirSync(path.dirname(plist), { recursive: true });
      fs.writeFileSync(
        plist,
        `<key>TALKING_STICK_DATA_DIR</key>\n<string>${installDataDir}</string>\n` +
        `<key>TT_SERVER_STATE_DIR</key>\n<string>${path.dirname(installRoot.dir)}</string>\n`
      );
      loaded = true;
      return plist;
    }
  };

  const runInvite = async (args: string[], overrides: Partial<InviteCommandOptions> = {}) => {
    const output: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const parsed = parseCommand(["invite", ...args, "--in", room.room_id, "--json"]);
    try {
      await handleInviteCommand(
        runtime,
        parsed,
        () => briefTarget(runtime, parsed, undefined),
        { ...inviteOptions, ...overrides }
      );
    } finally {
      stdout.mockRestore();
    }
    return JSON.parse(output.join(""));
  };

  const openServerStore = () => {
    const store = new ServerStore(serverPaths(prepareServerRoot(dataDir, env).dir).database);
    cleanup.push(() => store.close());
    return store;
  };

  return { root, home, repo, other, bin, dataDir, env, service, commands, runtime, room, inviteOptions, runInvite, openServerStore };
}

test("declining full access cancels a headless invite before recording a worker or invite", async () => {
  const t = createTestEnv();
  const confirmFullAccess = vi.fn(() => { throw new Error("Launch cancelled"); });
  await expect(t.runInvite(["claude", "--headless"], { confirmFullAccess })).rejects.toThrow("Launch cancelled");
  expect(confirmFullAccess).toHaveBeenCalledExactlyOnceWith(t.dataDir);
  expect(t.openServerStore().workers()).toEqual([]);
  expect(t.service.getRecentRoomEvents({ room_id: t.room.room_id, event_types: ["invite"], limit: 10 })).toEqual([]);
  confirmFullAccess.mockClear();
  await t.runInvite(["claude", "--headless", "--restricted"], { confirmFullAccess });
  expect(confirmFullAccess).not.toHaveBeenCalled();
  expect(JSON.parse(t.openServerStore().worker("shrooms-claude")!.spec_json).permissions.mode).toBe("default");
});

describe("room_invites service and join linking (migration 42)", () => {
  test("links invited_by on exact TT_INVITE_ID match and rejects forged/mismatched tokens", () => {
    const t = createTestEnv();
    const operator = deriveHumanCliIdentity({ username: "wojtek" });
    const created = t.commands.createRoomInvite(operator, {
      room_id: t.room.room_id,
      harness: "codex",
      mode: "headless",
      worker_id: "shrooms-codex",
      model: "gpt-5.4",
      restricted: false
    });
    expect(created.invite).toMatchObject({
      room_id: t.room.room_id,
      harness: "codex",
      mode: "headless",
      invited_by: operator.agent_id,
      worker_id: "shrooms-codex",
      model: "gpt-5.4",
      restricted: false,
      joined_agent_id: null,
      joined_at: null
    });

    // Event is emitted and formatted cleanly.
    const events = t.commands.getRoomEvents({ room_id: t.room.room_id, after_event_seq: 0 });
    const inviteEvent = events.find((e) => e.event_type === "invite");
    expect(inviteEvent?.invite).toMatchObject({
      invite_id: created.invite.invite_id,
      harness: "codex",
      mode: "headless",
      worker_id: "shrooms-codex",
      model: "gpt-5.4"
    });
    expect(formatEventLine(inviteEvent!)).toContain("invite");
    expect(formatEventLine(inviteEvent!)).toContain("codex (headless, model=gpt-5.4)");
    expect(formatChatEvent(inviteEvent!, {
      self_agent_id: operator.agent_id,
      color: false,
      name_of: (id) => id,
      show_turn_events: false
    })).toContain("invited codex (headless)");

    // Wrong harness with that invite_id must NOT claim it.
    const claude = deriveHarnessCliIdentity({
      env: { CLAUDECODE: "1", CLAUDE_SESSION_ID: "claude-wrong-1" }
    })!;
    t.commands.joinPath(claude, {
      context_path: t.repo,
      room_id: t.room.room_id,
      invite_id: created.invite.invite_id
    });
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id, pending_only: true })).toHaveLength(1);
    const afterWrong = t.commands.getRoomState({ room_id: t.room.room_id }).members.find((m) => m.agent_id === claude.agent_id);
    expect(afterWrong?.invited_by ?? null).toBeNull();

    // Matching harness + invite_id claims it and sets invited_by.
    const codex = deriveHarnessCliIdentity({
      env: { CODEX_THREAD_ID: "codex-match-1" }
    })!;
    t.commands.joinPath(codex, {
      context_path: t.repo,
      room_id: t.room.room_id,
      invite_id: created.invite.invite_id
    });
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id, pending_only: true })).toHaveLength(0);
    const claimed = t.commands.listRoomInvites({ room_id: t.room.room_id })[0];
    expect(claimed.joined_agent_id).toBe(codex.agent_id);
    expect(claimed.joined_at).toBeTruthy();
    const codexMember = t.commands.getRoomState({ room_id: t.room.room_id }).members.find((m) => m.agent_id === codex.agent_id);
    expect(codexMember?.invited_by).toBe(operator.agent_id);
  });

  test("leaves invited_by null and invite pending when same harness joins without TT_INVITE_ID", () => {
    const t = createTestEnv();
    const operator = deriveHumanCliIdentity({ username: "wojtek" });
    t.commands.createRoomInvite(operator, {
      room_id: t.room.room_id,
      harness: "grok",
      mode: "pane"
    });
    const grok = deriveHarnessCliIdentity({
      env: { CMUX_AGENT_LAUNCH_KIND: "grok", GROK_SESSION_ID: "grok-1" }
    })!;
    t.commands.joinPath(grok, { context_path: t.repo, room_id: t.room.room_id });
    const member = t.commands.getRoomState({ room_id: t.room.room_id }).members.find((m) => m.agent_id === grok.agent_id);
    expect(member?.invited_by ?? null).toBeNull();
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id, pending_only: true })).toHaveLength(1);
  });

  test("refuses createRoomInvite and assertRoomAdmission on a closed room", () => {
    const t = createTestEnv();
    const operator = deriveHumanCliIdentity({ username: "wojtek" });
    const db = openDatabase({ dataDir: t.dataDir });
    try {
      db.prepare("UPDATE path_rooms SET state = 'closed' WHERE room_id = ?").run(t.room.room_id);
    } finally {
      db.close();
    }
    expect(() => t.commands.assertRoomAdmission(t.room.room_id)).toThrow(/closed/i);
    expect(() => t.commands.createRoomInvite(operator, {
      room_id: t.room.room_id,
      harness: "codex",
      mode: "headless"
    })).toThrow(/closed/i);
  });
});

describe("tt invite headless path (keeper / outside pane host)", () => {
  test("defaults to headless outside Herdr/tmux, says so, adds worker with TT_INVITE_ID, and never joins caller", async () => {
    const t = createTestEnv();
    const result = await t.runInvite(["codex", "--model", "gpt-5.4"]);
    expect(result).toMatchObject({
      status: "invited",
      mode: "headless",
      auto_headless: true,
      room_id: t.room.room_id,
      harness: "codex",
      worker_id: "shrooms-codex",
      worker_action: "added",
      model: "gpt-5.4",
      restricted: false,
      service: { state: "installed" }
    });
    expect(renderHeadlessInvite(result)).toContain("Not in a Herdr or tmux pane; starting headless.");

    // Worker spec carries model and TT_INVITE_ID.
    const row = t.openServerStore().worker("shrooms-codex");
    expect(row).not.toBeNull();
    const spec = JSON.parse(row!.spec_json);
    expect(spec.model).toBe("gpt-5.4");
    expect(spec.permissions).toEqual({ harness: "codex", sandbox: "danger-full-access", approval: "never" });
    expect(spec.env).toContainEqual({ name: "TT_INVITE_ID", from: "literal", value: result.invite.invite_id });

    // Caller never joined the room.
    expect(t.commands.getRoomState({ room_id: t.room.room_id }).members).toHaveLength(0);
    // Invite row + event recorded.
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toHaveLength(1);
  });

  test("--print previews headless invite with zero side effects", async () => {
    const t = createTestEnv();
    const result = await t.runInvite(["claude", "--restricted", "--print"]);
    expect(result).toMatchObject({
      status: "preview",
      mode: "headless",
      auto_headless: true,
      harness: "claude",
      worker_id: "shrooms-claude",
      worker_action: "add",
      restricted: true
    });
    expect(renderHeadlessInvite(result)).toContain(RESTRICTED_WORKER_NOTE);
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toHaveLength(0);
    expect(fs.existsSync(serverPaths(prepareServerRoot(t.dataDir, t.env).dir).database)).toBe(false);
  });

  test("a headless preview on Linux succeeds even when the server is stopped", async () => {
    const t = createTestEnv();
    const result = await t.runInvite(["codex", "--print"], { platform: "linux" });
    expect(result).toMatchObject({
      status: "preview",
      mode: "headless",
      worker_action: "add",
      service: { state: "not_started" }
    });
    expect(process.exitCode).toBeUndefined();
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toHaveLength(0);
  });

  test("refuses --pane outside a pane host in one line", async () => {
    const t = createTestEnv();
    await expect(t.runInvite(["claude", "--pane"])).rejects.toThrow(
      /Cannot invite a pane outside Herdr or tmux/
    );
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toHaveLength(0);
  });

  test("enforces one-seat census against live room members and active headless workers", async () => {
    const t = createTestEnv();
    // Live member occupies claude's seat.
    const claude = deriveHarnessCliIdentity({ env: { CLAUDECODE: "1", CLAUDE_SESSION_ID: "claude-live-1" } })!;
    t.commands.joinPath(claude, { context_path: t.repo, room_id: t.room.room_id });
    await expect(t.runInvite(["claude"])).rejects.toThrow(/already live in this room/);

    // Invite codex once -> succeeds; inviting codex again -> blocked by active headless worker.
    await t.runInvite(["codex"]);
    await expect(t.runInvite(["codex"])).rejects.toThrow(/already has a headless worker shrooms-codex/);
  });

  test("restarts a stopped headless worker cleanly with the new model and invite id", async () => {
    const t = createTestEnv();
    await t.runInvite(["codex"]);
    const store = t.openServerStore();
    store.setDesired("shrooms-codex", "stopped", "human:wojtek", new Date().toISOString());

    const restarted = await t.runInvite(["codex", "--model", "o3", "--restricted"]);
    expect(restarted).toMatchObject({
      status: "invited",
      worker_id: "shrooms-codex",
      worker_action: "restarted",
      model: "o3",
      restricted: true
    });
    const row = t.openServerStore().worker("shrooms-codex")!;
    expect(row.desired).toBe("running");
    expect(row.fresh_next).toBe(1);
    const spec = JSON.parse(row.spec_json);
    expect(spec.model).toBe("o3");
    expect(spec.permissions).toEqual({ harness: "codex", sandbox: "workspace-write", approval: "on-request" });
    expect(spec.env).toContainEqual({ name: "TT_INVITE_ID", from: "literal", value: restarted.invite.invite_id });
  });

  test("disambiguates worker name when default name belongs to another room", async () => {
    const t = createTestEnv();
    const otherShrooms = path.join(t.root, "other-parent", "shrooms");
    fs.mkdirSync(otherShrooms, { recursive: true });
    const store = t.openServerStore();
    store.addWorker(
      { worker_id: "shrooms-codex", harness: "codex", cwd: otherShrooms, permissions: { harness: "codex", sandbox: "danger-full-access", approval: "never" }, env: [] },
      "human:wojtek",
      new Date().toISOString()
    );

    const result = await t.runInvite(["codex"]);
    expect(result.worker_id).toMatch(/^shrooms-codex-[0-9a-f]{6}$/);
  });

  test("validates --model per harness and rejects unknown flags", async () => {
    const t = createTestEnv({ installed: ["claude", "codex", "grok", "agy", "opencode"] });
    await expect(t.runInvite(["agy", "--model", "gemini-2.5-pro"])).rejects.toThrow(/Antigravity does not accept --model at add time.*\/model, tt server model or Orrery/);
    const grokResult = await t.runInvite(["grok", "--model", "grok-4.6"]);
    expect(grokResult.mode).toBe("headless");
    expect(grokResult.model).toBe("grok-4.6");
    expect(renderHeadlessInvite(grokResult as Extract<typeof grokResult, { mode: "headless" }>)).toContain("configured model grok-4.6");
    await expect(t.runInvite(["claude", "--model", "--headless"])).rejects.toThrow(/--model needs a value/);
    await expect(t.runInvite(["opencode", "--model", "bad-ref"])).rejects.toThrow(/<provider>\/<model>/i);
    await expect(t.runInvite(["claude", "--bogus"])).rejects.toThrow(/Unknown option --bogus/);
    await expect(t.runInvite(["claude", "--headless", "--pane"])).rejects.toThrow(/mutually exclusive/);
  });

  test("tt room invite works as an alias for tt invite", async () => {
    const t = createTestEnv();
    const output: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const prevEnv = { ...process.env };
    Object.assign(process.env, t.env);
    delete process.env.HERDR_ENV;
    delete process.env.HERDR_PANE_ID;
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    try {
      await handleRoomCommand(t.runtime, parseCommand(["room", "invite", "claude", "--in", t.room.room_id, "--print", "--json"]));
    } finally {
      stdout.mockRestore();
      for (const key of [...Object.keys(t.env), "HERDR_ENV", "HERDR_PANE_ID", "TMUX", "TMUX_PANE"]) {
        if (prevEnv[key] === undefined) delete process.env[key];
        else process.env[key] = prevEnv[key];
      }
    }
    const parsed = JSON.parse(output.join(""));
    expect(parsed).toMatchObject({ status: "preview", mode: "headless", harness: "claude", worker_id: "shrooms-claude" });
  });
});

describe("inviting from chat", () => {
  async function chatInvite(
    t: ReturnType<typeof createTestEnv>,
    inviteOptions: InviteCommandOptions,
    terminal: boolean,
    check: (input: PassThrough, seen: (text: string) => boolean, screen: () => Promise<string>) => Promise<void>
  ) {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { columns: 55, rows: 24 });
    const vt = terminal ? new Terminal({ cols: 55, rows: 24, allowProposedApi: true }) : undefined;
    let transcript = "";
    output.on("data", (chunk) => {
      const text = chunk.toString();
      transcript += text;
      vt?.write(text);
    });
    const screen = async () => {
      if (!vt) return transcript;
      await new Promise<void>(resolve => vt.write("\u001b[0m", resolve));
      const buffer = vt.buffer.active;
      return Array.from({ length: vt.rows }, (_, row) =>
        buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "").join("\n");
    };
    const chat = runChatSession({
      runtime: t.runtime,
      identity: deriveHumanCliIdentity({ username: "try-lead", sessionKind: "human_chat" }),
      context_path: t.room.canonical_path, room_id: t.room.room_id, inviteOptions,
      input, output, terminal, inline: terminal, color: false, history: 0, show_turn_events: false, poll_ms: 5
    });
    const seen = (text: string) => transcript.includes(text);
    try {
      await vi.waitFor(() => expect(seen("Talking Stick chat")).toBe(true));
      await check(input, seen, screen);
    } finally {
      if (terminal) input.write("\u0004");
      else input.end("/quit\n");
      await chat;
      vt?.dispose();
    }
  }

  test("/invite uses headless outside a pane host and records the chat console as inviter", async () => {
    const t = createTestEnv();
    await chatInvite(t, t.inviteOptions, false, async (input, seen) => {
      input.write("/invite codex\n");
      await vi.waitFor(() => expect(seen("Not in a Herdr or tmux pane; starting headless.")).toBe(true));
      expect(seen("added headless worker shrooms-codex")).toBe(true);
      expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toMatchObject([
        { harness: "codex", mode: "headless", invited_by: "human:try-lead" }
      ]);
      input.write("/invite codex\n");
      await vi.waitFor(() => expect(seen("already has a headless worker shrooms-codex")).toBe(true));
      expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toHaveLength(1);
    });
  });

  test("quitting chat stops waiting for a pane while a late join can still claim its invite", async () => {
    const t = createTestEnv({ withHerdr: true });
    const herdr = new FakeHerdr();
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const operator = deriveHumanCliIdentity({ username: "try-lead", sessionKind: "human_chat" });
    let exited = false;
    const chat = runChatSession({
      runtime: t.runtime, identity: operator, context_path: t.repo, room_id: t.room.room_id,
      input, output, terminal: false, color: false, history: 0, show_turn_events: false, poll_ms: 5,
      inviteOptions: { ...t.inviteOptions, runner: herdr.runner, joinTimeoutMs: 3_500 }
    }).then(() => { exited = true; });
    try {
      input.write("/invite codex\n");
      await vi.waitFor(() => expect(readLaunchRecord(t.dataDir, t.room.canonical_path)?.agents.codex?.state).toBe("started"));
      input.write("/quit\n");
      await vi.waitFor(() => expect(exited).toBe(true));
    } finally {
      input.end();
      await chat;
    }

    const invites = t.commands.listRoomInvites({ room_id: t.room.room_id, pending_only: true });
    expect(invites).toMatchObject([{ harness: "codex", invited_by: operator.agent_id }]);
    expect(t.commands.getRoomEvents({ room_id: t.room.room_id, include_all: true })
      .filter((event) => event.event_type === "invite")).toHaveLength(1);
    const codex = deriveHarnessCliIdentity({ env: { CODEX_THREAD_ID: "late-pane" } })!;
    t.commands.joinPath(codex, { context_path: t.repo, room_id: t.room.room_id, invite_id: invites[0].invite_id });
    expect(t.commands.getRoomState({ room_id: t.room.room_id }).members)
      .toContainEqual(expect.objectContaining({ agent_id: codex.agent_id, invited_by: operator.agent_id }));
  });

  test("the member menu can invite into an empty room through the pane launch path", async () => {
    const tempPrefix = `tt-invite-${"long-path-".repeat(8)}`;
    const t = createTestEnv({ withHerdr: true, tempPrefix });
    const herdr = new FakeHerdr();
    await chatInvite(t, {
      ...t.inviteOptions, runner: herdr.runner, joinTimeoutMs: 0,
      readStartTime: (pid) => herdr.startTimes.get(pid) ?? null
    }, true, async (input, seen, screen) => {
      input.write("/members\r");
      await vi.waitFor(() => expect(seen("Invite…")).toBe(true));
      input.write("\r");
      await vi.waitFor(() => expect(seen("Invite a harness")).toBe(true));
      input.write("\r");
      await vi.waitFor(async () => {
        const visible = await screen();
        expect(visible).toContain("you invited claude (pane)");
        expect(visible).toContain("Invited claude in a pane");
        expect(visible).toContain("~/.claude.json");
      });
      expect(herdr.calls.filter(([group, action]) => group === "agent" && action === "start")).toHaveLength(1);
      expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toMatchObject([
        { harness: "claude", mode: "pane", invited_by: "human:try-lead" }
      ]);
    });
  });
});

describe("tt invite pane path (inside Herdr/tmux)", () => {
  test("defaults to pane inside Herdr, skips chat pane, puts --model before --prompt-interactive, and passes TT_INVITE_ID", async () => {
    const t = createTestEnv({ withHerdr: true });
    const herdr = new FakeHerdr();
    const preview = await t.runInvite(["agy", "--model", "gemini-2.5-pro", "--print"], {
      runner: herdr.runner,
      readStartTime: (pid) => herdr.startTimes.get(pid) ?? null
    });
    expect(preview).toMatchObject({
      status: "preview",
      mode: "pane",
      harness: "antigravity",
      model: "gemini-2.5-pro"
    });
    expect(preview.plan.chat.action).toBe("skip");
    const splitStep = preview.plan.steps.find((s: { kind: string }) => s.kind === "split");
    expect(splitStep.argv).toContain("TT_INVITE_ID=<invite-id>");
    const startStep = preview.plan.steps.find((s: { kind: string }) => s.kind === "start");
    const modelIdx = startStep.argv.indexOf("--model");
    const promptFlagIdx = startStep.argv.indexOf("--prompt-interactive");
    expect(modelIdx).toBeGreaterThan(-1);
    expect(startStep.argv[modelIdx + 1]).toBe("gemini-2.5-pro");
    expect(modelIdx).toBeLessThan(promptFlagIdx);
  });

  test("places --model before --prompt in OpenCode V2 pane preview", async () => {
    const t = createTestEnv({ withHerdr: true, installed: ["opencode"] });
    const herdr = new FakeHerdr();
    const preview = await t.runInvite(["opencode", "--model", "openai/gpt-5", "--print"], {
      runner: herdr.runner,
      readStartTime: (pid) => herdr.startTimes.get(pid) ?? null
    });
    expect(preview).toMatchObject({ status: "preview", mode: "pane", harness: "opencode", model: "openai/gpt-5" });
    const startStep = preview.plan.steps.find((s: { kind: string }) => s.kind === "start");
    const command = startStep.argv[startStep.argv.length - 1] as string;
    expect(command).toContain("'--model' 'openai/gpt-5' '--prompt'");
  });

  test("refuses --restricted in pane mode and allows --headless override inside Herdr", async () => {
    const t = createTestEnv({ withHerdr: true });
    const herdr = new FakeHerdr();
    await expect(t.runInvite(["claude", "--restricted"], { runner: herdr.runner })).rejects.toThrow(
      /--restricted applies to headless workers/
    );
    const headless = await t.runInvite(["claude", "--headless", "--print"], { runner: herdr.runner });
    expect(headless).toMatchObject({ status: "preview", mode: "headless", auto_headless: false, harness: "claude" });
  });

  test("refuses pane invite when an active headless worker already occupies that harness seat", async () => {
    const t = createTestEnv({ withHerdr: true });
    const herdr = new FakeHerdr();
    const store = t.openServerStore();
    store.addWorker(
      { worker_id: "shrooms-codex", harness: "codex", cwd: t.repo, permissions: { harness: "codex", sandbox: "danger-full-access", approval: "never" }, env: [] },
      "human:wojtek",
      new Date().toISOString()
    );
    await expect(t.runInvite(["codex", "--pane"], { runner: herdr.runner })).rejects.toThrow(
      /already has a headless worker shrooms-codex/
    );
  });

  test("down waits for an invite that already holds the launch lock", async () => {
    const t = createTestEnv({ withHerdr: true });
    const herdr = new FakeHerdr();
    let entered!: () => void;
    let submit!: () => void;
    const submitted = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { submit = resolve; });
    const invite = t.runInvite(["claude", "--pane"], {
      runner: herdr.runner,
      startRunner: async (args, options) => {
        if (args[0] === "agent" && args[1] === "start") {
          entered();
          await resume;
        }
        return herdr.runner(args, options);
      },
      joinTimeoutMs: 0
    });
    await Promise.race([submitted, invite.then(() => { throw new Error("The invite exited before reaching the launch."); })]);
    const down = promisify(execFile)(process.execPath, [path.resolve("dist/cli.js"), "down", "--timeout", "0s",
      "--agent", "human:fixture", "--json"], {
      cwd: t.repo, env: { ...process.env, ...t.env, TT_ROOM: "", TALKING_STICK_DISABLE_SKILL_SYNC: "1" }
    });
    try {
      const finishedEarly = await Promise.race([down.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 350))]);
      expect(finishedEarly).toBe(false);
      expect(t.service.getRoomDown(t.room.room_id)).toBeNull();
    } finally {
      submit();
      await invite;
      await down;
    }
    const events = t.service.getRoomEvents({ room_id: t.room.room_id, include_all: true }).map(event => event.event_type);
    expect(events.indexOf("invite")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("room_closing")).toBeGreaterThan(events.indexOf("invite"));
    expect(t.service.getRoomDown(t.room.room_id)?.phase).toBe("down");
  });

  test("records model in LaunchRecordAgent (D3) when executing a pane invite", async () => {
    const t = createTestEnv({ withHerdr: true });
    const herdr = new FakeHerdr();
    const result = await t.runInvite(["claude", "--model", "claude-opus-4-6"], {
      runner: herdr.runner,
      readStartTime: (pid) => herdr.startTimes.get(pid) ?? null,
      joinTimeoutMs: 0,
      sleep: async () => {}
    });
    expect(result.invite).toMatchObject({ harness: "claude", mode: "pane", model: "claude-opus-4-6" });
    const startCall = herdr.calls.find((argv) => argv[0] === "agent" && argv[1] === "start");
    expect(startCall).toContain("--model");
    expect(startCall).toContain("claude-opus-4-6");
    const record = readLaunchRecord(t.dataDir, t.room.canonical_path);
    expect(record?.agents.claude?.model).toBe("claude-opus-4-6");
  });
});

test("a pane invite keeps the full join wait and reports join_timed_out", async () => {
  const t = createTestEnv({ withHerdr: true });
  const herdr = new FakeHerdr();
  herdr.startBehavior.codex = "never_joins";
  let clock = 0;
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let result;
  try {
    result = await t.runInvite(["codex", "--pane"], {
      runner: herdr.runner,
      readStartTime: (pid) => herdr.startTimes.get(pid) ?? null,
      sleep: async (ms) => { clock += ms; },
      now: () => clock
    });
  } finally { stderr.mockRestore(); }
  expect(clock).toBe(DEFAULT_JOIN_TIMEOUT_MS);
  expect(result.status).toBe("partial");
  expect(result.agent).toMatchObject({ state: "started", join_timed_out: true });
  expect(result.agent.still_starting).toBeUndefined();
  expect(process.exitCode).toBe(1);
});

describe("findOccupiedSeat", () => {
  test("ignores gone members and held/stopped workers", () => {
    const roomPath = fs.realpathSync(os.tmpdir());
    expect(findOccupiedSeat({
      harness: "codex",
      roomCanonicalPath: roomPath,
      members: [{
        agent_id: "codex:1",
        harness_name: "codex",
        status: "inactive",
        process_liveness: "gone"
      } as never],
      workers: [{
        worker_id: "tmp-codex",
        harness: "codex",
        cwd: roomPath,
        desired: "stopped",
        hold_reason: null,
        stop_reason: "stopped",
        generation: null
      } as never]
    })).toBeNull();
  });
});

describe("seat census worker rules", () => {
  const roomPath = fs.realpathSync(os.tmpdir());
  const worker = (fields: Record<string, unknown>) => ({
    worker_id: "tmp-codex", harness: "codex", cwd: roomPath, desired: "running", hold_reason: null, generation: null, ...fields
  }) as never;
  const seat = (fields: Record<string, unknown>) =>
    findOccupiedSeat({ harness: "codex", roomCanonicalPath: roomPath, members: [], workers: [worker(fields)] });

  test("a held running worker keeps its seat and names its remedy", () => {
    expect(seat({ hold_reason: "crash_loop" })).toMatchObject({ source: "worker", id: "tmp-codex", state: "held: crash_loop",
      detail: `codex already has a headless worker tmp-codex (held: crash_loop) for this room (${roomPath}). Next: tt server resume tmp-codex.` });
    expect(seat({ hold_reason: "resume_failed" })?.detail).toContain("Next: tt server restart tmp-codex --fresh.");
  });

  test("a paused worker keeps its seat", () => {
    expect(seat({ desired: "paused" })?.detail)
      .toBe(`codex already has a headless worker tmp-codex (paused) for this room (${roomPath}). Next: tt server resume tmp-codex.`);
  });

  test("a stopped worker keeps its seat until its generation ends", () => {
    const live = { generation: 3, state: "busy", ended_at: null };
    expect(seat({ desired: "stopped", generation: live })?.state).toBe("stopping");
    expect(seat({ desired: "stopped", generation: { ...live, state: "dead", ended_at: new Date().toISOString() } })).toBeNull();
    expect(seat({ desired: "stopped", hold_reason: "crash_loop" })).toBeNull();
  });

  test("a running worker reports its generation state", () => {
    expect(seat({})?.state).toBe("starting");
    expect(seat({ generation: { generation: 1, state: "busy", ended_at: null } })?.detail)
      .toBe(`codex already has a headless worker tmp-codex (busy) for this room (${roomPath}).`);
  });
});

describe("tt invite against held and paused workers", () => {
  test("a held running worker blocks a second invite and names the resume command", async () => {
    const t = createTestEnv();
    await t.runInvite(["codex"]);
    t.openServerStore().db.prepare("UPDATE workers SET hold_reason = 'crash_loop' WHERE worker_id = 'shrooms-codex'").run();
    await expect(t.runInvite(["codex"])).rejects.toThrow(
      /shrooms-codex \(held: crash_loop\).*Next: tt server resume shrooms-codex\./);
    await expect(t.runInvite(["codex", "--print"])).rejects.toThrow(/Next: tt server resume shrooms-codex\./);
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toHaveLength(1);
  });

  test("a paused worker blocks an invite; a stopped one whose session ended is restarted", async () => {
    const t = createTestEnv();
    await t.runInvite(["codex"]);
    const store = t.openServerStore();
    const at = new Date().toISOString();
    store.setDesired("shrooms-codex", "paused", "human:test", at);
    await expect(t.runInvite(["codex"])).rejects.toThrow(/\(paused\).*Next: tt server resume shrooms-codex\./);
    store.recordGeneration({ worker_id: "shrooms-codex", generation: 1, pid: 12, process_started_at: "started",
      pgid: 12, session_id: "native-1", state: "idle", started_at: at });
    store.setDesired("shrooms-codex", "stopped", "human:test", at);
    await expect(t.runInvite(["codex"])).rejects.toThrow(/\(stopping\)/);
    store.endGeneration("shrooms-codex", 1, at, { reason: "stopped" });
    expect(await t.runInvite(["codex"])).toMatchObject({ worker_id: "shrooms-codex", worker_action: "restarted" });
  });

  test("a headless invite waits for the room launch lock", async () => {
    const t = createTestEnv();
    const release = acquireLaunchLock(t.dataDir, t.room.canonical_path);
    try {
      await expect(t.runInvite(["codex"])).rejects.toThrow(/Another tt up may be launching/);
    } finally {
      release();
    }
    expect(t.openServerStore().worker("shrooms-codex")).toBeNull();
  }, 15_000);
});

describe("seat census in a nested room", () => {
  // A Git repo whose room is the root, with an older room nested inside it.
  const nestedSetup = () => {
    const t = createTestEnv({ withHerdr: true });
    execFileSync("git", ["init", "-q", t.repo]);
    const nested = path.join(t.repo, "nested");
    fs.mkdirSync(path.join(nested, "pkg"), { recursive: true });
    const nestedRoom = t.service.joinPath({ agent_id: "human:fixture", context_path: nested, force_new: true });
    expect(nestedRoom.canonical_path).toBe(nested);
    const herdr = new FakeHerdr();
    const capture = async (run: () => Promise<void>) => {
      const output: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output.push(String(chunk)); return true; });
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try { await run(); } finally { stdout.mockRestore(); stderr.mockRestore(); }
      return JSON.parse(output.join(""));
    };
    const up = (dir: string, extra: string[]) => capture(() => handleUpCommand(t.runtime,
      parseCommand(["up", "--path", dir, "--agents", "codex", "--timeout", "0s", "--json", ...extra]),
      { env: t.env, homeDir: t.home, runner: herdr.runner, readStartTime: (pid) => herdr.startTimes.get(pid) ?? null,
        stdinIsTTY: false, stdoutIsTTY: false, sleep: async () => {}, startLocalChat: async () => {} }));
    const headless = (dir: string) => capture(() => handleUpCommand(t.runtime,
      parseCommand(["up", "--headless", "--path", dir, "--agents", "codex", "--print", "--json"]),
      { env: t.env, homeDir: t.home, headless: { platform: "linux", liveness: () => "gone" } }));
    const invite = (roomId: string) => capture(() => {
      const parsed = parseCommand(["invite", "codex", "--headless", "--print", "--in", roomId, "--json"]);
      return handleInviteCommand(t.runtime, parsed, () => briefTarget(t.runtime, parsed, undefined), t.inviteOptions);
    });
    const splits = () => herdr.calls.filter((call) => call[1] === "split").length;
    return { ...t, nested, nestedRoomId: nestedRoom.room_id, up, headless, invite, splits };
  };
  const addCodex = (store: ServerStore, cwd: string) => store.addWorker({ worker_id: "nested-codex", harness: "codex", cwd, env: [],
    permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" } }, "human:test", new Date().toISOString());

  test("a worker in a nested room holds that room's seat, not the parent's", async () => {
    const t = nestedSetup();
    const store = t.openServerStore();
    const pkg = path.join(t.nested, "pkg");
    addCodex(store, pkg);
    const detail = `codex already has a headless worker nested-codex (starting) for this room (${pkg}).`;

    const preview = await t.up(t.nested, ["--print"]);
    expect(preview.agents[0]).toMatchObject({ agent: "codex", action: "skip", reason: detail });
    const launch = await t.up(t.nested, []);
    expect(launch.agents[0]).toMatchObject({ agent: "codex", state: "skipped", detail });
    expect(t.splits()).toBe(0);
    expect((await t.headless(t.nested)).skipped).toEqual([detail]);
    await expect(t.invite(t.nestedRoomId)).rejects.toThrow(detail);

    // The parent room is a different room: its codex seat is free.
    expect((await t.up(t.repo, ["--print"])).agents[0]).toMatchObject({ agent: "codex", action: "launch" });
    expect((await t.headless(t.repo)).workers).toMatchObject([{ agent: "codex", action: "add" }]);
    expect(await t.invite(t.room.room_id)).toMatchObject({ status: "preview", worker_action: "add" });
    await t.up(t.repo, []);
    expect(t.splits()).toBe(1);
  });

  test("a held worker whose folder is gone still holds its nested room's seat", async () => {
    const t = nestedSetup();
    const store = t.openServerStore();
    const gone = path.join(t.nested, "gone");
    addCodex(store, gone);
    store.db.prepare("UPDATE workers SET hold_reason = 'folder_missing' WHERE worker_id = 'nested-codex'").run();
    expect((await t.up(t.nested, ["--print"])).agents[0]).toMatchObject({ action: "skip",
      reason: `codex already has a headless worker nested-codex (held: folder_missing) for this room (${gone}). Next: restore the folder; the server starts it again.` });
    expect((await t.up(t.repo, ["--print"])).agents[0]).toMatchObject({ action: "launch" });
  });
});

describe("tt invite with an unreadable worker roster", () => {
  test.each(["headless", "pane"] as const)("refuses a %s invite and starts nothing", async (mode) => {
    const t = createTestEnv({ withHerdr: mode === "pane" });
    const herdr = new FakeHerdr();
    const store = t.openServerStore();
    store.addWorker({ worker_id: "broken-claude", harness: "claude", cwd: t.other, env: [],
      permissions: { harness: "claude", mode: "default" } }, "human:test", new Date().toISOString());
    store.db.prepare("UPDATE workers SET spec_json = '{' WHERE worker_id = 'broken-claude'").run();
    const message = "Cannot tell which headless workers hold seats here. Server database is unreadable; see tt server status. Nothing was started.";
    for (const extra of [["--print"], []]) {
      await expect(t.runInvite(["codex", `--${mode}`, ...extra], { runner: herdr.runner })).rejects.toThrow(message);
    }
    expect(herdr.calls.filter((call) => call[1] === "split")).toHaveLength(0);
    expect(t.commands.listRoomInvites({ room_id: t.room.room_id })).toHaveLength(0);
  });
});

describe("compiled CLI routing for tt invite and tt room invite", () => {
  test("routes both top-level invite and room invite alias through dist/cli.js and links TT_INVITE_ID on join", () => {
    const t = createTestEnv();
    const cli = path.resolve("dist/cli.js");
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...t.env
    };
    delete baseEnv.TT_ROOM;
    delete baseEnv.HERDR_ENV;
    delete baseEnv.HERDR_PANE_ID;
    delete baseEnv.TMUX;
    delete baseEnv.TMUX_PANE;
    delete baseEnv.CLAUDECODE;
    delete baseEnv.CODEX_THREAD_ID;
    delete baseEnv.ANTIGRAVITY_AGENT;
    delete baseEnv.ANTIGRAVITY_CONVERSATION_ID;
    delete baseEnv.ANTIGRAVITY_TRAJECTORY_ID;

    const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8", env: baseEnv });
    expect(help).toContain("tt invite <harness>");

    const preview = JSON.parse(execFileSync(
      process.execPath,
      [cli, "invite", "codex", "--in", t.room.room_id, "--print", "--json"],
      { encoding: "utf8", env: baseEnv }
    ));
    expect(preview).toMatchObject({
      status: "preview",
      mode: "headless",
      auto_headless: true,
      harness: "codex",
      worker_id: "shrooms-codex"
    });

    const aliasPreview = JSON.parse(execFileSync(
      process.execPath,
      [cli, "room", "invite", "claude", "--in", t.room.room_id, "--print", "--json"],
      { encoding: "utf8", env: baseEnv }
    ));
    expect(aliasPreview).toMatchObject({
      status: "preview",
      mode: "headless",
      harness: "claude",
      worker_id: "shrooms-claude"
    });

    // End-to-end join with TT_INVITE_ID surfaces invited_by in `tt room brief`.
    const operator = deriveHumanCliIdentity({ username: "wojtek" });
    const created = t.commands.createRoomInvite(operator, {
      room_id: t.room.room_id,
      harness: "codex",
      mode: "headless"
    });
    execFileSync(
      process.execPath,
      [cli, "join", t.repo, "--in", t.room.room_id, "--json"],
      { encoding: "utf8", env: { ...baseEnv, CODEX_THREAD_ID: "e2e-codex-1", TT_INVITE_ID: created.invite.invite_id } }
    );
    const brief = JSON.parse(execFileSync(
      process.execPath,
      [cli, "room", "brief", t.room.room_id, "--json"],
      { encoding: "utf8", env: baseEnv }
    ));
    expect(brief.members).toContainEqual(expect.objectContaining({
      invited_by: operator.agent_id
    }));
  });

  test("tt chat /who shows invited by and transcript shows the invite system line", async () => {
    const t = createTestEnv();
    const operator = deriveHumanCliIdentity({ username: "try-lead" });
    const created = t.commands.createRoomInvite(operator, {
      room_id: t.room.room_id,
      harness: "codex",
      mode: "headless"
    });
    const codex = deriveHarnessCliIdentity({ env: { CODEX_THREAD_ID: "chat-who-codex" } })!;
    t.commands.joinPath(codex, {
      context_path: t.repo,
      room_id: t.room.room_id,
      invite_id: created.invite.invite_id
    });

    const input = new PassThrough();
    const chunks: string[] = [];
    const output = new PassThrough();
    output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
    const prevEnv = { ...process.env };
    process.env.TALKING_STICK_DATA_DIR = t.dataDir;
    delete process.env.HERDR_ENV;
    delete process.env.HERDR_PANE_ID;
    const chatIdentity = deriveHumanCliIdentity({ username: "wojtek", sessionKind: "human_chat" });
    try {
      const chatPromise = runChatSession({
        runtime: t.runtime,
        identity: chatIdentity,
        context_path: t.repo,
        room_id: t.room.room_id,
        input,
        output,
        terminal: false,
        color: false,
        history: 20,
        show_turn_events: false,
        poll_ms: 20
      });
      input.write("/who\n/quit\n");
      input.end();
      await chatPromise;
    } finally {
      for (const key of ["TALKING_STICK_DATA_DIR", "HERDR_ENV", "HERDR_PANE_ID"]) {
        if (prevEnv[key] === undefined) delete process.env[key];
        else process.env[key] = prevEnv[key];
      }
    }
    const transcript = chunks.join("");
    expect(transcript).toContain("invited codex (headless)");
    expect(transcript).toContain("invited by try-lead");
  });
});

test("pane invite releases its room lock before waiting for local designation approval", async () => {
  const t = createTestEnv({ withHerdr: true });
  const herdr = new FakeHerdr();
  const commit = vi.fn();
  t.commands.prepareKeeperDesignation = () => ({ request: {
    caller: { alias: "fixture", agent_id: "codex:fixture", transport: "codex_queue", pid: 1234 },
    rooms: [{ room_id: t.room.room_id, canonical_path: t.room.canonical_path }]
  }, commit });
  let observedLaunch = false;
  const prompt = vi.fn(async () => {
    const didStart = herdr.calls.some(call => call[0] === "agent" && call[1] === "start");
    acquireLaunchLock(t.dataDir, t.room.canonical_path, { timeoutMs: 10 })();
    observedLaunch = didStart;
    return "unavailable" as const;
  });
  const result = await t.runInvite(["claude", "--pane"], {
    runner: herdr.runner, joinTimeoutMs: 0, env: { ...t.env, CODEX_THREAD_ID: "b906826a-c8a9-4e27-ad16-1bdfc68fa212" },
    approvalPrompter: prompt
  });
  expect(prompt).toHaveBeenCalledOnce();
  expect(observedLaunch).toBe(true);
  expect(result).toMatchObject({ keeper_approval: "needs_operator" });
  expect(result.invite).toBeDefined();
  expect(t.commands.getRoomKeeper(t.room.room_id)).toBeNull();
  expect(commit).not.toHaveBeenCalled();
});
