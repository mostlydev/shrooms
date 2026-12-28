import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { TalkingStickCommands, TalkingStickService, createSystemNativeWakeTransport, type ProcessMetadata } from "../src/index.js";
import { runInterruptHookCommand } from "../src/cli/interrupt-hook.js";
import { interruptFlagDir, requestHookInterrupt } from "../src/interrupt-flags.js";
import { Server } from "../src/server/daemon.js";
import { startIntakeServer } from "../src/server/intake.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

// Claude takes no message into a running turn. The server raises a flag, and
// the tool hook that is already installed shows the message after a tool call.

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const HOST = "test-host";
const OP = "human:op:chat:1";
const WORKER = "claude:wk";
const SESSION = "bfe824e3-4700-4923-aba8-cb3710e41177";

async function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g67-claude-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  let now = Date.now();
  const service = new TalkingStickService({ dataDir, hostId: HOST, now: () => new Date(now), processLivenessChecker: () => "alive",
    receiverLivenessChecker: () => "gone", nativeWakeTransport: createSystemNativeWakeTransport({ timeout_ms: 2_000 }) });
  cleanup.push(() => service.close());
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => store.close());
  const socketPath = path.join(dataDir, "sv", "c.sock");
  const adapter = new FakeAdapter("claude");
  const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
    bridge: createRoomBridge(service, { dataDir, hostId: HOST }), socketPath, dataDir });
  const listener = await startIntakeServer(socketPath, async (message) => server.acceptIntake(message));
  cleanup.push(() => listener.close());
  server.reconcileStartup();
  const roomId = service.joinPath({ agent_id: OP, context_path: project,
    process_metadata: { host_id: HOST, pid: 10, process_started_at: "t", session_kind: "human_chat", display_name: "op" } }).room_id;
  store.addWorker({ worker_id: "w1", harness: "claude", cwd: project, permissions: { harness: "claude", mode: "default" }, env: [] }, OP, "t");
  await server.tick();
  const handle = adapter.last;
  handle.emit({ type: "session", session_id: SESSION });
  const metadata: ProcessMetadata = { host_id: HOST, pid: handle.pid, process_started_at: handle.processStartedAt,
    session_kind: "harness_cli", display_name: "claude", harness_name: "claude", harness_session_id: `harness:${SESSION}`,
    harness_host_id: HOST, harness_pid: handle.pid, harness_process_started_at: handle.processStartedAt };
  service.joinPath({ agent_id: WORKER, context_path: project, process_metadata: metadata, recover: true });
  const endpoint = () => new TalkingStickCommands(service).registerNativeWakeEndpoints({ agent_id: WORKER, process_metadata: metadata },
    { room_id: roomId, env: handle.spec.server_env ?? {}, host_id: HOST });
  endpoint();
  handle.emit({ type: "turn_started", native_turn_id: "long" });
  const hook = async (event = "PostToolUse", extra: Record<string, unknown> = {}, startTime = handle.processStartedAt) => {
    let out = "";
    await runInterruptHookCommand("claude", { service, dataDir, parentPid: handle.pid, stdout: (text) => { out += text; },
      inspector: { inspect: () => ({ pid: handle.pid, ppid: 1, command: "claude", startTime }) },
      stdin: JSON.stringify({ hook_event_name: event, session_id: SESSION, cwd: project, ...extra }) });
    return out ? JSON.parse(out) as Record<string, any> : null;
  };
  const read = async (extra?: Record<string, unknown>) =>
    (await hook("PostToolUse", extra))?.hookSpecificOutput?.additionalContext as string | undefined;
  const flags = () => fs.existsSync(interruptFlagDir(dataDir)) ? fs.readdirSync(interruptFlagDir(dataDir)) : [];
  return { root, dataDir, service, store, server, handle, hook, read, flags, roomId,
    send: async (body: string) => {
      const before = flags().length;
      await service.sendMessageAndWake({ agent_id: OP, room_id: roomId, to_agent_id: WORKER, body });
      if (!before) await expect.poll(flags).toHaveLength(1);
    },
    ack: (text: string) => { for (const [, token] of text.matchAll(/ack: tt ack (\S+)/g)) {
      service.acknowledgeNativeDelivery({ agent_id: WORKER, token, harness_session_id: `harness:${SESSION}`, host_id: HOST }); } },
    endTurn: () => handle.emit({ type: "turn_completed", native_turn_id: "long", outcome: "success" }),
    advance: (ms: number) => { now += ms; },
    inputs: () => store.db.prepare("SELECT state FROM inputs WHERE source = 'tt_envelope' ORDER BY rowid").all()
      .map(row => (row as { state: string }).state) };
}

