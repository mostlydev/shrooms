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
  fs.writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\nrequire("node:fs").appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");\nconsole.log(${JSON.stringify(receipt)});\n`, { mode: 0o700 });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(root, "wrong-default");
  const server = http.createServer(); const ws = new WebSocketServer({ server });
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  ws.on("connection", client => client.on("message", raw => {
    const r = JSON.parse(raw.toString()); requests.push(r);
    if (r.id === undefined) return;
    const result = r.method === "thread/read" ? { thread: { id: thread, status: { type: status } } }
      : r.method === "thread/turns/list" ? { data: [{ id: "old", status: "completed" }] }
      : r.method === "thread/queue/list" ? { data: [{ id: queueHead }] }
      : r.method === "thread/queue/start" ? { turn: { id: "started-existing-item" } } : {};
    client.send(JSON.stringify({ id: r.id, result }));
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
    argv: () => fs.readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
}

describe.skipIf(process.platform === "win32")("Codex queue wake routing", () => {
  test.each(["environment", "explicit socket"])("queues once and starts the stored item on the same configured daemon (%s)", async route => {
    const f = await fixture();
    const result = await deliverCodexQueue({ transport: "codex_queue", address: thread, secret: null,
      text: "one stored envelope", start_queued: true }, { env: f.env, timeout_ms: 2_000,
      ...(route === "explicit socket" ? { codex_socket: f.socket } : {}) });
    expect(result).toEqual({ outcome: "woken" });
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

  test.each(["idle", "notLoaded"] as const)("keeper queue stores only a hint on %s and late hints find no ACKed work", async status => {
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
    expect(f.argv()).toHaveLength(1);
    await service.replyToRequestAndWake({ agent_id: "agy:member", request_id, body: "Sensitive reply" });
    const page = service.keeperInboxCatchUp(keeper);
    expect(page.items.map(i => i.status)).toEqual(Array(4).fill("queued"));
    expect(page.items[0].text).toContain("Sensitive blocker");
    expect(page.items[3].text).toContain("Sensitive reply");
    expect(f.argv()).toHaveLength(2);
    const expectedHint = "[shrooms] Run tt keeper inbox --json. If empty, do nothing. Read and ack each new item once. [/shrooms]";
    for (const argv of f.argv()) {
      expect(argv).toEqual(["queue", "--thread", thread, "--message", expectedHint]);
    }
    expect(f.requests.filter(r => r.method === "thread/queue/start")).toHaveLength(status === "idle" ? 2 : 0);
    for (const item of page.items) {
      expect(service.acknowledgeNativeDelivery({ agent_id: keeper.agent_id, host_id: "test",
        harness_session_id: endpoint.harness_session_id, token: item.token }).status).toBe("acknowledged");
    }
    // An old Desktop queue item can surface after catch-up. Its only instruction
    // reads the same inbox again. No text or token remains to apply a second time.
    expect(service.keeperInboxCatchUp(keeper)).toEqual({ items: [], has_more: false });
    await service.flushWakes();
    expect(f.argv()).toHaveLength(2);
    // A later reply after acknowledgement still emits the same compact hint (no suppressed future wake).
    await service.replyToRequestAndWake({ agent_id: "agy:member", request_id, body: "Follow-up reply" });
    expect(f.argv()).toHaveLength(3);
    expect(f.argv()[2]).toEqual(["queue", "--thread", thread, "--message", expectedHint]);
    expect(f.requests.some(r => ["thread/resume", "turn/steer", "thread/queue/delete", "thread/queue/update"].includes(r.method))).toBe(false);
  });
});
