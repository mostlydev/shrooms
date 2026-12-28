import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickCommands, TalkingStickService, createSystemNativeWakeTransport, type ProcessMetadata } from "../src/index.js";
import { runAntigravityHookCommand } from "../src/cli/antigravity-hook.js";
import { Server } from "../src/server/daemon.js";
import { startIntakeServer } from "../src/server/intake.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

// A server cannot write to an Antigravity worker mid-turn. Its hook runs
// before every model step, so that is where a long turn can still be reached.

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const HOST = "test-host";
const OP = "human:op:chat:1";
const WORKER = "agy:wk";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g67-turn-")));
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
  const adapter = new FakeAdapter("antigravity");
  const bridge = createRoomBridge(service, { dataDir, hostId: HOST });
  const server = new Server({ store, now: () => new Date(now), adapters: { antigravity: adapter }, processLiveness: () => "gone", bridge, socketPath });
  const listener = await startIntakeServer(socketPath, async (message) => server.acceptIntake(message));
  cleanup.push(() => listener.close());
  server.reconcileStartup();
  const roomId = service.joinPath({ agent_id: OP, context_path: project,
    process_metadata: { host_id: HOST, pid: 10, process_started_at: "t", session_kind: "human_chat", display_name: "op" } }).room_id;
  store.addWorker({ worker_id: "w1", harness: "antigravity", cwd: project,
    permissions: { harness: "antigravity", mode: "default" }, env: [] }, OP, "t");
  await server.tick();
  const handle = adapter.last;
  handle.emit({ type: "session", session_id: "native-1" });
  const register = (agent: string, worker: typeof handle, session: string) => {
    const metadata: ProcessMetadata = { host_id: HOST, pid: worker.pid, process_started_at: worker.processStartedAt,
      session_kind: "harness_cli", display_name: "agy", harness_name: "antigravity", harness_session_id: `harness:${session}`,
      harness_host_id: HOST, harness_pid: worker.pid, harness_process_started_at: worker.processStartedAt };
    service.joinPath({ agent_id: agent, context_path: project, process_metadata: metadata, recover: true });
    new TalkingStickCommands(service).registerNativeWakeEndpoints({ agent_id: agent, process_metadata: metadata },
      { room_id: roomId, env: worker.spec.server_env ?? {}, host_id: HOST });
  };
  register(WORKER, handle, "native-1");
  handle.emit({ type: "turn_started", native_turn_id: "long" });
  const step = async (event = "PreInvocation", conversationId = "native-1", startTime = handle.processStartedAt) => {
    let out = "";
    await runAntigravityHookCommand(event, { service, parentPid: handle.pid, stdout: (text) => { out += text; },
      inspector: { inspect: () => ({ pid: handle.pid, ppid: 1, command: "agy", startTime }) },
      stdin: JSON.stringify({ conversationId, cwd: project, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }) });
    return out ? JSON.parse(out).injectSteps?.[0].systemMessage.systemMessage as string ?? out : null;
  };
  return { roomId, service, store, server, handle, adapter, register, step, bridge, project,
    send: (body: string) => service.sendMessageAndWake({ agent_id: OP, room_id: roomId, to_agent_id: WORKER, body }),
    ack: (text: string) => { for (const [, token] of text.matchAll(/ack: tt ack (\S+)/g)) {
      service.acknowledgeNativeDelivery({ agent_id: WORKER, token, harness_session_id: "harness:native-1", host_id: HOST }); } },
    endTurn: () => handle.emit({ type: "turn_completed", native_turn_id: "long", outcome: "success" }),
    advance: (ms: number) => { now += ms; },
    inputs: () => store.db.prepare("SELECT state FROM inputs WHERE source = 'tt_envelope' ORDER BY rowid").all()
      .map(row => (row as { state: string }).state) };
}

