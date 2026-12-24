import { fulfillKeeperApproval } from "../src/cli/keeper-approval.js";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { TalkingStickService, type NativeWakeRequest, type NativeWakeResult, type VisitorReturnAddressInput } from "../src/index.js";
import { openSqlite } from "../src/sqlite.js";
import { formatChatEvent } from "../src/cli/chat-format.js";
import { deliverClaudeInbox, formatNativeEventText } from "../src/native-wake.js";

const HOST = "fixture-host";
const MEMBER = "agy:worker";
const OPERATOR = "human:operator";
const ALPHA = "codex:alpha";
const BETA = "codex:latest";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function setup(deliver?: (request: NativeWakeRequest) => NativeWakeResult | Promise<NativeWakeResult>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-keeper-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "room");
  fs.mkdirSync(workspace);
  const requests: NativeWakeRequest[] = [];
  let outcome: NativeWakeResult = { outcome: "queued" };
  const uncertain = new Set<string>();
  const gone = new Set<string>();
  const service = new TalkingStickService({ dataDir: path.join(dir, "data"), hostId: HOST,
    processLivenessChecker: proc => gone.has(proc.harness_session_id ?? "") ? "gone"
      : uncertain.has(proc.harness_session_id ?? "") ? "unknown" : "alive",
    nativeWakeTransport: { deliver: deliver ?? ((request) => {
      if (request.can_send && !request.can_send()) return { outcome: "failed", error: "not_admitted" };
      if (request.transport === "codex_queue" && !request.on_queue?.()) return { outcome: "failed", error: "not_admitted" };
      requests.push(request);
      return outcome;
    }) } });
  cleanup.push(() => service.close());
  const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
  const endpoint = (name: string): VisitorReturnAddressInput => ({
    transport: "codex_queue", address: name, secret: null, harness_session_id: `harness:${name}`, host_id: HOST,
    pid: 1000 + name.length, process_started_at: "exact start"
  });
  const register = (alias: string, actor: string) => service.registerKeeper({
    alias, agent_id: actor, endpoint: endpoint(alias)
  });
  const designate = (alias: string | null) => service.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias });
  const open = (body: string, goal_id?: string) => service.addBlocker({ room_id: roomId, agent_id: MEMBER, body, goal_id });
  const rows = () => service.db.prepare<[], { event_seq: number; status: string; token: string }>(
    "SELECT event_seq, status, token FROM keeper_deliveries ORDER BY event_seq").all();
  return { dir, workspace, service, roomId, requests, endpoint, register, designate, open, uncertain, gone, rows,
    setOutcome: (value: NativeWakeResult) => { outcome = value; } };
}

test("captures only the explicit designation and sends every lifecycle event once", async () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.register("latest", BETA);
  await f.service.askRoom({ room_id: f.roomId, agent_id: BETA, to: [MEMBER], body: "What are you doing?",
    return_address: f.endpoint("latest") });
  const previous = f.open("Before designation");
  await f.service.flushWakes();
  expect(f.requests).toEqual([]);
  expect(f.rows()).toEqual([]);
  f.designate("alpha");
  const goal = f.service.addGoal({ room_id: f.roomId, agent_id: ALPHA, brief: "Build", completion_criterion: "Tests pass" });
  const blocker = f.open("Can we use the clean builder?", goal.goal_id);
  expect(f.open(blocker.body, goal.goal_id)).toEqual(blocker);
  await f.service.flushWakes();
  const withdraw = { room_id: f.roomId, agent_id: MEMBER, blocker_id: blocker.blocker_id, reason: "Builder available" };
  f.service.withdrawBlocker(withdraw);
  f.service.withdrawBlocker(withdraw);
  const resolution = { room_id: f.roomId, agent_id: OPERATOR, resolves: previous.blocker_id, body: "Proceed." };
  const resolved = await f.service.sendMessageAndWake(resolution);
  expect((await f.service.sendMessageAndWake(resolution)).event_seq).toBe(resolved.event_seq);
  const exit = { room_id: f.roomId, agent_id: MEMBER, goal_id: goal.goal_id, status: "done" as const, evidence: "Tests passed at 123abcd" };
  const closed = f.service.closeGoal(exit);
  f.service.closeGoal(exit);
  await Promise.all([f.service.flushWakes(), f.service.flushWakes(), f.service.flushWakes()]);
  const rows = f.rows();
  expect(rows).toHaveLength(4);
  expect(rows.map(row => row.event_seq)).toEqual(expect.arrayContaining([resolved.event_seq, closed.closure_event_seq]));
  expect(f.requests).toHaveLength(4);
  for (const request of f.requests) expect(request).toMatchObject({ address: "alpha", steer: true, interrupt: false, start_queued: true });
  const text = f.requests.map(request => request.text).join("\n");
  expect(text).toContain("B2 · goal G1 · opened");
  expect(text).toContain("B2 · goal G1 · withdrawn");
  expect(text).toContain("resolves B1");
  expect(text).toContain("G1 · done\n  Tests passed at 123abcd");
  expect(f.service.getRoomKeeper(f.roomId)).toMatchObject({ pending: 0, unconfirmed: 4, failed: 0 });
  const ack = { agent_id: ALPHA, token: rows[0].token, harness_session_id: "harness:alpha", host_id: HOST };
  expect(() => f.service.acknowledgeNativeDelivery({ ...ack, harness_session_id: "harness:latest" })).toThrow("does not belong");
  expect(() => f.service.acknowledgeNativeDelivery({ ...ack, host_id: "other-host" })).toThrow("does not belong");
  expect(f.service.acknowledgeNativeDelivery({ ...ack, host_id: undefined })).toEqual({ status: "acknowledged", event_seqs: [rows[0].event_seq] });
  expect(f.service.acknowledgeNativeDelivery(ack).status).toBe("already_acknowledged");
  expect(f.service.getRoomKeeper(f.roomId)?.unconfirmed).toBe(3);
  expect(f.service.getRoomState({ room_id: f.roomId }).members.map(member => member.agent_id)).toEqual([MEMBER]);
});

test("reassignment cancels undelivered work and never redirects old events", async () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.register("latest", BETA);
  expect(() => f.service.setRoomKeeper({ room_id: f.roomId, agent_id: MEMBER, alias: "alpha" })).toThrow("Only the operator");
  f.designate("alpha");
  f.open("First question");
  expect(f.service.getRoomKeeper(f.roomId)?.pending).toBe(1);
  f.designate("latest");
  await f.service.flushWakes();
  expect(f.rows()).toMatchObject([{ status: "failed" }]);
  expect(f.requests).toEqual([]);
  f.open("Second question");
  await f.service.flushWakes();
  expect(f.requests.map(request => request.address)).toEqual(["latest"]);
  f.designate(null);
  expect(f.service.getRoomKeeper(f.roomId)).toBeNull();
  expect(f.requests).toHaveLength(1);
});

