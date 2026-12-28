import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// Stdin is never read on a refused command; on an accepted one it returns this text.
const STDIN_BODY = "body from stdin";
const stdinReads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/cli/handoff.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/cli/handoff.js")>();
  return { ...actual, readAllStdin: async () => { stdinReads.count++; return "body from stdin"; } };
});

// Counts the startup work and runtime opens that a refused conflict must never reach.
const reached = vi.hoisted(() => ({ runtime: 0, maintenance: 0, update: 0 }));
vi.mock("../src/cli/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/cli/runtime.js")>();
  return { ...actual, createRuntime: (...args: Parameters<typeof actual.createRuntime>) => { reached.runtime++; return actual.createRuntime(...args); } };
});
vi.mock("../src/cli/startup-maintenance.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/cli/startup-maintenance.js")>();
  return { ...actual, runStartupMaintenance: async (...args: Parameters<typeof actual.runStartupMaintenance>) => {
    reached.maintenance++; return actual.runStartupMaintenance(...args);
  } };
});
vi.mock("../src/cli/startup-update.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/cli/startup-update.js")>();
  return { ...actual, runStartupUpdate: async (...args: Parameters<typeof actual.runStartupUpdate>) => {
    reached.update++; return actual.runStartupUpdate(...args);
  } };
});

import { runCli, runCliMain } from "../src/cli-main.js";
import { resolveHandoff } from "../src/cli/handoff.js";
import { parseCommand } from "../src/cli/parser.js";
import { TalkingStickService } from "../src/service.js";

const ENV_KEYS = [
  "TT_HARNESS_EXPORT", "TT_HARNESS_AGENT_ID", "CLAUDECODE", "CLAUDE_CODE_EXECPATH", "CMUX_CLAUDE_PID",
  "CMUX_AGENT_LAUNCH_KIND", "CMUX_AGENT_LAUNCH_EXECUTABLE", "CODEX_MANAGED_BY_NPM", "CODEX_THREAD_ID", "GROK_AGENT",
  "GROK_HOME", "GROK_SESSION_ID", "GROK_WORKSPACE_ROOT", "OPENCODE", "OPENCODE_RUN_ID", "OPENCODE_PID",
  "CLAUDE_PROJECT_DIR", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_TRAJECTORY_ID",
  "TALKING_STICK_DATA_DIR", "TT_ROOM", "TT_SERVER_STATE_DIR", "TALKING_STICK_DISABLE_SKILL_SYNC",
  "TALKING_STICK_DISABLE_SKILLER"
] as const;
const saved = new Map<string, string | undefined>(ENV_KEYS.map(key => [key, process.env[key]]));
const dirs: string[] = [];

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.TALKING_STICK_DISABLE_SKILLER = "1";
  process.env.TALKING_STICK_DISABLE_SKILL_SYNC = "1";
  stdinReads.count = 0;
  reached.runtime = 0;
  reached.maintenance = 0;
  reached.update = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-stdin-conflict-"));
  dirs.push(dataDir);
  process.env.TALKING_STICK_DATA_DIR = dataDir;
  const project = path.join(dataDir, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "package.json"), "{}\n");
  const resolved = fs.realpathSync.native(project);
  const service = new TalkingStickService();
  let roomId = "";
  try {
    for (const [agent_id, display_name] of [["human:sender", "sender"], ["codex:target", "codex"], ["grok:target", "grok"]]) {
      roomId = service.joinPath({ agent_id: agent_id!, context_path: resolved, process_metadata: {
        session_kind: agent_id!.startsWith("human:") ? "human_cli" : "harness_cli", display_name: display_name! } }).room_id;
    }
  } finally {
    service.close();
  }
  return { project: resolved, roomId };
}

async function run(argv: string[]): Promise<string> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    out += chunk.toString();
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
  try {
    await runCli(argv);
  } finally {
    vi.restoreAllMocks();
  }
  return out;
}

/** Everything a refused command could have written: events, notes, goals and blockers. */
function footprint(roomId: string) {
  const service = new TalkingStickService();
  try {
    const count = (sql: string) => (service.db.prepare(sql).get(roomId) as { n: number }).n;
    return {
      events: count("SELECT COUNT(*) AS n FROM room_events WHERE room_id = ?"),
      notes: count("SELECT COUNT(*) AS n FROM notes WHERE room_id = ?"),
      goals: count("SELECT COUNT(*) AS n FROM room_goals WHERE room_id = ?"),
      blockers: count("SELECT COUNT(*) AS n FROM room_blockers WHERE room_id = ?")
    };
  } finally {
    service.close();
  }
}

const CONFLICT = /Cannot pass both positional text and --stdin/;

