import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickService, type NativeWakeRequest } from "../src/index.js";
import { keeperListLines } from "../src/cli/keeper-picker.js";

const HOST = "return-endpoint-host";
const OPERATOR = "human:operator";
const MEMBER = "agy:member";
const START = "Mon Dec 21 09:00:00 2026";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

/** One process of a Claude session: its messaging socket and token are new each time it starts. */
function claude(session: string, pid: number) {
  return {
    transport: "claude_inbox" as const,
    address: `/sockets/${session}-${pid}.sock`,
    secret: `secret-${session}-${pid}`,
    harness_session_id: `harness:${session}`,
    host_id: HOST,
    pid,
    process_started_at: START
  };
}

function codex(thread: string, pid: number) {
  return { ...claude(thread, pid), transport: "codex_queue" as const, address: thread, secret: null };
}

type Endpoint = ReturnType<typeof claude> | ReturnType<typeof codex>;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-return-endpoint-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  let nowMs = Date.parse("2026-12-24T07:40:00.000Z");
  const live = new Set<number>();
  const sent: NativeWakeRequest[] = [];
  let beforeSend: (() => void) | undefined;
  const service = new TalkingStickService({
    dataDir: path.join(dir, "data"),
    hostId: HOST,
    now: () => new Date(nowMs),
    processLivenessChecker: (proc) => live.has((proc.harness_pid ?? proc.pid)!) ? "alive" : "gone",
    keeperSessionProof: () => true,
    keeperProofRootCapturer: () => "root",
    nativeWakeTransport: {
      deliver: async (request) => {
        beforeSend?.();
        beforeSend = undefined;
        if (request.can_send && !request.can_send()) return { outcome: "failed", error: "native_wake_unavailable" };
        sent.push(request);
        return { outcome: "queued" };
      }
    }
  });
  cleanup.push(() => service.close());
  const workspace = path.join(dir, "room");
  fs.mkdirSync(workspace);
  const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;

  const register = (alias: string, agentId: string, endpoint: Endpoint) => {
    live.add(endpoint.pid);
    return service.registerKeeper({ alias, agent_id: agentId, endpoint });
  };
  const ask = async (agentId: string, endpoint: Endpoint, body = "Status?") => (await service.askRoom({
    agent_id: agentId,
    process_metadata: {
      pid: endpoint.pid, process_started_at: START, host_id: HOST,
      harness_name: endpoint.transport === "codex_queue" ? "codex" : "claude",
      harness_session_id: endpoint.harness_session_id, harness_host_id: HOST,
      harness_pid: endpoint.pid, harness_process_started_at: START
    },
    room_id: roomId, to: [MEMBER], body, return_address: endpoint
  })).request_id;
  const reply = (requestId: string, body: string) =>
    service.replyToRequestAndWake({ agent_id: MEMBER, request_id: requestId, body });
  const deliveries = () => service.db.prepare<[], { status: string; error: string | null; auto_rearm_eligible: number }>(
    "SELECT status, error, auto_rearm_eligible FROM visitor_reply_deliveries ORDER BY event_seq").all();
  const stored = (requestId: string) => service.db.prepare<[string], {
    return_address: string; return_secret: string | null; return_pid: number;
  }>("SELECT return_address, return_secret, return_pid FROM visitor_requests WHERE request_id = ?").get(requestId)!;
  /** What a request left behind by an earlier version looks like: its keeper restarted, it did not move. */
  const drift = (requestId: string, old: Endpoint) => service.db.prepare(
    "UPDATE visitor_requests SET return_address = ?, return_secret = ?, return_pid = ? WHERE request_id = ?"
  ).run(old.address, old.secret, old.pid, requestId);
  return {
    service, live, sent, roomId, register, ask, reply, deliveries, stored, drift,
    advance: (ms: number) => { nowMs += ms; },
    onNextSend: (fn: () => void) => { beforeSend = fn; }
  };
}

const KEEPER = "claude:keeper";