test.each(["clear", "reassign", "unregister"] as const)(
  "does not write to a connected Claude inbox after %s during dispatch", async (change) => {
    const f = setup(deliverClaudeInbox);
    const address = path.join(f.dir, "inbox.sock");
    let bytesReceived = 0;
    const server = net.createServer(socket => socket.on("data", (chunk) => { bytesReceived += Buffer.byteLength(chunk); }));
    await new Promise<void>(resolve => server.listen(address, resolve));
    try {
      f.service.registerKeeper({ alias: "alpha", agent_id: "claude:alpha",
        endpoint: { ...f.endpoint("alpha"), address, secret: "fixture", transport: "claude_inbox" } });
      f.register("latest", BETA);
      f.designate("alpha");
      f.open("First question");
      const sent = f.service.flushWakes();
      expect(f.rows()).toMatchObject([{ status: "dispatching" }]);
      if (change === "unregister") f.service.unregisterKeeper({ alias: "alpha", agent_id: OPERATOR });
      else f.designate(change === "clear" ? null : "latest");
      await sent;
      const row = f.service.db.prepare<[], { status: string; error: string }>(
        "SELECT status, error FROM keeper_deliveries").get();
      if (change === "unregister") expect(row).toBeUndefined();
      else expect(row).toEqual({ status: "failed", error: "keeper_changed" });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect(bytesReceived).toBe(0);
  }
);

test("rechecks the designation before admitting a Codex queue request", async () => {
  let admitted = false;
  const f = setup(async (request) => {
    await Promise.resolve();
    if ((request.can_send && !request.can_send()) || !request.on_queue?.()) {
      return { outcome: "failed", error: "not_admitted" };
    }
    admitted = true;
    return { outcome: "queued" };
  });
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.open("First question");
  const sent = f.service.flushWakes();
  expect(f.rows()).toMatchObject([{ status: "dispatching" }]);
  f.designate(null);
  await sent;
  expect(admitted).toBe(false);
  expect(f.service.db.prepare<[], { status: string; error: string }>(
    "SELECT status, error FROM keeper_deliveries").get()).toEqual({ status: "failed", error: "keeper_changed" });
});

test("refuses a designation change for a closed room", () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.service.db.prepare("UPDATE path_rooms SET state = 'closed' WHERE room_id = ?").run(f.roomId);
  for (const alias of ["alpha", null]) {
    expect(() => f.designate(alias)).toThrow("Cannot change the keeper of a closed room");
  }
  expect(f.service.getRoomKeeper(f.roomId)).toBeNull();
});

test("refuses to wake uncertain processes and does not retry an ambiguous write", async () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.uncertain.add("harness:alpha");
  f.open("Needs decisions");
  await f.service.flushWakes();
  f.uncertain.delete("harness:alpha");
  await f.service.flushWakes();
  expect(f.requests).toEqual([]);
  expect(f.service.getRoomKeeper(f.roomId)).toMatchObject({ reachable: true, pending: 1, failed: 0 });
  expect(f.rows()).toMatchObject([{ status: "pending" }]);
  f.setOutcome({ outcome: "ambiguous", error: "codex_queue_timeout" });
  f.open("A separate question");
  await f.service.flushWakes();
  await f.service.flushWakes();
  expect(f.requests).toHaveLength(1);
  expect(f.rows().at(-1)?.status).toBe("ambiguous");
  expect(f.service.getRoomKeeper(f.roomId)?.unconfirmed).toBe(1);
});

test("designation and membership are mutually exclusive only in the target room", () => {
  const f = setup();
  const meta = { harness_host_id: HOST, harness_session_id: "harness:alpha" };
  f.service.joinPath({ agent_id: "claude:old-id", context_path: f.workspace, process_metadata: meta });
  const registered = f.register("alpha", ALPHA);
  expect(f.register("alpha", ALPHA)).toEqual(registered);
  expect(JSON.stringify(registered)).not.toMatch(/address|secret|harness_session_id/);
  expect(() => f.designate("alpha")).toThrow("cannot tend that same room");
  const otherPath = path.join(f.dir, "other");
  fs.mkdirSync(otherPath);
  const room = f.service.openRoom({ context_path: otherPath });
  f.service.setRoomKeeper({ room_id: room.room_id, agent_id: OPERATOR, alias: "alpha" });
  expect(() => f.service.joinPath({ agent_id: "codex:new-id", context_path: otherPath, process_metadata: meta }))
    .toThrow("already tends this room");
  expect(() => f.register("alpha", BETA)).toThrow("already registered");
  expect(() => f.service.unregisterKeeper({ alias: "alpha", agent_id: BETA })).toThrow("Only the registered session or operator");
  expect(f.service.unregisterKeeper({ alias: "alpha", agent_id: ALPHA, host_id: HOST, harness_session_id: "harness:alpha" })).toBe(true);
  expect(f.service.getRoomKeeper(room.room_id)).toBeNull();
  expect(f.service.joinPath({ agent_id: ALPHA, context_path: otherPath, process_metadata: meta }).room_id).toBe(room.room_id);
});

test("verified authority is room-scoped and recorded independently of later designation", async () => {
  const f = setup();
  const endpoint = f.endpoint("alpha");
  const metadata = { harness_host_id: HOST, harness_session_id: endpoint.harness_session_id,
    harness_pid: endpoint.pid, harness_process_started_at: " exact start " };
  const caller = { agent_id: ALPHA, process_metadata: metadata };
  const ask = { room_id: f.roomId, to: [MEMBER], body: "Proceed with the reviewed work." };
  f.register("alpha", ALPHA);
  f.register("latest", BETA);
  f.designate("alpha");
  const first = await f.service.askRoom({ ...ask, ...caller });
  const wrong = { ...caller, process_metadata: { ...metadata, harness_process_started_at: "stale incarnation" } };
  const visitor = await f.service.askRoom({ ...ask, ...wrong });
  const blocker = f.open("Proceed?");
  const answer = { room_id: f.roomId, resolves: blocker.blocker_id, body: "Proceed." };
  expect(() => f.service.sendMessage({ ...answer, ...wrong })).toThrow("No blocker was resolved. This room designates keeper alpha.");
  const resolution = f.service.sendMessage({ ...answer, ...caller });
  expect(f.service.listBlockers({ room_id: f.roomId })).toEqual([]);
  const goal = f.service.addGoal({ room_id: f.roomId, agent_id: MEMBER, brief: "Build", completion_criterion: "Test passed" });
  const closed = f.service.closeGoal({ room_id: f.roomId, goal_id: goal.goal_id, status: "done", evidence: "Test passed", ...caller });

  const other = path.join(f.dir, "other");
  fs.mkdirSync(other);
  const otherRoom = f.service.openRoom({ context_path: other }).room_id;
  const change = (room_id: string) => ({ room_id, changes: [{ subject: "agent:agy:worker" as const, roles: ["test"] }],
    notify: () => ({ to_agent_ids: [MEMBER], body: "Roles changed" }) });
  expect(() => f.service.setRoomRolesBatch({ ...caller, rooms: [change(f.roomId), change(otherRoom)] })).toThrow("designated keeper");
  expect(f.service.getRoomRoles({ room_id: f.roomId }).assignments).toEqual([]);
  const [roles] = f.service.setRoomRolesBatch({ ...caller, rooms: [change(f.roomId)] });
  expect(() => f.service.startRoomDown({ room_id: f.roomId, ...wrong, timeout_ms: 0 })).toThrow("designated keeper");
  f.service.startRoomDown({ room_id: f.roomId, ...caller, timeout_ms: 0 });

  f.designate("latest");
  const events = f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 40 });
  const get = (seq: number) => events.find(event => event.event_seq === seq)!;
  for (const seq of [first.event_seq, resolution.event_seq, closed.closure_event_seq!, roles.event_seq!]) {
    expect(get(seq).payload?.keeper_alias).toBe("alpha");
  }
  expect(get(visitor.event_seq).payload?.keeper_alias).toBeUndefined();
  expect(events.find(event => event.event_type === "room_closing")?.payload?.keeper_alias).toBe("alpha");
  const text = formatNativeEventText({ token: "fixture", room_id: f.roomId, path: f.workspace,
    recipient: MEMBER, events: [get(first.event_seq), get(visitor.event_seq)] });
  expect(text).toContain(`#${first.event_seq} keeper alpha → you · reply:`);
  expect(text).toContain(`#${visitor.event_seq} visitor ${ALPHA} → you · reply:`);
  const chat = { self_agent_id: MEMBER, name_of: (id: string) => id, color: false, show_turn_events: false };
  expect(formatChatEvent(get(first.event_seq), chat)).toContain("keeper alpha");
  expect(formatChatEvent(get(visitor.event_seq), chat)).toContain(`visitor ${ALPHA}`);
  expect(formatChatEvent(get(resolution.event_seq), chat)).toContain(`keeper alpha → ${MEMBER} resolves ${blocker.blocker_id}`);
});


