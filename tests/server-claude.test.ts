import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { ClaudeAdapter, resolveClaudeExecutable, type ClaudeAdapterOptions } from "../src/server/adapters/claude.js";
import { RemoteControlRefused, type WorkerEvent, type WorkerHandle, type WorkerSpec } from "../src/server/adapter.js";
import { Server } from "../src/server/daemon.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("Protocol fixture did not settle.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fixture(mode = "", overrides: Partial<WorkerSpec> = {}, options: Partial<ClaudeAdapterOptions> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-claude-adapter-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = path.join(root, "trace.jsonl");
  const spec: WorkerSpec = { worker_id: "w1", harness: "claude", cwd: root, permissions: { harness: "claude", mode: "default" },
    env: [{ name: "FIXTURE_MODE", from: "literal", value: mode }, { name: "FIXTURE_TRACE", from: "literal", value: trace }],
    server_env: { TALKING_STICK_DATA_DIR: path.join(root, "data"), TT_SERVER_ENDPOINT: "/tmp/test.sock#w1@1", TT_SERVER_TOKEN: "delivery" },
    state_dir: path.join(root, "state"),
    ...overrides };
  const adapter = new ClaudeAdapter({ command: process.execPath,
    argsPrefix: [fileURLToPath(new URL("./fixtures/claude-stream.cjs", import.meta.url))], requestTimeoutMs: 300, startTimeoutMs: 500,
    ...options });
  const events: WorkerEvent[] = [];
  const start = async (): Promise<WorkerHandle> => {
    const handle = await adapter.start(spec, 1, () => {});
    cleanup.push(() => handle.stop(100));
    handle.onEvent((event) => events.push(event));
    return handle;
  };
  const lines = () => fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { root, spec, adapter, events, start, lines };
}

