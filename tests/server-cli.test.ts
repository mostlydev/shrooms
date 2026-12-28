import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { handleServerCommand, parseEnvReference, type ServerCommandOptions } from "../src/cli/server-commands.js";
import type { ParsedCommand } from "../src/cli/parser.js";
import { TalkingStickService } from "../src/index.js";
import { ServerStore } from "../src/server/state.js";
import { launchAgentPath, launchAgentPlist, installLaunchAgent, parseLaunchAgentPlist, serverProgram, uninstallLaunchAgent } from "../src/server/launchd.js";
import { createFileLog, rotateLog, runServer, serverPaths, systemProcessLiveness, LOG_ROTATE_BYTES } from "../src/server/run.js";
import { BOOT_STAGGER_MS, readServerOwnerLock } from "../src/server/daemon.js";
import { readBuildInfo } from "../src/build-info.js";
import { readServerBuild } from "../src/server/snapshot.js";
import { readUpdateStatus, updateResultPath, updateStatusLines } from "../src/update-status.js";
import { resolveBindSocketPath } from "../src/server/socket-path.js";
import { FakeAdapter } from "./fixtures/server-fake.js";
import { prepareServerRoot, serverRootFor, workerStateDirectory } from "../src/server/root.js";

import { readTurnLog, workerTurnLogPath } from "../src/server/turn-log.js";

const cleanup: Array<() => void | Promise<void>> = [];

/** One JSON line to a socket and its one-line answer. */
async function sendLine(socketPath: string, message: unknown): Promise<unknown> {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let reply = "";
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`${JSON.stringify(message)}\n`));
    socket.on("data", (chunk: string) => { reply += chunk; });
    socket.on("end", () => resolve(JSON.parse(reply.trim())));
  });
}
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-svcli-"));
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const previous = process.env.TALKING_STICK_DATA_DIR;
  process.env.TALKING_STICK_DATA_DIR = dataDir;
  cleanup.push(() => {
    if (previous === undefined) delete process.env.TALKING_STICK_DATA_DIR;
    else process.env.TALKING_STICK_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Run as a plain shell would: no harness in the environment, so the actor is human:<user>.
  for (const key of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_MANAGED_BY_NPM", "OPENCODE", "TT_HARNESS_AGENT_ID"]) vi.stubEnv(key, "");
  cleanup.push(() => { vi.unstubAllEnvs(); });
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const name of ["claude", "codex", "grok", "agy"]) {
    fs.symlinkSync(process.execPath, path.join(bin, name));
  }
  vi.stubEnv("PATH", bin);
  const output: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    output.push(String(chunk));
    return true;
  });
  cleanup.push(() => write.mockRestore());
  const run = async (args: string[], options: Record<string, string | true> = {}, inside: string | null = null,
    commandOptions?: ServerCommandOptions) => {
    const parsed: ParsedCommand = { name: "server", positionals: args,
      options: new Map<string, string | true>([["json", true], ...Object.entries(options)]) };
    output.length = 0;
    const previous = process.env.TT_HARNESS_AGENT_ID;
    if (inside) process.env.TT_HARNESS_AGENT_ID = `${inside}:test`;
    try { await handleServerCommand(parsed, commandOptions); } finally {
      if (previous === undefined) delete process.env.TT_HARNESS_AGENT_ID;
      else process.env.TT_HARNESS_AGENT_ID = previous;
    }
    return output.length ? JSON.parse(output.join("")) : null;
  };
  const store = () => {
    const opened = new ServerStore(serverPaths(prepareServerRoot(dataDir).dir).database);
    cleanup.push(() => opened.close());
    return opened;
  };
  const runText = async (args: string[], options: Record<string, string | true> = {},
    commandOptions?: ServerCommandOptions) => {
    const parsed: ParsedCommand = { name: "server", positionals: args, options: new Map<string, string | true>(Object.entries(options)) };
    output.length = 0;
    await handleServerCommand(parsed, commandOptions);
    return output.join("");
  };
  return { root, dataDir, cwd, run, runText, store };
}

describe("tt server add", () => {
  test("refuses a missing pinned executable before adding a worker", async () => {
    const { root, cwd, run, store } = setup();
    await expect(run(["add", "w1"], { harness: "claude", cwd,
      env: `CLAUDE_EXECUTABLE=literal:${path.join(root, "missing")}` })).rejects.toThrow(/Cannot find the Claude Code executable/);
    expect(store().worker("w1")).toBeNull();
    expect(await run(["add", "w2"], { harness: "claude", cwd, env: "PATH" })).toMatchObject({ status: "added" });
  });

  test("records explicit permissions and environment references, never values it wasn't given", async () => {
    const { cwd, run, runText, store } = setup();
    expect(await run(["add", "w1"], { harness: "codex", cwd, sandbox: "workspace-write", approval: "on-request",
      env: "PATH\0MODE=literal:fast" })).toMatchObject({ status: "added", worker: "w1", desired: "running" });
    const spec = JSON.parse(store().worker("w1")!.spec_json);
    expect(spec.permissions).toEqual({ harness: "codex", sandbox: "workspace-write", approval: "on-request" });
    expect(spec.env).toEqual([{ name: "PATH", from: "inherit" }, { name: "MODE", from: "literal", value: "fast" }]);
  });

  test.each([
    ["claude", { harness: "claude", mode: "bypassPermissions" }, { harness: "claude", mode: "default" }],
    ["codex", { harness: "codex", sandbox: "danger-full-access", approval: "never" },
      { harness: "codex", sandbox: "workspace-write", approval: "on-request" }],
    ["grok", { harness: "grok", mode: "bypassPermissions" }, { harness: "grok", mode: "default" }],
    ["agy", { harness: "antigravity", mode: "bypassPermissions" }, { harness: "antigravity", mode: "default" }]
  ] as const)("defaults new %s workers to bypass and supports --restricted", async (harness, bypass, restricted) => {
    const { cwd, run, store } = setup();
    const added = await run(["add", "bypass"], { harness, cwd });
    expect(added).toMatchObject({ unrestricted: true });
    expect(await run(["add", "restricted"], { harness, cwd, restricted: true })).not.toHaveProperty("unrestricted");
    expect(JSON.parse(store().worker("bypass")!.spec_json).permissions).toEqual(bypass);
    expect(JSON.parse(store().worker("restricted")!.spec_json).permissions).toEqual(restricted);
    expect((await run(["status"])).workers.find((worker: { worker_id: string }) => worker.worker_id === "bypass"))
      .toMatchObject({ unrestricted: true });
  });

  test.each([
    [{ harness: "aider" }, "--harness must be"],
    [{ harness: "claude", cwd: "relative" }, "--cwd must be"],
    [{ harness: "claude", "permission-mode": "bogus" }, "must be default"],
    [{ harness: "claude", "permission-mode": true }, "--permission-mode needs a value"],
    [{ harness: "codex", sandbox: true }, "--sandbox needs a value"],
    [{ harness: "codex", approval: true }, "--approval needs a value"],
    [{ harness: "codex", approval: "never" }, "needs --sandbox"],
    [{ harness: "codex", sandbox: "bogus", approval: "never" }, "needs --sandbox"],
    [{ harness: "grok", "permission-mode": "plan" }, "takes --permission-mode"],
    [{ harness: "agy", restricted: true, "permission-mode": "bypassPermissions" }, "cannot be combined"],
    [{ harness: "claude", env: "TT_SERVER_TOKEN" }, "set by the server"],
    [{ harness: "claude", env: "SECRET=hunter2" }, "takes literal:VALUE"],
    [{ harness: "claude", env: "SECRET=keychain:tt-worker" }, "takes literal:VALUE"],
    [{ harness: "grok", env: "XAI_API_KEY" }, "would run the worker on an API key"],
    [{ harness: "codex", sandbox: "workspace-write", approval: "on-request", env: "OPENAI_API_KEY=literal:x" }, "subscription login"],
    [{ harness: "claude", env: "ANTHROPIC_BASE_URL" }, "another provider"]
  ] as Array<[Record<string, string | true>, string]>)("refuses %o", async (options, message) => {
    const { cwd, run } = setup();
    await expect(run(["add", "w1"], { cwd, ...options })).rejects.toThrow(message);
  });

  test("never imports an existing native session", async () => {
    const { cwd, run } = setup();
    await expect(run(["add", "w1"], { harness: "grok", cwd, resume: "live-grok-session" })).rejects.toThrow("--resume is not supported");
  });

  test("parses environment references strictly", () => {
    expect(parseEnvReference("HOME")).toEqual({ name: "HOME", from: "inherit" });
    expect(() => parseEnvReference("1BAD")).toThrow("not an environment variable name");
  });
});