test("legacy visitor resolution recovers when the designated process is gone without adopting its authority", () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.gone.add("harness:alpha");
  const blocker = f.open("Proceed with the work?");
  const result = f.service.sendMessage({ room_id: f.roomId, agent_id: BETA, resolves: blocker.blocker_id, body: "Proceed." });
  expect(result.warning).toContain("Designated keeper alpha is no longer running.");
  expect(result.warning).toContain(`tt keeper set <alias> --in ${f.roomId}`);
  expect(f.service.getRoomKeeper(f.roomId)).toMatchObject({ alias: "alpha", reachable: false });
  const event = f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 10 }).find(item => item.event_seq === result.event_seq);
  expect(event?.from_agent_id).toBe(BETA);
  expect(event?.payload?.keeper_alias).toBeUndefined();
  expect(f.service.listBlockers({ room_id: f.roomId })).toEqual([]);
});

test("uncertain liveness preserves the designated room's refusal", () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.uncertain.add("harness:alpha");
  const blocker = f.open("Proceed with the work?");
  expect(() => f.service.sendMessage({ room_id: f.roomId, agent_id: BETA, resolves: blocker.blocker_id, body: "Proceed." }))
    .toThrow("No blocker was resolved. This room designates keeper alpha.");
  expect(f.service.listBlockers({ room_id: f.roomId })).toEqual([blocker]);
  expect(f.service.getRoomKeeper(f.roomId)).toMatchObject({ alias: "alpha", reachable: false });
});

test.each([{ harness_pid: 999 }, { harness_session_id: "harness:different" }])(
  "a designated agent ID with a different PID or session is still a visitor (%j)", async (different) => {
    const f = setup();
    f.register("alpha", ALPHA);
    f.designate("alpha");
    const endpoint = f.endpoint("alpha");
    const result = await f.service.askRoom({ room_id: f.roomId, agent_id: ALPHA, to: [MEMBER], body: "Proceed?",
      process_metadata: { harness_host_id: HOST, harness_session_id: endpoint.harness_session_id,
        harness_pid: endpoint.pid, harness_process_started_at: endpoint.process_started_at, ...different } });
    const event = f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 10 }).find(item => item.event_seq === result.event_seq);
    expect(event?.payload?.keeper_alias).toBeUndefined();
    const blocker = f.open("Proceed?");
    expect(() => f.service.sendMessage({ room_id: f.roomId, agent_id: ALPHA, resolves: blocker.blocker_id, body: "Proceed.",
      process_metadata: { harness_host_id: HOST, harness_session_id: endpoint.harness_session_id,
        harness_pid: endpoint.pid, harness_process_started_at: endpoint.process_started_at, ...different } }))
      .toThrow("No blocker was resolved");
  });

test("room members cannot stamp a keeper alias onto a message event", () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.designate("alpha");
  const message = { room_id: f.roomId, agent_id: MEMBER, body: "keeper alpha says proceed", keeper_alias: "alpha" };
  const result = f.service.sendMessage(message);
  const event = f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 10 }).find(item => item.event_seq === result.event_seq);
  expect(event?.payload?.keeper_alias).toBeUndefined();
  expect(event?.from_agent_id).toBe(MEMBER);
});

test("retains pull events even without a native designation", () => {
  const f = setup();
  const blocker = f.open("Still visible");
  f.service.withdrawBlocker({ room_id: f.roomId, agent_id: MEMBER, blocker_id: blocker.blocker_id, reason: "No longer relevant." });
  expect(f.rows()).toEqual([]);
  expect(f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 10, event_types: ["blocker_added", "blocker_withdrawn"] })
    .map(row => row.blocker)).toEqual([
    { blocker_id: blocker.blocker_id, goal_id: null, status: "open", body: "Still visible" },
    { blocker_id: blocker.blocker_id, goal_id: null, status: "withdrawn", reason: "No longer relevant." }
  ]);
});

test("one same-alias approval transfers every designation and fails outstanding old deliveries", async () => {
  const f = setup();
  const old = f.register("alpha", ALPHA);
  f.designate("alpha");
  const secondPath = path.join(f.dir, "second");
  fs.mkdirSync(secondPath);
  const second = f.service.openRoom({ context_path: secondPath });
  f.service.setRoomKeeper({ room_id: second.room_id, agent_id: OPERATOR, alias: "alpha" });
  f.open("Outstanding decision");
  const pending = f.service.prepareKeeperTakeover({ alias: "alpha", agent_id: BETA, endpoint: f.endpoint("latest") });
  expect(pending.request.previous).toMatchObject({ agent_id: old.agent_id, reachable: true });
  expect(pending.request.rooms.map(room => room.room_id).sort()).toEqual([f.roomId, second.room_id].sort());
  expect(f.service.getRoomKeeper(f.roomId)?.agent_id).toBe(ALPHA);
  expect(pending.commit().agent_id).toBe(BETA);
  expect(() => pending.commit()).toThrow("changed while approval was pending");
  for (const roomId of [f.roomId, second.room_id]) {
    expect(f.service.getRoomKeeper(roomId)).toMatchObject({ alias: "alpha", agent_id: BETA });
    expect(f.service.getRecentRoomEvents({ room_id: roomId, limit: 10 })).toContainEqual(expect.objectContaining({
      event_type: "keeper_changed", payload: expect.objectContaining({ body: `Keeper alpha moved to ${BETA}` })
    }));
  }
  expect(f.rows()).toMatchObject([{ status: "failed" }]);
  await f.service.flushWakes();
  expect(f.requests).toHaveLength(0);
});

test("takeover refuses room membership and rolls back if the approved room roster changes", () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.designate("alpha");
  const input = { alias: "alpha", agent_id: BETA, endpoint: f.endpoint("latest") };
  f.service.joinPath({ agent_id: BETA, room_id: f.roomId, context_path: f.workspace });
  expect(() => f.service.prepareKeeperTakeover(input)).toThrow("cannot tend that same room");
  f.service.leaveRoom({ agent_id: BETA, room_id: f.roomId });
  const pending = f.service.prepareKeeperTakeover(input);
  f.designate(null);
  expect(() => pending.commit()).toThrow("changed while approval was pending");
  expect(f.register("alpha", ALPHA).agent_id).toBe(ALPHA);
});