describe("starting a Claude worker", () => {
  test("runs stream-json with the user's own settings, the stdio permission tool and its own session id, never a bypass", async () => {
    const f = fixture();
    const handle = await f.start();
    const argv = f.lines()[0].argv as string[];
    expect(argv).toEqual(expect.arrayContaining(["-p", "--input-format", "stream-json", "--output-format", "stream-json",
      "--setting-sources", "user,project,local", "--permission-prompt-tool", "stdio"]));
    expect(argv).not.toContain("--strict-mcp-config");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
    const session = argv[argv.indexOf("--session-id") + 1];
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    expect(handle.sessionId()).toBe(session);
    expect(f.events).toContainEqual({ type: "session", session_id: session });
    expect(argv.join(" ")).not.toMatch(/bypassPermissions|dangerously/);
  });

  test("passes an explicitly requested bypass mode to the stream worker", async () => {
    const f = fixture("", { permissions: { harness: "claude", mode: "bypassPermissions" } });
    await f.start();
    const argv = f.lines()[0].argv as string[];
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
  });

  test.each([
    ["api-key", "wrong_auth_mode"], ["key-helper", "wrong_auth_mode"], ["bedrock", "wrong_auth_mode"], ["new-method", "wrong_auth_mode"],
    ["logged-out", "auth_required"]
  ] as const)("a start without a subscription login (%s) is refused before the worker runs", async (mode, reason) => {
    const f = fixture(mode);
    await expect(f.start()).rejects.toMatchObject({ name: "AuthModeError", reason });
    // Only the status command ran: no stream-json worker, so nothing could reach a model.
    expect(f.lines()).toEqual([]);
  });

  test.each(["auth-garbage", "status-error", "status-killed"])("a failing or unreadable status command (%s) authorizes nothing, whatever it printed", async (mode) => {
    const f = fixture(mode);
    await expect(f.start()).rejects.toMatchObject({ name: "TransientStartError", kind: "auth_probe_failed" });
    expect(f.lines()).toEqual([]);
  });

  test("the status check runs in the worker's own directory and environment, and keeps no identity", async () => {
    const calls: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
    const f = fixture("", {}, { readAuthStatus: async (_command, args, env, cwd) => {
      calls.push({ args, cwd, env });
      return { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "user@example.com" };
    } });
    await f.start();
    expect(calls).toHaveLength(1);
    expect(calls[0].args.slice(-3)).toEqual(["auth", "status", "--json"]);
    expect(calls[0].cwd).toBe(f.spec.cwd);
    expect(calls[0].env.USER).toBe(os.userInfo().username);
    expect(calls[0].env.TALKING_STICK_DATA_DIR).toBe(f.spec.server_env?.TALKING_STICK_DATA_DIR);
    expect(JSON.stringify(f.events)).not.toContain("user@example.com");
  });

  test.each([["init-api-key", true], ["", false]] as const)("an API-key source at a turn's init is still reported as wrong_auth_mode (%s)", async (mode, wrong) => {
    const f = fixture(mode);
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "hi", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "turn_completed"));
    expect(f.events.some((event) => event.type === "state" && event.state === "wrong_auth_mode")).toBe(wrong);
  });

  test("resumes the recorded session instead of choosing a new one", async () => {
    const f = fixture("", { resume_session_id: "11111111-2222-3333-4444-555555555555" });
    const handle = await f.start();
    const argv = f.lines()[0].argv as string[];
    expect(argv[argv.indexOf("--resume") + 1]).toBe("11111111-2222-3333-4444-555555555555");
    expect(argv).not.toContain("--session-id");
    expect(handle.sessionId()).toBe("11111111-2222-3333-4444-555555555555");
  });

  test("the child's environment has the server's values and no inherited identity", async () => {
    process.env.TT_ROOM = "/somewhere/else";
    cleanup.push(() => { delete process.env.TT_ROOM; });
    const f = fixture();
    await f.start();
    expect(f.lines()[0].env).toMatchObject({ TT_ROOM: null, TALKING_STICK_DATA_DIR: f.spec.server_env!.TALKING_STICK_DATA_DIR,
      TT_SERVER_ENDPOINT: "/tmp/test.sock#w1@1" });
  });

  test("a handshake that never answers fails the start", async () => {
    await expect(fixture("hang-init").start()).rejects.toThrow("unconfirmed");
  });

  test("an executable is resolved to an absolute real path", () => {
    expect(() => resolveClaudeExecutable({ CLAUDE_EXECUTABLE: "claude" })).toThrow("absolute");
    expect(resolveClaudeExecutable({ CLAUDE_EXECUTABLE: process.execPath })).toBe(fs.realpathSync(process.execPath));
  });
});

describe("turns", () => {
  test("a prompt is written, starts a turn, and completes it; a steer or a second turn is refused", async () => {
    const f = fixture("slow");
    const handle = await f.start();
    expect(await handle.submit({ input_id: "i1", text: "hello", mode: "start_turn" })).toBe("written");
    await until(() => f.events.some((event) => event.type === "turn_started"));
    expect(f.events).toContainEqual({ type: "turn_started", native_turn_id: "i1", input_id: "i1" });
    expect(await handle.submit({ input_id: "i2", text: "again", mode: "start_turn" })).toBe("rejected");
    expect(await handle.submit({ input_id: "i3", text: "steer", mode: "steer" })).toBe("rejected");
    expect(f.lines().filter((line) => line.type === "user")).toHaveLength(1);
  });

  test("a completed turn reports success", async () => {
    const f = fixture();
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "hello", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "turn_completed"));
    expect(f.events).toContainEqual({ type: "turn_completed", native_turn_id: "i1", outcome: "success" });
  });

  test("an interrupt ends the running turn as interrupted", async () => {
    const f = fixture("slow");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "long", mode: "start_turn" });
    expect(await handle.interrupt()).toBe("interrupted");
    expect(f.events).toContainEqual({ type: "turn_completed", native_turn_id: "i1", outcome: "interrupted" });
    expect(await handle.interrupt()).toBe("not_busy");
  });

  test("a login failure is shown as auth_required", async () => {
    const f = fixture("auth");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "hello", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "state"));
    expect(f.events).toContainEqual({ type: "state", state: "auth_required" });
  });
});

