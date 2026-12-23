import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { withImmediateTransaction } from "../src/db.js";
import { getCurrentProcessStartedAt, openDatabase, TalkingStickService } from "../src/index.js";

const operator = "human:operator";
const idleTtl = 60_000;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-retention-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openDatabase({ dbPath: path.join(root, "room.sqlite") });
  cleanup.push(() => db.close());
  let nowMs = Date.parse("2026-11-29T10:00:00Z");
  const now = () => new Date(nowMs);
  const service = new TalkingStickService({ db, now, policy: { idleRoomTtlMs: idleTtl } });
  const folder = (name: string) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    return directory;
  };
  const down = (roomId: string) => {
    const attempt = service.startRoomDown({ room_id: roomId, agent_id: operator, timeout_ms: 0 });
    service.prepareRoomDownStops(roomId, operator, attempt.attempt_id, []);
    expect(service.finishRoomDown(roomId, operator, attempt.attempt_id).phase).toBe("down");
  };
  const expire = () => {
    nowMs += idleTtl + 1;
    return service.listRooms().rooms.map(room => room.room_id);
  };
  return { db, service, folder, down, expire, now };
}

test("reopened rooms expire, terminal attempts are pruned, and a room still down stays available", () => {
  const { db, service, folder, down, expire } = fixture();
  const reopened = service.openRoom({ context_path: folder("reopened") }).room_id;
  const retained = service.openRoom({ context_path: folder("down") }).room_id;
  for (const roomId of [reopened, retained]) {
    service.startRoomDown({ room_id: roomId, agent_id: operator, timeout_ms: 0 });
    service.cancelRoomDown(roomId, operator);
    down(roomId);
    service.activateRoom(roomId, operator);
    expect(service.getRoomDown(roomId)?.phase).toBe("reopened");
  }
  down(retained);

  expect(expire()).toEqual([retained]);
  expect(db.prepare("SELECT room_id, phase FROM room_down_attempts").all())
    .toEqual([{ room_id: retained, phase: "down" }]);
});