test("automatic designation verifies the intended inbox and preserves existing designations", () => {
  const f = setup();
  const input = { room_id: f.roomId, alias: "alpha", agent_id: ALPHA, endpoint: f.endpoint("alpha"), automatic: true };
  const initial = f.service.prepareKeeperDesignation(input);
  expect(f.service.getRoomKeeper(f.roomId)).toBeNull();
  expect("request" in initial).toBe(true);
  if (!("request" in initial)) throw new Error("missing approval");
  f.register("latest", BETA);
  f.designate("latest");
  expect(() => initial.commit()).toThrow("changed while approval was pending");
  expect(f.service.prepareKeeperDesignation(input)).toEqual({ preserved: "latest" });
  f.designate(null);
  const pending = f.service.prepareKeeperDesignation({ ...input, automatic: false });
  if (!("request" in pending)) throw new Error("missing approval");
  f.gone.add("harness:alpha");
  expect(() => pending.commit()).toThrow("changed while approval was pending");
  f.gone.clear();
  expect(pending.commit()).toMatchObject({ alias: "alpha", agent_id: ALPHA });
  expect(f.service.prepareKeeperDesignation(input)).toEqual({});
});

test.each(["declined", "timed_out"] as const)("a %s transfer preserves the original inbox and pending deliveries", async decision => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.open("Outstanding decision");
  const pending = f.service.prepareKeeperTakeover({ alias: "alpha", agent_id: BETA, endpoint: f.endpoint("latest") });
  const result = await fulfillKeeperApproval(pending, "Register the current session from the operator shell.", async () => decision);
  expect(result.keeper_approval).toBe(decision === "declined" ? "declined" : "needs_operator");
  expect(f.service.getRoomKeeper(f.roomId)).toMatchObject({ alias: "alpha", agent_id: ALPHA, pending: 1 });
  expect(f.rows()).toMatchObject([{ status: "pending" }]);
});

test("re-registering the same native tuple changes the approved inbox identity", () => {
  const f = setup();
  f.register("alpha", ALPHA);
  const pending = f.service.prepareKeeperDesignation({ room_id: f.roomId, alias: "alpha",
    agent_id: ALPHA, endpoint: f.endpoint("alpha"), automatic: true });
  if (!("request" in pending)) throw new Error("missing approval");
  expect(f.service.unregisterKeeper({ alias: "alpha", agent_id: OPERATOR })).toBe(true);
  f.register("alpha", ALPHA);
  expect(() => pending.commit()).toThrow("changed while approval was pending");
  expect(f.service.getRoomKeeper(f.roomId)).toBeNull();
});

test.each(["declined", "timed_out"] as const)("a %s automatic request is not repeated but explicit set can still ask", async decision => {
  const f = setup();
  const input = { room_id: f.roomId, alias: "alpha", agent_id: ALPHA, endpoint: f.endpoint("alpha"), automatic: true };
  const pending = f.service.prepareKeeperDesignation(input);
  if (!("request" in pending)) throw new Error("missing approval");
  expect(f.service.prepareKeeperDesignation(input)).toEqual({
    prior: { status: "requested", alias: "alpha", registered: false }
  });
  const outcome = await fulfillKeeperApproval(pending, "Run tt keeper set alpha.", async () => decision);
  const status = decision === "declined" ? "declined" : "needs_operator";
  expect(outcome.keeper_approval).toBe(status);
  expect(f.service.prepareKeeperDesignation(input)).toEqual({
    prior: { status, alias: "alpha", registered: decision !== "declined" }
  });
  const explicit = f.service.prepareKeeperDesignation({ ...input, automatic: false });
  expect("request" in explicit).toBe(true);
  expect(f.service.getRoomKeeper(f.roomId)).toBeNull();
});

test("migration 47 renames overseer tables, deliveries, and historical events while preserving user aliases", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-keeper-mig47-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "data");
  const workspace = path.join(dir, "room");
  fs.mkdirSync(workspace);

  // Initialize a fresh database, then roll back migration 47 to simulate an existing pre-rename DB.
  const init = new TalkingStickService({ dataDir, hostId: HOST });
  const roomId = init.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
  init.close();

  const dbPath = path.join(dataDir, "rooms.sqlite");
  const raw = openSqlite(dbPath);
  raw.exec(`
    PRAGMA foreign_keys = OFF;
    DELETE FROM schema_migrations WHERE id = 47;
    DROP INDEX IF EXISTS keeper_deliveries_pending;
    ALTER TABLE keeper_inboxes RENAME TO overseer_inboxes;
    ALTER TABLE room_keepers RENAME TO room_overseers;
    ALTER TABLE keeper_deliveries RENAME TO overseer_deliveries;
    CREATE INDEX overseer_deliveries_pending ON overseer_deliveries (room_id, event_seq) WHERE status = 'pending';
    ALTER TABLE keeper_automatic_approval_requests RENAME TO overseer_automatic_approval_requests;
    INSERT INTO overseer_inboxes (inbox_id, alias, agent_id, harness_session_id, host_id, pid, process_started_at, transport, address, secret)
      VALUES ('inbox-1', 'wojtek-overseer-2', 'claude:b8cae4d2', 'harness:b8cae4d2', '${HOST}', ${process.pid}, 'now', 'claude_inbox', '/tmp/inbox.sock', NULL);
    INSERT INTO room_overseers (room_id, inbox_id) VALUES ('${roomId}', 'inbox-1');
    INSERT INTO overseer_deliveries (event_seq, token, room_id, inbox_id, agent_id, harness_session_id, host_id, transport, status, error)
      VALUES (101, 'tok-1', '${roomId}', 'inbox-1', 'claude:b8cae4d2', 'harness:b8cae4d2', '${HOST}', 'claude_inbox', 'pending', NULL),
             (102, 'tok-2', '${roomId}', 'inbox-1', 'claude:b8cae4d2', 'harness:b8cae4d2', '${HOST}', 'claude_inbox', 'failed', 'overseer_changed');
    INSERT INTO overseer_automatic_approval_requests (room_id, host_id, harness_session_id, status)
      VALUES ('${roomId}', '${HOST}', 'harness:prior', 'declined');
    INSERT INTO room_events (event_id, room_id, turn_id, event_type, from_agent_id, to_agent_id, reason, created_at, payload_json)
      VALUES ('ev-chg', '${roomId}', 0, 'overseer_changed', '${OPERATOR}', NULL, 'Overseer set to wojtek-overseer-2', '2026-11-29T00:00:00.000Z', NULL),
             ('ev-msg', '${roomId}', 0, 'message_sent', 'claude:b8cae4d2', NULL, NULL, '2026-11-29T00:00:01.000Z', '{"body":"Approved.","delivery_hint":"normal","overseer_alias":"wojtek-overseer-2"}');
    PRAGMA foreign_keys = ON;
  `);
  raw.close();

  const migrated = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanup.push(() => migrated.close());
  const keeper = migrated.getRoomKeeper(roomId);
  expect(keeper?.alias).toBe("wojtek-overseer-2");
  expect(keeper?.agent_id).toBe("claude:b8cae4d2");

  const events = migrated.getRecentRoomEvents({ room_id: roomId, limit: 50 });
  const changed = events.find(e => e.event_id === "ev-chg");
  const msg = events.find(e => e.event_id === "ev-msg");
  expect(changed?.event_type).toBe("keeper_changed");
  expect(msg?.payload?.keeper_alias).toBe("wojtek-overseer-2");
  expect("overseer_alias" in (msg?.payload ?? {})).toBe(false);

  const check = openSqlite(dbPath);
  try {
    const failed = check.prepare("SELECT error FROM keeper_deliveries WHERE event_seq = 102").get() as { error: string };
    expect(failed.error).toBe("keeper_changed");
    const prior = check.prepare("SELECT status FROM keeper_automatic_approval_requests WHERE harness_session_id = 'harness:prior'").get() as { status: string };
    expect(prior.status).toBe("declined");
  } finally {
    check.close();
  }
});