describe("text and --stdin together fail closed", () => {
  test("msg send refuses space-separated recipients with --stdin and names the comma form", async () => {
    const { project, roomId } = setup();
    const before = footprint(roomId);
    const as = ["--agent", "human:sender", "--path", project];
    await expect(run(["msg", "send", "codex", "grok", "--stdin", ...as]))
      .rejects.toThrow(/Cannot pass both positional text and --stdin\. For several recipients, join them with commas/);
    await expect(run(["msg", "send", "codex", "inline", "body", "--stdin", ...as])).rejects.toThrow(CONFLICT);
    await expect(run(["msg", "send", "--room", "extra", "--stdin", ...as])).rejects.toThrow(CONFLICT);
    expect(stdinReads.count).toBe(0);
    expect(footprint(roomId)).toEqual(before);
  });

  test("room ask, msg reply and room send refuse text with --stdin before any lookup or write", async () => {
    const { project, roomId } = setup();
    const before = footprint(roomId);
    const as = ["--agent", "human:sender", "--path", project];
    await expect(run(["room", "ask", roomId, "--to", "codex", "question", "--stdin", ...as])).rejects.toThrow(CONFLICT);
    await expect(run(["msg", "reply", "rq-unknown", "answer", "--stdin", ...as])).rejects.toThrow(CONFLICT);
    await expect(run(["room", "send", roomId, "--resolves", "B1", "text", "--stdin", ...as])).rejects.toThrow(CONFLICT);
    expect(stdinReads.count).toBe(0);
    expect(footprint(roomId)).toEqual(before);
  });

  test("notes, goals and blockers refuse text with --stdin and write nothing", async () => {
    const { project, roomId } = setup();
    const at = ["--agent", "human:sender", "--path", project];
    const inRoom = ["--agent", "human:sender", "--in", roomId];
    await run(["goal", "add", "existing goal", "--done-when", "done", ...inRoom]);
    await run(["blocker", "add", "existing blocker", ...inRoom]);
    const before = footprint(roomId);
    expect(before).toMatchObject({ goals: 1, blockers: 1 });
    for (const argv of [
      ["notes", "add", "finding", "--stdin", ...at],
      ["goal", "add", "brief", "--done-when", "done", "--stdin", ...inRoom],
      ["goal", "edit", "G1", "new brief", "--stdin", ...inRoom],
      ["goal", "close", "G1", "done", "evidence", "--stdin", ...inRoom],
      ["blocker", "add", "question", "--stdin", ...inRoom],
      ["blocker", "withdraw", "B1", "reason", "--stdin", ...inRoom]
    ]) {
      await expect(run(argv), argv.join(" ")).rejects.toThrow(CONFLICT);
    }
    expect(stdinReads.count).toBe(0);
    expect(footprint(roomId)).toEqual(before);
  });

  test("a turn handoff refuses --status or --next-action alongside --stdin", async () => {
    for (const argv of [["release", "--status", "s", "--stdin"], ["pass", "--next-action", "n", "--stdin"]]) {
      await expect(resolveHandoff(parseCommand(argv))).rejects.toThrow(/Cannot pass both --status\/--next-action and --stdin/);
    }
    expect(stdinReads.count).toBe(0);
    await expect(resolveHandoff(parseCommand(["release", "--status", "s", "--next-action", "n"])))
      .resolves.toEqual({ status: "s", next_action: "n" });
  });

  test("room handoff add with text and --stdin is refused as a body conflict", async () => {
    const { roomId } = setup();
    const before = footprint(roomId);
    await expect(run(["handoff", "add", "story", "--stdin", "--agent", "human:sender", "--in", roomId]))
      .rejects.toThrow(/^Cannot pass both positional text and --stdin\./);
    expect(stdinReads.count).toBe(0);
    expect(footprint(roomId)).toEqual(before);
  });
});

describe("inline-only and --stdin-only stay unchanged", () => {
  test("comma-joined recipients with --stdin send the stdin body to every recipient", async () => {
    const { project, roomId } = setup();
    const out = await run(["msg", "send", "codex,grok", "--stdin", "--agent", "human:sender", "--path", project, "--json"]);
    expect(JSON.parse(out).event_seq).toBeGreaterThan(0);
    expect(stdinReads.count).toBe(1);
    const service = new TalkingStickService();
    try {
      const sent = service.getRoomEvents({ room_id: roomId }).filter(event => event.event_type === "message_sent");
      expect(sent.map(event => event.payload?.body)).toEqual([STDIN_BODY]);
    } finally {
      service.close();
    }
  });

  test("inline bodies and --stdin-only notes still work", async () => {
    const { project, roomId } = setup();
    const as = ["--agent", "human:sender", "--path", project, "--json"];
    await run(["msg", "send", "codex", "inline", "body", ...as]);
    await run(["notes", "add", "--stdin", ...as]);
    await run(["notes", "add", "inline", "finding", ...as]);
    expect(stdinReads.count).toBe(1);
    const service = new TalkingStickService();
    try {
      expect(service.getRoomEvents({ room_id: roomId }).filter(event => event.event_type === "message_sent")
        .map(event => event.payload?.body)).toEqual(["inline body"]);
      expect((service.db.prepare("SELECT body FROM notes WHERE room_id = ? ORDER BY created_at").all(roomId) as Array<{ body: string }>)
        .map(row => row.body)).toEqual([STDIN_BODY, "inline finding"]);
    } finally {
      service.close();
    }
  });
});

