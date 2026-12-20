import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_ATTACHMENT_ORPHAN_GRACE_MS,
  attachmentLockPath,
  attachmentsDir,
  storeAttachment,
  unlinkAgedUnreferencedAttachments
} from "../src/attachments.js";
import { isSqliteBusy } from "../src/errors.js";
import { TalkingStickService } from "../src/service.js";
import { Server } from "../src/server/daemon.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import {
  recordManagedDeparture,
  recordManagedGuard,
  recordManagedMembership
} from "../src/server/membership-gc.js";
import { enableRoomHandoff } from "../src/room-handoff.js";
import { openSqlite, type SqliteDatabase } from "../src/sqlite.js";
import type { WorkerSpec } from "../src/server/adapter.js";

const HOST = "test-host";
const OPERATOR = "human:operator";
const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);
const PNG_OTHER = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cf0000000301010018dd8db00000000049454e44ae426082",
  "hex"
);

const tempDirs: string[] = [];
const services: TalkingStickService[] = [];
const stores: ServerStore[] = [];

afterEach(() => {
  while (services.length) services.pop()!.close();
  while (stores.length) stores.pop()!.close();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

/** Walks sqlite_master to find every table that declares `columnName`. */
function tablesWithColumn(db: SqliteDatabase, columnName: string): string[] {
  const tables = db.prepare<[], { name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all();
  return tables
    .filter(({ name }) => {
      const cols = db.prepare<[], { name: string }>(`PRAGMA table_info("${name}")`).all();
      return cols.some((col) => col.name === columnName);
    })
    .map((row) => row.name);
}

function countMatching(db: SqliteDatabase, table: string, column: string, value: string | number): number {
  return db.prepare<[string | number], { count: number }>(
    `SELECT COUNT(*) AS count FROM "${table}" WHERE "${column}" = ?`
  ).get(value)!.count;
}

describe("GC owner completeness and orphan cleanup (G7 slice b)", () => {
  test("keeper inbox owner: unregistering removes every inbox-owned row across sqlite_master without touching other keepers", async () => {
    const dir = makeTempDir("tt-gc-keeper-");
    const wsA = path.join(dir, "room-a");
    const wsB = path.join(dir, "room-b");
    fs.mkdirSync(wsA);
    fs.mkdirSync(wsB);

    let now = new Date("2026-03-01T12:00:00Z");
    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      hostId: HOST,
      now: () => now,
      processLivenessChecker: () => "alive",
      wakeTransport: {
        async deliver() { return { delivered: true, transport: "manual" }; }
      }
    });
    services.push(service);

    const roomA = service.joinPath({ context_path: wsA, agent_id: "claude:a" }).room_id;
    const roomB = service.joinPath({ context_path: wsB, agent_id: "claude:b" }).room_id;
    service.saveRoomSet({ name: "set-a", members: [{ canonical_path: wsA, room_id: roomA }] });
    service.saveRoomSet({ name: "set-b", members: [{ canonical_path: wsB, room_id: roomB }] });

    const endpoint = (name: string, pid: number) => ({
      transport: "codex_queue" as const,
      address: name,
      secret: null,
      harness_session_id: `harness:${name}`,
      host_id: HOST,
      pid,
      process_started_at: "Mon Mar  1 12:00:00 2026"
    });
    service.registerKeeper({ alias: "alpha", agent_id: "codex:alpha", endpoint: endpoint("alpha", 4001) });
    service.registerKeeper({ alias: "beta", agent_id: "codex:beta", endpoint: endpoint("beta", 4002) });

    const alphaInboxId = service.db.prepare<[string], { inbox_id: string }>(
      "SELECT inbox_id FROM keeper_inboxes WHERE alias = ?"
    ).get("alpha")!.inbox_id;
    const betaInboxId = service.db.prepare<[string], { inbox_id: string }>(
      "SELECT inbox_id FROM keeper_inboxes WHERE alias = ?"
    ).get("beta")!.inbox_id;

    // Designate both keepers on rooms and saved sets, add approval request rows and queued deliveries.
    service.setRoomKeeper({ room_id: roomA, agent_id: OPERATOR, alias: "alpha" });
    service.setRoomKeeper({ room_id: roomB, agent_id: OPERATOR, alias: "beta" });
    service.setSetKeeper({ set_name: "set-a", agent_id: OPERATOR, alias: "alpha" });
    service.setSetKeeper({ set_name: "set-b", agent_id: OPERATOR, alias: "beta" });
    service.db.prepare(`INSERT INTO keeper_automatic_approval_requests (room_id, host_id, harness_session_id, status)
      VALUES (?, ?, ?, 'approved'), (?, ?, ?, 'approved')`).run(roomA, HOST, "harness:alpha", roomB, HOST, "harness:beta");
    service.db.prepare(`INSERT INTO set_keeper_automatic_requests (set_name, host_id, harness_session_id, roster_hash, status)
      VALUES ('set-a', ?, ?, 'hash-a', 'approved'), ('set-b', ?, ?, 'hash-b', 'approved')`).run(HOST, "harness:alpha", HOST, "harness:beta");
    const blockerA = service.addBlocker({ room_id: roomA, agent_id: "claude:a", body: "Question for alpha?" });
    const blockerB = service.addBlocker({ room_id: roomB, agent_id: "claude:b", body: "Question for beta?" });
    const waitA = service.recordKeeperBlockerWait({
      room_id: roomA,
      blocker_id: blockerA.blocker_id,
      agent_id: OPERATOR,
      is_operator: true,
      asked_operator: true,
      until: "1h",
      reason: "Alpha private wait"
    });
    const waitB = service.recordKeeperBlockerWait({
      room_id: roomB,
      blocker_id: blockerB.blocker_id,
      agent_id: OPERATOR,
      is_operator: true,
      asked_operator: true,
      until: "1h",
      reason: "Beta private wait"
    });
    expect(waitA.wait_id).toBeGreaterThan(0);
    expect(waitB.wait_id).toBeGreaterThan(0);

    // Seed overdue-blocker checks (including an acknowledged alpha check) for both alpha and beta.
    const epochA = service.db.prepare<[string], { designation_epoch: string }>(
      "SELECT designation_epoch FROM room_keepers WHERE room_id = ?"
    ).get(roomA)!.designation_epoch;
    const epochB = service.db.prepare<[string], { designation_epoch: string }>(
      "SELECT designation_epoch FROM room_keepers WHERE room_id = ?"
    ).get(roomB)!.designation_epoch;
    service.db.prepare(`INSERT INTO keeper_blocker_checks
      (room_id, blocker_id, designation_epoch, check_kind, wait_id, token,
       inbox_id, agent_id, harness_session_id, host_id, transport,
       status, due_at, claimed_at, attempted_at, acknowledged_at)
      VALUES
        (?, ?, ?, 'initial_overdue', 0, 'chk-alpha', ?, 'codex:alpha', 'harness:alpha', ?, 'codex_queue', 'queued', ?, ?, ?, ?),
        (?, ?, ?, 'initial_overdue', 0, 'chk-beta', ?, 'codex:beta', 'harness:beta', ?, 'codex_queue', 'queued', ?, ?, ?, NULL)`)
      .run(
        roomA, Number(blockerA.blocker_id.slice(1)), epochA, alphaInboxId, HOST, now.toISOString(), now.toISOString(), now.toISOString(), now.toISOString(),
        roomB, Number(blockerB.blocker_id.slice(1)), epochB, betaInboxId, HOST, now.toISOString(), now.toISOString(), now.toISOString()
      );

    await service.messageKeeper({ alias: "alpha", agent_id: OPERATOR, body: "Private question to alpha?" });
    await service.messageKeeper({ alias: "beta", agent_id: OPERATOR, body: "Private question to beta?" });

    // Also plant pre-existing orphaned keeper_deliveries rows for a long-gone inbox_id,
    // including a stuck `dispatching` row left behind by a crashed dispatcher.
    service.db.prepare(`INSERT INTO keeper_deliveries
      (event_seq, token, room_id, inbox_id, agent_id, harness_session_id, host_id, transport, status)
      VALUES
        (999998, 'tok-orphan-failed', ?, 'gone-inbox', 'codex:gone', 'harness:gone', ?, 'codex_queue', 'failed'),
        (999999, 'tok-orphan-dispatching', ?, 'gone-inbox', 'codex:gone', 'harness:gone', ?, 'codex_queue', 'dispatching')`)
      .run(roomA, HOST, roomA, HOST);

    // Plant a real reviewed closure for each owner. Removing alpha must cascade
    // through its delivery without losing beta's durable review.
    for (const [alias, pid, room_id] of [["alpha", 4001, roomA], ["beta", 4002, roomB]] as const) {
      const actor = { room_id, agent_id: OPERATOR };
      const goal = service.addGoal({ ...actor, brief: "Review", completion_criterion: "Verified" });
      const seq = service.closeGoal({ ...actor, goal_id: goal.goal_id, status: "done", evidence: "Verified" }).closure_event_seq!;
      service.db.prepare(`UPDATE keeper_deliveries SET status='failed', error='keeper_process_unverified',
        recovery_provenance='legacy', auto_rearm_eligible=0 WHERE event_seq=?`).run(seq);
      const caller = { agent_id: `codex:${alias}`, process_metadata: endpoint(alias, pid) };
      service.keeperNotice(caller, seq, service.keeperNotice(caller, seq).fingerprint);
    }

    const inboxTables = tablesWithColumn(service.db, "inbox_id");
    expect(inboxTables).toEqual(expect.arrayContaining([
      "keeper_inboxes", "room_keepers", "set_keepers", "keeper_deliveries",
      "keeper_conversation_messages", "keeper_blocker_waits", "keeper_blocker_checks", "keeper_notice_reviews"
    ]));

    expect(service.unregisterKeeper({ alias: "alpha", agent_id: OPERATOR })).toBe(true);
    // Run one maintenance pass so pre-existing orphaned deliveries are swept too.
    now = new Date(now.getTime() + 5_000);
    service.listRooms();

    for (const table of inboxTables) {
      expect(countMatching(service.db, table, "inbox_id", alphaInboxId), `table ${table} retained alpha inbox_id`).toBe(0);
      expect(countMatching(service.db, table, "inbox_id", betaInboxId), `table ${table} lost beta inbox_id`).toBeGreaterThan(0);
    }
    expect(countMatching(service.db, "keeper_deliveries", "inbox_id", "gone-inbox")).toBe(0);
    expect(service.db.prepare("SELECT COUNT(*) AS count FROM keeper_automatic_approval_requests WHERE harness_session_id = ?")
      .get("harness:alpha")).toEqual({ count: 0 });
    expect(service.db.prepare("SELECT COUNT(*) AS count FROM set_keeper_automatic_requests WHERE harness_session_id = ?")
      .get("harness:alpha")).toEqual({ count: 0 });
    expect(service.db.prepare("SELECT COUNT(*) AS count FROM keeper_automatic_approval_requests WHERE harness_session_id = ?")
      .get("harness:beta")).toEqual({ count: 1 });
    expect(service.db.prepare("SELECT COUNT(*) AS count FROM set_keeper_automatic_requests WHERE harness_session_id = ?")
      .get("harness:beta")).toEqual({ count: 1 });
  });

  test("worker owner: removing a worker clears every worker_id table in server.sqlite and maintenance prunes dead managed memberships and guards in rooms.sqlite", async () => {
    const dir = makeTempDir("tt-gc-worker-");
    const store = new ServerStore(serverDatabasePath(path.join(dir, "server")));
    stores.push(store);

    const spec = (worker_id: string): WorkerSpec => ({
      worker_id,
      harness: "claude",
      cwd: dir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    });
    const at = "2026-03-01T12:00:00.000Z";
    for (const id of ["w1", "w2"]) {
      store.addWorker(spec(id), OPERATOR, at);
      store.recordGeneration({
        worker_id: id,
        generation: 1,
        pid: id === "w1" ? 5001 : 5002,
        process_started_at: "Mon Mar  1 12:00:00 2026",
        pgid: 5000,
        session_id: `sess-${id}`,
        state: "idle",
        started_at: at
      });
      expect(store.claimWorkerRead(id, 1, `sess-${id}`, "proof-hash")).toBe(true);
      store.claimBootstrap(id, `sess-${id}`, `boot-${id}`, 1, at);
      store.journalInput({ input_id: `inp-${id}`, worker_id: id, generation: 1, mode: "start_turn", source: "native", created_at: at });
      store.recordCrash(id, at);
      store.recordApproval({ approval_id: `app-${id}`, worker_id: id, generation: 1, native_request_id: "req-1",
        tool: "Bash", summary: "echo hi", detail: "echo hi", requested_at: at });
      store.createControlRequest({ request_id: `ctrl-${id}`, worker_id: id, kind: "interrupt", actor: OPERATOR, created_at: at });
      store.recordKeeperRemote(id, `keeper-${id}`, 1, at, null);
      store.endGeneration(id, 1, at, { code: 0, signal: null });
    }
    // Settings batch rows: worker-owned model items for w1, w2, and orphaned w-old, plus a room-scoped role item (worker_id NULL).
    store.db.prepare(`INSERT INTO settings_batches (operation_id, actor, payload_hash, status, total_targets, created_at, updated_at)
      VALUES ('op-gc-1', ?, 'hash-gc-1', 'active', 4, ?, ?)`).run(OPERATOR, at, at);
    for (const id of ["w1", "w2", "w-old"]) {
      store.db.prepare(`INSERT INTO settings_batch_items
        (operation_id, item_key, kind, worker_id, room_id, confirmation, payload_json, status, timing, error, updated_at)
        VALUES ('op-gc-1', ?, 'model', ?, NULL, ?, '{}', 'queued', 'next_turn', NULL, ?)`)
        .run(`model:${id}`, id, `conf-${id}`, at);
    }
    store.db.prepare(`INSERT INTO settings_batch_items
      (operation_id, item_key, kind, worker_id, room_id, confirmation, payload_json, status, timing, error, updated_at)
      VALUES ('op-gc-1', 'role:r-gc', 'role', NULL, 'r-gc', NULL, '{}', 'applied', NULL, NULL, ?)`).run(at);
    // Pre-existing orphaned rows for a previously deleted worker.
    store.db.prepare("INSERT INTO crashes (worker_id, at) VALUES ('w-old', ?)").run(at);
    store.db.prepare(`INSERT INTO inputs (input_id, worker_id, generation, mode, source, state, created_at, updated_at)
      VALUES ('inp-old', 'w-old', 1, 'start_turn', 'native', 'completed', ?, ?)`).run(at, at);
    store.db.prepare(`INSERT INTO approvals (approval_id, worker_id, generation, native_request_id, tool, summary, status, requested_at)
      VALUES ('app-old', 'w-old', 1, 'r', 'Bash', 'x', 'denied', ?)`).run(at);
    store.audit(at, OPERATOR, "stop", "w-old");

    const workerTables = tablesWithColumn(store.db, "worker_id");
    expect(workerTables).toEqual(expect.arrayContaining([
      "workers", "generations", "bootstrap_sessions", "crashes", "inputs", "approvals", "control_requests", "audit",
      "keeper_sessions", "worker_read_proofs", "settings_batch_items"
    ]));

    expect(store.removeWorker("w1")).toBe(true);
    expect(store.pruneOrphanedWorkerRecords()).toBe(5);

    for (const table of workerTables) {
      expect(countMatching(store.db, table, "worker_id", "w1"), `server table ${table} retained w1`).toBe(0);
      expect(countMatching(store.db, table, "worker_id", "w-old"), `server table ${table} retained w-old`).toBe(0);
      expect(countMatching(store.db, table, "worker_id", "w2"), `server table ${table} lost w2`).toBeGreaterThan(0);
    }
    // Room-scoped role batch items have worker_id = NULL and survive worker deletion and orphan pruning.
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM settings_batch_items WHERE kind = 'role' AND room_id = 'r-gc'").get())
      .toEqual({ count: 1 });

    // Managed memberships and guards in rooms.sqlite: dead departed/released rows purge, live ones stay.
    const ws = path.join(dir, "repo");
    fs.mkdirSync(ws);
    const deadPids = new Set<number>([6001, 7001]);
    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      processLivenessChecker: (target) => deadPids.has(target.pid ?? target.harness_pid ?? 0) ? "gone" : "alive"
    });
    services.push(service);

    const liveMeta = (pid: number, session: string) => ({
      harness_name: "claude",
      harness_session_id: session,
      harness_host_id: HOST,
      harness_pid: pid,
      harness_process_started_at: "Mon Mar  1 12:00:00 2026"
    });
    const { room_id } = service.joinPath({ context_path: ws, agent_id: "claude:w1", process_metadata: liveMeta(6001, "harness:s1") });
    service.joinPath({ context_path: ws, agent_id: "claude:w2", process_metadata: liveMeta(6002, "harness:s2") });

    recordManagedMembership(service.db, {
      host_id: HOST, address: "/tmp/s.sock#w1@1", secret: "sec-1", harness_session_id: "harness:s1", room_id, agent_id: "claude:w1"
    });
    recordManagedMembership(service.db, {
      host_id: HOST, address: "/tmp/s.sock#w2@1", secret: "sec-2", harness_session_id: "harness:s2", room_id, agent_id: "claude:w2"
    });
    const claim = await service.waitForTurn({ room_id, agent_id: "claude:w1", max_wait_ms: 0 });
    expect(claim.status).toBe("your_turn");
    if (claim.status !== "your_turn") throw new Error("expected your_turn");
    recordManagedGuard(service.db, {
      host_id: HOST, address: "/tmp/s.sock#w1@1", secret: "sec-1", lease_id: claim.lease_id,
      pid: 7001, process_started_at: "Mon Mar  1 12:00:00 2026", room_id, agent_id: "claude:w1"
    });
    service.releaseStick({
      room_id,
      agent_id: "claude:w1",
      lease_id: claim.lease_id,
      expected_turn_id: claim.turn_id,
      handoff: { status: "done", next_action: "next" }
    });
    const claim2 = await service.waitForTurn({ room_id, agent_id: "claude:w2", max_wait_ms: 0 });
    expect(claim2.status).toBe("your_turn");
    if (claim2.status !== "your_turn") throw new Error("expected your_turn");
    recordManagedGuard(service.db, {
      host_id: HOST, address: "/tmp/s.sock#w2@1", secret: "sec-2", lease_id: claim2.lease_id,
      pid: 7002, process_started_at: "Mon Mar  1 12:00:00 2026", room_id, agent_id: "claude:w2"
    });

    recordManagedDeparture(service.db, room_id, "claude:w1", "room_removed", at);
    service.listRooms();

    expect(service.db.prepare("SELECT agent_id FROM managed_room_memberships ORDER BY agent_id").all())
      .toEqual([{ agent_id: "claude:w2" }]);
    expect(service.db.prepare("SELECT agent_id FROM managed_room_guards ORDER BY agent_id").all())
      .toEqual([{ agent_id: "claude:w2" }]);
  });

  test("saved set owner: removing a set with no remaining live rooms removes every set-owned row across sqlite_master and preserves active two-phase links until the room dies", () => {
    const dir = makeTempDir("tt-gc-set-");
    const wsA1 = path.join(dir, "alpha-1");
    const wsA2 = path.join(dir, "alpha-2");
    const wsB = path.join(dir, "beta-1");
    fs.mkdirSync(wsA1);
    fs.mkdirSync(wsA2);
    fs.mkdirSync(wsB);

    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      hostId: HOST,
      processLivenessChecker: () => "alive"
    });
    services.push(service);

    const roomA1 = service.joinPath({ context_path: wsA1, agent_id: "claude:a1" }).room_id;
    const roomA2 = service.joinPath({ context_path: wsA2, agent_id: "claude:a2" }).room_id;
    const roomB = service.joinPath({ context_path: wsB, agent_id: "claude:b1" }).room_id;

    service.saveRoomSet({ name: "alpha", members: [{ canonical_path: wsA1, room_id: roomA1 }, { canonical_path: wsA2, room_id: roomA2 }] });
    service.saveRoomSet({ name: "beta", members: [{ canonical_path: wsB, room_id: roomB }] });

    service.registerKeeper({
      alias: "keeper1",
      agent_id: "codex:k1",
      endpoint: {
        transport: "codex_queue", address: "k1", secret: null, harness_session_id: "harness:k1",
        host_id: HOST, pid: 8001, process_started_at: "Mon Mar  1 12:00:00 2026"
      }
    });
    service.setSetKeeper({ set_name: "alpha", agent_id: OPERATOR, alias: "keeper1" });
    service.setSetKeeper({ set_name: "beta", agent_id: OPERATOR, alias: "keeper1" });
    service.db.prepare(`INSERT INTO set_keeper_automatic_requests (set_name, host_id, harness_session_id, roster_hash, status)
      VALUES ('alpha', ?, 'harness:k1', 'h1', 'approved'), ('beta', ?, 'harness:k1', 'h2', 'approved')`).run(HOST, HOST);

    const sgAlpha = service.addSetGoal({ set_name: "alpha", agent_id: OPERATOR, brief: "Ship alpha", completion_criterion: "Done" });
    const sgBeta = service.addSetGoal({ set_name: "beta", agent_id: OPERATOR, brief: "Ship beta", completion_criterion: "Done" });
    service.addGoal({ room_id: roomA1, agent_id: OPERATOR, brief: "A1 work", completion_criterion: "Done", set_goal_id: sgAlpha.goal_id });
    service.addGoal({ room_id: roomA2, agent_id: OPERATOR, brief: "A2 work", completion_criterion: "Done", set_goal_id: sgAlpha.goal_id });
    service.addGoal({ room_id: roomB, agent_id: OPERATOR, brief: "B work", completion_criterion: "Done", set_goal_id: sgBeta.goal_id });

    service.closeGoal({ room_id: roomA1, agent_id: OPERATOR, goal_id: "G1", status: "done", evidence: "done" });
    service.closeGoal({ room_id: roomA2, agent_id: OPERATOR, goal_id: "G1", status: "done", evidence: "done" });
    service.closeSetGoal({ goal_id: sgAlpha.goal_id, agent_id: OPERATOR, status: "done", evidence: "alpha shipped" });

    // Deliver/ack the set keeper's goal-closed notices so undelivered keeper work does not pin roomA1/roomA2.
    service.db.prepare("UPDATE keeper_deliveries SET status = 'queued', acknowledged_at = '2026-03-01T12:00:00.000Z'").run();

    // Deleting roomA1 archives its linked goal into set_goal_child_archive.
    expect(service.leaveRoom({ room_id: roomA1, agent_id: "claude:a1" }).status).toBe("room_deleted");
    expect(countMatching(service.db, "set_goal_child_archive", "set_goal_id", 1)).toBe(1);

    // Removing alpha while roomA2 still lives preserves SG1 (two-phase contract).
    expect(service.removeRoomSet("alpha")).toBe(true);
    expect(service.getSetGoal({ goal_id: sgAlpha.goal_id }).set_removed_at).not.toBeNull();

    // Once roomA2 is also deleted, SG1 has zero live room goals, so both archive and set_goals are cleaned.
    expect(service.leaveRoom({ room_id: roomA2, agent_id: "claude:a2" }).status).toBe("room_deleted");

    const setNameTables = tablesWithColumn(service.db, "set_name");
    expect(setNameTables).toEqual(expect.arrayContaining([
      "room_set_members", "set_keepers", "set_keeper_automatic_requests", "set_goals"
    ]));
    for (const table of setNameTables) {
      expect(countMatching(service.db, table, "set_name", "alpha"), `table ${table} retained alpha`).toBe(0);
      expect(countMatching(service.db, table, "set_name", "beta"), `table ${table} lost beta`).toBeGreaterThan(0);
    }
    expect(countMatching(service.db, "room_sets", "name", "alpha")).toBe(0);
    expect(countMatching(service.db, "room_sets", "name", "beta")).toBe(1);
    for (const table of tablesWithColumn(service.db, "set_goal_id")) {
      expect(countMatching(service.db, table, "set_goal_id", 1), `table ${table} retained removed SG1`).toBe(0);
    }
    expect(countMatching(service.db, "set_goals", "id", 2)).toBe(1);
  });

  test("handoff snapshots: active snapshot survives room deletion while retired snapshots and their stories/reads are pruned", () => {
    const dir = makeTempDir("tt-gc-handoff-");
    const ws = path.join(dir, "repo");
    fs.mkdirSync(ws);
    enableRoomHandoff(ws);

    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      hostId: HOST,
      processLivenessChecker: () => "alive"
    });
    services.push(service);

    const { room_id } = service.joinPath({ context_path: ws, agent_id: "claude:a" });
    const s1 = service.startRoomHandoff(room_id, OPERATOR);
    service.addRoomHandoffStory(room_id, "claude:a", "Story 1");
    service.readRoomHandoff(room_id, "claude:a", s1.snapshot_id);

    const s2 = service.startRoomHandoff(room_id, OPERATOR);
    service.addRoomHandoffStory(room_id, "claude:a", "Story 2");
    service.readRoomHandoff(room_id, "claude:a", s2.snapshot_id);

    // Starting s3 retires s2 and prunes the older superseded retired snapshot s1 (plus its stories & reads).
    const s3 = service.startRoomHandoff(room_id, OPERATOR);
    service.addRoomHandoffStory(room_id, "claude:a", "Story 3");
    expect(service.db.prepare("SELECT snapshot_id, retired FROM room_handoff_snapshots ORDER BY rowid").all()).toEqual([
      { snapshot_id: s2.snapshot_id, retired: 1 },
      { snapshot_id: s3.snapshot_id, retired: 0 }
    ]);
    expect(countMatching(service.db, "room_handoff_stories", "snapshot_id", s1.snapshot_id)).toBe(0);
    expect(countMatching(service.db, "room_handoff_reads", "snapshot_id", s1.snapshot_id)).toBe(0);

    // Deleting the room drops the retired snapshot s2 immediately, while keeping active s3 for a restart/move.
    expect(service.leaveRoom({ room_id, agent_id: "claude:a" }).status).toBe("room_deleted");
    expect(service.db.prepare("SELECT snapshot_id, retired FROM room_handoff_snapshots ORDER BY rowid").all()).toEqual([
      { snapshot_id: s3.snapshot_id, retired: 0 }
    ]);
    expect(countMatching(service.db, "room_handoff_stories", "snapshot_id", s2.snapshot_id)).toBe(0);
    expect(countMatching(service.db, "room_handoff_reads", "snapshot_id", s2.snapshot_id)).toBe(0);
  });

  test("attachments: room deletion respects draft grace for same-hash drafts, protects sends, and maintenance sweeps aged unreferenced copies", () => {
    const dir = makeTempDir("tt-gc-attachments-");
    const dataDir = path.join(dir, "data");
    const wsA = path.join(dir, "room-a");
    const wsB = path.join(dir, "room-b");
    fs.mkdirSync(wsA);
    fs.mkdirSync(wsB);

    let now = new Date("2026-03-01T12:00:00Z");
    const service = new TalkingStickService({
      dataDir,
      now: () => now,
      processLivenessChecker: () => "alive"
    });
    services.push(service);

    const roomA = service.joinPath({ context_path: wsA, agent_id: "claude:a" }).room_id;
    const roomB = service.joinPath({ context_path: wsB, agent_id: "claude:b" }).room_id;

    // Same-hash draft case: send X in A, stage identical bytes as an unsent draft in B,
    // then delete A. The draft in B must still send cleanly.
    const sameInA = storeAttachment(PNG_OTHER, { dataDir, name: "same-a.png" });
    const shared = storeAttachment(PNG_1X1, { dataDir, name: "shared.png" });
    service.sendMessage({ room_id: roomA, agent_id: "claude:a", body: "with x", attachments: [shared, sameInA] });
    service.sendMessage({ room_id: roomB, agent_id: "claude:b", body: "shared only", attachments: [shared] });
    const draftInB = storeAttachment(PNG_OTHER, { dataDir, name: "same-b.png" });
    fs.utimesSync(draftInB.path, now, now);

    expect(service.leaveRoom({ room_id: roomA, agent_id: "claude:a" }).status).toBe("room_deleted");
    expect(fs.existsSync(draftInB.path)).toBe(true);
    expect(() => service.sendMessage({ room_id: roomB, agent_id: "claude:b", body: "draft sent", attachments: [draftInB] })).not.toThrow();

    // Now delete roomB so both shared and sameInA/draftInB become unreferenced,
    // plus verify an aged (> grace) unreferenced file is swept while freshly staged drafts survive.
    const freshDraft = storeAttachment(PNG_OTHER, { dataDir, name: "fresh-draft.png" });
    fs.utimesSync(freshDraft.path, now, now);
    expect(service.leaveRoom({ room_id: roomB, agent_id: "claude:b" }).status).toBe("room_deleted");
    // Still inside the draft grace window: nothing unlinked yet.
    service.listRooms();
    expect(fs.existsSync(shared.path)).toBe(true);
    expect(fs.existsSync(freshDraft.path)).toBe(true);

    // Advance past the grace window: both unreferenced files are swept under the write lock.
    now = new Date(now.getTime() + DEFAULT_ATTACHMENT_ORPHAN_GRACE_MS + 60_000);
    service.listRooms();
    expect(fs.existsSync(shared.path)).toBe(false);
    expect(fs.existsSync(freshDraft.path)).toBe(false);
    expect(fs.readdirSync(attachmentsDir(dataDir))).toEqual([]);

    // Re-sending an aged (> grace) draft file succeeds because sendMessage validates
    // and refreshes mtime before maintenance runs.
    const roomC = service.joinPath({ context_path: wsA, agent_id: "claude:c" }).room_id;
    const agedDraft = storeAttachment(PNG_1X1, { dataDir, name: "aged-draft.png" });
    const oldTime = new Date(now.getTime() - DEFAULT_ATTACHMENT_ORPHAN_GRACE_MS - 60_000);
    fs.utimesSync(agedDraft.path, oldTime, oldTime);
    expect(() => service.sendMessage({ room_id: roomC, agent_id: "claude:c", body: "aged send", attachments: [agedDraft] })).not.toThrow();
    expect(fs.existsSync(agedDraft.path)).toBe(true);
  });

  test("managed orphan scans advance across non-deletable live batches without starvation, and daemon ticks drain large server.sqlite backlogs", async () => {
    const dir = makeTempDir("tt-gc-batches-");
    const ws = path.join(dir, "repo");
    fs.mkdirSync(ws);
    const deadPids = new Set<number>([99901, 99902]);
    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      processLivenessChecker: (target) => deadPids.has(target.pid ?? target.harness_pid ?? 0) ? "gone" : "alive"
    });
    services.push(service);

    const { room_id } = service.joinPath({ context_path: ws, agent_id: "claude:anchor" });
    const at = "2026-03-01T12:00:00.000Z";
    const insertMembership = service.db.prepare(`INSERT INTO managed_room_memberships
      (host_id, address, token_hash, session_id, pid, process_started_at, room_id, agent_id, departure, departed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'room_removed', ?)`);
    const insertGuard = service.db.prepare(`INSERT INTO managed_room_guards
      (host_id, address, token_hash, room_id, agent_id, lease_id, pid, process_started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

    // 52 live departed rows ahead of 1 dead orphan row (batch size is 50).
    for (let i = 1; i <= 52; i++) {
      insertMembership.run(HOST, `/tmp/s.sock#live-${i}@1`, `tok-${i}`, `harness:s-${i}`, 20000 + i, "Mon Mar  1 12:00:00 2026", room_id, `claude:live-${i}`, at);
      insertGuard.run(HOST, `/tmp/s.sock#live-${i}@1`, `tok-${i}`, room_id, `claude:live-${i}`, `old-lease-${i}`, 30000 + i, "Mon Mar  1 12:00:00 2026");
    }
    insertMembership.run(HOST, "/tmp/s.sock#dead@1", "tok-dead", "harness:s-dead", 99901, "Mon Mar  1 12:00:00 2026", room_id, "claude:dead", at);
    insertGuard.run(HOST, "/tmp/s.sock#dead@1", "tok-dead", room_id, "claude:dead", "old-lease-dead", 99902, "Mon Mar  1 12:00:00 2026");

    // Pass 1..2 across separate TalkingStickService connections (CLI invocations) must
    // persist scan progress in gc_cursors and reach row 53 without starving.
    service.close();
    services.pop();
    const runCliPass = () => {
      const cli = new TalkingStickService({
        dataDir: path.join(dir, "data"),
        processLivenessChecker: (target) => deadPids.has(target.pid ?? target.harness_pid ?? 0) ? "gone" : "alive"
      });
      try {
        cli.listRooms();
      } finally {
        cli.close();
      }
    };
    runCliPass();
    runCliPass();

    const verify = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      processLivenessChecker: (target) => deadPids.has(target.pid ?? target.harness_pid ?? 0) ? "gone" : "alive"
    });
    services.push(verify);
    expect(verify.db.prepare("SELECT agent_id FROM managed_room_memberships WHERE agent_id = 'claude:dead'").get()).toBeUndefined();
    expect(verify.db.prepare("SELECT agent_id FROM managed_room_guards WHERE agent_id = 'claude:dead'").get()).toBeUndefined();
    expect(verify.db.prepare("SELECT COUNT(*) AS count FROM managed_room_memberships").get()).toEqual({ count: 52 });
    expect(verify.db.prepare("SELECT COUNT(*) AS count FROM managed_room_guards").get()).toEqual({ count: 52 });
    expect(verify.db.prepare("SELECT * FROM gc_cursors").all()).toEqual([]);

    // Server daemon drains > 50 pre-existing orphan worker rows across startup + ticks.
    const store = new ServerStore(serverDatabasePath(path.join(dir, "server")));
    stores.push(store);
    const insertCrash = store.db.prepare("INSERT INTO crashes (worker_id, at) VALUES ('gone-worker', ?)");
    store.transaction(() => {
      for (let i = 0; i < 120; i++) insertCrash.run(at);
    });
    const daemon = new Server({ store, adapters: {}, processLiveness: () => "gone" });
    daemon.reconcileStartup();
    expect(countMatching(store.db, "crashes", "worker_id", "gone-worker")).toBe(70);
    await daemon.tick();
    expect(countMatching(store.db, "crashes", "worker_id", "gone-worker")).toBe(20);
    await daemon.tick();
    expect(countMatching(store.db, "crashes", "worker_id", "gone-worker")).toBe(0);
  });

  test("attachments: process-lifetime lock serializes storeAttachment with aged-file unlinking, survives SIGKILL, and never steals a paused live holder", async () => {
    const dir = makeTempDir("tt-gc-att-lock-");
    const dataDir = path.join(dir, "data");
    const ws = path.join(dir, "room");
    fs.mkdirSync(ws);

    const nowMs = Date.parse("2026-03-01T12:00:00Z");
    const aged = storeAttachment(PNG_OTHER, { dataDir, name: "aged.png" });
    const oldTime = new Date(nowMs - DEFAULT_ATTACHMENT_ORPHAN_GRACE_MS - 60_000);
    fs.utimesSync(aged.path, oldTime, oldTime);

    const lockPath = attachmentLockPath(dataDir);
    const isAttachmentLockHeld = () => {
      const probe = openSqlite(lockPath, { timeout: 0 });
      try {
        probe.exec("BEGIN IMMEDIATE");
        probe.exec("ROLLBACK");
        return false;
      } catch (error) {
        if (isSqliteBusy(error)) return true;
        throw error;
      } finally {
        probe.close();
      }
    };

    const spawnLockHolder = (script: string, args: string[]) => {
      const child = spawn(process.execPath, ["-e", `
        const openLock = (file) => {
          try {
            const BetterSqlite3 = require("better-sqlite3");
            return new BetterSqlite3(file, { timeout: 5000 });
          } catch {
            const { DatabaseSync } = require("node:sqlite");
            return new DatabaseSync(file, { timeout: 5000 });
          }
        };
        ${script}
      `, ...args], { stdio: ["pipe", "pipe", "inherit"] });
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout!.once("data", () => resolve());
        child.once("exit", (code) => reject(new Error(`lock holder exited before ready (code=${code})`)));
      });
      return { child, closed, ready };
    };

    // 1. Sweeper holds the OS lock before lstatSync and keeps holding it through unlinkSync.
    let lockHeldAtStat = false;
    let lockHeldAtUnlink = false;
    const origLstat = fs.lstatSync;
    const origUnlink = fs.unlinkSync;
    const lstatSpy = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
      if (String(args[0]) === aged.path) lockHeldAtStat = isAttachmentLockHeld();
      return origLstat(...(args as Parameters<typeof fs.lstatSync>));
    });
    const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((...args) => {
      if (String(args[0]) === aged.path) lockHeldAtUnlink = isAttachmentLockHeld();
      return origUnlink(...(args as Parameters<typeof fs.unlinkSync>));
    });
    try {
      expect(unlinkAgedUnreferencedAttachments(dataDir, [path.basename(aged.path)], new Set(), { nowMs }))
        .toEqual([path.basename(aged.path)]);
    } finally {
      lstatSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
    expect(lockHeldAtStat).toBe(true);
    expect(lockHeldAtUnlink).toBe(true);
    expect(isAttachmentLockHeld()).toBe(false);

    // 2. Cross-process interleaving: sweeper skips while a live process holds the lock;
    //    storeAttachment waits until the holder unlinks aged2 and releases, then writes a fresh copy.
    const aged2 = storeAttachment(PNG_OTHER, { dataDir, name: "aged2.png" });
    fs.utimesSync(aged2.path, oldTime, oldTime);
    const holder = spawnLockHolder(`
      const fs = require("node:fs");
      const db = openLock(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("ready\\n");
      process.stdin.resume();
      process.stdin.once("data", () => {
        setTimeout(() => {
          try { fs.unlinkSync(process.argv[2]); } catch {}
          db.exec("ROLLBACK");
          db.close();
          process.exit(0);
        }, 200);
      });
    `, [lockPath, aged2.path]);
    try {
      await holder.ready;
      expect(unlinkAgedUnreferencedAttachments(dataDir, [path.basename(aged2.path)], new Set(), { nowMs })).toEqual([]);
      holder.child.stdin!.write("go\n");
      const restaged = storeAttachment(PNG_OTHER, { dataDir, name: "restaged.png" });
      expect(fs.existsSync(restaged.path)).toBe(true);
      expect(fs.statSync(restaged.path).mtimeMs).toBeGreaterThan(oldTime.getTime());
      const service = new TalkingStickService({ dataDir, processLivenessChecker: () => "alive" });
      services.push(service);
      const { room_id } = service.joinPath({ context_path: ws, agent_id: "claude:a" });
      expect(() => service.sendMessage({ room_id, agent_id: "claude:a", body: "sent", attachments: [restaged] })).not.toThrow();
    } finally {
      holder.child.stdin?.end();
      if (holder.child.exitCode === null) holder.child.kill();
      await holder.closed;
    }

    // 3. SIGKILL while holding the lock releases it immediately via the OS kernel (no stale lock or reaper).
    const crashed = spawnLockHolder(`
      const db = openLock(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("ready\\n");
      setTimeout(() => {}, 30000);
    `, [lockPath]);
    try {
      await crashed.ready;
      expect(isAttachmentLockHeld()).toBe(true);
      crashed.child.kill("SIGKILL");
      await crashed.closed;
    } finally {
      if (crashed.child.exitCode === null) crashed.child.kill("SIGKILL");
      await crashed.closed;
    }
    expect(isAttachmentLockHeld()).toBe(false);
    const afterCrash = storeAttachment(PNG_1X1, { dataDir, name: "after-crash.png" });
    expect(fs.existsSync(afterCrash.path)).toBe(true);
    fs.utimesSync(afterCrash.path, oldTime, oldTime);
    expect(unlinkAgedUnreferencedAttachments(dataDir, [path.basename(afterCrash.path)], new Set(), { nowMs }))
      .toEqual([path.basename(afterCrash.path)]);

    // 4. A live holder paused longer than lockTimeoutMs is never stolen or overwritten;
    //    waiters fail cleanly with SQLITE_BUSY until the holder releases.
    const paused = spawnLockHolder(`
      const db = openLock(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("ready\\n");
      process.stdin.resume();
      process.stdin.once("data", () => {
        db.exec("ROLLBACK");
        db.close();
        process.exit(0);
      });
    `, [lockPath]);
    try {
      await paused.ready;
      let busyError: unknown;
      try {
        storeAttachment(PNG_1X1, { dataDir, name: "while-paused.png", lockTimeoutMs: 120 });
      } catch (error) {
        busyError = error;
      }
      expect(isSqliteBusy(busyError)).toBe(true);
      // Paused holder still owns the lock exclusively after the waiter timed out.
      expect(isAttachmentLockHeld()).toBe(true);
      paused.child.stdin!.write("release\n");
      await paused.closed;
      expect(isAttachmentLockHeld()).toBe(false);
      const afterRelease = storeAttachment(PNG_1X1, { dataDir, name: "after-release.png" });
      expect(fs.existsSync(afterRelease.path)).toBe(true);
    } finally {
      paused.child.stdin?.end();
      if (paused.child.exitCode === null) paused.child.kill();
      await paused.closed;
    }
  });

  test("orphan cleanup defers cleanly when invoked inside an active SQLite transaction", () => {
    const dir = makeTempDir("tt-gc-nested-tx-");
    const ws = path.join(dir, "room");
    fs.mkdirSync(ws);
    const service = new TalkingStickService({
      dataDir: path.join(dir, "data"),
      processLivenessChecker: () => "alive"
    });
    services.push(service);
    const { room_id } = service.joinPath({ context_path: ws, agent_id: "claude:a" });
    service.db.prepare("BEGIN IMMEDIATE").run();
    try {
      expect(() => service.getRoomState({ room_id })).not.toThrow();
    } finally {
      service.db.prepare("ROLLBACK").run();
    }
  });
});