test("resuming with open work queues one summary to the designated keeper", async () => {
  const f = setup();
  f.open("Is the builder still needed?");
  f.service.addGoal({ room_id: f.roomId, agent_id: MEMBER, brief: "Build", completion_criterion: "Tests pass" });
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.service.leaveRoom({ room_id: f.roomId, agent_id: MEMBER });
  const join = { context_path: f.workspace, agent_id: MEMBER, resume_if_idle: true };
  f.service.joinPath({ ...join, resume_if_idle: false });
  expect(f.service.getRoomReconfirmation(f.roomId).restart_seq).toBe(0);
  f.service.leaveRoom({ room_id: f.roomId, agent_id: MEMBER });
  f.service.joinPath(join);
  f.service.joinPath(join);
  await f.service.flushWakes();
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].text).toContain("Room resumed. Review 1 open blocker in /blockers.");
  expect(f.rows()).toMatchObject([{ event_seq: f.service.getRoomReconfirmation(f.roomId).restart_seq }]);
  f.service.confirmBlockers({ room_id: f.roomId, agent_id: MEMBER, blocker_ids: ["B1"] });
  f.service.leaveRoom({ room_id: f.roomId, agent_id: MEMBER });
  f.service.joinPath(join);
  await f.service.flushWakes();
  expect(f.requests).toHaveLength(1);
  f.service.closeGoal({ room_id: f.roomId, agent_id: MEMBER, goal_id: "G1", status: "done", evidence: "Clean build." });
  f.service.withdrawBlocker({ room_id: f.roomId, agent_id: MEMBER, blocker_id: "B1", reason: "Builder was available." });
  await f.service.flushWakes();
  expect(f.rows()).not.toEqual([]);
  expect(f.rows().every(row => row.status === "queued")).toBe(true);
  expect(f.service.leaveRoom({ room_id: f.roomId, agent_id: MEMBER }).status).toBe("room_deleted");
  expect(f.service.db.prepare("SELECT event_seq FROM room_events WHERE room_id = ?").all(f.roomId)).toEqual([]);
  expect(f.rows()).toEqual([]);
});

test("an operator or verified keeper can confirm a blocker without joining", () => {
  const f = setup();
  const first = f.open("Is the builder still needed?");
  const second = f.open("Is the rollout still needed?");
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.service.leaveRoom({ room_id: f.roomId, agent_id: MEMBER });
  f.service.joinPath({ context_path: f.workspace, agent_id: MEMBER, resume_if_idle: true });
  const endpoint = f.endpoint("alpha");
  const caller = { room_id: f.roomId, agent_id: ALPHA, blocker_ids: [second.blocker_id] };
  expect(() => f.service.confirmBlockers(caller)).toThrow("Only a room member");
  expect(f.service.confirmBlockers({ room_id: f.roomId, agent_id: OPERATOR, blocker_ids: [first.blocker_id] }))
    .toEqual([first.blocker_id]);
  expect(f.service.confirmBlockers({ ...caller, process_metadata: {
    harness_host_id: HOST, harness_session_id: endpoint.harness_session_id,
    harness_pid: endpoint.pid, harness_process_started_at: endpoint.process_started_at
  } })).toEqual([second.blocker_id]);
  expect(f.service.getRecentRoomEvents({ room_id: f.roomId, event_types: ["blocker_confirmed"], limit: 2 }))
    .toContainEqual(expect.objectContaining({ from_agent_id: ALPHA,
      payload: expect.objectContaining({ keeper_alias: "alpha" }),
      blocker: expect.objectContaining({ blocker_id: second.blocker_id, status: "confirmed" }) }));
  expect(f.service.getRoomState({ room_id: f.roomId }).members.map(member => member.agent_id)).toEqual([MEMBER]);
});

test("a server-run keeper counts as registered only for the exact local Claude process, and only its own registration is removed", () => {
  const f = setup();
  const own = { session_id: "alpha", pid: 4301, process_started_at: "Mon Mar  1 12:00:00 2026" };
  const claude = (overrides: Partial<VisitorReturnAddressInput> = {}) => f.service.registerKeeper({ alias: "alpha", agent_id: ALPHA,
    endpoint: { transport: "claude_inbox", address: "/tmp/fixture.sock", secret: "fixture", harness_session_id: "harness:alpha", host_id: HOST,
      pid: own.pid, process_started_at: ` ${own.process_started_at} `, ...overrides } });
  const registered = (process = own) => f.service.keeperRegisteredTo({ alias: "Alpha", ...process });
  const removed = (processes = [own]) => f.service.unregisterServerKeeper({ alias: "alpha", processes });
  const reset = () => f.service.unregisterKeeper({ alias: "alpha", agent_id: OPERATOR });

  claude();
  expect(registered()).toBe(true);
  // The server reads its keeper's name from the inbox its own process registered, never from another's.
  expect(f.service.serverKeeperAlias([own])).toBe("alpha");
  expect(f.service.serverKeeperAlias([{ ...own, pid: own.pid + 1 }])).toBeNull();
  expect(f.service.serverKeeperAlias([])).toBeNull();
  // The same resumed session in another process, or the same pid started at another time, has not registered.
  expect(registered({ ...own, pid: own.pid + 1 })).toBe(false);
  expect(registered({ ...own, process_started_at: "Mon Mar  1 12:00:01 2026" })).toBe(false);
  expect(registered({ ...own, session_id: "other" })).toBe(false);
  f.gone.add("harness:alpha");
  expect(registered()).toBe(false);
  f.gone.clear();

  // Not the server's to remove: another session, a reused pid, a process paired with another session.
  expect(removed([{ ...own, session_id: "other" }])).toBe(false);
  expect(removed([{ ...own, process_started_at: "Mon Mar  1 12:00:01 2026" }])).toBe(false);
  expect(removed([{ ...own, pid: own.pid + 1 }, { ...own, session_id: "earlier" }])).toBe(false);
  expect(f.service.listKeepers().map((keeper) => keeper.alias)).toEqual(["alpha"]);

  // The same session and pid on another host, or over another transport, is someone else's registration.
  f.service.db.prepare("UPDATE keeper_inboxes SET host_id = 'other-host' WHERE alias = 'alpha'").run();
  expect(registered()).toBe(false);
  expect(removed()).toBe(false);
  f.service.db.prepare("UPDATE keeper_inboxes SET host_id = ? WHERE alias = 'alpha'").run(HOST);
  reset();
  f.register("alpha", ALPHA);
  expect(removed([{ session_id: "alpha", pid: f.endpoint("alpha").pid!, process_started_at: "exact start" }])).toBe(false);
  expect(f.service.listKeepers().map((keeper) => keeper.alias)).toEqual(["alpha"]);

  reset();
  claude();
  f.designate("alpha");
  expect(removed([{ ...own, pid: own.pid + 1 }, own])).toBe(true);
  expect(f.service.listKeepers()).toEqual([]);
  expect(f.service.getRoomKeeper(f.roomId)).toBeNull();
});

const keeperCaller = {
  agent_id: ALPHA, process_metadata: { harness_session_id: "harness:alpha", harness_host_id: HOST,
    harness_pid: 1005, harness_process_started_at: "exact start", harness_name: "codex" }
};