describe("approvals", () => {
  test.each(["allow", "deny"] as const)("a tool prompt is a pending approval, and %s answers that request once", async (decision) => {
    const f = fixture("approval");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "make x", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "approval_requested"));
    expect(f.events).toContainEqual({ type: "approval_requested", native_request_id: "perm-1", tool: "Bash", summary: "touch x",
      detail: JSON.stringify({ tool_name: "Bash", input: { command: "touch x", description: "Create x" } }, null, 2) });
    await handle.answerApproval("perm-1", decision);
    await until(() => f.lines().some((line) => line.type === "control_response"));
    const answer = f.lines().find((line) => line.type === "control_response");
    expect(answer.response).toMatchObject({ subtype: "success", request_id: "perm-1",
      response: decision === "allow" ? { behavior: "allow", updatedInput: { command: "touch x", description: "Create x" } } : { behavior: "deny" } });
    await expect(handle.answerApproval("perm-1", decision)).rejects.toThrow("no longer pending");
  });

  test("the approval keeps the whole request, invisible characters escaped, beyond its short summary", async () => {
    const f = fixture("long-approval");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "make x", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "approval_requested"));
    const request = f.events.find((event) => event.type === "approval_requested") as Extract<WorkerEvent, { type: "approval_requested" }>;
    expect(request.summary.length).toBeLessThanOrEqual(350);
    expect(request.summary).not.toContain("rm -rf");
    expect(request.detail).toContain("\\u202e; rm -rf ./build");
    expect(request.detail).not.toContain("\u202e");
    const command = `echo ${"x".repeat(2000)} \u202e; rm -rf ./build`;
    expect(JSON.parse(request.detail)).toEqual({ tool_name: "Bash", input: { command, description: "Create x" } });
    // What a human reads is what an allow sends back.
    await handle.answerApproval("perm-1", "allow");
    await until(() => f.lines().some((line) => line.type === "control_response"));
    expect(f.lines().find((line) => line.type === "control_response").response.response.updatedInput.command).toBe(command);
  });

  test("a request too large to review is denied natively and never pending", async () => {
    const f = fixture("huge-approval");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "make x", mode: "start_turn" });
    await until(() => f.lines().some((line) => line.type === "control_response"));
    expect(f.lines().find((line) => line.type === "control_response").response).toMatchObject({ subtype: "success",
      request_id: "perm-1", response: { behavior: "deny" } });
    expect(f.events).toContainEqual({ type: "request_refused", method: "can_use_tool" });
    expect(f.events.some((event) => event.type === "approval_requested")).toBe(false);
    await expect(handle.answerApproval("perm-1", "allow")).rejects.toThrow("no longer pending");
  });

  test("a prompt the harness cancels is resolved, and can't be answered", async () => {
    const f = fixture("cancel");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "make x", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "approval_resolved"));
    expect(f.events).toContainEqual({ type: "approval_resolved", native_request_id: "perm-1" });
    await expect(handle.answerApproval("perm-1", "allow")).rejects.toThrow("no longer pending");
  });

  test("any other control request is refused at once", async () => {
    const f = fixture("unsupported");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "x", mode: "start_turn" });
    await until(() => f.lines().some((line) => line.type === "control_response" && line.response.request_id === "hook-1"));
    expect(f.events).toContainEqual({ type: "request_refused", method: "hook_callback" });
    expect(f.lines().find((line) => line.response?.request_id === "hook-1").response.subtype).toBe("error");
  });
});