describe("a supervised Antigravity worker in a long turn", () => {
  test("reads a waiting request at its next step, and is not sent it again", async () => {
    const t = await setup();
    await t.send("please review");
    expect(t.inputs()).toEqual(["journalled"]);
    const text = await t.step();
    expect(text).toContain("please review");
    t.ack(text!);
    expect(await t.step()).toBeNull();
    t.endTurn();
    await expect.poll(t.inputs).toEqual(["rejected"]);
    await pause(50);
    expect(t.handle.submitted).toHaveLength(0);
  });

  test("gets what arrives after its acknowledgement at a later step of the same turn", async () => {
    const t = await setup();
    await t.send("first");
    t.ack((await t.step())!);
    await t.send("second");
    const text = await t.step();
    expect(text).toContain("second");
    expect(text).not.toContain("first");
    t.ack(text!);
    t.endTurn();
    await expect.poll(t.inputs).toEqual(["rejected", "rejected"]);
    expect(t.handle.submitted).toHaveLength(0);
  });

  test("is offered an unacknowledged message again after a minute, under the same token", async () => {
    const t = await setup();
    await t.send("lost output");
    const first = await t.step();
    expect(await t.step()).toBeNull();
    t.advance(61_000);
    expect(await t.step()).toBe(first);
  });

  test("still gets a message it never acknowledged when the turn ends, marked as a possible repeat", async () => {
    const t = await setup();
    await t.send("unanswered");
    const token = /tt ack (\S+)/.exec((await t.step())!)![1];
    t.endTurn();
    await expect.poll(() => t.handle.submitted.length).toBe(1);
    const text = t.handle.submitted[0].text;
    expect(text).toMatch(/^\[talking-stick\] You may have been shown this during your last turn/);
    expect(text).toContain("unanswered");
    expect(text).toContain(`ack: tt ack ${token}`);
    await pause(50);
    expect(t.handle.submitted).toHaveLength(1);
    // The server owns it now, so no later step shows it a third time.
    t.advance(61_000);
    expect(await t.step()).toBeNull();
  });

  test("is sent an unseen message without the repeat notice", async () => {
    const t = await setup();
    await t.send("never shown");
    t.endTurn();
    await expect.poll(() => t.handle.submitted.length).toBe(1);
    expect(t.handle.submitted[0].text).toMatch(/^\[talking-stick\] room /);
  });

  const followedGoal = async (t: Awaited<ReturnType<typeof setup>>) => {
    const keeper = "codex:keeper";
    const endpoint = { transport: "codex_queue" as const, address: "keeper", secret: null,
      harness_session_id: "harness:keeper", host_id: HOST, pid: 21, process_started_at: "start" };
    t.service.registerKeeper({ alias: "boss", agent_id: keeper, endpoint });
    const { request_id } = await t.service.askRoom({ agent_id: keeper, room_id: t.roomId, to: [WORKER], body: "ship it",
      return_address: endpoint, process_metadata: { host_id: HOST, pid: 21, process_started_at: "start",
        session_kind: "harness_cli", display_name: "codex", harness_name: "codex", harness_session_id: "harness:keeper",
        harness_host_id: HOST, harness_pid: 21, harness_process_started_at: "start" } });
    t.ack((await t.step())!);
    const { goal_id } = t.service.addGoal({ room_id: t.roomId, agent_id: WORKER, brief: "Ship", completion_criterion: "Shipped" });
    t.service.followGoal({ room_id: t.roomId, agent_id: WORKER, goal_id, request_id });
    t.advance(50 * 60_000);
  };

  test("sees a goal's report reminder in the message its hook shows, once", async () => {
    const t = await setup();
    await followedGoal(t);
    await t.send("status?");
    const text = await t.step();
    expect(text).toContain("status?");
    expect(text!.match(/Reminder: the keeper has heard nothing on G1/g)).toHaveLength(1);
    t.advance(61_000);
    const again = await t.step();
    expect(again).toContain("Reminder");
    t.ack(again!);
    await t.send("next");
    expect(await t.step()).not.toContain("Reminder");
  });

  test.each([["fills", 3_930], ["is too large for", 4_090]])("gets the reminder later when a message %s its hook", async (_, size) => {
    const t = await setup();
    await followedGoal(t);
    t.service.sendMessage({ agent_id: OP, room_id: t.roomId, to_agent_id: WORKER, body: "x".repeat(3_850) });
    await t.send("y".repeat(size));
    const full = await t.step();
    expect(full!.includes("y".repeat(size))).toBe(size === 3_930);
    expect(full).not.toContain("Reminder");
    expect(Buffer.byteLength(full!)).toBeLessThanOrEqual(8_000);
    const [{ token }] = t.service.db.prepare("SELECT token FROM native_delivery_batches WHERE acknowledged_at IS NULL").all() as Array<{ token: string }>;
    t.ack(`ack: tt ack ${token}`);
    await t.send("second");
    expect((await t.step())!.match(/Reminder: the keeper has heard nothing on G1/g)).toHaveLength(1);
  });

  test("shows nothing at the end of a turn, to another conversation, or to another process", async () => {
    const t = await setup();
    await t.send("private");
    expect(await t.step("Stop")).toBeNull();
    expect(await t.step("PreInvocation", "native-2")).toBeNull();
    expect(await t.step("PreInvocation", "native-1", "an earlier start")).toBeNull();
    expect(await t.step()).toContain("private");
  });

  test("shows nothing when the server's route still belongs to an earlier conversation", async () => {
    const t = await setup();
    await t.send("for the earlier one");
    t.service.db.prepare("UPDATE room_members SET harness_session_id = 'harness:native-2' WHERE agent_id = ?").run(WORKER);
    expect(await t.step("PreInvocation", "native-2")).toBeNull();
  });

  test("names the command that reads messages too large for a hook", async () => {
    const t = await setup();
    // One batch: both arrived before the server was offered either.
    for (const letter of ["x", "y"]) t.service.sendMessage({ agent_id: OP, room_id: t.roomId, to_agent_id: WORKER, body: letter.repeat(4_000) });
    await t.service.flushWakes();
    expect(await t.step()).toMatch(/exceed hook capacity\. Run tt wait --in \S+ --json/);
    expect(await t.step()).toBeNull();
  });

  test("no longer counts what was read during the turn as waiting", async () => {
    const t = await setup();
    await t.send("counted");
    const token = t.handle.spec.server_env!.TT_SERVER_TOKEN!;
    const row = t.store.db.prepare("SELECT batch_token, created_at FROM inputs").get() as { batch_token: string; created_at: string };
    const waiting = () => t.bridge.outstandingWork!({ worker_id: "w1", generation: t.handle.generation, session_id: "native-1",
      delivery_token_hash: createHash("sha256").update(token).digest("hex"), queued_inputs: 1, oldest_queued_at: row.created_at,
      waiting: JSON.stringify([[row.created_at, row.batch_token]]) });
    expect(waiting()).toMatchObject({ outstanding_inputs: 1, queue_unknown: false });
    t.ack((await t.step())!);
    expect(waiting()).toMatchObject({ outstanding_inputs: 0, queue_unknown: false });
  });
});