test("active Codex keeper fences notices and registered visitor replies, reads without consuming and ACKs separately", async () => {
  const sent: string[] = [];
  const f = setup(request => {
    expect(request).toMatchObject({ steer: true, interrupt: false, start_queued: true });
    expect(request.on_steer_target?.("active")).toBe(true);
    sent.push(request.text);
    return { outcome: "steered" };
  });
  f.register("alpha", ALPHA);
  f.designate("alpha");
  const asked = await f.service.askRoom({ ...keeperCaller, room_id: f.roomId, to: [MEMBER], body: "Status?",
    return_address: f.endpoint("alpha") });
  f.open("Blocker text");
  await f.service.flushWakes();
  for (const body of ["First", "Correction"]) {
    await f.service.replyToRequestAndWake({ agent_id: MEMBER, request_id: asked.request_id, body });
  }
  const all = f.service.keeperInboxCatchUp(keeperCaller);
  expect(sent).toHaveLength(3);
  expect(all.items.map(i => i.text)).toEqual(sent);
  expect(all.items.map(i => i.status)).toEqual(["woken", "woken", "woken"]);
  expect(f.service.keeperInboxCatchUp(keeperCaller, 1)).toEqual({ items: all.items.slice(0, 1), has_more: true });
  expect(f.service.keeperInboxCatchUp(keeperCaller)).toEqual(all);
  expect(() => f.service.keeperInboxCatchUp({ ...keeperCaller, agent_id: BETA })).toThrow(/registered/);
  expect(() => f.service.keeperInboxCatchUp({ ...keeperCaller, process_metadata: {
    ...keeperCaller.process_metadata, harness_pid: 8888 } })).toThrow(/registered/);
  for (const table of ["keeper_deliveries", "visitor_reply_deliveries"]) {
    expect(f.service.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE delivery_mode='codex_queue_held'
      AND acknowledged_at IS NULL`).get()).toEqual({ n: table === "keeper_deliveries" ? 1 : 2 });
  }
  for (const item of all.items) {
    f.service.acknowledgeNativeDelivery({ agent_id: ALPHA, token: item.token, host_id: HOST, harness_session_id: "harness:alpha" });
  }
  expect(f.service.keeperInboxCatchUp(keeperCaller).items).toEqual([]);
  await f.service.flushWakes();
  expect(sent).toHaveLength(3);
});

test("direct deliveries suppress hook reminders and legacy notices coalesce without consuming", async () => {
  const f = setup();
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.open("First");
  f.open("Second");
  await f.service.flushWakes();
  const target = { sessionId: "alpha", pid: 1005, processStartedAt: "exact start" };
  expect(f.service.claimKeeperHint(target)).toBe(false);
  // A pre-upgrade queue can still contain a generic wake instead of an envelope.
  f.service.db.exec("UPDATE keeper_deliveries SET keeper_hint_sent=0");
  expect(f.service.claimKeeperHint({ ...target, pid: 456 })).toBe(false);
  expect(f.service.claimKeeperHint(target)).toBe(true);
  expect(f.service.claimKeeperHint(target)).toBe(false);
  expect(f.service.keeperInboxCatchUp(keeperCaller).items).toHaveLength(2);
  f.designate(null);
  expect(f.service.keeperInboxCatchUp(keeperCaller).items).toEqual([]);
});

test("Codex outside sends reject drift at the steer boundary and never retry uncertainty", async () => {
  const attempted: boolean[] = [];
  let beforeWrite = () => {};
  const f = setup(request => {
    beforeWrite();
    const admitted = request.on_steer_target?.("active") ?? false;
    attempted.push(admitted);
    return { outcome: admitted ? "ambiguous" : "failed" };
  });
  f.register("alpha", ALPHA);
  f.designate("alpha");
  f.open("Uncertain");
  await f.service.flushWakes();
  expect(f.service.keeperInboxCatchUp(keeperCaller).items[0].status).toBe("ambiguous");
  beforeWrite = () => { f.designate(null); };
  f.open("Stale");
  await f.service.flushWakes();
  const asked = await f.service.askRoom({ ...keeperCaller, room_id: f.roomId, to: [MEMBER], body: "Status?",
    return_address: f.endpoint("alpha") });
  beforeWrite = () => { f.service.db.prepare("UPDATE visitor_requests SET return_address='other'").run(); };
  await f.service.replyToRequestAndWake({ agent_id: MEMBER, request_id: asked.request_id, body: "Changed" });
  await f.service.flushWakes();
  expect(attempted).toEqual([true, false, false]);
});

test("compiled keeper inbox waits on an existing profile without flushing pending work or consuming the item", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-inbox-cli-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "data");
  const env = { PATH: process.env.PATH, HOME: dir, TALKING_STICK_DATA_DIR: dataDir,
    TALKING_STICK_DISABLE_SKILL_SYNC: "1", TALKING_STICK_DISABLE_SKILLER: "1",
    CODEX_THREAD_ID: "11111111-2222-3333-4444-555555555555" };
  const run = async (...args: string[]) => {
    const result = await promisify(execFile)(process.execPath,
      [path.resolve("dist/cli.js"), "keeper", ...args, "--json"], { cwd: dir, env, timeout: 8000 });
    return JSON.parse(result.stdout);
  };
  await run("register", "fixture");
  const service = new TalkingStickService({ dataDir, nativeWakeTransport: { deliver: () => ({ outcome: "queued" }) } });
  cleanup.push(() => service.close());
  const { room_id } = service.joinPath({ agent_id: MEMBER, context_path: dir });
  service.setRoomKeeper({ agent_id: OPERATOR, room_id, alias: "fixture" });
  const pending = run("inbox", "--timeout", "4");
  await new Promise(resolve => setTimeout(resolve, 300));
  service.addBlocker({ agent_id: MEMBER, room_id, body: "Read only fixture" });
  await service.flushWakes();
  const page = await pending;
  expect(page.items).toHaveLength(1);
  expect(page.items[0].text).toContain("Read only fixture");
  service.addBlocker({ agent_id: MEMBER, room_id, body: "Must remain pending" });
  const afterPending = await run("inbox");
  expect(afterPending.items).toEqual(page.items);
  expect(afterPending.has_more).toBe(false);
  expect(afterPending.delivery_gaps).toMatchObject({ pending_notices: 1, failed_notices: 0 });
  expect(service.getRoomKeeper(room_id)).toMatchObject({ unconfirmed: 1, pending: 1 });
  await expect(run("inbox", "--agent", MEMBER)).rejects.toThrow();
  await expect(run("inbox", "--timeout", "61")).rejects.toThrow();
}, 15000);

function dependencyFixture() {
  const f = setup();
  const s = f.service;
  const a = f.roomId;
  const folder = path.join(f.dir, "second");
  fs.mkdirSync(folder);
  const b = s.joinPath({ context_path: folder, agent_id: MEMBER }).room_id;
  f.register("alpha", ALPHA);
  f.register("beta", BETA);
  f.designate("alpha");
  s.setRoomKeeper({ room_id:b, agent_id:OPERATOR, alias:"beta" });
  const A = { ...keeperCaller, room_id:a };
  const B = { room_id:b, agent_id:BETA, process_metadata:{ harness_host_id:HOST,
    harness_session_id:"harness:beta", harness_pid:1004, harness_process_started_at:"exact start" } };
  const request = { ...A, action:"request", target_room_id:b, body:"Build fixture", completion_criterion:"Pass checks", request_key:"key" };
  const accept = { ...B, action:"accept", dependency_id:"D1" };
  const close = { ...B, goal_id:"G1", status:"done" as const, evidence:"Checks passed" };
  return { f,s,a,b,A,B,request,accept,close };
}

test("dependency: two keepers clarify offline without workers, accept once and clear once", async () => {
  const { f,s,a,b,A,B,request,accept,close } = dependencyFixture();
  for (const room_id of [a,b]) s.addGoal({room_id, agent_id:OPERATOR, brief:"Local work", completion_criterion:"Ready"});
  s.leaveRoom({room_id:a,agent_id:MEMBER});
  s.leaveRoom({room_id:b,agent_id:MEMBER});
  expect(s.db.prepare("SELECT count(*) AS n FROM room_members").get()).toEqual({n:0});
  f.gone.add("harness:beta");
  const d = s.dependency(request);
  expect(s.dependency(request)).toEqual(d);
  expect(() => s.dependency({...request,body:"different"})).toThrow(/key/);
  await s.flushWakes();
  f.gone.clear();
  f.register("beta", BETA);
  await s.flushWakes();
  expect(JSON.stringify(s.keeperInboxCatchUp(B))).toContain("Build fixture");
  const question = {...B,action:"note",dependency_id:"D1",request_key:"question",body:"Which fixture?"};
  s.dependency(question);
  s.dependency(question);
  await s.flushWakes();
  expect(JSON.stringify(s.keeperInboxCatchUp(A))).toContain("Which fixture?");
  s.dependency({...A,action:"note",dependency_id:"D1",body:"Blue fixture"});
  await s.flushWakes();
  expect(JSON.stringify(s.keeperInboxCatchUp(B))).toContain("Blue fixture");
  expect(s.dependency({...A,action:"show",dependency_id:"D1"})).toMatchObject({status:"requested",notes:[{body:"Which fixture?"},{body:"Blue fixture"}]});
  expect(s.listGoals({room_id:b})).toHaveLength(1);
  expect(s.listBlockers({room_id:a})).toHaveLength(1);
  s.dependency(accept);
  s.dependency(accept);
  expect(s.listGoals({room_id:b})[1]).toMatchObject({goal_id:"G2",dependency_id:"D1"});
  expect(() => s.updateGoal({...B,goal_id:"G2",brief:"changed"})).toThrow(/cannot be edited/);
  s.closeGoal({...close,goal_id:"G2"});
  s.closeGoal({...close,goal_id:"G2"});
  expect(s.dependency({...A,action:"show",dependency_id:"D1"})).toMatchObject({status:"cleared",outcome_evidence:"Checks passed"});
  expect(s.listBlockers({room_id:a})).toHaveLength(0);
  expect(s.db.prepare("SELECT event_seq FROM room_events WHERE json_extract(payload_json,'$.resolves')='B1'").all()).toHaveLength(1);
});

test("dependency: member evidence requires current provider verification and stale requester needs explicit clear", () => {
  const { f,s,a,b,A,B,request,accept,close } = dependencyFixture();
  f.open("Operator decision");
  s.dependency(request);
  expect(() => s.dependency({...accept, process_metadata:undefined})).toThrow(/designated/);
  expect(() => s.dependency({...accept,...A})).toThrow();
  expect(() => s.dependency({...request,...B,target_room_id:a})).toThrow(/cycle/);
  s.dependency(accept);
  s.closeGoal({...close,agent_id:MEMBER,process_metadata:undefined});
  expect(s.dependency({...accept,action:"show"})).toMatchObject({status:"pending_verification"});
  f.designate("beta");
  expect(() => s.dependency({...A,action:"clear",dependency_id:"D1"})).toThrow(/designated/);
  expect(s.dependency({...accept,action:"verify"})).toMatchObject({status:"satisfied"});
  expect(s.listBlockers({room_id:a})).toHaveLength(2);
  s.dependency({...B,room_id:a,action:"clear",dependency_id:"D1"});
  expect(s.listBlockers({room_id:a})).toMatchObject([{body:"Operator decision"}]);
  expect(s.getGoal({room_id:b,goal_id:"G1"}).status).toBe("done");
});

test("dependency: refusal, cancellation and blocker limit are atomic", () => {
  const {f,s,A,a,b,request,accept} = dependencyFixture();
  expect(() => s.dependency({...request,target_room_id:a})).toThrow(/cycle/);
  s.dependency(request);
  s.dependency({...accept,action:"decline",body:"Unavailable"});
  expect(() => s.dependency(accept)).toThrow(/declined/);
  s.dependency({...request,request_key:"key2"});
  s.dependency({...A,action:"cancel",dependency_id:"D2",body:"Stop"});
  expect(() => s.dependency({...accept,dependency_id:"D2"})).toThrow(/cancelled/);
  f.open("Second");
  f.open("Third");
  expect(() => s.dependency({...request,request_key:"key3"})).toThrow(/three/);
  expect(s.dependency({...A,action:"list"})).toMatchObject({dependencies:[{},{}]});
  expect(s.listGoals({room_id:b})).toHaveLength(0);
});


test("dependency: current keeper inherits work, stale actor cannot accept, member wake is resolution only", () => {
  const {f,s,a,b,request,accept,close} = dependencyFixture();
  s.dependency(request);
  s.setRoomKeeper({room_id:b,agent_id:OPERATOR,alias:"alpha"});
  expect(() => s.dependency(accept)).toThrow(/designated/);
  const current = {...keeperCaller,room_id:b,dependency_id:"D1"};
  expect(s.dependency({...current,action:"list"})).toMatchObject({dependencies:[{status:"requested"}]});
  s.dependency({...current,action:"note",body:"Is this still needed?"});
  s.dependency({...current,action:"accept"});
  expect(f.rows().length).toBeGreaterThan(1);
  const messages = (room_id:string) => s.getRecentRoomEvents({room_id,event_types:["message_sent"],limit:20});
  for (const event of [...messages(a),...messages(b)]) {
    expect(event.payload?.sent_to).toBeUndefined();
    expect(event.payload?.resolves).toBeUndefined();
  }
  s.closeGoal({...close,...current,evidence:"x".repeat(4096)});
  const resolved = messages(a).filter(event => event.payload?.resolves);
  expect(resolved).toHaveLength(1);
  expect(resolved[0].payload).toMatchObject({dependency_id:"D1",dependency_actor:ALPHA,sent_to:[MEMBER]});
  expect(resolved[0].payload?.keeper_alias).toBeUndefined();
  expect(Buffer.byteLength(resolved[0].payload!.body)).toBeLessThan(4096);
});

test("dependency: withdrawal after acceptance detaches the effect, unrelated goals cannot clear", () => {
  const {s,a,b,B,request,accept,close} = dependencyFixture();
  s.dependency(request);
  s.dependency(accept);
  const other = s.addGoal({...B,brief:"Unrelated",completion_criterion:"Complete"});
  s.closeGoal({...close,goal_id:other.goal_id});
  expect(s.listBlockers({room_id:a})).toHaveLength(1);
  s.withdrawBlocker({room_id:a,agent_id:MEMBER,blocker_id:"B1",reason:"No longer needed"});
  s.closeGoal(close);
  expect(s.getGoal({room_id:b,goal_id:"G1"}).status).toBe("done");
  expect(s.dependency({...accept,action:"show"})).toMatchObject({status:"cancelled",resolution_event_seq:null});
});

test("dependency: an archived requester needs a manual decision after restoration", () => {
  const {s,a,request,accept,close} = dependencyFixture();
  s.dependency(request);
  s.dependency(accept);
  s.leaveRoom({room_id:a,agent_id:MEMBER});
  expect(()=>s.setRoomArchived({room_id:a,agent_id:OPERATOR,archived:true})).toThrow(/open blockers/);
  // Simulate a restored archive without weakening the normal archive gate.
  s.db.prepare("UPDATE path_rooms SET archived_at=? WHERE room_id=?").run(new Date().toISOString(),a);
  s.closeGoal(close);
  expect(s.dependency({...accept,action:"show"})).toMatchObject({status:"satisfied",resolution_event_seq:null});
});

test("dependency: archive of provider fails the request and leaves its blocker open", () => {
  const {s,a,b,A,request} = dependencyFixture();
  s.dependency(request);
  s.leaveRoom({room_id:b,agent_id:MEMBER});
  s.setRoomArchived({room_id:b,agent_id:OPERATOR,archived:true});
  expect(s.dependency({...A,action:"show",dependency_id:"D1"})).toMatchObject({status:"failed"});
  expect(s.listBlockers({room_id:a})).toHaveLength(1);
});

test("dependency: compiled CLI uses the keeper's actual registration, not an agent override", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"dep-cli-"));
  cleanup.push(() => fs.rmSync(dir,{force:true,recursive:true}));
  const dataDir = path.join(dir,"data");
  const run = async (...args:string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    [path.resolve("dist/cli.js"), ...args, "--json"], {cwd:dir,timeout:8000,env:{
      PATH:process.env.PATH,HOME:dir,TALKING_STICK_DATA_DIR:dataDir,TALKING_STICK_DISABLE_SKILL_SYNC:"1",
      TALKING_STICK_DISABLE_SKILLER:"1",CODEX_THREAD_ID:"11111111-2222-3333-4444-555555555555"
    }})).stdout);
  await run("keeper","register","fixture");
  const service = new TalkingStickService({dataDir});
  cleanup.push(()=>service.close());
  const rooms = ["one","two"].map(name=>{
    const context_path = path.join(dir,name);
    fs.mkdirSync(context_path);
    const {room_id} = service.joinPath({agent_id:MEMBER,context_path});
    service.setRoomKeeper({room_id,agent_id:OPERATOR,alias:"fixture"});
    return room_id;
  });
  const [a,b] = rooms;
  const args = ["dep","request",b,"Test fixture","--in",a,"--done-when","Green","--request-key","k"];
  await expect(run(...args,"--agent","human:fake")).rejects.toThrow();
  expect(await run(...args)).toMatchObject({dependency_id:"D1",status:"requested"});
  expect(await run("dep","accept","D1","--in",b)).toMatchObject({provider_goal_id:"G1"});
  expect(await run("dep","list","--in",a)).toMatchObject({dependencies:[{status:"accepted"}]});
},30000);

test.each(["requester", "target"])("dependency: deleting %s retains a terminal audit on the surviving side", side => {
  const {s,a,b,A,B,request,accept,close} = dependencyFixture();
  s.dependency(request);
  s.dependency(accept);
  const requester = side === "requester";
  const room_id = requester ? a : b;
  s.leaveRoom({room_id,agent_id:MEMBER});
  s.closeRoom({room_id,then:"delete",operator_id:OPERATOR,observer_id:OPERATOR,members:[],verify(){}});
  if (requester) s.closeGoal(close);
  const audit = s.dependency({...(requester ? B : A),action:"show",dependency_id:"D1"});
  expect(audit).toMatchObject({status:requester ? "cancelled" : "failed", [side+"_room_id"]:null,
    outcome_evidence:side+"_room_deleted",resolution_event_seq:null});
  if (!requester) expect(s.listBlockers({room_id:a})).toMatchObject([{dependency_id:"D1"}]);
  const remaining = requester ? b : a;
  s.leaveRoom({room_id:remaining,agent_id:MEMBER});
  s.closeRoom({room_id:remaining,then:"delete",operator_id:OPERATOR,observer_id:OPERATOR,members:[],verify(){}});
  expect(s.db.prepare("SELECT * FROM keeper_dependencies").all()).toEqual([]);
  expect(s.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("dependency: no peer refuses clarification and a replacement verifies only unchanged evidence", () => {
  const {s,a,b,A,request,accept,close} = dependencyFixture();
  s.dependency(request);
  s.dependency(accept);
  s.closeGoal({...close,agent_id:MEMBER,process_metadata:undefined});
  s.setRoomKeeper({room_id:b,agent_id:OPERATOR,alias:null});
  expect(()=>s.dependency({...A,action:"note",dependency_id:"D1",body:"Confirm?"})).toThrow(expect.objectContaining({code:"no_peer_keeper"}));
  s.setRoomKeeper({room_id:b,agent_id:OPERATOR,alias:"alpha"});
  expect(()=>s.dependency({...accept,action:"verify"})).toThrow(/designated/);
  s.db.prepare("UPDATE room_goals SET evidence='drift' WHERE room_id=?").run(b);
  expect(()=>s.dependency({...A,room_id:b,action:"verify",dependency_id:"D1"})).toThrow(/no longer matches/);
  expect(s.listBlockers({room_id:a})).toHaveLength(1);
});

test("dependency: same-alias takeover reissues pending work to the new session", async () => {
  const {f,s,B,request,accept} = dependencyFixture();
  s.dependency(request);
  const replacement = {...B, process_metadata:{...B.process_metadata,
    harness_session_id:"harness:latest", harness_pid:1006}};
  s.prepareKeeperTakeover({alias:"beta",agent_id:BETA,endpoint:f.endpoint("latest")}).commit();
  await s.flushWakes();
  expect(JSON.stringify(s.keeperInboxCatchUp(replacement))).toContain("tt dep show D1");
  expect(() => s.dependency(accept)).toThrow(/designated/);
  expect(s.dependency({...accept,...replacement})).toMatchObject({status:"accepted"});
});

test("dependency: deleting a satisfied provider preserves evidence for manual clearance", () => {
  const {f,s,a,b,A,B,request,accept,close} = dependencyFixture();
  s.dependency(request);
  s.dependency(accept);
  f.designate("beta");
  s.closeGoal(close);
  const current = {...B,room_id:a,dependency_id:"D1"};
  const show = () => s.dependency({...current,action:"show"});
  expect(show()).toMatchObject({status:"satisfied",outcome_evidence:close.evidence});
  s.leaveRoom({room_id:b,agent_id:MEMBER});
  s.closeRoom({room_id:b,then:"delete",operator_id:OPERATOR,observer_id:OPERATOR,members:[],verify(){}});
  expect(show()).toMatchObject({status:"satisfied",outcome_evidence:close.evidence,target_room_id:null});
  expect(() => s.dependency({...A,action:"clear",dependency_id:"D1"})).toThrow(/designated/);
  expect(s.listBlockers({room_id:a})).toMatchObject([{dependency_id:"D1"}]);
  const clear = () => s.dependency({...current,action:"clear"});
  const result = clear();
  expect(result).toMatchObject({status:"cleared",outcome_evidence:close.evidence});
  expect(clear()).toEqual(result);
  expect(s.listBlockers({room_id:a})).toEqual([]);
  const resolved = s.getRecentRoomEvents({room_id:a,event_types:["message_sent"],limit:20})
    .filter(event => event.payload?.resolves);
  expect(resolved).toHaveLength(1);
  expect(resolved[0].payload!.body).toContain("D1 satisfied by (deleted) G1");
});