describe("replies to a Claude keeper whose process was replaced", () => {
  test("a reply that failed during the restart, and a later one to the same old request, each arrive once at the new endpoint", async () => {
    const f = setup();
    const first = claude("s1", 101);
    const second = claude("s1", 102);
    f.register("desk", KEEPER, first);
    const request = await f.ask(KEEPER, first);

    f.live.delete(first.pid);
    await f.reply(request, "Sent while the keeper was down");
    expect(f.sent).toHaveLength(0);

    expect(f.register("desk", KEEPER, second)).toMatchObject({ reattached: true });
    await f.service.flushWakes();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ address: second.address, secret: second.secret });
    expect(f.sent[0]!.text).toContain("Sent while the keeper was down");
    expect(f.stored(request)).toEqual({ return_address: second.address, return_secret: second.secret, return_pid: second.pid });

    await f.reply(request, "Sent long after");
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]).toMatchObject({ address: second.address, secret: second.secret });

    f.register("desk", KEEPER, second);
    await f.service.flushWakes();
    f.advance(60 * 60_000);
    await f.service.flushRecoverableKeeperDeliveries();
    expect(f.sent).toHaveLength(2);
  });

  test("a request left on an old endpoint is counted, never lost by a new reply or moved by the sweep, and repaired by the next registration", async () => {
    const f = setup();
    const old = claude("s1", 101);
    const current = claude("s1", 102);
    f.register("desk", KEEPER, current);
    const request = await f.ask(KEEPER, current);
    f.drift(request, old);

    await f.reply(request, "Answer to an old question");
    expect(f.deliveries()).toEqual([{ status: "failed", error: "keeper_process_unverified", auto_rearm_eligible: 1 }]);

    f.advance(60 * 60_000);
    await f.service.flushRecoverableKeeperDeliveries();
    expect(f.sent).toHaveLength(0);
    expect(f.stored(request).return_address).toBe(old.address);

    const listed = f.service.listKeepers();
    expect(listed[0]!.delivery_issues).toMatchObject({ recoverable_failed: 1 });
    expect(keeperListLines(listed).join("\n")).toContain("1 failed (1 recoverable)");
    expect(JSON.stringify(listed)).not.toContain(old.address);
    expect(JSON.stringify(listed)).not.toContain(old.secret);

    f.register("desk", KEEPER, current);
    await f.service.flushWakes();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ address: current.address, secret: current.secret });
    expect(f.service.listKeepers()[0]!.delivery_issues).toBeUndefined();
  });

  test("a restart while a reply is being sent moves it to the new endpoint and sends it once", async () => {
    const f = setup();
    const first = claude("s1", 101);
    const second = claude("s1", 102);
    f.register("desk", KEEPER, first);
    const request = await f.ask(KEEPER, first);
    f.onNextSend(() => {
      f.live.delete(first.pid);
      f.register("desk", KEEPER, second);
    });
    await f.reply(request, "Caught mid-restart");
    await f.service.flushWakes();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ address: second.address, secret: second.secret });
  });

  test("a restored room moves its requests to the keeper that restarted while it was archived", async () => {
    const f = setup();
    const first = claude("s1", 101);
    const second = claude("s1", 102);
    f.register("desk", KEEPER, first);
    const request = await f.ask(KEEPER, first);
    f.service.replyToRequest({ agent_id: MEMBER, request_id: request, body: "Before the archive" });
    f.service.addGoal({ room_id: f.roomId, agent_id: MEMBER, brief: "Keep the room", completion_criterion: "Done" });
    f.service.leaveRoom({ room_id: f.roomId, agent_id: MEMBER });
    f.service.setRoomArchived({ room_id: f.roomId, archived: true, agent_id: OPERATOR });

    f.live.delete(first.pid);
    f.register("desk", KEEPER, second);
    await f.service.flushWakes();
    expect(f.sent).toHaveLength(0);
    expect(f.stored(request).return_address).toBe(first.address);

    f.service.setRoomArchived({ room_id: f.roomId, archived: false, agent_id: OPERATOR });
    await f.service.flushWakes();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ address: second.address, secret: second.secret });
  });

  test("a transfer to another session moves nothing, and transferring back revives nothing", async () => {
    const f = setup();
    const a1 = claude("s1", 101);
    const a2 = claude("s1", 103);
    const b = claude("s2", 102);
    f.register("desk", KEEPER, a1);
    const request = await f.ask(KEEPER, a1);
    f.live.delete(a1.pid);
    await f.reply(request, "Meant for A");

    f.live.add(b.pid);
    f.service.prepareKeeperTakeover({ alias: "desk", agent_id: "claude:other", endpoint: b }).commit();
    f.register("desk", "claude:other", b);
    await f.service.flushWakes();
    expect(f.stored(request).return_address).toBe(a1.address);

    f.live.add(a2.pid);
    f.service.prepareKeeperTakeover({ alias: "desk", agent_id: KEEPER, endpoint: a2 }).commit();
    f.register("desk", KEEPER, a2);
    await f.service.flushWakes();
    f.advance(60 * 60_000);
    await f.service.flushRecoverableKeeperDeliveries();
    expect(f.sent).toHaveLength(0);
    expect(f.deliveries()).toEqual([{ status: "failed", error: "keeper_changed", auto_rearm_eligible: 0 }]);
  });

  test("another keeper on the same host never receives or moves this keeper's requests", async () => {
    const f = setup();
    const a = claude("s1", 101);
    const other = claude("s2", 102);
    f.register("desk", KEEPER, a);
    f.register("other", "claude:other", other);
    const request = await f.ask(KEEPER, a);
    f.live.delete(other.pid);
    f.register("other", "claude:other", claude("s2", 104));
    expect(f.stored(request)).toEqual({ return_address: a.address, return_secret: a.secret, return_pid: a.pid });
  });

  test("a Codex request on a different thread address is neither moved nor delivered", async () => {
    const f = setup();
    const thread = "019d0000-0000-7000-8000-0000000000c1";
    const endpoint = codex(thread, 201);
    f.register("desk", "codex:keeper", endpoint);
    const request = await f.ask("codex:keeper", endpoint);
    f.drift(request, { ...endpoint, address: "019d0000-0000-7000-8000-0000000000c2" });
    f.register("desk", "codex:keeper", endpoint);
    expect(f.stored(request).return_address).toBe("019d0000-0000-7000-8000-0000000000c2");
    await f.reply(request, "Wrong thread");
    expect(f.sent).toHaveLength(0);
    expect(f.deliveries()).toEqual([{ status: "failed", error: "keeper_changed", auto_rearm_eligible: 0 }]);
  });
});