describe("handing a waiting request to another member", () => {
  const ASKER = "codex:keeper";
  const OTHER = "codex:other";
  const ask = async (t: Awaited<ReturnType<typeof setup>>, to = [WORKER]) => {
    t.service.joinPath({ agent_id: OTHER, context_path: t.project });
    return (await t.service.askRoom({ agent_id: ASKER, room_id: t.roomId, to, body: "fix the build", request_key: "k1" })).request_id;
  };
  const handOff = (t: Awaited<ReturnType<typeof setup>>, request_id: string, agent_id = ASKER, to = "codex") =>
    t.service.handOffRequest({ agent_id, request_id, to });
  const unread = (t: Awaited<ReturnType<typeof setup>>, agent: string) => t.service.db.prepare(
    "SELECT COUNT(*) n FROM native_event_receipts WHERE agent_id = ? AND consumed_at IS NULL").get(agent) as { n: number };

  test("gives it to exactly one member, under the same request ID", async () => {
    const t = await setup();
    const id = await ask(t);
    expect(t.inputs()).toEqual(["journalled"]);
    const moved = await handOff(t, id);
    expect(moved).toMatchObject({ request_id: id, from_agent_id: WORKER, to_agent_id: OTHER });
    expect(unread(t, OTHER)).toEqual({ n: 1 });
    expect(await t.step()).toBeNull();
    t.endTurn();
    await expect.poll(t.inputs).toEqual(["rejected"]);
    await pause(50);
    expect(t.handle.submitted).toHaveLength(0);
    const event = t.service.db.prepare("SELECT from_agent_id, payload_json FROM room_events WHERE event_seq = ?").get(moved.event_seq) as
      { from_agent_id: string; payload_json: string };
    expect(event.from_agent_id).toBe(ASKER);
    expect(JSON.parse(event.payload_json)).toMatchObject({ request_id: id, body: expect.stringMatching(/^fix the build\n\n\(Moved from agy:wk/) });
    // Its answer still reaches the asker, and asking again under the same key finds it.
    t.service.replyToRequest({ agent_id: OTHER, request_id: id, body: "done" });
    expect(t.service.getRequestReplies({ request_id: id })).toMatchObject({ recipient_status: [{ agent_id: OTHER, replied: true }] });
    expect(await t.service.askRoom({ agent_id: ASKER, room_id: t.roomId, to: [WORKER], body: "fix the build", request_key: "k1" }))
      .toMatchObject({ request_id: id, deduplicated: true });
  });

  test("leaves other messages of the same delivery with the first member", async () => {
    const t = await setup();
    t.service.joinPath({ agent_id: OTHER, context_path: t.project });
    t.service.sendMessage({ agent_id: OP, room_id: t.roomId, to_agent_id: WORKER, body: "unrelated" });
    const id = await ask(t);
    await handOff(t, id);
    const text = await t.step();
    expect(text).toContain("unrelated");
    expect(text).not.toContain("fix the build");
  });

  test.each([
    ["shown during the turn", async (t: Awaited<ReturnType<typeof setup>>) => { await t.step(); }],
    ["acknowledged", async (t: Awaited<ReturnType<typeof setup>>) => { t.ack((await t.step())!); }],
    ["written when the turn ended", async (t: Awaited<ReturnType<typeof setup>>) => {
      t.endTurn(); await expect.poll(() => t.handle.submitted.length).toBe(1); }],
    ["already being written", async (t: Awaited<ReturnType<typeof setup>>) => {
      t.service.db.prepare("UPDATE native_delivery_batches SET delivery_mode = 'managed_writing'").run(); }],
    ["queued by the harness itself", async (t: Awaited<ReturnType<typeof setup>>) => {
      t.service.db.prepare("UPDATE member_wake_endpoints SET transport = 'claude_inbox'").run(); }]
  ])("is refused once it was %s", async (_name, change) => {
    const t = await setup();
    const id = await ask(t);
    await change(t);
    await expect(handOff(t, id)).rejects.toMatchObject({ code: "handoff_refused" });
    expect(unread(t, OTHER)).toEqual({ n: 0 });
  });

  test("is refused after an answer, for several recipients, to the same member, and for a bystander", async () => {
    const t = await setup();
    const id = await ask(t);
    await expect(handOff(t, id, OTHER)).rejects.toMatchObject({ code: "not_authorized" });
    await expect(handOff(t, id, ASKER, WORKER)).rejects.toMatchObject({ code: "handoff_refused" });
    await expect(handOff(t, id, ASKER, "grok")).rejects.toMatchObject({ code: "unknown_recipient" });
    const both = (await t.service.askRoom({ agent_id: ASKER, room_id: t.roomId, to: [WORKER, OTHER], body: "either" })).request_id;
    await expect(handOff(t, both)).rejects.toMatchObject({ code: "handoff_refused" });
    t.service.replyToRequest({ agent_id: WORKER, request_id: id, body: "on it" });
    await expect(handOff(t, id)).rejects.toMatchObject({ code: "handoff_refused" });
  });

  test("moves once when it is asked for twice", async () => {
    const t = await setup();
    const id = await ask(t);
    const results = await Promise.allSettled([handOff(t, id), handOff(t, id)]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(unread(t, OTHER)).toEqual({ n: 1 });
  });
});

describe("a liaison blocked inside a tool with no model step", () => {
  const asker = "claude:guest";
  const blocked = async () => {
    const t = await setup();
    t.handle.emit({ type: "activity", native_turn_id: "long", kind: "tool_started", activity_id: "job", detail: { tool: "Bash" } });
    const request = { agent_id: asker, room_id: t.roomId, to: "room" as const, body: "check results", request_key: "result-check" };
    const asked = await t.service.askRoom(request);
    expect(asked.recipients).toEqual([WORKER]);
    t.advance(43 * 60_000);
    await t.server.tick();
    const status = () => t.service.getRequestReplies({ request_id: asked.request_id }).recipient_status[0];
    expect(t.handle.submitted).toHaveLength(0);
    expect(status()).toMatchObject({ received_at: null, replied: false, waiting_ms: 43 * 60_000 });
    return { ...t, request, request_id: asked.request_id, status };
  };

  test("shows the wait until an actual receipt, without inferring a reply", async () => {
    const t = await blocked();
    const text = await t.step();
    expect(text).toContain(t.request_id);
    expect(t.status()?.received_at).toBeNull();
    t.ack(text!);
    expect(t.status()).toMatchObject({ received_at: expect.any(String), replied: false });
    expect(t.status()).not.toHaveProperty("waiting_ms");
    t.endTurn();
    await expect.poll(t.inputs).toEqual(["rejected"]);
    expect(t.handle.submitted).toHaveLength(0);
  });

  test("a second worker takes the unread request once and the original never gets it", async () => {
    const t = await blocked();
    const other = "agy:other";
    t.store.addWorker({ worker_id: "w2", harness: "antigravity", cwd: t.project,
      permissions: { harness: "antigravity", mode: "default" }, env: [] }, OP, "t");
    await t.server.tick();
    const sibling = t.adapter.last;
    expect(sibling).not.toBe(t.handle);
    sibling.emit({ type: "session", session_id: "native-2" });
    t.register(other, sibling, "native-2");
    const transfer = { agent_id: asker, request_id: t.request_id, to: other };
    await expect(t.service.handOffRequest({ ...transfer, agent_id: "claude:outsider" })).rejects.toThrow();
    await t.service.handOffRequest(transfer);
    await expect.poll(() => sibling.submitted.length).toBe(1);
    const text = sibling.submitted[0]!.text;
    expect(text).toContain(t.request_id);
    expect(t.status()).toMatchObject({ agent_id: other, received_at: null, replied: false, waiting_ms: 0 });
    t.service.acknowledgeNativeDelivery({ agent_id: other, token: /ack: tt ack (\S+)/.exec(text)![1]!,
      harness_session_id: "harness:native-2", host_id: HOST });
    expect(t.status()?.received_at).toBeTruthy();
    expect(await t.service.askRoom(t.request)).toMatchObject({ request_id: t.request_id, deduplicated: true });
    t.endTurn();
    await t.server.tick();
    await expect.poll(() => t.inputs()[0]).toBe("rejected");
    expect(sibling.submitted).toHaveLength(1);
    expect(t.handle.submitted).toHaveLength(0);
  });
});

test("ten batches behind a 43-minute tool reach the liaison only once at the next step", async () => {
  const t = await setup();
  const minute = 60_000;
  // The turn has work waiting two minutes before it enters a long tool.
  await t.send("before tool");
  t.advance(2 * minute);
  t.handle.emit({ type: "activity", native_turn_id: "long", kind: "tool_started", activity_id: "job", detail: { tool: "Bash" } });
  for (let burst = 0; burst < 8; burst++) {
    // New events can reserve a separate server batch five minutes after the last.
    t.advance((burst ? 5 : 3) * minute);
    for (let i = 0; i < (burst ? 3 : 2); i++) {
      t.service.sendMessage({ agent_id: OP, room_id: t.roomId, to_agent_id: WORKER, body: `burst ${burst} item ${i}` });
    }
    await t.service.flushWakes();
  }
  t.advance(5 * minute);
  const start = performance.now();
  const request = await t.service.askRoom({ agent_id: "claude:guest", room_id: t.roomId, to: "room", body: "report back" });
  const admitted = performance.now();
  expect(t.inputs()).toEqual(Array(10).fill("journalled"));
  const status = () => t.service.getRequestReplies({ request_id: request.request_id }).recipient_status[0]!;
  expect(status().received_at).toBeNull();
  expect(t.handle.submitted).toHaveLength(0);
  if (process.env.TT_DRILL_METRICS) await pause(250);
  const text = await t.step();
  const shown = performance.now();
  expect(text).toContain(request.request_id);
  expect(text?.match(/tt ack /g)).toHaveLength(10);
  expect(new Set(text?.match(/burst \d+ item \d+/g)).size).toBe(23);
  expect(status().received_at).toBeNull();
  t.ack(text!);
  expect(status()).toMatchObject({ received_at: expect.any(String), replied: false });
  const received = performance.now();
  expect(await t.step()).toBeNull();
  t.endTurn();
  await expect.poll(t.inputs).toEqual(Array(10).fill("rejected"));
  expect(t.handle.submitted).toHaveLength(0);
  if (process.env.TT_DRILL_METRICS) console.log(JSON.stringify({ kind: "liaison", load: os.loadavg()[0],
    admission: admitted - start, shown: shown - start, receipt: received - start, peak: 10, remaining: 0 }));
});
