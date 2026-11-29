import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { openDatabase, TalkingStickService } from "../src/index.js";
import { CLAIMED_INVITES_KEPT, NATIVE_BATCHES_KEPT, pruneRoomHistory, VISITOR_REQUESTS_KEPT } from "../src/room-history.js";

const operator = "human:operator";
const agent = "codex:history";
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-room-history-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDatabase({ dbPath: path.join(root, "room.sqlite") });
  cleanup.push(() => db.close());
  const nowMs = Date.parse("2026-11-29T10:00:00Z");
  const service = new TalkingStickService({ db, now: () => new Date(nowMs) });
  const directory = path.join(root, "room");
  fs.mkdirSync(directory);
  const room = service.joinPath({ context_path: directory, agent_id: operator }).room_id;
  service.joinPath({ context_path: directory, agent_id: agent });
  const at = (minutes: number) => new Date(nowMs - 1_000_000 * 60_000 + minutes * 60_000).toISOString();
  // A maintenance pass runs with every top-level room command.
  const maintain = () => service.listRooms();
  return { db, service, room, at, maintain };
}

const count = (db: ReturnType<typeof openDatabase>, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;

/** 30 settled batches for one member, with the few that must survive placed among the oldest. */
function seedBatches({ db, service, room }: ReturnType<typeof fixture>) {
  const read = service.sendMessage({ agent_id: operator, room_id: room, body: "read", to_agent_id: agent }).event_seq;
  const unread = service.sendMessage({ agent_id: operator, room_id: room, body: "unread", to_agent_id: agent }).event_seq;
  const member = db.prepare("SELECT * FROM room_members WHERE room_id = ? AND agent_id = ?").get(room, agent) as {
    harness_session_id: string | null; harness_host_id: string | null; host_id: string | null };
  const session = member.harness_session_id ?? `member:${agent}`;
  const host = member.harness_host_id ?? member.host_id ?? os.hostname();
  const receipt = db.prepare(`INSERT OR REPLACE INTO native_event_receipts (room_id, agent_id, event_seq, consumed_at, acknowledged_at)
    VALUES (?, ?, ?, ?, ?)`);
  receipt.run(room, agent, read, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  receipt.run(room, agent, unread, null, null);
  const insert = db.prepare(`INSERT INTO native_delivery_batches (token, room_id, agent_id, harness_session_id, host_id,
    event_seqs_json, acknowledged_at, delivery_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (let index = 1; index <= 30; index++) {
    const token = `t${index}`;
    // t2 is fenced for a server write; t4 holds an unread event; t5 was read another way, never acked.
    insert.run(token, room, agent, session, host, JSON.stringify([index === 4 ? unread : read]),
      index === 2 || index === 4 || index === 5 ? null : "2026-01-01T00:00:00Z", index === 2 ? "managed_writing" : null);
  }
  // t3 is the token of an interrupt's delivery.
  db.prepare(`INSERT INTO interrupt_deliveries (room_id, agent_id, event_seq, harness_session_id, host_id, status, delivery_token)
    VALUES (?, ?, ?, ?, ?, 'delivered', 't3')`).run(room, agent, read, session, host);
  return { session, host };
}

test("settled delivery batches past the newest per member go; in-flight and recent ones stay", () => {
  const t = fixture();
  const { session, host } = seedBatches(t);
  t.maintain();
  const tokens = (t.db.prepare("SELECT token FROM native_delivery_batches ORDER BY rowid").all() as Array<{ token: string }>)
    .map(row => row.token);
  const newest = Array.from({ length: NATIVE_BATCHES_KEPT }, (_, index) => `t${11 + index}`);
  expect(tokens).toEqual(["t2", "t3", "t4", ...newest]);
  // A recent token still acknowledges idempotently; the unread event's batch can still be acked.
  expect(t.service.acknowledgeNativeDelivery({ agent_id: agent, token: "t30", harness_session_id: session, host_id: host }).status)
    .toBe("already_acknowledged");
  expect(t.service.acknowledgeNativeDelivery({ agent_id: agent, token: "t4", harness_session_id: session, host_id: host }).status)
    .toBe("acknowledged");
  t.maintain();
  // Now read and acknowledged, t4 is past the newest 20 and goes too.
  expect(count(t.db, "native_delivery_batches")).toBe(22);
});

function seedRequests({ db, room, at }: ReturnType<typeof fixture>) {
  const request = db.prepare(`INSERT INTO visitor_requests (request_id, room_id, requester_agent_id, payload_digest,
    event_seq, recipients_json, created_at) VALUES (?, ?, 'codex:visitor', 'digest', -1, '[]', ?)`);
  const reply = db.prepare("INSERT INTO visitor_replies (request_id, event_seq) VALUES (?, ?)");
  const push = db.prepare(`INSERT INTO visitor_reply_deliveries (request_id, event_seq, room_id, requester_agent_id, transport,
    token, harness_session_id, host_id, status, created_at) VALUES (?, ?, ?, 'codex:visitor', 'codex_queue', ?, 's', 'h', ?, ?)`);
  const total = VISITOR_REQUESTS_KEPT + 5;
  for (let index = 1; index <= total; index++) {
    const id = `req-${index}`;
    request.run(id, room, at(index));
    // req-2 is unanswered.
    if (index !== 2) reply.run(id, -10 - index);
  }
  push.run("req-1", -11, room, "push-1", "woken", at(1));
  push.run("req-3", -13, room, "push-3", "pending", at(3));
  push.run("req-5", -15, room, "push-5", "dispatching", at(5));
  return total;
}

test("answered and settled visitor requests past the newest per room go with their replies and pushes", () => {
  const t = fixture();
  const total = seedRequests(t);
  t.maintain();
  const ids = (t.db.prepare("SELECT request_id FROM visitor_requests ORDER BY created_at").all() as Array<{ request_id: string }>)
    .map(row => row.request_id);
  // req-1 and req-4 were answered and settled; req-2 is unanswered and req-3/req-5 still push.
  expect(ids).toEqual(["req-2", "req-3", "req-5", ...Array.from({ length: VISITOR_REQUESTS_KEPT }, (_, index) => `req-${6 + index}`)]);
  expect(t.db.prepare("SELECT request_id FROM visitor_replies WHERE request_id IN ('req-1', 'req-4')").all()).toEqual([]);
  expect(t.db.prepare("SELECT token FROM visitor_reply_deliveries ORDER BY token").all()).toEqual([{ token: "push-3" }, { token: "push-5" }]);
  expect(t.service.getRequestReplies({ request_id: `req-${total}` }).request_id).toBe(`req-${total}`);
  expect(() => t.service.getRequestReplies({ request_id: "req-1" })).toThrow(/No such request/);
});

test("newer unanswered requests and in-flight batches never push out settled history", () => {
  const t = fixture();
  const request = t.db.prepare(`INSERT INTO visitor_requests (request_id, room_id, requester_agent_id, payload_digest,
    event_seq, recipients_json, created_at) VALUES (?, ?, 'codex:visitor', 'digest', -1, '[]', ?)`);
  request.run("answered", t.room, t.at(1));
  t.db.prepare("INSERT INTO visitor_replies (request_id, event_seq) VALUES ('answered', -11)").run();
  for (let index = 1; index <= VISITOR_REQUESTS_KEPT; index++) request.run(`waiting-${index}`, t.room, t.at(10 + index));

  const { session, host } = seedBatches(t);
  const insert = t.db.prepare(`INSERT INTO native_delivery_batches (token, room_id, agent_id, harness_session_id, host_id,
    event_seqs_json, acknowledged_at, delivery_mode) VALUES (?, ?, ?, ?, ?, '[]', NULL, 'managed_writing')`);
  // Newer than every settled batch, and all still fenced for a write.
  for (let index = 1; index <= NATIVE_BATCHES_KEPT; index++) insert.run(`flight-${index}`, t.room, agent, session, host);

  expect(pruneRoomHistory(t.db, { dryRun: true }).totals).toMatchObject({ visitor_requests: 0, visitor_replies: 0 });
  t.maintain();
  // The one answer is still readable, and nothing unanswered was touched.
  expect(t.service.getRequestReplies({ request_id: "answered" }).request_id).toBe("answered");
  expect(count(t.db, "visitor_requests")).toBe(VISITOR_REQUESTS_KEPT + 1);
  // The 20 newest settled batches stay beside the 20 in flight.
  const tokens = (t.db.prepare("SELECT token FROM native_delivery_batches ORDER BY rowid").all() as Array<{ token: string }>)
    .map(row => row.token);
  expect(tokens.filter(token => token.startsWith("flight-"))).toHaveLength(NATIVE_BATCHES_KEPT);
  expect(tokens.filter(token => /^t\d+$/.test(token))).toEqual(["t2", "t3", "t4",
    ...Array.from({ length: NATIVE_BATCHES_KEPT }, (_, index) => `t${11 + index}`)]);
});

test("a request key is remembered only while its request is kept: a retry after it is pruned asks again", async () => {
  const t = fixture();
  const ask = (key: string, body: string) => t.service.askRoom({ agent_id: "codex:visitor", room_id: t.room, to: [agent], body, request_key: key });
  const first = await ask("old-key", "first question");
  t.service.replyToRequest({ agent_id: agent, request_id: first.request_id, body: "answer" });
  // While it is among the kept requests a retry returns the original.
  expect((await ask("old-key", "first question")).request_id).toBe(first.request_id);
  for (let index = 1; index <= VISITOR_REQUESTS_KEPT; index++) {
    const later = await ask(`key-${index}`, `question ${index}`);
    t.service.replyToRequest({ agent_id: agent, request_id: later.request_id, body: "answer" });
  }
  t.db.prepare("UPDATE visitor_reply_deliveries SET status = 'woken' WHERE status IN ('pending', 'dispatching')").run();
  t.maintain();
  expect(() => t.service.getRequestReplies({ request_id: first.request_id })).toThrow(/No such request/);
  const again = await ask("old-key", "first question");
  expect(again.request_id).not.toBe(first.request_id);
  // The newest kept key still returns its original.
  const kept = t.db.prepare("SELECT request_id FROM visitor_requests WHERE request_key = ?").get(`key-${VISITOR_REQUESTS_KEPT}`) as { request_id: string };
  expect((await ask(`key-${VISITOR_REQUESTS_KEPT}`, `question ${VISITOR_REQUESTS_KEPT}`)).request_id).toBe(kept.request_id);
});

test("claimed invites past the latest per harness go; unclaimed ones stay", () => {
  const t = fixture();
  for (const [inviteId, harness] of [["c1", "codex"], ["c2", "codex"], ["c3", "codex"], ["c4", "codex"], ["k1", "claude"]]) {
    t.service.createRoomInvite({ room_id: t.room, invited_by: operator, harness, mode: "pane", invite_id: inviteId, emit_event: false });
  }
  t.db.prepare("UPDATE room_invites SET joined_agent_id = 'joined', joined_at = created_at WHERE invite_id IN ('c1', 'c2', 'c3', 'k1')").run();
  t.maintain();
  const invites = t.service.listRoomInvites({ room_id: t.room }).map(invite => invite.invite_id).sort();
  expect(CLAIMED_INVITES_KEPT).toBe(1);
  // c3 is codex's latest claim and c4 is still unclaimed.
  expect(invites).toEqual(["c3", "c4", "k1"]);
});

test("a dry run deletes nothing and reports per room what passes then delete; a second pass is a no-op", () => {
  const t = fixture();
  seedBatches(t);
  seedRequests(t);
  for (const inviteId of ["c1", "c2"]) {
    t.service.createRoomInvite({ room_id: t.room, invited_by: operator, harness: "codex", mode: "pane", invite_id: inviteId, emit_event: false });
  }
  t.db.prepare("UPDATE room_invites SET joined_agent_id = 'joined'").run();
  const tables = ["native_delivery_batches", "visitor_requests", "visitor_replies", "visitor_reply_deliveries", "room_invites"];
  const snapshot = () => tables.map(table => t.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshot();
  const census = t.service.previewRoomHistoryPrune();
  expect(snapshot()).toEqual(before);
  expect(census.rooms[t.room]).toEqual({ native_delivery_batches: 7, visitor_requests: 2, visitor_replies: 2,
    visitor_reply_deliveries: 1, room_invites: 1 });
  expect(census.totals).toEqual(census.rooms[t.room]);

  // Passes of two rows each must add up to the census.
  const done = { native_delivery_batches: 0, visitor_requests: 0, visitor_replies: 0, visitor_reply_deliveries: 0, room_invites: 0 };
  for (let pass = 0; ; pass++) {
    const result = pruneRoomHistory(t.db, { limit: 2 });
    for (const [table, deleted] of Object.entries(result.totals)) done[table as keyof typeof done] += deleted;
    if (!result.more) break;
    expect(pass).toBeLessThan(20);
  }
  expect(done).toEqual(census.totals);
  const after = snapshot();
  t.maintain();
  expect(snapshot()).toEqual(after);
  expect(t.service.previewRoomHistoryPrune()).toMatchObject({ deleted: 0, rooms: {} });
});