describe("controls", () => {
  test("pause, resume, restart and stop change the desired state and are audited by actor", async () => {
    const { cwd, run, store } = setup();
    await run(["add", "w1"], { harness: "claude", cwd });
    expect(await run(["pause", "w1"])).toMatchObject({ desired: "paused" });
    expect(await run(["resume", "w1"])).toMatchObject({ desired: "running" });
    expect(await run(["restart", "w1"], { fresh: true })).toMatchObject({ fresh: true });
    expect((await run(["status"]) as { workers: unknown[] }).workers[0]).toMatchObject({ restart_pending: true });
    // Stopping now cancels the generation the restart promised, and says so.
    expect(await run(["stop", "w1"])).toMatchObject({ desired: "stopped", cancelled_restart: true });
    expect(await run(["stop", "w1"])).not.toHaveProperty("cancelled_restart");
    const audit = store().auditRows("w1");
    expect(audit.map((row) => row.action)).toEqual(["add", "pause", "resume", "restart_fresh", "stop", "stop"]);
    expect(audit.every((row) => row.actor.startsWith("human:"))).toBe(true);
    expect(await run(["remove", "w1"])).toMatchObject({ status: "removed" });
    expect((await run(["status"])).workers).toEqual([]);
  });

  test("a harness can add unrestricted workers and control their lifecycle under its own identity", async () => {
    const { cwd, run, store } = setup();
    await run(["add", "w1"], { harness: "claude", cwd, "permission-mode": "bypassPermissions" }, "codex");
    await run(["add", "w2"], { harness: "codex", cwd, sandbox: "danger-full-access", approval: "never" }, "codex");
    const db = store();
    expect(JSON.parse(db.worker("w1")!.spec_json)).toMatchObject({
      permissions: { harness: "claude", mode: "bypassPermissions" },
      env: [{ name: "PATH", from: "literal", value: process.env.PATH }]
    });
    expect(JSON.parse(db.worker("w2")!.spec_json).permissions).toEqual({
      harness: "codex", sandbox: "danger-full-access", approval: "never"
    });
    await run(["add", "w3"], { harness: "codex", cwd, sandbox: "danger-full-access", approval: "on-request" }, "codex");
    const { workers } = await run(["status"], {}, "codex");
    expect(workers[0]).toMatchObject({ unrestricted: true });
    expect(workers[1]).toMatchObject({ unrestricted: true });
    expect(workers[2]).not.toHaveProperty("unrestricted");
    await run(["pause", "w1"], {}, "codex");
    await run(["resume", "w1"], {}, "codex");
    await run(["restart", "w1"], {}, "codex");
    await run(["stop", "w1"], {}, "codex");
    expect(db.auditRows("w1").map(row => row.actor)).toEqual(Array(5).fill("codex:test"));
    expect(await run(["remove", "w1"], {}, "codex")).toMatchObject({ status: "removed" });
    await expect(run(["stop", "w2"], { agent: "human:someone" }, "codex")).rejects.toThrow("does not accept --agent");
  });

  test("a membership-stopped worker requires a fresh conversation even after another stop", async () => {
    const { cwd, run, store } = setup();
    await run(["add", "w1"], { harness: "claude", cwd });
    const db = store();
    const now = new Date().toISOString();
    const generation = { worker_id: "w1", generation: 1, pid: 12, process_started_at: "started",
      pgid: 12, session_id: "native-1", state: "idle" as const, started_at: now };
    db.recordGeneration(generation);
    expect(db.requestGenerationStop({ ...generation, desired_version: 1 }, "server", now,
      { reason: "kicked", room_id: "room", agent_id: "claude:test" })).toBe(true);
    db.endGeneration("w1", 1, now, { reason: "stopped" });
    await run(["stop", "w1"]);
    expect((await run(["status"])).workers[0]).toMatchObject({ desired: "stopped", stop_reason: "kicked" });
    await expect(run(["resume", "w1"])).rejects.toThrow("tt server restart w1 --fresh");
    await expect(run(["restart", "w1"])).rejects.toThrow("tt server restart w1 --fresh");
    expect(await run(["restart", "w1"], { fresh: true })).toMatchObject({ fresh: true });
    expect(db.worker("w1")).toMatchObject({ desired: "running", fresh_next: 1 });
  });

  test("GC dry-run can inspect an empty profile without preparing server state", async () => {
    const { run } = setup();
    await expect(run(["gc"])).rejects.toThrow("Use tt server gc --dry-run");
    expect(await run(["gc"], { "dry-run": true })).toEqual({ workers: [], guardians: [] });
  });

  test("status shows held, stale and folder-missing workers apart from running ones, with each stale worker's choices", async () => {
    const { cwd, run, runText, store } = setup();
    const root = path.dirname(cwd);
    const folder = (name: string) => { const dir = path.join(root, name); fs.mkdirSync(dir); return dir; };
    const roomless = folder("roomless");
    const gone = folder("gone");
    await run(["add", "w-ok"], { harness: "claude", cwd, restricted: true });
    await run(["add", "w-auth"], { harness: "claude", cwd, restricted: true });
    await run(["add", "w-gone"], { harness: "claude", cwd: gone, restricted: true });
    await run(["add", "w-roomless"], { harness: "claude", cwd: roomless, restricted: true });
    const service = new TalkingStickService({ dataDir: path.join(root, "data") });
    service.joinPath({ agent_id: "codex:member", context_path: cwd });
    service.joinPath({ agent_id: "codex:member", context_path: gone });
    service.close();
    const db = store();
    db.hold("w-auth", "auth_required", "t");
    db.hold("w-gone", "resume_failed", "t");
    db.hold("w-roomless", "crash_loop", "t");
    fs.rmSync(gone, { recursive: true });

    const json = await run(["status"]);
    expect(json.summary).toEqual({ total: 4, running: 1, held: 3, stale: 2, folder_missing: 1, paused: 0, stopped: 0 });
    const byId = new Map((json.workers as Array<{ worker_id: string }>).map((worker) => [worker.worker_id, worker]));
    expect(byId.get("w-auth")).toMatchObject({ hold_reason: "auth_required", folder_missing: false, stale: false, stale_reason: null });
    expect(byId.get("w-gone")).toMatchObject({ hold_reason: "resume_failed", folder_missing: true, stale: true, stale_reason: "folder_missing" });
    expect(byId.get("w-roomless")).toMatchObject({ hold_reason: "crash_loop", stale: true, stale_reason: "room_missing" });

    const text = await runText(["status"]);
    expect(text).toContain("Workers: 1 running · 3 held · 2 stale · 1 folder missing");
    expect(text).toContain("w-gone  claude  running (held: resume_failed)  never started · folder missing · stale\n" +
      "  next: restore the folder, then tt server restart w-gone --fresh; or remove it: tt server stop w-gone, then tt server remove w-gone");
    expect(text).toContain("w-roomless  claude  running (held: crash_loop)  never started · stale: no open room\n" +
      "  next: tt server resume w-roomless; or remove it: tt server stop w-roomless, then tt server remove w-roomless");
    expect(text).toContain("w-auth  claude  running (held: auth_required)  never started\n" +
      "  next: sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w-auth");
  });

  test("status keeps its worker JSON shape and omits the chat process binding", async () => {
    const { cwd, run, runText, store } = setup();
    await run(["add", "w1"], { harness: "claude", cwd, restricted: true });
    store().recordGeneration({ worker_id: "w1", generation: 1, pid: 12, process_started_at: "process start",
      pgid: 12, session_id: "session", state: "idle", started_at: "started" });
    expect(await run(["status"])).toEqual({
      daemon: "stopped",
      socket_path: null,
      summary: { total: 1, running: 1, held: 0, stale: 0, folder_missing: 0, paused: 0, stopped: 0 },
      workers: [{
        worker_id: "w1", harness: "claude", cwd, desired: "running", desired_version: 1,
        hold_reason: null, next_start_at: null, queued_inputs: 0, waiting_steers: 0, oldest_queued_at: null, uncertain_inputs: 0, received_unfinished_inputs: 0, denied_requests: 0,
        folder_missing: false, hold_boot_count: 0, stale: false, stale_reason: null, recovery: null,
        generation: { generation: 1, state: "idle", pid: 12, session_id: "session", started_at: "started", ended_at: null, last_model_activity_at: null },
        model: {
          worker_id: "w1", configured: null, thread: null, thread_source: "unknown",
          last_turn: null, last_turn_source: null, default_model: null, choices: [], catalog_fetched_at: null,
          supported: process.platform !== "win32",
          unsupported_reason: process.platform !== "win32" ? null : "Managed Claude model switching is unavailable on this platform.",
          modes: process.platform !== "win32" ? expect.any(Array) : [],
          change: null, fence: expect.any(String), revision: 0
        }
      }],
      recent_requests: [],
      update: { server_build: null, installed_build: expect.any(Object), prepared: null, last: null }
    });
    store().journalInput({ input_id: "in1", worker_id: "w1", generation: 1, mode: "start_turn", source: "tt_envelope", created_at: "started", batch_token: "bt1" });
    expect(await runText(["status"])).toContain("1 waiting");
  });

  test.each([
    ["PATH", "tt server resume w1"],
    ["PATH=literal:/usr/bin:/bin", "--env CODEX_EXECUTABLE=literal:/absolute/executable"]
  ])("status shows the right recovery for missing Codex with %s", async (env, remedy) => {
    const { cwd, run, store } = setup();
    const db = store();
    db.addWorker({ worker_id: "w1", harness: "codex", cwd,
      permissions: { harness: "codex", sandbox: "workspace-write", approval: "never" },
      env: [parseEnvReference(env)]
    }, "human:test", "started");
    db.recordGeneration({ worker_id: "w1", generation: 1, pid: null, process_started_at: null,
      pgid: null, session_id: null, state: "starting", started_at: "started" });
    db.endGeneration("w1", 1, "ended", { reason: "start_failed", error: "Error: Cannot find a native Codex executable." });
    db.hold("w1", "crash_loop", "ended");
    expect((await run(["status"])).workers[0]).toMatchObject({
      hold_reason: "crash_loop", start_error: expect.stringContaining("CODEX_EXECUTABLE"),
      start_remedy: expect.stringContaining(remedy)
    });
  });

  test("anyone can read one request in full, and the list never carries it", async () => {
    const { cwd, run, store } = setup();
    await run(["add", "w1"], { harness: "claude", cwd });
    const detail = JSON.stringify({ tool_name: "Bash", input: { command: `echo ${"x".repeat(1000)}; rm -rf ./build` } }, null, 2);
    store().recordApproval({ approval_id: "ap1", worker_id: "w1", generation: 1, native_request_id: "perm-1", tool: "Bash",
      summary: "echo xxx", detail, requested_at: "t" });
    const shown = await run(["approvals", "show", "ap1"], {}, "codex");
    expect(shown).toMatchObject({ approval_id: "ap1", tool: "Bash", status: "pending", detail,
      detail_sha256: createHash("sha256").update(detail).digest("hex") });
    const listed = await run(["approvals"]);
    expect(listed.recent_requests[0]).toMatchObject({ approval_id: "ap1", tool: "Bash", status: "pending" });
    expect(listed.recent_requests[0]).not.toHaveProperty("detail");
    expect((await run(["status"])).recent_requests[0]).not.toHaveProperty("detail");
    await expect(run(["approvals", "show", "nope"])).rejects.toThrow("No such request");
  });

  test("approvals recorded before full detail was kept read as empty, never as some other request", async () => {
    const { dataDir, cwd, run } = setup();
    await run(["add", "w1"], { harness: "claude", cwd });
    const database = serverPaths(serverRootFor(dataDir).dir).database;
    const old = new ServerStore(database);
    old.db.exec(`ALTER TABLE approvals DROP COLUMN detail_sha256; ALTER TABLE approvals DROP COLUMN detail;
      DELETE FROM schema_migrations WHERE id = 4;
      INSERT INTO approvals (approval_id, worker_id, generation, native_request_id, tool, summary, status, requested_at)
        VALUES ('old1', 'w1', 1, '0', 'Bash', 'touch x', 'pending', 't');`);
    old.close();
    expect(await run(["approvals", "show", "old1"])).toMatchObject({ approval_id: "old1", detail: "", detail_sha256: "" });
  });

  test("a running worker can't be removed", async () => {
    const { cwd, run } = setup();
    await run(["add", "w1"], { harness: "claude", cwd });
    await expect(run(["remove", "w1"])).rejects.toThrow("Stop w1 first");
  });

  test("approve, deny and reconcile are gone, for a human and a harness alike", async () => {
    const { run } = setup();
    for (const args of [["approve", "a1"], ["deny", "a1"], ["reconcile", "batch"]]) {
      for (const harness of [null, "claude"]) {
        await expect(run(args, { resend: true }, harness)).rejects.toThrow("was removed: a supervised worker's permission prompts are denied at once");
      }
    }
  });
});