test("a busy worker reads a waiting message after its next tool call, and is not sent it again", async () => {
  const t = await setup();
  await t.send("please review");
  expect(t.flags()).toEqual([`claude-waiting.${SESSION}`]);
  const text = await t.read();
  expect(text).toContain("please review");
  expect(t.flags()).toEqual([]);
  t.ack(text!);
  await t.server.tick();
  expect(t.flags()).toEqual([]);
  t.endTurn();
  await expect.poll(t.inputs).toEqual(["rejected"]);
  expect(t.handle.submitted).toHaveLength(0);
});

test("raises no flag again for a message read another way", async () => {
  const t = await setup();
  await t.send("read with tt wait");
  await t.service.waitForEvents({ agent_id: WORKER, room_id: t.roomId, after_event_seq: 0, timeout_ms: 0 } as Parameters<typeof t.service.waitForEvents>[0]);
  expect(await t.read()).toBeUndefined();
  expect(t.flags()).toEqual([]);
  t.advance(61_000);
  await t.server.tick();
  expect(t.flags()).toEqual([]);
});

test("finds the worker's room when its shell has moved to another folder", async () => {
  const t = await setup();
  await t.send("please review");
  expect(await t.read({ cwd: t.root })).toContain("please review");
});

test("offers an unacknowledged message again after a minute, and marks it as a possible repeat at the end", async () => {
  const t = await setup();
  await t.send("lost output");
  const first = await t.read();
  await t.server.tick();
  expect(t.flags()).toEqual([]);
  t.advance(61_000);
  await t.server.tick();
  expect(await t.read()).toBe(first);
  t.endTurn();
  await expect.poll(() => t.handle.submitted.length).toBe(1);
  expect(t.handle.submitted[0]!.text).toMatch(/You may have been shown this during your last turn[\s\S]*lost output/);
});

test("shows nothing before a tool, in a subagent, or to another process or session", async () => {
  const t = await setup();
  await t.send("for the worker only");
  expect(await t.hook("PreToolUse")).toBeNull();
  expect(await t.read({ agent_id: "sub" })).toBeUndefined();
  expect(await t.read({ session_id: "other" })).toBeUndefined();
  expect(t.flags()).toHaveLength(1);
  expect(await t.hook("PostToolUse", {}, "another start")).toBeNull();
  t.endTurn();
  await expect.poll(() => t.handle.submitted.length).toBe(1);
  expect(t.handle.submitted[0]!.text).toContain("for the worker only");
});

test("an operator's interrupt comes first, and the message is still delivered", async () => {
  const t = await setup();
  await t.send("after the stop");
  requestHookInterrupt("claude", SESSION, t.dataDir);
  expect(await t.hook()).toMatchObject({ continue: false });
  t.endTurn();
  await expect.poll(() => t.handle.submitted.length).toBe(1);
  expect(t.handle.submitted[0]!.text).toContain("after the stop");
});

test("an idle worker gets its message directly, with no flag", async () => {
  const t = await setup();
  t.endTurn();
  await t.service.sendMessageAndWake({ agent_id: OP, room_id: t.roomId, to_agent_id: WORKER, body: "hello" });
  await expect.poll(() => t.handle.submitted.length).toBe(1);
  expect(t.flags()).toEqual([]);
});

test("an interactive session is shown nothing by this hook", async () => {
  const t = await setup();
  await t.send("hello");
  t.service.db.prepare("DELETE FROM member_wake_endpoints WHERE agent_id = ?").run(WORKER);
  expect(await t.read()).toBeUndefined();
});
