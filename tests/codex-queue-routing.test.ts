import { pruneKeeperBatch } from "../src/codex-keeper-queue.js";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { TalkingStickService } from "../src/service.js";
import { deliverCodexQueue } from "../src/native-wake.js";
import { codexControlSocket } from "../src/codex-queue-start.js";

const thread = "00000000-0000-0000-0000-000000000001";
const queued = "00000000-0000-0000-0000-000000000002";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function fixture(status: "idle" | "notLoaded" = "idle", queueHead = queued, receipt = `Queued message ${queued} for thread ${thread}.`) {
  // Keep UNIX socket paths short on macOS. Every endpoint is disposable;
  // even the deliberately wrong default home must never use a live daemon.
  const root = fs.mkdtempSync("/tmp/tt-cqr-");
  const home = path.join(root, "home"), bin = path.join(root, "bin"), capture = path.join(root, "argv.jsonl");
  const socket = codexControlSocket({ CODEX_HOME: home });
  fs.mkdirSync(path.dirname(socket), { recursive: true }); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\nrequire("node:fs").appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.HOLD_RECEIPT) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!require("node:fs").existsSync(process.env.HOLD_RECEIPT)) Atomics.wait(wait, 0, 0, 10);
}
console.log(${JSON.stringify(receipt)});\n`, { mode: 0o700 });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(root, "wrong-default");
  const server = http.createServer(); const ws = new WebSocketServer({ server });
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let submission: Record<string, unknown> = { id: queueHead };
  let holdAdd: ((send: () => void) => void) | undefined;
  let holdList: ((send: () => void) => void) | undefined;
  ws.on("connection", client => client.on("message", raw => {
    const r = JSON.parse(raw.toString()); requests.push(r);
    if (r.id === undefined) return;
    if (r.method === "thread/queue/add") submission = { id: queueHead, ...r.params };
    const result = r.method === "thread/queue/add" ? { queuedSubmission: submission }
      : r.method === "thread/read" ? { thread: { id: thread, status: { type: status } } }
      : r.method === "thread/turns/list" ? { data: [{ id: "old", status: "completed" }] }
      : r.method === "thread/queue/list" ? { data: [submission] }
      : r.method === "thread/queue/start" ? { turn: { id: "started-existing-item" } } : {};
    const send = () => client.send(JSON.stringify({ id: r.id, result }));
    if (r.method === "thread/queue/add" && holdAdd) holdAdd(send);
    else if (r.method === "thread/queue/list" && holdList) { const hold = holdList; holdList = undefined; hold(send); }
    else send();
  }));
  cleanup.push(async () => {
    for (const client of ws.clients) client.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  return { home, socket, requests, env: { PATH: bin, CODEX_HOME: home, CAPTURE: capture },
    holdAdd: (hold: (send: () => void) => void) => { holdAdd = hold; },
    submission: () => submission,
    messages: () => requests.filter(r => r.method === "thread/queue/add").map(r => (r.params.input as {text:string}[])[0].text),
    holdList: (hold: (send: () => void) => void) => { holdList = hold; },
    argv: () => fs.readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
}

describe.skipIf(process.platform === "win32")("Codex queue wake routing", () => {
  test.each(["environment", "explicit socket"])("queues once and starts the stored item on the same configured daemon (%s)", async route => {
    const f = await fixture();
    const result = await deliverCodexQueue({ transport: "codex_queue", address: thread, secret: null,
      text: "one stored envelope", start_queued: true }, { env: f.env, timeout_ms: 2_000,
      ...(route === "explicit socket" ? { codex_socket: f.socket } : {}) });
    expect(result).toEqual({ outcome: "woken", turn_id: "started-existing-item" });
    const expected = ["queue", ...(route === "explicit socket" ? ["--remote", `unix://${f.socket}`] : []),
      "--thread", thread, "--message", "one stored envelope"];
    expect(f.argv()).toEqual([expected]);
    expect(f.requests.at(-1)).toMatchObject({ method: "thread/queue/start", params: { threadId: thread, queuedSubmissionId: queued } });
    expect(f.requests.some(r => ["thread/resume", "turn/start", "turn/steer"].includes(r.method))).toBe(false);
    expect(JSON.stringify(f.requests)).not.toContain("one stored envelope");
  });

  test("never starts an unrelated queue head", async () => {
    const f = await fixture("idle", "00000000-0000-0000-0000-000000000003");
    expect(await deliverCodexQueue({ transport: "codex_queue", address: thread, secret: null,
      text: "one stored envelope", start_queued: true }, { env: f.env })).toEqual({
      outcome: "queued", error: "codex_turn_start_unconfirmed"
    });
    expect(f.argv()).toHaveLength(1);
    expect(f.requests.at(-1)?.method).toBe("thread/queue/list");
  });

  test("does not confirm queue acceptance when the receipt names another thread", async () => {
    const f = await fixture("idle", queued, `Queued message ${queued} for thread ${queued}.`);
    expect(await deliverCodexQueue({ transport: "codex_queue", address: thread, secret: null,
      text: "one envelope", start_queued: true }, { env: f.env })).toEqual({
      outcome: "ambiguous", error: "codex_queue_unconfirmed"
    });
    expect(f.argv()).toHaveLength(1);
    expect(f.requests).toEqual([]);
  });

  test("an unloaded session keeps its one queued envelope without resume, takeover or a second prompt", async () => {
    const f = await fixture("notLoaded");
    expect(await deliverCodexQueue({ transport: "codex_queue", address: thread, secret: null,
      text: "held until native resume", start_queued: true }, { env: f.env, timeout_ms: 2_000 })).toEqual({ outcome: "queued", error: "codex_turn_start_unconfirmed" });
    expect(f.argv()).toHaveLength(1);
    expect(f.requests.map(r => r.method)).toEqual(["initialize", "initialized", "thread/read"]);
  });

  test.each(["before receipt", "after receipt", "reply", "unread", "new item", "gap", "overdue",
    "missing proof", "incarnation change", "read error"])("keeper batch start with a second service: %s", async scenario => {
    const f = await fixture();
    const added = new Promise<() => void>(resolve => f.holdAdd(resolve));
    let now = Date.now();
    const options = { dataDir: path.join(f.home, "data"), hostId: "test", now: () => new Date(now),
      processLivenessChecker: () => "alive" as const };
    const service = new TalkingStickService({ ...options,
      nativeWakeTransport: { deliver: request => deliverCodexQueue(request, { env: f.env, timeout_ms: 5_000 }) } });
    const reader = new TalkingStickService(options);
    cleanup.push(async () => { reader.close(); service.close(); });
    const endpoint = { transport: "codex_queue" as const, address: thread, secret: null,
      harness_session_id: `harness:${thread}`, host_id: "test", pid: 222, process_started_at: "start" };
    const keeper = { agent_id: "codex:alpha", process_metadata: endpoint };
    const { room_id } = service.joinPath({ agent_id: "agy:member", context_path: f.home });
    service.registerKeeper({ ...keeper, endpoint, alias: "alpha" });
    service.setRoomKeeper({ room_id, agent_id: "human:operator", alias: "alpha" });
    const { request_id } = await service.askRoom({ ...keeper, room_id, to: ["agy:member"], body: "Status?",
      return_address: endpoint });

    const add = (writer: TalkingStickService, body: string) => writer.addBlocker({ room_id, agent_id: "agy:member", body });
    const ack = () => {
      const items = reader.keeperInboxCatchUp(keeper).items;
      expect(items).toHaveLength(scenario === "reply" ? 1 : 2);
      for (const item of items) {
        expect(reader.acknowledgeNativeDelivery({ agent_id: keeper.agent_id, host_id: "test",
          harness_session_id: endpoint.harness_session_id, token: item.token }).status).toBe("acknowledged");
      }
      expect(reader.keeperInboxCatchUp(keeper).items).toEqual([]);
      return items;
    };
    // Hold the daemon's queue-head response so the second service can commit
    // after the CLI receipt but before the explicit start decision.
    const listed = new Promise<() => void>(resolve => f.holdList(resolve));
    const dispatch = async () => {
      if (scenario === "reply") {
        await service.replyToRequestAndWake({ agent_id: "agy:member", request_id, body: "Reply" });
      } else {
        add(service, "First");
        add(service, "Second");
        await service.flushWakes();
      }
    };
    const pending = dispatch();
    const release = await added;
    if (scenario === "before receipt") ack();
    release();
    const resume = await listed;
    if (scenario !== "before receipt" && scenario !== "unread") {
      const items = ack();
      if (scenario === "new item" || scenario === "gap") {
        add(reader, "Not covered by the first queue insertion");
        if (scenario === "new item") {
          reader.db.prepare("UPDATE keeper_deliveries SET status='queued' WHERE acknowledged_at IS NULL").run();
          expect(reader.keeperInboxCatchUp(keeper).items).toHaveLength(1);
        } else {
          expect(reader.keeperInboxCatchUp(keeper).delivery_gaps).toBeDefined();
        }
      }
      if (scenario === "overdue") {
        now += 16 * 60_000;
        expect(reader.keeperInboxCatchUp(keeper).overdue_blockers).toBeDefined();
      }
      if (scenario === "missing proof") {
        reader.db.prepare("DELETE FROM keeper_deliveries WHERE token=?").run(items[1].token);
      }
      if (scenario === "incarnation change") reader.db.exec("UPDATE keeper_inboxes SET pid=333");
      if (scenario === "read error") service.db.exec("ALTER TABLE keeper_inboxes RENAME TO missing_inboxes");
    }
    resume();
    await pending;
    expect(f.messages()).toHaveLength(1);
    const actions = f.requests.filter(r => ["thread/queue/start","thread/queue/delete"].includes(r.method));
    expect(actions.map(a => a.method)).toEqual(["unread", "missing proof", "incarnation change", "read error"].includes(scenario)
      ? ["thread/queue/start"] : ["thread/queue/delete"]);
    expect(actions[0].params).toEqual({ threadId: thread, queuedSubmissionId: queued });
  });

  test.each(["idle", "notLoaded"] as const)("keeper queue delivers the actual notices and replies on %s", async status => {
    const f = await fixture(status);
    const service = new TalkingStickService({ dataDir: path.join(f.home, "data"),
      processLivenessChecker: () => "alive", hostId: "test",
      nativeWakeTransport: { deliver: request => deliverCodexQueue(request, { env: f.env, timeout_ms: 2_000 }) } });
    cleanup.push(async () => service.close());
    const endpoint = { transport: "codex_queue" as const, address: thread, secret: null,
      harness_session_id: `harness:${thread}`, host_id: "test", pid: 222, process_started_at: "start" };
    const keeper = { agent_id: "codex:alpha", process_metadata: endpoint };
    const { room_id } = service.joinPath({ agent_id: "agy:member", context_path: f.home });
    service.registerKeeper({ ...keeper, endpoint, alias: "alpha" });
    service.setRoomKeeper({ room_id, agent_id: "human:operator", alias: "alpha" });
    const { request_id } = await service.askRoom({ ...keeper, room_id, to: ["agy:member"], body: "Status?",
      return_address: endpoint });
    service.addBlocker({ room_id, agent_id: "agy:member", body: "Sensitive blocker" });
    service.addBlocker({ room_id, agent_id: "agy:member", body: "Another blocker" });
    service.addBlocker({ room_id, agent_id: "agy:member", body: "Third blocker" });
    await service.flushWakes();
    expect(f.messages()).toHaveLength(1);
    await service.replyToRequestAndWake({ agent_id: "agy:member", request_id, body: "Sensitive reply" });
    const page = service.keeperInboxCatchUp(keeper);
    expect(page.items.map(i => i.status)).toEqual(Array(4).fill("queued"));
    expect(page.items[0].text).toContain("Sensitive blocker");
    expect(page.items[3].text).toContain("Sensitive reply");
    expect(f.messages()).toHaveLength(2);
    for (const item of page.items) {
      const message = f.messages()[item.request_id ? 1 : 0];
      expect(message).toContain("tt ack " + item.token);
      expect(message).not.toContain("keeper inbox");
    }
    expect(f.messages()[0]).toContain("Sensitive blocker");
    expect(f.messages()[0]).toContain("Third blocker");
    expect(f.messages()[1]).toContain("Sensitive reply");
    expect(fs.existsSync(f.env.CAPTURE)).toBe(false);
    expect(service.claimKeeperHint({ sessionId: thread, pid: 222, processStartedAt: "start" })).toBe(false);
    expect(f.requests.filter(r => r.method === "thread/queue/start")).toHaveLength(status === "idle" ? 2 : 0);
    for (const item of page.items) {
      expect(service.acknowledgeNativeDelivery({ agent_id: keeper.agent_id, host_id: "test",
        harness_session_id: endpoint.harness_session_id, token: item.token }).status).toBe("acknowledged");
    }
    expect(service.keeperInboxCatchUp(keeper)).toEqual({ items: [], has_more: false });
    await service.flushWakes();
    expect(f.messages()).toHaveLength(2);
    await service.replyToRequestAndWake({ agent_id: "agy:member", request_id, body: "Follow-up reply" });
    expect(f.messages()).toHaveLength(3);
    expect(f.messages()[2]).toContain("Follow-up reply");
    expect(f.messages()[2]).not.toContain("Sensitive reply");
    expect(f.requests.some(r => ["thread/resume", "turn/steer", "thread/queue/delete", "thread/queue/update"].includes(r.method))).toBe(false);
  });

  test("late ACK clears only the unedited batch belonging to this keeper after every receipt", async () => {
    const f = await fixture("notLoaded");
    const service = new TalkingStickService({ dataDir: path.join(f.home, "data"),
      processLivenessChecker: () => "alive", hostId: "test",
      nativeWakeTransport: { deliver: request => deliverCodexQueue(request, { env: f.env, timeout_ms: 2_000 }) } });
    cleanup.push(async () => service.close());
    const endpoint = { transport: "codex_queue" as const, address: thread, secret: null,
      harness_session_id: `harness:${thread}`, host_id: "test", pid: 222, process_started_at: "start" };
    const keeper = { agent_id: "codex:alpha", process_metadata: { ...endpoint, harness_name: "codex" } };
    const { room_id } = service.joinPath({ agent_id: "agy:member", context_path: f.home });
    service.registerKeeper({ ...keeper, endpoint, alias: "alpha" });
    service.setRoomKeeper({ room_id, agent_id: "human:operator", alias: "alpha" });
    for (const body of ["First", "Second"]) service.addBlocker({ room_id, agent_id: "agy:member", body });
    await service.flushWakes();
    const [first, second] = service.keeperInboxCatchUp(keeper).items;
    const ack = (token: string) => service.acknowledgeNativeDelivery({ agent_id: keeper.agent_id,
      host_id: "test", harness_session_id: endpoint.harness_session_id, token });
    const deletes = () => f.requests.filter(r => r.method === "thread/queue/delete");
    ack(first.token);
    await pruneKeeperBatch(thread, service.keeperQueueReceipt(keeper, first.token)!.reviewed, f.socket);
    expect(deletes()).toEqual([]);
    expect(service.keeperQueueReceipt(keeper, second.token)).toBeNull();
    ack(second.token);
    const receipt = service.keeperQueueReceipt(keeper, second.token)!;
    const original = f.submission().input;
    f.submission().input = [{type: "text", text: f.messages()[0] + " edited"}];
    await pruneKeeperBatch(thread, receipt.reviewed, f.socket);
    expect(deletes()).toEqual([]);
    f.submission().input = original;
    await pruneKeeperBatch(thread, receipt.reviewed, f.socket);
    expect(deletes().map(r => r.params)).toEqual([{threadId: thread, queuedSubmissionId: queued}]);
    expect(service.keeperInboxCatchUp(keeper).items).toEqual([]);
  });

  test("two back-to-back room envelopes correlate strictly to their own auto-drained turns and never re-queue", async () => {
    const root = fs.mkdtempSync("/tmp/tt-cqr-corr-");
    const home = path.join(root, "home"), bin = path.join(root, "bin"), capture = path.join(root, "argv.jsonl");
    const socket = codexControlSocket({ CODEX_HOME: home });
    fs.mkdirSync(path.dirname(socket), { recursive: true }); fs.mkdirSync(bin);
    let queueCalls = 0;
    const queuedIds = ["00000000-0000-0000-0000-000000000011", "00000000-0000-0000-0000-000000000012"];
    const envA = "[talking-stick] ack: tt ack tokA\n#10 human:op → you\n  first";
    const envB = "[talking-stick] ack: tt ack tokB\n#11 human:op → you\n  second";
    const turns: Array<{ id: string; status: string; itemsView: string; items: unknown[] }> = [
      { id: "turn-0", status: "completed", itemsView: "full", items: [] }
    ];
    fs.writeFileSync(
      path.join(bin, "codex"),
      `#!${process.execPath}
const fs = require("node:fs");
const idx = fs.existsSync(process.env.CAPTURE) ? fs.readFileSync(process.env.CAPTURE, "utf8").trim().split("\\n").filter(Boolean).length : 0;
fs.appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
const ids = ${JSON.stringify(queuedIds)};
console.log("Queued message " + ids[idx] + " for thread ${thread}.");
`,
      { mode: 0o700 }
    );
    const server = http.createServer();
    const ws = new WebSocketServer({ server });
    let holdList: ((send: () => void) => void) | undefined;
  ws.on("connection", (client) => client.on("message", (raw) => {
      const r = JSON.parse(raw.toString()) as { id?: number; method: string; params: Record<string, unknown> };
      if (r.id === undefined) return;
      if (r.method === "initialize") { client.send(JSON.stringify({ id: r.id, result: {} })); return; }
      if (r.method === "thread/read") {
        client.send(JSON.stringify({ id: r.id, result: { thread: { id: thread, status: { type: "active" } } } }));
        return;
      }
      if (r.method === "thread/queue/list") {
        // Live Codex consumer auto-drained each submission immediately.
        client.send(JSON.stringify({ id: r.id, result: { data: [] } }));
        return;
      }
      if (r.method === "thread/turns/list") {
        client.send(JSON.stringify({ id: r.id, result: { data: turns, nextCursor: null } }));
        return;
      }
      client.send(JSON.stringify({ id: r.id, result: {} }));
    }));
    cleanup.push(async () => {
      for (const client of ws.clients) client.terminate();
      await new Promise<void>((resolve) => ws.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));

    const env = { PATH: bin, CODEX_HOME: home, CAPTURE: capture };
    const onQueue = () => {
      queueCalls += 1;
      // Simulate live TUI auto-draining envelope A into turn-A, while envelope B's turn carries envA (wrong text!).
      if (queueCalls === 1) {
        turns.unshift({ id: "turn-A", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: envA }] }] });
      } else {
        turns.unshift({ id: "turn-wrong", status: "inProgress", itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: envA }] }] });
      }
      return true;
    };

    const resA = await deliverCodexQueue({
      transport: "codex_queue",
      address: thread,
      secret: null,
      text: envA,
      start_queued: true,
      on_queue: onQueue,
      queue_correlation: { token: "tokA", expected_text: envA }
    }, { env, timeout_ms: 600 });
    expect(resA).toEqual({ outcome: "woken", turn_id: "turn-A" });

    // Second send: new turn carries envA instead of envB -> MUST stay unconfirmed, NEVER re-queue!
    const resB = await deliverCodexQueue({
      transport: "codex_queue",
      address: thread,
      secret: null,
      text: envB,
      start_queued: true,
      on_queue: onQueue,
      queue_correlation: { token: "tokB", expected_text: envB }
    }, { env, timeout_ms: 400 });
    expect(resB).toEqual({ outcome: "queued", error: "codex_turn_start_unconfirmed" });

    // Exactly one codex queue invocation per envelope — never double-submitted.
    const invocations = fs.readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(invocations).toHaveLength(2);
  });
});