test("an unfinished move retains both rooms, and a completed move allows both to expire", () => {
  const { db, service, folder, down, expire } = fixture();
  const source = service.openRoom({ context_path: folder("source") }).room_id;
  const destination = folder("destination");
  const plan = { panes: [], workers: [] };
  service.beginRoomMove({ room_id: source, actor: operator, destination, plan });
  expect(expire()).toEqual([source]);

  down(source);
  const logbook = service.startRoomHandoff(source, operator);
  const destinationId = service.openRoom({ context_path: destination }).room_id;
  // Model the completed destination-open step without depending on filesystem logbook transfer.
  db.prepare("UPDATE room_moves SET destination_room_id = ?, snapshot_id = ? WHERE source_room_id = ?")
    .run(destinationId, logbook.snapshot_id, source);

  expect(expire()).toEqual([destinationId, source]);
  service.finishRoomMove(source, operator);
  expect(service.getRoomMove(source)?.completed_at).not.toBeNull();
  expect(expire()).toEqual([]);
  expect(db.prepare("SELECT * FROM room_moves").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM room_down_attempts").all()).toEqual([]);
});

test("deleting a completed destination releases its path for another move", () => {
  const { db, service, folder, down } = fixture();
  const first = service.openRoom({ context_path: folder("first") }).room_id;
  const second = service.openRoom({ context_path: folder("second") }).room_id;
  const destination = folder("destination");
  const plan = { panes: [], workers: [] };
  service.beginRoomMove({ room_id: first, actor: operator, destination, plan });
  down(first);
  const to = service.joinPath({ context_path: destination, agent_id: operator }).room_id;
  db.prepare("UPDATE room_moves SET destination_room_id = ? WHERE source_room_id = ?").run(to, first);
  service.finishRoomMove(first, operator);

  expect(service.leaveRoom({ room_id: to, agent_id: operator }).status).toBe("room_deleted");
  expect(service.getRoomMove(first)).toBeNull();
  expect(service.getRoomDown(first)).toBeNull();
  expect(service.beginRoomMove({ room_id: second, actor: operator, destination, plan })).toMatchObject({
    source_room_id: second, destination_path: destination, completed_at: null
  });
});

test("a source reopened after a completed move can be brought down again", () => {
  const { db, service, folder, down, expire } = fixture();
  const source = service.openRoom({ context_path: folder("source") }).room_id;
  const destination = folder("destination");
  service.beginRoomMove({ room_id: source, actor: operator, destination, plan: { panes: [], workers: [] } });
  down(source);
  const destinationId = service.openRoom({ context_path: destination }).room_id;
  db.prepare("UPDATE room_moves SET destination_room_id = ? WHERE source_room_id = ?").run(destinationId, source);
  service.finishRoomMove(source, operator);
  service.activateRoom(source, operator);
  down(source);

  expect(expire()).toEqual([source]);
  expect(service.getRoomDown(source)?.phase).toBe("down");
  expect(service.getRoomMove(source)).toBeNull();
});

test("maintenance clears saved-set IDs that were already dangling", () => {
  const { db, service, folder, expire } = fixture();
  const directory = folder("legacy");
  service.saveRoomSet({ name: "legacy", members: [{ canonical_path: directory }] });
  db.prepare("UPDATE room_set_members SET room_id = 'old-room-id' WHERE set_name = 'legacy'").run();

  // A room-state read from an existing write must not begin another write.
  withImmediateTransaction(db, () => service.listRooms());
  expect(db.prepare("SELECT room_id FROM room_set_members").get()).toEqual({ room_id: "old-room-id" });

  expect(expire()).toEqual([]);
  expect(db.prepare("SELECT room_id, canonical_path FROM room_set_members").all())
    .toEqual([{ room_id: null, canonical_path: directory }]);
});

test("idle cleanup protects keeper deliveries until the transport settles", () => {
  const { db, service, folder, expire } = fixture();
  const room = service.openRoom({ context_path: folder("room") }).room_id;
  service.registerKeeper({ alias: "fixture-keeper", agent_id: "codex:keeper", endpoint: {
    transport: "codex_queue", address: "fixture", secret: null, harness_session_id: "harness:fixture",
    host_id: os.hostname(), pid: process.pid, process_started_at: getCurrentProcessStartedAt()
  } });
  service.setRoomKeeper({ room_id: room, agent_id: operator, alias: "fixture-keeper" });
  db.prepare(`INSERT INTO keeper_deliveries (event_seq, token, room_id, inbox_id, agent_id,
    harness_session_id, host_id, transport, status)
    SELECT -1, 'fixture', k.room_id, k.inbox_id, i.agent_id, i.harness_session_id, i.host_id, i.transport, 'pending'
    FROM room_keepers k JOIN keeper_inboxes i USING (inbox_id) WHERE k.room_id = ?`).run(room);

  expect(expire()).toEqual([room]);
  const setStatus = db.prepare("UPDATE keeper_deliveries SET status = ? WHERE token = 'fixture'");
  setStatus.run("dispatching");
  expect(expire()).toEqual([room]);
  setStatus.run("queued");
  expect(expire()).toEqual([]);
});

test("room deletion clears every room-owned table discovered through sqlite_master", () => {
  const { db, service, folder, now } = fixture();
  const directory = folder("room");
  const room = service.joinPath({ context_path: directory, agent_id: operator }).room_id;
  service.saveRoomSet({ name: "fixture", members: [{ canonical_path: directory, room_id: room }] });
  service.addSetGoal({ set_name: "fixture", agent_id: operator, brief: "Set evidence", completion_criterion: "Saved" });
  service.addGoal({ room_id: room, agent_id: operator, brief: "Room task", completion_criterion: "Done", set_goal_id: "SG1" });
  service.closeGoal({ room_id: room, agent_id: operator, goal_id: "G1", status: "done", evidence: "Fixture proof" });
  service.addBlocker({ room_id: room, agent_id: operator, body: "Room blocker" });
  service.withdrawBlocker({ room_id: room, agent_id: operator, blocker_id: "B1", reason: "Withdrawn" });
  const snapshot = service.startRoomHandoff(room, operator);
  service.addRoomHandoffStory(room, operator, "Room logbook evidence", snapshot.snapshot_id);
  const shutdown = service.startRoomDown({ room_id: room, agent_id: operator, timeout_ms: 0 });
  service.cancelRoomDown(room, operator);
  db.prepare(`INSERT INTO room_down_members (attempt_id, agent_id, park_status)
    VALUES (?, ?, 'not_joined')`).run(shutdown.attempt_id, operator);
  db.prepare(`INSERT INTO visitor_requests (request_id, room_id, requester_agent_id, payload_digest,
    event_seq, recipients_json, created_at) VALUES ('request', ?, ?, 'fixture', -1, '[]', ?)`)
    .run(room, operator, now().toISOString());
  db.prepare("INSERT INTO visitor_replies (request_id, event_seq) VALUES ('request', -2)").run();
  // A keeper summary's coverage of this room; room deletion voids the summary and removes it.
  db.prepare("INSERT INTO keeper_digest_rooms (event_seq, room_id) VALUES (-1, ?)").run(room);
  db.prepare("INSERT INTO launch_catchup (room_id, from_seq, harnesses_json, armed_at) VALUES (?, 0, '[]', ?)")
    .run(room, now().toISOString());
  db.prepare("INSERT INTO launch_catchup_events (room_id, agent_id, event_seq) VALUES (?, ?, 1)")
    .run(room, operator);

  // These ids are provenance owned by a different entity. The tests for
  // those owners define how long the records themselves can survive.
  const provenance = new Set([
    "dependency_messages.room_id", // retained until the last room of the dependency is deleted
    "room_handoff_snapshots.source_room_id", // room declaration
    "set_goal_child_archive.room_id", // set goal
    "managed_room_memberships.room_id", // server worker
    "managed_room_guards.room_id" // server worker
  ]);
  // Older schema entries use explicit deletes or nullable references.
  const manual = new Set([
    "keeper_dependencies.requester_room_id", "keeper_dependencies.target_room_id", // SET NULL
    "path_rooms.room_id", "room_members.room_id", "room_events.room_id",
    "visitor_requests.room_id", "room_set_members.room_id", "room_moves.destination_room_id",
    // No cascade on purpose: a summary's coverage never narrows silently. Deleting a room voids
    // every summary covering it and removes their coverage in the same transaction.
    "keeper_digest_rooms.room_id"
  ]);

  expect(service.leaveRoom({ room_id: room, agent_id: operator }).status).toBe("room_deleted");
  const tables = db.prepare<[], { name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all();
  for (const { name: table } of tables) {
    const columns = db.prepare<[string], { name: string }>("SELECT name FROM pragma_table_info(?)").all(table);
    const ownership = db.prepare<[string], { from: string; table: string; on_delete: string }>(
      'SELECT "from", "table", on_delete FROM pragma_foreign_key_list(?)'
    ).all(table);
    for (const { name: column } of columns.filter(({ name }) => /(^|_)room_id$/.test(name))) {
      const key = `${table}.${column}`;
      if (provenance.has(key)) continue;
      expect(manual.has(key) || ownership.some(fk => fk.from === column && fk.on_delete === "CASCADE" &&
        ["path_rooms", "room_members"].includes(fk.table)), key).toBe(true);
      const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`;
      expect(db.prepare(`SELECT 1 FROM ${identifier(table)} WHERE ${identifier(column)} = ?`).all(room), key).toEqual([]);
    }
  }
  expect(db.prepare("SELECT room_id, canonical_path FROM room_set_members").all())
    .toEqual([{ room_id: null, canonical_path: directory }]);
  expect(db.prepare("SELECT * FROM room_down_members WHERE attempt_id = ?").all(shutdown.attempt_id)).toEqual([]);
  expect(db.prepare("SELECT * FROM visitor_replies WHERE request_id = 'request'").all()).toEqual([]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(service.getSetGoal({ goal_id: "SG1" }).rollup.children[0]?.evidence).toBe("Fixture proof");
});