describe("the daemon", () => {
  test("starts a restarted worker as soon as the old one is gone, without waiting out the tick interval", async () => {
    const { dataDir, cwd, store } = setup();
    const adapter = new FakeAdapter("claude");
    const controller = new AbortController();
    const opened = store();
    opened.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
    const interval = 2_000;
    const running = runServer({ dataDir, adapters: { claude: adapter }, signal: controller.signal, tickIntervalMs: interval,
      log: () => {}, processLiveness: () => "alive" });
    cleanup.push(async () => { controller.abort(); await running.catch(() => {}); });
    const until = async (done: () => boolean, ms: number) => {
      const deadline = Date.now() + ms;
      while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await until(() => adapter.handles.length === 1, 3_000);
    expect(adapter.handles).toHaveLength(1);
    opened.requestRestart("w1", true, "human:op", "t2");
    // The server learns of the request on its next tick; that wait is not what this test is about.
    await until(() => adapter.handles[0]!.stopped, interval + 2_000);
    expect(adapter.handles[0]!.stopped).toBe(true);
    const stoppedAt = Date.now();
    await until(() => adapter.handles.length === 2, interval);
    expect(adapter.handles).toHaveLength(2);
    expect(Date.now() - stoppedAt).toBeLessThan(interval / 2);
  });

  test("runs one owner with no control socket, denies a prompt at once, and stops its workers when it stops", async () => {
    const { dataDir, cwd, store } = setup();
    const adapter = new FakeAdapter("claude");
    const controller = new AbortController();
    const lines: string[] = [];
    const opened = store();
    opened.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
    const running = runServer({ dataDir, adapters: { claude: adapter }, signal: controller.signal, tickIntervalMs: 20,
      log: (line) => lines.push(line), processLiveness: () => "alive" });
    // A failing assertion must not leave this daemon running.
    cleanup.push(async () => { controller.abort(); await running.catch(() => {}); });
    const deadline = Date.now() + 3_000;
    while (!adapter.handles.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(adapter.handles).toHaveLength(1);
    await expect(runServer({ dataDir, adapters: {}, processLiveness: () => "alive" })).rejects.toThrow("Another server");
    adapter.last.emit({ type: "approval_requested", native_request_id: "0", tool: "Bash", summary: "touch x", detail: "touch x" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(adapter.last.answers).toEqual([{ id: "0", decision: "deny" }]);
    expect(opened.recentApprovals()[0]).toMatchObject({ status: "denied", decided_by: "server" });
    const paths = serverPaths(serverRootFor(dataDir).dir);
    expect(fs.existsSync(path.join(paths.dir, "control.sock"))).toBe(false);
    expect(fs.existsSync(path.join(paths.dir, "control.token"))).toBe(false);
    const owner = readServerOwnerLock(paths.lock);
    expect(typeof owner).toBe("object");
    const liveSocket = typeof owner === "object" ? owner.socket_path : undefined;
    expect(liveSocket).toBeTruthy();
    // The intake socket a worker is given takes deliveries only.
    expect(await sendLine(liveSocket!, { type: "control", action: "approve", actor: "human:op", token: "x", approval_id: "a" }))
      .toEqual({ outcome: "failed", error: "bad_request" });
    controller.abort();
    await running;
    expect(adapter.last.stopped).toBe(true);
    expect(opened.crashesSince("w1", "2000-01-01")).toBe(0);
    expect(fs.existsSync(serverPaths(serverRootFor(dataDir).dir).lock)).toBe(false);
    expect(lines.at(-1)).toBe("server stopped");
  });

  test("its own log rotates while it keeps writing, and stays private and bounded", () => {
    const { root } = setup();
    const file = path.join(root, "logs", "daemon.log");
    const log = createFileLog(file, 200);
    for (let i = 0; i < 40; i++) log(`line ${i} ${"x".repeat(20)}`);
    const sizes = [file, `${file}.1`, `${file}.2`, `${file}.3`].map((name) => fs.existsSync(name) ? fs.statSync(name).size : 0);
    expect(Math.max(...sizes)).toBeLessThan(200 + 60);
    expect(fs.existsSync(`${file}.4`)).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toContain("line 39");
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    rotateLog(path.join(root, "absent.log"));
    expect(LOG_ROTATE_BYTES).toBe(5 * 1024 * 1024);
  });
});

describe("launchd", () => {
  test("runs node with cli.js, a compiled binary on its own, and an installed release through current", () => {
    expect(serverProgram({ standalone: false, execPath: "/usr/bin/node", cliEntry: "/pkg/dist/cli.js", releaseRoot: null }))
      .toEqual(["/usr/bin/node", "/pkg/dist/cli.js", "server", "run"]);
    expect(serverProgram({ standalone: true, execPath: "/tmp/x/tt", cliEntry: "/$bunfs/root/cli.js", releaseRoot: null }))
      .toEqual(["/tmp/x/tt", "server", "run"]);
    expect(serverProgram({ standalone: true, execPath: "/home/u/.local/share/tt/releases/tt-0.33.0-a/tt",
      cliEntry: "/$bunfs/root/cli.js", releaseRoot: "/home/u/.local/share/tt/releases/tt-0.33.0-a" }))
      .toEqual(["/home/u/.local/share/tt/current/tt", "server", "run"]);
  });

  test("installs an owner-only user agent for one data directory, and uninstalls it", () => {
    const { root, dataDir } = setup();
    const plist = launchAgentPlist({ program: ["/usr/bin/node", "/opt/tt/cli.js", "server", "run"], dataDir, logPath: "/tmp/d<1>.log", searchPath: "/usr/bin:/bin&tools" });
    expect(plist).toContain("<key>PATH</key>\n    <string>/usr/bin:/bin&amp;tools</string>");
    expect(plist).toContain("<string>server</string>");
    expect(plist).toContain(`<string>${dataDir}</string>`);
    expect(plist).toContain("<key>Umask</key>\n  <integer>63</integer>");
    expect(plist).toContain("/tmp/d&lt;1&gt;.log");
    const calls: string[][] = [];
    let loaded = false;
    const launchctl = (args: string[]) => {
      calls.push(args);
      if (args[0] === "bootout") loaded = false;
      else if (args[0] === "bootstrap") loaded = true;
      else if (args[0] === "print" && !loaded) throw new Error("Could not find service");
    };
    expect(() => installLaunchAgent({ program: [path.join(root, "missing-tt"), "server", "run"], dataDir,
      logPath: path.join(root, "log", "d.log"), homeDir: root, launchctl: () => {} })).toThrow("does not exist");
    expect(() => installLaunchAgent({ program: [process.execPath, "/$bunfs/root/cli.js", "server", "run"], dataDir,
      logPath: path.join(root, "log", "d.log"), homeDir: root, launchctl: () => {} })).toThrow("does not exist");
    const entry = path.join(root, "cli.js");
    fs.writeFileSync(entry, "");
    const file = installLaunchAgent({ program: [process.execPath, entry, "server", "run"], dataDir, logPath: path.join(root, "log", "d.log"),
      homeDir: root, launchctl, sleep: () => {} });
    expect(fs.existsSync(file)).toBe(true);
    expect(calls.map((args) => args[0])).toEqual(["bootout", "print", "bootstrap"]);
    expect(parseLaunchAgentPlist(fs.readFileSync(file, "utf8"))).toMatchObject({
      program: [process.execPath, entry, "server", "run"],
      dataDir
    });
    expect(uninstallLaunchAgent({ homeDir: root, launchctl: (args) => { calls.push(args); } })).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("waits for bootout teardown and retries transient bootstrap failures", () => {
    const { root, dataDir } = setup();
    const entry = path.join(root, "cli.js");
    fs.writeFileSync(entry, "");
    const calls: string[][] = [];
    const sleeps: number[] = [];
    let printChecksBeforeAbsent = 2;
    let bootstrapFailuresRemaining = 2;
    const file = installLaunchAgent({
      program: [process.execPath, entry, "server", "run"],
      dataDir,
      logPath: path.join(root, "log", "d.log"),
      homeDir: root,
      pollIntervalMs: 10,
      bootoutWaitMs: 500,
      bootstrapRetries: 3,
      bootstrapRetryDelayMs: 25,
      sleep: (ms) => { sleeps.push(ms); },
      launchctl: (args) => {
        calls.push(args);
        if (args[0] === "print") {
          if (printChecksBeforeAbsent > 0) {
            printChecksBeforeAbsent -= 1;
            return "state = running\npid = 999\n";
          }
          throw new Error("Could not find service");
        }
        if (args[0] === "bootstrap" && bootstrapFailuresRemaining > 0) {
          bootstrapFailuresRemaining -= 1;
          const error = new Error("Command failed") as Error & { stderr?: string };
          error.stderr = "Bootstrap failed: 5: Input/output error";
          throw error;
        }
        return "";
      }
    });
    expect(fs.existsSync(file)).toBe(true);
    expect(calls.map((args) => args[0])).toEqual([
      "bootout", "print", "print", "print", "bootstrap", "bootstrap", "bootstrap"
    ]);
    expect(sleeps).toEqual([10, 10, 25, 50]);
  });

  test("restores and reloads the previous plist if bootstrapping the new plist fails", () => {
    const { root, dataDir } = setup();
    const entry = path.join(root, "cli.js");
    fs.writeFileSync(entry, "");
    const target = launchAgentPath(root);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const previousPlist = launchAgentPlist({
      program: [process.execPath, "/old/cli.js", "server", "run"],
      dataDir: "/old/data",
      logPath: path.join(root, "log", "old.log")
    });
    fs.writeFileSync(target, previousPlist, { mode: 0o644 });
    let failNewPlist = true;
    expect(() => installLaunchAgent({
      program: [process.execPath, entry, "server", "run"],
      dataDir,
      logPath: path.join(root, "log", "d.log"),
      homeDir: root,
      bootstrapRetries: 1,
      bootstrapRetryDelayMs: 5,
      sleep: () => {},
      launchctl: (args) => {
        if (args[0] === "print") throw new Error("not loaded");
        if (args[0] === "bootstrap") {
          const content = fs.readFileSync(args[2], "utf8");
          if (failNewPlist && content.includes(entry)) {
            const error = new Error("Command failed") as Error & { stderr?: string };
            error.stderr = "Bootstrap failed: 5: Input/output error";
            throw error;
          }
        }
        return "";
      }
    })).toThrow(/Restored and reloaded the previous plist/);
    expect(fs.readFileSync(target, "utf8")).toBe(previousPlist);
  });

  test("reports exact recovery command when bootstrap fails and no service stays loaded", () => {
    const { root, dataDir } = setup();
    const entry = path.join(root, "cli.js");
    fs.writeFileSync(entry, "");
    const target = launchAgentPath(root);
    const domain = `gui/${process.getuid?.() ?? 0}`;
    expect(() => installLaunchAgent({
      program: [process.execPath, entry, "server", "run"],
      dataDir,
      logPath: path.join(root, "log", "d.log"),
      homeDir: root,
      bootstrapRetries: 1,
      bootstrapRetryDelayMs: 5,
      sleep: () => {},
      launchctl: (args) => {
        if (args[0] === "print") throw new Error("not loaded");
        if (args[0] === "bootstrap") {
          const error = new Error("Command failed") as Error & { stderr?: string };
          error.stderr = "Bootstrap failed: 5: Input/output error";
          throw error;
        }
        return "";
      }
    })).toThrow(new RegExp(`service is now unloaded.*launchctl bootstrap ${domain} ${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

    // When a previous plist existed and reloading it also fails, report both and give the load command.
    const previousPlist = launchAgentPlist({
      program: [process.execPath, "/old/cli.js", "server", "run"],
      dataDir: "/old/data",
      logPath: path.join(root, "log", "old.log")
    });
    fs.writeFileSync(target, previousPlist, { mode: 0o644 });
    expect(() => installLaunchAgent({
      program: [process.execPath, entry, "server", "run"],
      dataDir,
      logPath: path.join(root, "log", "d.log"),
      homeDir: root,
      bootstrapRetries: 0,
      bootstrapRetryDelayMs: 5,
      sleep: () => {},
      launchctl: (args) => {
        if (args[0] === "print") throw new Error("not loaded");
        if (args[0] === "bootstrap") throw new Error("Bootstrap failed: 5");
        return "";
      }
    })).toThrow(new RegExp(`reloading the previous plist also failed.*previous plist has been restored.*service is now unloaded.*launchctl bootstrap ${domain}`));
    expect(fs.readFileSync(target, "utf8")).toBe(previousPlist);
  });

  test("aborts before overwriting plist when previous job stays loaded past bootout wait timeout", () => {
    const { root, dataDir } = setup();
    const entry = path.join(root, "cli.js");
    fs.writeFileSync(entry, "");
    const target = launchAgentPath(root);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const previousPlist = launchAgentPlist({
      program: [process.execPath, "/old/cli.js", "server", "run"],
      dataDir: "/old/data",
      logPath: path.join(root, "log", "old.log")
    });
    fs.writeFileSync(target, previousPlist, { mode: 0o644 });
    const calls: string[][] = [];
    expect(() => installLaunchAgent({
      program: [process.execPath, entry, "server", "run"],
      dataDir,
      logPath: path.join(root, "log", "d.log"),
      homeDir: root,
      bootoutWaitMs: 0,
      pollIntervalMs: 1,
      sleep: () => {},
      launchctl: (args) => {
        calls.push(args);
        if (args[0] === "print") return "state = running\npid = 999\n";
        return "";
      }
    })).toThrow(/previous server user agent was still loaded after 1s; aborted before overwriting/);
    expect(calls.map((args) => args[0])).toEqual(["bootout", "print"]);
    expect(fs.readFileSync(target, "utf8")).toBe(previousPlist);
  });

  test("replace:false restores the previous plist when bootstrap fails", () => {
    const { root, dataDir } = setup();
    const entry = path.join(root, "cli.js");
    fs.writeFileSync(entry, "");
    const target = launchAgentPath(root);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const previousPlist = launchAgentPlist({
      program: [process.execPath, "/old/cli.js", "server", "run"],
      dataDir: "/old/data",
      logPath: path.join(root, "log", "old.log")
    });
    fs.writeFileSync(target, previousPlist, { mode: 0o644 });
    expect(() => installLaunchAgent({
      program: [process.execPath, entry, "server", "run"],
      dataDir,
      logPath: path.join(root, "log", "d.log"),
      homeDir: root,
      replace: false,
      launchctl: (args) => {
        if (args[0] === "bootstrap") throw new Error("Bootstrap failed: 5");
        return "";
      }
    })).toThrow("Bootstrap failed: 5");
    expect(fs.readFileSync(target, "utf8")).toBe(previousPlist);
  });

  test("tt server install --print and uninstall --print preview without mutating disk or launchd", async () => {
    const { root, dataDir, cwd, run, runText, store } = setup();
    const home = path.join(root, "home");
    const db = store();
    db.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
    db.addWorker({ worker_id: "w2", harness: "codex", cwd, permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" }, env: [] }, "human:op", "t");
    db.setDesired("w2", "stopped", "human:op", "t");
    // A held worker and one whose folder is gone do not start again, so they are not counted.
    db.addWorker({ worker_id: "w3", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
    db.hold("w3", "auth_required", "t");
    db.addWorker({ worker_id: "w4", harness: "claude", cwd: path.join(root, "missing"), permissions: { harness: "claude", mode: "default" },
      env: [] }, "human:op", "t");
    const stateRoot = serverRootFor(dataDir);
    const paths = serverPaths(stateRoot.dir);
    fs.writeFileSync(paths.lock, JSON.stringify({ pid: 43210, process_started_at: "Sat Nov 28 10:00:00 2026" }));
    const existingPlistPath = launchAgentPath(home);
    fs.mkdirSync(path.dirname(existingPlistPath), { recursive: true });
    const existingPlist = launchAgentPlist({
      program: ["/old/node", "/old/dist/cli.js", "server", "run"],
      dataDir,
      stateBase: path.dirname(stateRoot.dir),
      logPath: paths.launchdLog,
      searchPath: "/old/bin"
    });
    fs.writeFileSync(existingPlistPath, existingPlist, { mode: 0o644 });

    const calls: string[][] = [];
    const commandOptions: ServerCommandOptions = {
      homeDir: home,
      platform: "darwin",
      launchctl: (args) => {
        calls.push(args);
        if (args[0] === "print") return "state = running\npid = 43210\nprogram = /old/node\n";
        throw new Error(`unexpected launchctl write: ${args.join(" ")}`);
      },
      liveness: (pid) => pid === 43210 ? "alive" : "gone",
      inspector: {
        inspect: (pid) => pid === 43210
          ? { pid: 43210, ppid: 1, command: "/old/node /old/dist/cli.js server run", startTime: "Sat Nov 28 10:00:00 2026" }
          : null
      }
    };

    const preview = await run(["install"], { print: true }, null, commandOptions);
    expect(preview).toMatchObject({
      status: "preview",
      action: "install",
      plist_path: existingPlistPath,
      data_dir: dataDir,
      state_dir: stateRoot.dir,
      path: process.env.PATH,
      running_daemon: {
        pid: 43210,
        program: "/old/node /old/dist/cli.js server run"
      },
      workers_to_restart: 1
    });
    expect(preview.plist).toContain("<key>ProgramArguments</key>");
    expect(fs.readFileSync(existingPlistPath, "utf8")).toBe(existingPlist);
    expect(calls.every((args) => args[0] === "print")).toBe(true);

    const textPreview = await runText(["install"], { print: true }, commandOptions);
    expect(textPreview).toContain("Server install preview (nothing was written or restarted):");
    expect(textPreview).toContain("pid 43210 (/old/node /old/dist/cli.js server run)");
    expect(textPreview).toContain("1 worker would restart");

    calls.length = 0;
    const uninstallPreview = await run(["uninstall"], { print: true }, null, commandOptions);
    expect(uninstallPreview).toMatchObject({
      status: "preview",
      action: "uninstall",
      plist_path: existingPlistPath,
      installed: true,
      loaded: true,
      running_daemon: { pid: 43210 },
      workers_to_stop: 1
    });
    expect(fs.existsSync(existingPlistPath)).toBe(true);
    expect(calls.every((args) => args[0] === "print")).toBe(true);
  });

  test("tt server install --print does not create state on an empty data dir", async () => {
    const { root, dataDir, run } = setup();
    const home = path.join(root, "empty-home");
    const preview = await run(["install"], { print: true }, null, {
      homeDir: home,
      platform: "darwin",
      launchctl: () => { throw new Error("not loaded"); }
    });
    expect(preview).toMatchObject({ status: "preview", running_daemon: null, workers_to_restart: 0 });
    expect(fs.existsSync(serverRootFor(dataDir).dir)).toBe(false);
    expect(fs.existsSync(launchAgentPath(home))).toBe(false);
  });

  test("tt server refuses unknown options before mutating anything", async () => {
    const { root, run } = setup();
    const home = path.join(root, "home");
    const calls: string[][] = [];
    const opts: ServerCommandOptions = {
      homeDir: home,
      platform: "darwin",
      launchctl: (args) => { calls.push(args); }
    };
    await expect(run(["install"], { bogus: true }, null, opts)).rejects.toThrow("Unknown option --bogus for tt server install");
    await expect(run(["uninstall"], { bogus: true }, null, opts)).rejects.toThrow("Unknown option --bogus for tt server uninstall");
    await expect(run(["status"], { print: true }, null, opts)).rejects.toThrow("Unknown option --print for tt server status");
    await expect(run(["install", "extra"], {}, null, opts)).rejects.toThrow("does not take positional arguments");
    expect(calls).toEqual([]);
    expect(fs.existsSync(launchAgentPath(home))).toBe(false);
  });

  test("tt server install reports old pid/program to new pid/program when restarting", async () => {
    const { root, dataDir, cwd, run, runText, store } = setup();
    const home = path.join(root, "home");
    const db = store();
    db.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
    const stateRoot = serverRootFor(dataDir);
    const paths = serverPaths(stateRoot.dir);
    fs.writeFileSync(paths.lock, JSON.stringify({ pid: 41001, process_started_at: "Sat Nov 28 10:00:00 2026" }));
    const existingPlistPath = launchAgentPath(home);
    fs.mkdirSync(path.dirname(existingPlistPath), { recursive: true });
    fs.writeFileSync(existingPlistPath, launchAgentPlist({
      program: ["/old/node", "/old/dist/cli.js", "server", "run"],
      dataDir,
      stateBase: path.dirname(stateRoot.dir),
      logPath: paths.launchdLog
    }), { mode: 0o644 });

    let loaded = true;
    let currentPid = 41001;
    const entry = path.join(root, "dist-cli.js");
    fs.writeFileSync(entry, "");
    const opts: ServerCommandOptions = {
      homeDir: home,
      platform: "darwin",
      program: [process.execPath, entry, "server", "run"],
      sleep: () => {},
      startupWaitMs: 50,
      launchctl: (args) => {
        if (args[0] === "bootout") {
          loaded = false;
          return "";
        }
        if (args[0] === "bootstrap") {
          loaded = true;
          currentPid = 52002;
          fs.writeFileSync(paths.lock, JSON.stringify({ pid: 52002, process_started_at: "Sat Nov 28 10:05:00 2026" }));
          return "";
        }
        if (args[0] === "print") {
          if (!loaded) throw new Error("not loaded");
          return `state = running\npid = ${currentPid}\n`;
        }
        return "";
      },
      liveness: (pid) => pid === currentPid ? "alive" : "gone",
      inspector: {
        inspect: (pid) => pid === 41001
          ? { pid: 41001, ppid: 1, command: "/old/node /old/dist/cli.js server run", startTime: "Sat Nov 28 10:00:00 2026" }
          : pid === 52002
            ? { pid: 52002, ppid: 1, command: `${process.execPath} /new/dist/cli.js server run`, startTime: "Sat Nov 28 10:05:00 2026" }
            : null
      }
    };

    const text = await runText(["install"], {}, opts);
    expect(text).toContain("restarted server (pid 41001 (/old/node /old/dist/cli.js server run) -> pid 52002 (");
    expect(text).toContain("1 worker restarting");

    // Verify JSON shape as well.
    currentPid = 52002;
    const jsonResult = await run(["install"], {}, null, {
      ...opts,
      launchctl: (args) => {
        if (args[0] === "bootout") { loaded = false; return ""; }
        if (args[0] === "bootstrap") {
          loaded = true;
          currentPid = 63003;
          fs.writeFileSync(paths.lock, JSON.stringify({ pid: 63003, process_started_at: "Sat Nov 28 10:06:00 2026" }));
          return "";
        }
        if (args[0] === "print") {
          if (!loaded) throw new Error("not loaded");
          return `state = running\npid = ${currentPid}\n`;
        }
        return "";
      },
      inspector: {
        inspect: (pid) => pid === 52002
          ? { pid: 52002, ppid: 1, command: `${process.execPath} /new/dist/cli.js server run`, startTime: "Sat Nov 28 10:05:00 2026" }
          : pid === 63003
            ? { pid: 63003, ppid: 1, command: `${process.execPath} /new2/dist/cli.js server run`, startTime: "Sat Nov 28 10:06:00 2026" }
            : null
      }
    });
    expect(jsonResult).toMatchObject({
      status: "installed",
      previous: { pid: 52002 },
      current: { pid: 63003 },
      workers_restarting: 1
    });
  });
});

// Codex's review of #207 (#32543, #32544).
describe("control authority", () => {
  test("an ordinary harness cannot mutate server workers", async () => {
    const { cwd, run, store } = setup();
    store().addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
    await expect(run(["stop", "w1"], { agent: "codex:ordinary" }, "codex")).rejects.toThrow();
    expect(store().worker("w1")!.desired).toBe("running");
  });
});

test("a startup failure after taking ownership releases it and closes everything", async () => {
  const { dataDir } = setup();
  const paths = serverPaths(serverRootFor(dataDir).dir);
  const target = resolveBindSocketPath(paths.dir).socketPath;
  fs.mkdirSync(target, { recursive: true });
  await expect(runServer({ dataDir, adapters: {}, processLiveness: () => "alive", log: () => {} })).rejects.toThrow();
  fs.rmSync(target, { recursive: true, force: true });
  expect(fs.existsSync(paths.lock)).toBe(false);
  expect(process.listenerCount("SIGTERM")).toBe(0);
});

test("every worker gets the server's data directory; only prompt-capable ones get an endpoint", async () => {
  const { dataDir, cwd, store } = setup();
  const opened = store();
  const prompt = new FakeAdapter("claude");
  const silent = new FakeAdapter("grok");
  silent.caps = { prompt: false, resume: false, interrupt: false, approvals: false };
  opened.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
  opened.addWorker({ worker_id: "g1", harness: "grok", cwd, permissions: { harness: "grok" }, env: [] }, "human:op", "t");
  const controller = new AbortController();
  const running = runServer({ dataDir, adapters: { claude: prompt, grok: silent }, signal: controller.signal, tickIntervalMs: 20,
    log: () => {}, processLiveness: () => "alive" });
  try {
    // Serialized boot pacing (BOOT_START_CAP = 1) staggers the second worker by BOOT_STAGGER_MS.
    const deadline = Date.now() + BOOT_STAGGER_MS + 3_000;
    while ((!prompt.handles.length || !silent.handles.length) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(prompt.last.spec.server_env).toMatchObject({ TALKING_STICK_DATA_DIR: dataDir });
    expect(prompt.last.spec.server_env?.TT_SERVER_TOKEN).toBeTruthy();
    expect(silent.last.spec.server_env).toEqual({ TALKING_STICK_DATA_DIR: dataDir });
  } finally {
    controller.abort();
    await running;
  }
});

// Codex's review of #207 (#32563).
test("a database that can't open after taking ownership still releases it", async () => {
  const { dataDir } = setup();
  const paths = serverPaths(serverRootFor(dataDir).dir);
  fs.mkdirSync(paths.database, { recursive: true });
  await expect(runServer({ dataDir, adapters: {}, processLiveness: () => "alive", log: () => {} })).rejects.toThrow();
  expect(fs.existsSync(paths.lock)).toBe(false);
});

test("a running server says which build it loaded, and status reports it with the last update from the portal", async () => {
  const { dataDir, run, runText } = setup();
  const controller = new AbortController();
  const running = runServer({ dataDir, adapters: {}, signal: controller.signal, log: () => {} });
  const paths = serverPaths(serverRootFor(dataDir).dir);
  try {
    const deadline = Date.now() + 3_000;
    while (!readServerBuild(serverRootFor(dataDir).dir) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    const installed = readBuildInfo();
    expect(readServerBuild(serverRootFor(dataDir).dir)).toEqual({ pid: process.pid,
      build: { id: installed.id, label: installed.label, version: installed.version, commit: installed.commit } });
    expect(fs.statSync(paths.build).mode & 0o777).toBe(0o600);
    const alive = { liveness: () => "alive" as const };
    expect(readUpdateStatus(dataDir, alive)).toMatchObject({ server_build: { id: installed.id }, installed_build: { id: installed.id }, last: null });
    expect(updateStatusLines(readUpdateStatus(dataDir, alive))).toEqual([`Server build: ${installed.label}`]);

    // A record that belongs to another process is not this server's.
    const record = JSON.parse(fs.readFileSync(paths.build, "utf8")) as { pid: number };
    fs.writeFileSync(paths.build, JSON.stringify({ ...record, pid: record.pid + 1 }));
    expect(readServerBuild(serverRootFor(dataDir).dir)).toBeNull();
    fs.writeFileSync(paths.build, JSON.stringify(record));

    // A newer build on disk, and how the last update went, are said in the same place.
    fs.writeFileSync(updateResultPath(dataDir), JSON.stringify({ at: "2026-12-07T09:00:00.000Z", ok: false, from: "a".repeat(40),
      to: "b".repeat(40), message: "npm run build failed." }));
    const status = { ...readUpdateStatus(dataDir, alive), installed_build: { id: "other", label: "9.9.9 · bbbbbbb", version: "9.9.9", commit: "b".repeat(40) },
      prepared: "c".repeat(40) };
    expect(updateStatusLines(status)).toEqual([
      `Server build: ${installed.label} · installed: 9.9.9 · bbbbbbb (runs after the server restarts)`,
      "Update built and waiting: ccccccc. Install it from the portal.",
      "Last update from the portal: npm run build failed. (2026-12-07 09:00 UTC)"
    ]);
    const text = await runText(["status"], {}, alive);
    expect(text).toContain(`Server build: ${installed.label}`);
    expect(text).toContain("Last update from the portal: npm run build failed. (2026-12-07 09:00 UTC)");
    expect((await run(["status"], {}, null, alive)).update).toMatchObject({ server_build: { label: installed.label }, prepared: null,
      last: { ok: false, message: "npm run build failed." } });
  } finally {
    controller.abort();
    await running;
  }
  // The stopped server leaves no claim about what runs.
  expect(fs.existsSync(paths.build)).toBe(false);
  expect(readUpdateStatus(dataDir, { liveness: () => "alive" }).server_build).toBeNull();
});

test("an idle client on the intake socket can't hold shutdown open", async () => {
  const { dataDir } = setup();
  const controller = new AbortController();
  const net = await import("node:net");
  let client: import("node:net").Socket | undefined;
  let done = false;
  const running = runServer({ dataDir, adapters: {}, signal: controller.signal, processLiveness: () => "alive", log: () => {} })
    .then(() => { done = true; });
  try {
    const paths = serverPaths(serverRootFor(dataDir).dir);
    let target: string | undefined;
    const deadline = Date.now() + 3_000;
    while (!target && Date.now() < deadline) {
      const owner = readServerOwnerLock(paths.lock);
      if (typeof owner === "object" && owner.socket_path && fs.existsSync(owner.socket_path)) {
        target = owner.socket_path;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    expect(target).toBeTruthy();
    client = net.createConnection(target!);
    await new Promise<void>((resolve, reject) => { client!.once("connect", resolve); client!.once("error", reject); });
    client.on("error", () => {});
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(true);
  } finally {
    client?.destroy();
    controller.abort();
    await running;
  }
});

test("a live pid with no recorded start time is unknown, never gone", () => {
  expect(systemProcessLiveness()(process.pid, "")).toBe("unknown");
});

test("review: plaintext approval headers cannot execute controls from the native tool name", async () => {
  const { cwd, run, store } = setup();
  await run(["add", "w1"], { harness: "claude", cwd });
  const tool = "Bash\u001b[2J\u202eHIDDEN";
  store().recordApproval({ approval_id: "display-test", worker_id: "w1", generation: 1, native_request_id: "r",
    tool, summary: "safe", detail: JSON.stringify({tool_name:tool,input:{}}), requested_at: "t" });
  let text = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(chunk => { text += String(chunk); return true; });
  try {
    await handleServerCommand({ name: "server", positionals: ["approvals", "show", "display-test"],
      options: new Map([["text", true]]) });
    expect(text).not.toContain("\u001b"); expect(text).not.toContain("\u202e");
  } finally { spy.mockRestore(); }
});

test.skipIf(process.platform === "win32")("the server writes observed output only to the private worker turn file", async () => {
  const { cwd, dataDir, store, root } = setup();
  const room = new TalkingStickService({ dataDir });
  cleanup.push(() => room.close());
  const { room_id } = room.joinPath({ agent_id: "codex:fixture", context_path: cwd });
  const state = store();
  state.addWorker({ worker_id: "fixture", harness: "claude", cwd, env: [],
    permissions: { harness: "claude", mode: "default" } }, "human:operator", new Date().toISOString());
  const adapter = new FakeAdapter();
  const stopper = new AbortController();
  const lines: string[] = [];
  const log = createFileLog(serverPaths(prepareServerRoot(dataDir).dir).log);
  const running = runServer({ dataDir, service: room, adapters: { claude: adapter }, signal: stopper.signal,
    processLiveness: () => "gone", tmpRoot: root, tickIntervalMs: 20,
    log: line => { lines.push(line); log(line); } });
  const marker = "fixture private output 1765382";
  try {
    await expect.poll(() => state.latestGeneration("fixture")?.state).toBe("idle");
    adapter.last.emit({ type: "turn_started", native_turn_id: "fixture-native-turn" });
    adapter.last.emit({ type: "activity", native_turn_id: "fixture-native-turn", kind: "tool_output", activity_id: "fixture-tool",
      detail: { tool: "shell", text: marker } });
    const file = workerTurnLogPath(workerStateDirectory(prepareServerRoot(dataDir)), "fixture");
    expect(readTurnLog(file)?.events.at(-1)?.text).toBe(marker);
    expect(JSON.stringify(room.getRecentRoomEvents({ room_id, limit: 40 }))).not.toContain(marker);
    expect(JSON.stringify(state.db.prepare("SELECT * FROM generations").all())).not.toContain(marker);
    expect(JSON.stringify(state.db.prepare("SELECT * FROM audit").all())).not.toContain(marker);
    expect(lines.join("\n")).not.toContain(marker);
    expect(fs.readFileSync(serverPaths(prepareServerRoot(dataDir).dir).log, "utf8")).not.toContain(marker);
  } finally {
    stopper.abort();
    await running;
  }
});