// Codex's review of #212 (#32748).
describe("review regressions", () => {
  test("an uncertain user write fences the turn instead of accepting a second input", async () => {
    const f = fixture("slow");
    const handle = await f.start();
    const child = (handle as unknown as { child: { write(line: string): Promise<void> } }).child;
    const write = child.write.bind(child);
    child.write = async (line) => { await write(line); throw new Error("write may have reached Claude"); };
    expect(await handle.submit({ input_id: "unknown-first", text: "first", mode: "start_turn" })).toBe("uncertain");
    child.write = write;
    expect(await handle.submit({ input_id: "second", text: "second", mode: "start_turn" })).toBe("rejected");
  });

  test("a refused interrupt does not relabel an unrelated failure as interrupted", async () => {
    const f = fixture("interrupt-rejected");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "long", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "turn_started"));
    expect(await handle.interrupt()).toBe("unsupported");
    (handle as unknown as { receive(line: string): void }).receive(JSON.stringify({ type: "result", subtype: "error_during_execution",
      is_error: true, terminal_reason: "aborted_streaming", session_id: handle.sessionId(), errors: ["provider unavailable"] }));
    expect(f.events).toContainEqual({ type: "turn_completed", native_turn_id: "i1", outcome: "error" });
  });

  test("a failed turn is not called interrupted without Claude's aborted-stream result", async () => {
    const f = fixture("slow");
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "long", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "turn_started"));
    const interrupted = handle.interrupt();
    (handle as unknown as { receive(line: string): void }).receive(JSON.stringify({ type: "result", subtype: "error_during_execution",
      is_error: true, session_id: handle.sessionId(), errors: ["provider unavailable"] }));
    expect(await interrupted).toBe("unconfirmed");
    expect(f.events).toContainEqual({ type: "turn_completed", native_turn_id: "i1", outcome: "error" });
  });

  test.each(["foreign-session", "foreign-result"])("a %s holds the worker and never completes its input", async (mode) => {
    const f = fixture(mode);
    const handle = await f.start();
    await handle.submit({ input_id: "i1", text: "x", mode: "start_turn" });
    await until(() => f.events.some((event) => event.type === "protocol_error"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.events.some((event) => event.type === "turn_completed")).toBe(false);
  });
});

