import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickCommands, TalkingStickService } from "../src/index.js";
import { createChatIdentity, parseChatInviteArgs, runChatSession } from "../src/cli/chat.js";
import { CHAT_COMMANDS, truncateStyled } from "../src/cli/chat-view.js";
import { createMemberMenu, renderMemberMenu } from "../src/cli/member-menu.js";
import { inviteToRoom } from "../src/cli/room-invite.js";
import { ClaudeAdapter } from "../src/server/adapters/claude.js";
import { GrokAdapter } from "../src/server/adapters/grok.js";
import type { WorkerSpec } from "../src/server/adapter.js";
import { BOOT_STAGGER_MS, Server } from "../src/server/daemon.js";
import { launchAgentPath } from "../src/server/launchd.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths, systemProcessLiveness } from "../src/server/run.js";
import { ServerStore } from "../src/server/state.js";

const CLAUDE_FIXTURE = path.resolve("tests/fixtures/claude-stream.cjs");
const GROK_FIXTURE = path.resolve("tests/fixtures/grok-stdio.cjs");
const GROK_MODELS = [
  { modelId: "grok-4.7", name: "Grok 4.7", description: "Default Grok model" },
  { modelId: "grok-4.6", name: "Grok 4.6", description: "Fast Grok model" }
];

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function until(predicate: () => boolean, timeoutMs = 4_000, onTimeout?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for condition.${onTimeout ? `\n${onTimeout()}` : ""}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("G36: chat /invite --model discoverability, validation, and first-start worker model", () => {
  test("parseChatInviteArgs parses flags/models and rejects missing, flag-shaped, duplicate, or unknown options", () => {
    expect(parseChatInviteArgs("claude")).toEqual({ harness: "claude" });
    expect(parseChatInviteArgs("claude --model sonnet")).toEqual({ harness: "claude", model: "sonnet" });
    expect(parseChatInviteArgs("claude --headless --model=claude-sonnet-4-6 --restricted")).toEqual({
      harness: "claude",
      mode: "headless",
      model: "claude-sonnet-4-6",
      restricted: true
    });
    expect(parseChatInviteArgs("--model grok-4.6 grok --headless")).toEqual({
      harness: "grok",
      mode: "headless",
      model: "grok-4.6"
    });
    expect(parseChatInviteArgs("codex --pane --model gpt-5.4")).toEqual({
      harness: "codex",
      mode: "pane",
      model: "gpt-5.4"
    });

    expect(() => parseChatInviteArgs("claude --model")).toThrow(/--model needs a value/);
    expect(() => parseChatInviteArgs("claude --model=")).toThrow(/--model needs a value/);
    expect(() => parseChatInviteArgs("claude --model --headless")).toThrow(/--model needs a value/);
    expect(() => parseChatInviteArgs("claude --model=-foo")).toThrow(/--model needs a value/);
    expect(() => parseChatInviteArgs("claude --model a --model b")).toThrow(/at most once/);
    expect(() => parseChatInviteArgs("claude --headless --pane")).toThrow(/mutually exclusive/);
    expect(() => parseChatInviteArgs("claude --bogus")).toThrow(/Unknown option --bogus/);
    expect(() => parseChatInviteArgs("--model sonnet")).toThrow(/Usage: \/invite <harness>/);
    expect(() => parseChatInviteArgs("claude codex")).toThrow(/Usage: \/invite <harness>/);
  });

  test("terminal help and bare /invite member picker advertise a complete working --model example at 80 and 60 columns", () => {
    const inviteCmd = CHAT_COMMANDS.find((c) => c.name === "invite");
    expect(inviteCmd?.usage).toContain("--model <model>");
    expect(inviteCmd?.description).toMatch(/configured model/i);

    const picker = { ...createMemberMenu([]), phase: "invite" as const };
    const lines = renderMemberMenu(picker, 10, (id) => id, { color: true });
    const footer = lines.at(-1)!;
    const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");
    const at80 = stripAnsi(truncateStyled(footer, 79));
    const at60 = stripAnsi(truncateStyled(footer, 59));
    expect(at80).toContain("/invite claude --headless --model <m>");
    expect(at60).toContain("/invite claude --headless --model <m>");
    expect(at60).toContain("Esc");
    expect(lines[1]).toContain("48;5;237");
  });

  test("mixed-version live owner guard (#50729): refuses Grok headless --model with zero worker/invite writes when owner lacks worker_model_grok, allows unpinned default and supported owner", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-g36-mixed-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, "data");
    const roomDir = path.join(root, "room");
    const binDir = path.join(root, "bin");
    const homeDir = path.join(root, "home");
    fs.mkdirSync(roomDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    for (const bin of ["tt", "grok"]) {
      fs.writeFileSync(path.join(binDir, bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const skill = path.join(homeDir, ".agents", "skills", "rooms");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");

    const inviteEnv: NodeJS.ProcessEnv = {
      PATH: binDir,
      HOME: homeDir,
      TALKING_STICK_DATA_DIR: dataDir,
      TT_SERVER_STATE_DIR: path.join(root, "sv-state")
    };
    const serverRoot = prepareServerRoot(dataDir, inviteEnv);
    const paths = serverPaths(serverRoot.dir);

    // 1. Older live server owner WITHOUT worker_model_grok capability.
    fs.writeFileSync(paths.lock, JSON.stringify({
      pid: 123,
      process_started_at: "fake",
      capabilities: ["worker_model"]
    }));

    const service = new TalkingStickService({ dataDir, hostId: "host-g36-mixed" });
    cleanups.push(() => service.close());
    const identity = createChatIdentity("op");
    const commands = new TalkingStickCommands(service);
    const room = commands.openRoom({ context_path: roomDir });
    const inviteOpts = {
      env: inviteEnv,
      homeDir,
      platform: "darwin" as const,
      liveness: () => "alive" as const,
      launchctl: () => {}
    };

    // Shared CLI/service path refuses explicit Grok --model with upgrade/restart guidance (not worker restart) and ZERO DB writes!
    let refusedMessage = "";
    try {
      await inviteToRoom({ commands, close: () => {} } as never, room.room_id, "grok", identity, {
        ...inviteOpts,
        mode: "headless",
        model: "grok-4.6"
      });
    } catch (error) {
      refusedMessage = error instanceof Error ? error.message : String(error);
    }
    expect(refusedMessage).toMatch(/Upgrade and restart the rooms server before retrying with --model, or omit --model/i);
    expect(refusedMessage).not.toContain("tt server restart");

    // Same check through runChatSession!
    const input = new PassThrough();
    const output = new PassThrough();
    let transcript = "";
    output.on("data", (chunk) => { transcript += String(chunk); });
    const session = runChatSession({
      runtime: { commands, close: () => {} },
      identity,
      context_path: roomDir,
      input,
      output,
      terminal: false,
      color: false,
      history: 10,
      show_turn_events: false,
      poll_ms: 5,
      inviteOptions: inviteOpts
    });
    try {
      await until(() => transcript.includes("In the room") || transcript.includes("room"));
      input.write("/invite grok --headless --model grok-4.6\n");
      await until(() => transcript.includes("Upgrade and restart the rooms server"), 4_000, () => transcript);
      expect(transcript).not.toContain("tt server restart");

      // Verify ZERO worker rows and ZERO room_invites rows were written!
      const storeBefore = new ServerStore(paths.database);
      expect(storeBefore.workers()).toHaveLength(0);
      storeBefore.close();
      expect(service.db.prepare<[string], { cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM room_invites WHERE room_id = ?"
      ).get(room.room_id)!.cnt).toBe(0);

      // 2. Unpinned default Grok invite STILL succeeds against the older live owner!
      input.write("/invite grok --headless\n");
      await until(() => transcript.includes("added headless worker room-grok"), 4_000, () => transcript);
    } finally {
      input.write("/quit\n");
      await session;
    }

    // Remove the unpinned worker so we can verify supported-owner success cleanly.
    const storeMid = new ServerStore(paths.database);
    const prevWorker = storeMid.workers()[0]!;
    expect((JSON.parse(prevWorker.spec_json) as WorkerSpec).model).toBeUndefined();
    storeMid.db.prepare("DELETE FROM workers WHERE worker_id = ?").run(prevWorker.worker_id);
    storeMid.close();

    // 3. Updated live server owner WITH worker_model_grok succeeds!
    fs.writeFileSync(paths.lock, JSON.stringify({
      pid: 123,
      process_started_at: "fake",
      capabilities: ["worker_model", "worker_model_grok"]
    }));
    const supported = await inviteToRoom({ commands, close: () => {} } as never, room.room_id, "grok", identity, {
      ...inviteOpts,
      mode: "headless",
      model: "grok-4.6"
    });
    expect(supported.mode).toBe("headless");
    expect(supported.model).toBe("grok-4.6");
    const storeAfter = new ServerStore(paths.database);
    cleanups.push(() => storeAfter.close());
    expect((JSON.parse(storeAfter.workers()[0]!.spec_json) as WorkerSpec).model).toBe("grok-4.6");
  });

  test("runChatSession /invite writes chosen model to ServerStore, preserves defaults/guards, and delivers chosen model on first worker start for Claude and Grok", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-g36-chat-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, "data");
    const roomDir = path.join(root, "room");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(roomDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Create isolated home with skill stubs and dummy executables so harness discovery stays 100% scratch.
    const homeDir = path.join(root, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    for (const bin of ["tt", "claude", "codex", "grok", "agy", "opencode"]) {
      const p = path.join(binDir, bin);
      fs.writeFileSync(p, "#!/bin/sh\necho opencode 2.4.1\n", { mode: 0o755 });
    }
    for (const dir of [[".claude", "skills"], [".agents", "skills"], [".gemini", "config", "skills"]]) {
      const skill = path.join(homeDir, ...dir, "rooms");
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, "SKILL.md"), "# skill\n");
    }

    const service = new TalkingStickService({ dataDir, hostId: "host-g36" });
    cleanups.push(() => service.close());
    const identity = createChatIdentity("op");

    const input = new PassThrough();
    const output = new PassThrough();
    let transcript = "";
    output.on("data", (chunk) => { transcript += String(chunk); });

    const inviteEnv: NodeJS.ProcessEnv = {
      PATH: binDir,
      HOME: homeDir,
      TALKING_STICK_DATA_DIR: dataDir,
      TT_SERVER_STATE_DIR: path.join(root, "sv-state")
    };
    let loaded = false;

    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close: () => {} },
      identity,
      context_path: roomDir,
      input,
      output,
      terminal: false,
      color: false,
      history: 10,
      show_turn_events: false,
      poll_ms: 5,
      inviteOptions: {
        env: inviteEnv,
        homeDir,
        platform: "darwin",
        launchctl: (args) => {
          if (args[0] === "print" && !loaded) throw new Error("not loaded");
        },
        liveness: () => "gone",
        installService: (installDataDir, installRoot) => {
          const plist = launchAgentPath(homeDir);
          fs.mkdirSync(path.dirname(plist), { recursive: true });
          fs.writeFileSync(
            plist,
            `<key>TALKING_STICK_DATA_DIR</key>\n<string>${installDataDir}</string>\n` +
            `<key>TT_SERVER_STATE_DIR</key>\n<string>${path.dirname(installRoot.dir)}</string>\n`
          );
          loaded = true;
          return plist;
        }
      }
    });

    try {
      await until(() => transcript.includes("room") || transcript.includes("In the room") || transcript.includes("Just you"));

      const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

      // 1. Claude with explicit --model
      input.write("/invite claude --headless --model claude-sonnet-4-6\n");
      await until(() => transcript.includes("configured model claude-sonnet-4-6") && transcript.includes("added headless worker"));
      await settle();

      // 2. Grok with explicit --model
      input.write("/invite grok --headless --model grok-4.6\n");
      await until(() => transcript.includes("added headless worker room-grok") && transcript.includes("configured model grok-4.6"), 4_000, () => transcript);
      await settle();

      // 3. Codex default (no --model)
      input.write("/invite codex --headless\n");
      await until(() => transcript.includes("added headless worker room-codex"), 4_000, () => transcript);
      await settle();

      // 4. Antigravity add-time refusal with /model guidance
      input.write("/invite agy --headless --model gemini-2.5-pro\n");
      await until(() => transcript.includes("Antigravity does not accept --model at add time") && transcript.includes("/model, tt server model or Orrery"));
      await settle();

      // 5. Flag-shaped --model rejected before launch
      input.write("/invite claude --model --headless\n");
      await until(() => transcript.includes("--model needs a value."));
    } finally {
      input.write("/quit\n");
      await session;
    }

    const serverRoot = prepareServerRoot(dataDir, inviteEnv);
    const paths = serverPaths(serverRoot.dir);
    const store = new ServerStore(paths.database);
    cleanups.push(() => store.close());
    const workers = store.workers();
    expect(workers).toHaveLength(3);

    const specsByHarness = new Map<string, WorkerSpec>();
    for (const w of workers) {
      const spec = JSON.parse(w.spec_json) as WorkerSpec;
      specsByHarness.set(spec.harness, spec);
    }
    const claudeSpec = specsByHarness.get("claude")!;
    const grokSpec = specsByHarness.get("grok")!;
    const codexSpec = specsByHarness.get("codex")!;
    expect(claudeSpec.model).toBe("claude-sonnet-4-6");
    expect(grokSpec.model).toBe("grok-4.6");
    expect(codexSpec.model).toBeUndefined();
    expect(specsByHarness.has("antigravity")).toBe(false);

    // Proof that newly invited Claude and Grok workers actually receive the chosen model on FIRST start!
    const claudeTrace = path.join(root, "claude-start.jsonl");
    const grokTrace = path.join(root, "grok-start.jsonl");
    const grokHome = path.join(root, "grok-home");
    fs.mkdirSync(grokHome, { recursive: true });

    // Attach fixture trace env to the stored specs (preserving the exact spec.model written by /invite!).
    const updateSpecEnv = (workerId: string, extraEnv: WorkerSpec["env"]) => {
      const row = store.worker(workerId)!;
      const spec = JSON.parse(row.spec_json) as WorkerSpec;
      spec.env = [...(spec.env ?? []), ...(extraEnv ?? [])];
      store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = ?").run(JSON.stringify(spec), workerId);
    };
    updateSpecEnv(claudeSpec.worker_id, [
      { name: "FIXTURE_TRACE", from: "literal", value: claudeTrace }
    ]);
    updateSpecEnv(grokSpec.worker_id, [
      { name: "FIXTURE_TRACE", from: "literal", value: grokTrace },
      { name: "FIXTURE_MODELS", from: "literal", value: JSON.stringify(GROK_MODELS) },
      { name: "FIXTURE_DEFAULT_MODEL", from: "literal", value: "grok-4.7" },
      { name: "FIXTURE_SESSION_ID", from: "literal", value: "grok-g36-1" }
    ]);
    // Pause codex worker so only the two fixture adapters start.
    store.setDesired(codexSpec.worker_id, "stopped", "human:op", new Date().toISOString());

    const claudeAdapter = new ClaudeAdapter({
      command: process.execPath,
      argsPrefix: [CLAUDE_FIXTURE],
      startTimeoutMs: 5_000,
      requestTimeoutMs: 5_000
    });
    const grokAdapter = new GrokAdapter({
      command: process.execPath,
      argsPrefix: [GROK_FIXTURE],
      home: grokHome,
      startTimeoutMs: 5_000,
      requestTimeoutMs: 5_000
    });

    let nowMs = Date.now();
    const daemon = new Server({
      store,
      adapters: { claude: claudeAdapter, grok: grokAdapter },
      dataDir,
      stateDir: serverRoot.dir,
      now: () => new Date(nowMs),
      processLiveness: systemProcessLiveness()
    });
    cleanups.push(() => daemon.shutdown());

    daemon.reconcileStartup();
    await daemon.tick();
    nowMs += BOOT_STAGGER_MS * 2;
    await daemon.tick();
    await until(() => fs.existsSync(claudeTrace) && fs.existsSync(grokTrace));

    const claudeEvents = fs.readFileSync(claudeTrace, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv?: string[] });
    const claudeArgv = claudeEvents[0]?.argv ?? [];
    const modelIdx = claudeArgv.indexOf("--model");
    expect(modelIdx).toBeGreaterThan(-1);
    expect(claudeArgv[modelIdx + 1]).toBe("claude-sonnet-4-6");

    await until(() => fs.readFileSync(grokTrace, "utf8").includes("session/set_model"), 4_000, () => fs.readFileSync(grokTrace, "utf8"));
    const grokEvents = fs.readFileSync(grokTrace, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string; params?: { modelId?: string } });
    const setModelCall = grokEvents.find((e) => e.method === "session/set_model");
    expect(setModelCall?.params?.modelId).toBe("grok-4.6");
  });
});