// The CLI entry point as a shell sees it: stderr payload and exit code, nothing reached.
async function runMain(argv: string[]): Promise<{ stderr: string; code: number | undefined }> {
  let stderr = "";
  let code: number | undefined;
  vi.spyOn(process.stdout, "write").mockImplementation((() => true) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  }) as typeof process.stderr.write);
  vi.spyOn(process, "exit").mockImplementation(((value?: number) => { code = value; }) as typeof process.exit);
  try {
    await runCliMain(argv);
  } finally {
    vi.restoreAllMocks();
  }
  return { stderr, code };
}

describe("the conflict is refused before startup maintenance, the runtime or any room lookup", () => {
  const TEXT = /^Cannot pass both positional text and --stdin\./;
  const HANDOFF = /^Cannot pass both --status\/--next-action and --stdin\./;
  const cases: Array<[string, (room: string) => string[], RegExp]> = [
    ["msg send, space-separated recipients", () => ["msg", "send", "codex", "grok", "--stdin"], /join them with commas/],
    ["msg send --room with text", () => ["msg", "send", "--room", "hello", "--stdin"], /join them with commas/],
    ["msg reply", () => ["msg", "reply", "req-1", "text", "--stdin"], TEXT],
    ["notes add", () => ["notes", "add", "text", "--stdin"], TEXT],
    ["handoff add", (room) => ["handoff", "add", "story", "--in", room, "--stdin"], TEXT],
    ["room ask", (room) => ["room", "ask", room, "--to", "codex", "text", "--stdin"], TEXT],
    ["room send", (room) => ["room", "send", room, "--resolves", "B1", "text", "--stdin"], TEXT],
    ["goal add", (room) => ["goal", "add", "text", "--done-when", "c", "--in", room, "--stdin"], TEXT],
    ["goal edit", (room) => ["goal", "edit", "G1", "text", "--in", room, "--stdin"], TEXT],
    ["goal close", (room) => ["goal", "close", "G1", "done", "text", "--in", room, "--stdin"], TEXT],
    ["blocker add", (room) => ["blocker", "add", "text", "--in", room, "--stdin"], TEXT],
    ["blocker wait", (room) => ["blocker", "wait", "B1", "text", "--until", "1h", "--in", room, "--stdin"], TEXT],
    ["blocker withdraw", (room) => ["blocker", "withdraw", "B1", "text", "--in", room, "--stdin"], TEXT],
    ["release", () => ["release", "--status", "s", "--stdin"], HANDOFF],
    ["pass", () => ["pass", "--next-action", "n", "--stdin"], HANDOFF],
    ["assign", () => ["assign", "codex:target", "--status", "s", "--next-action", "n", "--stdin"], HANDOFF]
  ];

  test.each(cases)("%s exits 1 with the JSON error on stderr and reaches nothing", async (_label, argv, message) => {
    const { roomId } = setup();
    const before = footprint(roomId);
    const { stderr, code } = await runMain([...argv(roomId), "--agent", "human:sender", "--json"]);
    expect(code).toBe(1);
    const payload = JSON.parse(stderr) as { error: string; message: string };
    expect(payload.error).toBe("cli_error");
    expect(payload.message).toMatch(message);
    expect(reached).toEqual({ runtime: 0, maintenance: 0, update: 0 });
    expect(stdinReads.count).toBe(0);
    expect(footprint(roomId)).toEqual(before);
  });

  test("without --json the error is plain text on stderr", async () => {
    setup();
    const { stderr, code } = await runMain(["msg", "send", "codex", "grok", "--stdin", "--agent", "human:sender"]);
    expect(code).toBe(1);
    expect(stderr).toMatch(/^Cannot pass both positional text and --stdin\. For several recipients/);
    expect(reached).toEqual({ runtime: 0, maintenance: 0, update: 0 });
  });

  test("path and target slots stay valid next to --stdin", async () => {
    const { project } = setup();
    // These pass the guard and fail later for their own reasons (no lease, no request), after the runtime opens.
    for (const argv of [["release", project, "--stdin"], ["assign", "codex:target", project, "--stdin"],
      ["msg", "send", "codex,grok", "--stdin"], ["msg", "reply", "req-1", "--stdin"], ["handoff", "add", "--stdin"]]) {
      reached.runtime = 0;
      const { stderr } = await runMain([...argv, "--agent", "human:sender", "--json"]);
      expect(stderr).not.toMatch(/Cannot pass both/);
      expect(reached.runtime).toBe(1);
    }
  });
});