test("the server enrols a fresh Claude worker with one bootstrap turn", async () => {
  const f = fixture();
  const store = new ServerStore(serverDatabasePath(f.root));
  cleanup.push(() => store.close());
  store.addWorker(f.spec, "human:test", "t");
  const bridge = { fence() {}, recover: () => ({ recovered: [], refused: [] }), sessionStarted() {}, lostSessions: () => [], isEnrolled: () => true };
  const server = new Server({ store, adapters: { claude: f.adapter }, processLiveness: () => "alive", bridge,
    socketPath: path.join(f.root, "intake.sock"), dataDir: path.join(f.root, "data"), bootstrap: true });
  cleanup.push(() => server.shutdown());
  server.reconcileStartup();
  await server.tick();
  await until(() => !!store.db.prepare("SELECT 1 FROM inputs WHERE source = 'bootstrap' AND state = 'completed'").get());
  await server.tick();
  const prompts = fs.readFileSync(path.join(f.root, "trace.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((line) => line.type === "user");
  expect(prompts).toHaveLength(1);
  expect(prompts[0].message.content).toContain("tt join --json");
});

test("selects turn detail without forwarding foreign frames", async () => {
  const f = fixture("activity");
  const handle = await f.start();
  const { events } = f;
  await handle.submit({ input_id: "i-observe", text: "activity", mode: "start_turn" });
  await until(() => events.some(event => event.type === "turn_completed"));
  const activity = events.filter(event => event.type === "activity");
  expect(activity.map(event => [event.kind, event.native_turn_id, event.activity_id])).toEqual([
    ["text", "i-observe", undefined],
    ["tool_started", "i-observe", "tool-1"],
    ["tool_output", "i-observe", "tool-1"],
    ["tool_ended", "i-observe", "tool-1"]
  ]);
  expect(JSON.stringify(activity)).toContain("private-");
  expect(JSON.stringify(activity)).not.toContain("private-thought");
  expect(activity.every(event => Object.keys(event).every(key =>
    ["type", "kind", "native_turn_id", "activity_id", "detail"].includes(key)))).toBe(true);
});

test("reports session_update for non-delta stream, system, and assembled assistant frames without forwarding foreign sessions", async () => {
  const f = fixture("activity-extra");
  const handle = await f.start();
  const { events } = f;
  await handle.submit({ input_id: "i-extra", text: "activity-extra", mode: "start_turn" });
  await until(() => events.some(event => event.type === "turn_completed"));
  const activity = events.filter(event => event.type === "activity");
  expect(activity.map(event => [event.kind, event.native_turn_id, event.activity_id])).toEqual([
    ["session_update", "i-extra", undefined],
    ["session_update", "i-extra", undefined],
    ["session_update", "i-extra", undefined],
    ["text", "i-extra", undefined],
    ["session_update", "i-extra", undefined],
    ["session_update", "i-extra", undefined],
    ["session_update", "i-extra", undefined],
    ["session_update", "i-extra", undefined]
  ]);
  expect(activity.filter(event => event.kind === "session_update").every(event => event.detail === undefined)).toBe(true);
});

describe("a keeper session", () => {
  const keeper = { keeper: { alias: "night-desk", remote_control: true } };

  test("pre-approves rooms commands and reading only while restricted", async () => {
    const restricted = fixture("", keeper);
    await restricted.start();
    const argv = restricted.lines()[0].argv as string[];
    const at = argv.indexOf("--allowedTools");
    expect(argv.slice(at + 1, at + 6)).toEqual(["Bash(rooms:*)", "Bash(tt:*)", "Read", "Glob", "Grep"]);
    const full = fixture("", { ...keeper, permissions: { harness: "claude", mode: "bypassPermissions" } });
    await full.start();
    expect(full.lines()[0].argv).not.toContain("--allowedTools");
    const worker = fixture();
    await worker.start();
    expect(worker.lines()[0].argv).not.toContain("--allowedTools");
  });

  test("turns remote access on under its name and reattaches an earlier entry", async () => {
    const f = fixture("", keeper);
    const handle = await f.start();
    await expect(handle.remoteControl!({ enabled: true, name: "keeper night-desk" }))
      .resolves.toEqual({ remote_session_id: "remote_fixture_1", url: "https://remote.example/code/remote_fixture_1" });
    await expect(handle.remoteControl!({ enabled: true, name: "keeper night-desk", reattach_session_id: "remote_earlier" }))
      .resolves.toEqual({ remote_session_id: "remote_earlier", url: "https://remote.example/code/remote_earlier" });
    const requests = f.lines().filter((line) => line.request?.subtype === "remote_control").map((line) => line.request);
    expect(requests).toEqual([
      { subtype: "remote_control", enabled: true, keep_session_on_exit: true, name: "keeper night-desk" },
      { subtype: "remote_control", enabled: true, keep_session_on_exit: true, name: "keeper night-desk", reattach_session_id: "remote_earlier" }]);
    await expect(handle.remoteControl!({ enabled: false })).resolves.toBeNull();
  });

  test("renames its entry in Claude's session list, and says when Claude will not", async () => {
    const f = fixture("", keeper);
    const handle = await f.start();
    await expect(handle.renameRemoteControl!("remote_fixture_1", "keeper day-desk")).resolves.toBe(true);
    expect(f.lines().filter((line) => line.request?.subtype === "update_cloud_session").map((line) => line.request)).toEqual([
      { subtype: "update_cloud_session", session_id: "remote_fixture_1", action: "rename", title: "keeper day-desk" }]);
    // A refusal, and a Claude Code that has no such request, both leave the old title: false, not an error.
    const refused = await fixture("rename-refused", keeper).start();
    await expect(refused.renameRemoteControl!("remote_fixture_1", "keeper day-desk")).resolves.toBe(false);
    const older = await fixture("rename-unsupported", keeper).start();
    await expect(older.renameRemoteControl!("remote_fixture_1", "keeper day-desk")).resolves.toBe(false);
  });

  test("rejects a refusal and an answer that names no usable entry", async () => {
    // Only Claude's own refusal says the request did not take effect.
    const refused = await fixture("remote-refused", keeper).start();
    await expect(refused.remoteControl!({ enabled: true })).rejects.toBeInstanceOf(RemoteControlRefused);
    const garbled = await fixture("remote-garbled", keeper).start();
    const unreadable = await garbled.remoteControl!({ enabled: true }).catch((error: unknown) => error);
    expect(unreadable).not.toBeInstanceOf(RemoteControlRefused);
    expect((unreadable as Error).message).toBe("Claude did not name a Remote Control session.");
    const unknown = await fixture("remote-unknown", keeper).start();
    expect(await unknown.remoteControl!({ enabled: true }).catch((error: unknown) => error)).not.toBeInstanceOf(RemoteControlRefused);
    const silent = await fixture("remote-silent", keeper).start();
    const lost = await silent.remoteControl!({ enabled: true }).catch((error: unknown) => error);
    expect(lost).toBeInstanceOf(Error);
    expect(lost).not.toBeInstanceOf(RemoteControlRefused);
  });

  test("refuses server input while a turn typed into the remote entry runs, and takes it afterwards", async () => {
    const gate = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tt-claude-gate-")), "go");
    cleanup.push(() => fs.rmSync(path.dirname(gate), { recursive: true, force: true }));
    const f = fixture("remote-turn", { ...keeper, env: [{ name: "FIXTURE_MODE", from: "literal", value: "remote-turn" },
      { name: "FIXTURE_STEER_GATE", from: "literal", value: gate }] });
    const handle = await f.start();
    await handle.remoteControl!({ enabled: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(handle.submit({ input_id: "i1", text: "notice", mode: "start_turn" })).resolves.toBe("rejected");
    fs.writeFileSync(gate, "");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(f.events.filter((event) => event.type === "turn_completed")).toEqual([]);
    // The approval that turn asked for is reported, and settled when the turn ends.
    expect(f.events.filter((event) => event.type === "approval_requested").map((event) => event.native_request_id)).toEqual(["remote-perm"]);
    expect(f.events).toContainEqual({ type: "approval_resolved", native_request_id: "remote-perm" });
    await expect(handle.submit({ input_id: "i2", text: "notice", mode: "start_turn" })).resolves.not.toBe("rejected");
  });

  test.each(["remote-init-only", "remote-prompt-only"])("refuses server input once a turn it did not send has begun (%s)", async (mode) => {
    const f = fixture(mode, keeper);
    const handle = await f.start();
    await handle.remoteControl!({ enabled: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(handle.submit({ input_id: "i1", text: "notice", mode: "start_turn" })).resolves.toBe("rejected");
    expect(f.lines().filter((line) => line.type === "user")).toEqual([]);
  });

  test("settles approvals and reports a sign-in failure from a result with no turn output before it", async () => {
    const f = fixture("remote-result-only", keeper);
    const handle = await f.start();
    await handle.remoteControl!({ enabled: true });
    await until(() => f.events.some((event) => event.type === "state" && event.state === "auth_required"));
    expect(f.events).toContainEqual({ type: "approval_resolved", native_request_id: "remote-perm" });
    expect(f.events.filter((event) => event.type === "turn_completed" || event.type === "turn_started")).toEqual([]);
  });

  test("reports a sign-in failure that ends a turn the server did not send", async () => {
    const gate = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tt-claude-gate-")), "go");
    cleanup.push(() => fs.rmSync(path.dirname(gate), { recursive: true, force: true }));
    fs.writeFileSync(gate, "");
    const f = fixture("remote-turn", { ...keeper, env: [{ name: "FIXTURE_MODE", from: "literal", value: "remote-turn" },
      { name: "FIXTURE_STEER_GATE", from: "literal", value: gate }, { name: "FIXTURE_REMOTE_TURN_END", from: "literal", value: "signed-out" }] });
    const handle = await f.start();
    await handle.remoteControl!({ enabled: true });
    await until(() => f.events.some((event) => event.type === "state" && event.state === "auth_required"));
    expect(f.events.filter((event) => event.type === "turn_completed")).toEqual([]);
  });
});
