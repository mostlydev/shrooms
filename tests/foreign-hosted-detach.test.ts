import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runCli } from "../src/cli-main.js";
import { TalkingStickCommands } from "../src/commands.js";
import { resolveDatabasePath } from "../src/db.js";
import { deriveHumanCliIdentity } from "../src/identity.js";
import { buildPortalSnapshot, readPortalSnapshot } from "../src/portal-model.js";
import { PortalActions } from "../src/portal/actions.js";
import { readForeignHostedWorkerRecords, resolveForeignHostedMembers } from "../src/portal/foreign-hosted.js";
import { closePortalRoom, detachPortalForeignMember } from "../src/portal/room-management.js";
import { roomResolver } from "../src/seat-census.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { acquireOwnerLock } from "../src/server/daemon.js";
import { deliveryTokenHash, findWorkerGcTarget, recordManagedGuard, recordManagedMembership } from "../src/server/membership-gc.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerSnapshot } from "../src/server/snapshot.js";
import { ServerStore } from "../src/server/state.js";
import { resolveCliSessionPath, writeCliSessions } from "../src/session-store.js";
import { TalkingStickService } from "../src/service.js";
import { openSqlite } from "../src/sqlite.js";

const AT_MS = Date.now() - 5 * 60_000;
const AT = new Date(AT_MS).toISOString();
const OPERATOR = deriveHumanCliIdentity();
const HOST = os.hostname();
const LIVE_PID = process.pid;
const LIVE_STARTED = getCurrentProcessStartedAt()!.trim();
const SECRET = "synthetic-delivery-secret-value-do-not-expose";
const TOKEN_HASH = deliveryTokenHash(SECRET);
const SESSION_RAW = "sess-foreign-hosted-1";
const SESSION_ID = `harness:${SESSION_RAW}`;
const AGENT_ID = "codex:shared11";
const WORKER_ID = "w-owner-codex";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fn of cleanup.splice(0).reverse()) fn();
});

async function setupStrandedFixture(options: { removeScratchFolder?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g56-foreign-")));
  const dataDir = path.join(root, "data");
  const serverDir = path.join(root, "server");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir);
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", serverDir);
  vi.stubEnv("HOME", homeDir);
  vi.stubEnv("TT_ROOM_CLOSE_NOTICE_MS", "0");

  const ownerDir = path.join(root, "owner-room");
  const strandedDir = path.join(root, "stranded-scratch");
  fs.mkdirSync(ownerDir);
  fs.mkdirSync(strandedDir);
  fs.writeFileSync(path.join(ownerDir, "package.json"), "{}");
  fs.writeFileSync(path.join(strandedDir, "package.json"), "{}");

  const service = new TalkingStickService({ dataDir, hostId: HOST });
  cleanup.push(() => service.close());
  const commands = new TalkingStickCommands(service);

  const serverRoot = prepareServerRoot(dataDir);
  const paths = serverPaths(serverRoot.dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  const releaseLock = acquireOwnerLock(paths.lock, { pid: LIVE_PID, process_started_at: LIVE_STARTED, socket_path: paths.legacySocket }, () => "gone");
  cleanup.push(() => releaseLock());

  const socket = paths.legacySocket;
  const address = `${socket}#${WORKER_ID}@1`;
  const metadata = {
    session_kind: "harness_cli" as const,
    harness_name: "codex",
    harness_session_id: SESSION_ID,
    harness_pid: LIVE_PID,
    harness_process_started_at: LIVE_STARTED,
    host_id: HOST,
    harness_host_id: HOST
  };

  // Join shared managed worker in both owner room O and stranded room R.
  const ownerJoin = service.joinPath({ agent_id: AGENT_ID, context_path: ownerDir, process_metadata: metadata });
  const strandedJoin = service.joinPath({ agent_id: AGENT_ID, context_path: strandedDir, process_metadata: metadata });
  const ownerRoomId = ownerJoin.room_id;
  const strandedRoomId = strandedJoin.room_id;

  // Register live server worker W owned by O (never R).
  store.addWorker({
    worker_id: WORKER_ID,
    harness: "codex",
    cwd: ownerDir,
    permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" },
    env: []
  }, OPERATOR.agent_id, AT);
  store.recordGeneration({
    worker_id: WORKER_ID,
    generation: 1,
    pid: LIVE_PID,
    pgid: LIVE_PID,
    process_started_at: LIVE_STARTED,
    session_id: SESSION_RAW,
    state: "busy",
    started_at: AT,
    delivery_token_hash: TOKEN_HASH
  });
  // Queue active work on W in owner room O so we verify O stays busy and untouched.
  store.journalInput({
    input_id: "in-owner-1",
    worker_id: WORKER_ID,
    generation: 1,
    source: "room",
    mode: "start_turn",
    created_at: AT
  });

  // Record server wake endpoints and managed_room_memberships in BOTH O and R.
  const roomDb = openSqlite(resolveDatabasePath({ dataDir }), { timeout: 1000 });
  cleanup.push(() => roomDb.close());
  for (const roomId of [ownerRoomId, strandedRoomId]) {
    roomDb.prepare(`INSERT OR REPLACE INTO member_wake_endpoints
      (room_id, agent_id, transport, address, secret, harness_session_id, host_id, generation, recorded_at, wake_pending, awaiting_wait)
      VALUES (?, ?, 'server', ?, ?, ?, ?, 1, ?, 0, 0)`)
      .run(roomId, AGENT_ID, address, SECRET, SESSION_ID, HOST, AT);
    recordManagedMembership(roomDb, {
      host_id: HOST, address, secret: SECRET, harness_session_id: SESSION_ID, room_id: roomId, agent_id: AGENT_ID
    });
  }

  // Give O active stick, a managed guard for O, and an unacknowledged delivery batch in O.
  // None of O's busy state may block detaching R or be damaged by detaching R.
  const claim = await service.waitForTurn({ room_id: ownerRoomId, agent_id: AGENT_ID, max_wait_ms: 0, auto_claim: true, allow_solo_claim: true });
  expect(claim.status).toBe("your_turn");
  const ownerLeaseId = service.getRoomState({ room_id: ownerRoomId, read_only: true }).room.lease_id!;
  recordManagedGuard(roomDb, {
    host_id: HOST, address, secret: SECRET, lease_id: ownerLeaseId,
    pid: LIVE_PID, process_started_at: LIVE_STARTED, room_id: ownerRoomId, agent_id: AGENT_ID
  });
  roomDb.prepare(`INSERT INTO native_delivery_batches
    (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, created_at, source, delivery_mode)
    VALUES ('owner-batch-1', ?, ?, ?, ?, '[1]', ?, 'native', 'managed_written')`)
    .run(ownerRoomId, AGENT_ID, SESSION_ID, HOST, AT);

  // Add real history to R (message + note + goal) so reversible close/restore proves history preservation.
  service.sendMessage({ room_id: strandedRoomId, agent_id: AGENT_ID, body: "History note in stranded scratch room", process_metadata: metadata });
  service.addNote({ room_id: strandedRoomId, agent_id: AGENT_ID, body: "Preserve me on archive", process_metadata: metadata });
  service.addGoal({ room_id: strandedRoomId, agent_id: AGENT_ID, brief: "Stranded scratch goal", completion_criterion: "Preserved across archive" });

  if (options.removeScratchFolder) {
    fs.rmSync(strandedDir, { recursive: true, force: true });
  }

  return {
    root, dataDir, ownerDir, strandedDir, ownerRoomId, strandedRoomId,
    ownerRecoveryCredential: ownerJoin.recovery_credential,
    strandedRecoveryCredential: strandedJoin.recovery_credential,
    service, commands, store, roomDb, socket, address, metadata
  };
}

function captureStdout() {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
    chunks.push(String(chunk));
    return true;
  });
  return () => chunks.join("");
}

test("synthetic stranded room with vanished folder: portal member.detach frees room, keeps O/worker intact, stays GC-immune, and keeps Delete separate", async () => {
  const fx = await setupStrandedFixture({ removeScratchFolder: true });
  expect(fs.existsSync(fx.strandedDir)).toBe(false);

  const origFindAll = TalkingStickService.prototype.findAllSessionMembers;
  for (const strandedFirst of [true, false] as const) {
    const spy = vi.spyOn(TalkingStickService.prototype, "findAllSessionMembers").mockImplementation(function (this: TalkingStickService) {
      const rows = origFindAll.call(this);
      return [...rows].sort((a, b) => {
        const aRank = a.room_id === fx.strandedRoomId ? (strandedFirst ? 0 : 1) : (strandedFirst ? 1 : 0);
        const bRank = b.room_id === fx.strandedRoomId ? (strandedFirst ? 0 : 1) : (strandedFirst ? 1 : 0);
        return aRank - bRank;
      });
    });
    try {
      const orderedSnap = readPortalSnapshot(fx.dataDir);
      const orderedOwner = orderedSnap.rooms.find(r => r.id === fx.ownerRoomId)!;
      const orderedStranded = orderedSnap.rooms.find(r => r.id === fx.strandedRoomId)!;
      expect(orderedOwner.agents.find(a => a.id === AGENT_ID)).toMatchObject({ pairing: "paired", worker_id: WORKER_ID });
      expect(orderedStranded.agents.find(a => a.id === AGENT_ID)).toMatchObject({
        pairing: "foreign",
        worker_id: null,
        hosted_by: { room_id: fx.ownerRoomId, worker_id: WORKER_ID }
      });
      expect(orderedStranded.agents.find(a => a.id === AGENT_ID)!.menu.find(i => i.action === "member.detach")?.enabled).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }

  const snapshot = readPortalSnapshot(fx.dataDir);
  const serialized = JSON.stringify(snapshot);
  // Raw secrets and delivery token hashes must never leak into portal snapshots or action args.
  expect(serialized).not.toContain(SECRET);
  expect(serialized).not.toContain(TOKEN_HASH);

  const stranded = snapshot.rooms.find(r => r.id === fx.strandedRoomId)!;
  const ownerRoom = snapshot.rooms.find(r => r.id === fx.ownerRoomId)!;
  const agent = stranded.agents.find(a => a.id === AGENT_ID)!;
  expect(agent.pairing).toBe("foreign");
  expect(ownerRoom.agents.find(a => a.id === AGENT_ID)?.pairing).toBe("paired");
  const detachItem = agent.menu.find(item => item.action === "member.detach")!;
  expect(detachItem).toMatchObject({
    action: "member.detach",
    label: "Detach from room",
    enabled: true,
    args: { room_id: fx.strandedRoomId, agent_id: AGENT_ID, owner_room_id: fx.ownerRoomId }
  });
  expect(detachItem.args.fence).toMatch(/^[0-9a-f]{32}$/);
  expect(detachItem.note).toContain("owner-room");
  expect(detachItem.note).toContain(WORKER_ID);

  // Close (archive) is enabled and describes detaching from R only; permanent Delete stays disabled.
  const closeItem = stranded.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!;
  const deleteItem = stranded.management_menu.find(i => i.action === "room.close" && i.args.then === "delete")!;
  expect(closeItem.enabled).toBe(true);
  expect(closeItem.note).toContain("owner-room");
  expect(deleteItem.enabled).toBe(false);
  expect(deleteItem.reason).toBe("Detach hosted member first");

  const actions = new PortalActions(fx.dataDir, new Set(["member.detach", "room.close", "room.restore", "room.delete"]), Date.now, undefined, undefined, OPERATOR);
  cleanup.push(() => { void actions.close(); });

  // Unconfirmed detach is rejected; direct room.close then:"delete" is refused with zero notice/wake/writes.
  const unconfirmed = await actions.run("member.detach", { args: detachItem.args, request_id: "req-unconfirmed", confirmed: false });
  expect(unconfirmed.body.ok).toBe(false);
  expect([400, 409]).toContain(unconfirmed.status);
  const refusedDelete = await actions.run("room.close", { args: deleteItem.args, request_id: "req-del-refused", confirmed: true });
  expect(refusedDelete.body.ok).toBe(false);
  expect(refusedDelete.status).toBe(409);
  expect(fx.roomDb.prepare("SELECT wake_pending FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ?")
    .get(fx.strandedRoomId, AGENT_ID)).toEqual({ wake_pending: 0 });
  expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.map(m => m.agent_id)).toContain(AGENT_ID);

  // Confirmed member.detach detaches M from R ONLY.
  const ownerGuardBefore = fx.roomDb.prepare("SELECT * FROM managed_room_guards WHERE room_id = ?").all(fx.ownerRoomId);
  const ownerMembershipBefore = fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.ownerRoomId);
  const workerBefore = fx.store.worker(WORKER_ID);
  const genBefore = fx.store.latestGeneration(WORKER_ID);
  const inputsBefore = fx.store.db.prepare("SELECT * FROM inputs WHERE worker_id = ?").all(WORKER_ID);

  const detached = await actions.run("member.detach", { args: detachItem.args, request_id: "req-detach-1", confirmed: true });
  expect(detached).toMatchObject({
    status: 200,
    body: { ok: true, result: { room_id: fx.strandedRoomId, agent_id: AGENT_ID, owner_room_id: fx.ownerRoomId, worker_id: WORKER_ID, detached: true } }
  });

  // R is cleared of M, its endpoint, and its managed_room_memberships row, while R's history remains.
  expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.filter(m => !m.agent_id.startsWith("human:"))).toHaveLength(0);
  expect(fx.roomDb.prepare("SELECT * FROM member_wake_endpoints WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(0);
  expect(fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(0);
  expect(fx.service.listNotes({ room_id: fx.strandedRoomId }).notes).toHaveLength(1);

  // O and W are 100% untouched (stick, guard, membership, delivery batch, server worker, generation, queued inputs).
  expect(fx.service.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).room.owner).toBe(AGENT_ID);
  expect(fx.roomDb.prepare("SELECT * FROM managed_room_guards WHERE room_id = ?").all(fx.ownerRoomId)).toEqual(ownerGuardBefore);
  expect(fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.ownerRoomId)).toEqual(ownerMembershipBefore);
  expect(fx.roomDb.prepare("SELECT token FROM native_delivery_batches WHERE room_id = ?").all(fx.ownerRoomId)).toEqual([{ token: "owner-batch-1" }]);
  expect(fx.store.worker(WORKER_ID)).toEqual(workerBefore);
  expect(fx.store.latestGeneration(WORKER_ID)).toEqual(genBefore);
  expect(fx.store.db.prepare("SELECT * FROM inputs WHERE worker_id = ?").all(WORKER_ID)).toEqual(inputsBefore);

  // GC immunity: even if O's room_members row later disappears, findWorkerGcTarget MUST stay null (zero departure stamped on R).
  const liveGen = fx.store.latestGeneration(WORKER_ID)!;
  expect(findWorkerGcTarget(fx.roomDb, HOST, fx.socket, liveGen, new Date(), workerBefore!.desired_version)).toBeNull();
  fx.roomDb.prepare("DELETE FROM room_members WHERE room_id = ? AND agent_id = ?").run(fx.ownerRoomId, AGENT_ID);
  expect(findWorkerGcTarget(fx.roomDb, HOST, fx.socket, liveGen, new Date(), workerBefore!.desired_version)).toBeNull();

  // No resurrection: the same session cannot rejoin R after detachment.
  expect(() => fx.service.joinPath({ agent_id: AGENT_ID, room_id: fx.strandedRoomId, context_path: fx.strandedDir, process_metadata: fx.metadata }))
    .toThrow(/removed from the room/i);

  // Separate permanent delete is now enabled after detachment.
  const afterDetach = readPortalSnapshot(fx.dataDir);
  const deleteNow = afterDetach.rooms.find(r => r.id === fx.strandedRoomId)!.management_menu.find(i => i.action === "room.close" && i.args.then === "delete")!;
  expect(deleteNow.enabled).toBe(true);
  const deleted = await actions.run("room.close", { args: deleteNow.args, request_id: "req-del-after", confirmed: true });
  expect(deleted).toMatchObject({ status: 200, body: { ok: true, result: { outcome: "deleted" } } });
});

test("reversible room.close archive detaches foreign-hosted member with zero notice/wake, preserves history, and never resurrects on restore", async () => {
  const fx = await setupStrandedFixture({ removeScratchFolder: true });
  const eventsBefore = fx.service.getRecentRoomEvents({ room_id: fx.strandedRoomId, limit: 50, event_types: ["message_sent"] }).length;
  const ownerEventsBefore = fx.service.getRecentRoomEvents({ room_id: fx.ownerRoomId, limit: 50 }).length;

  const snap = readPortalSnapshot(fx.dataDir);
  const closeItem = snap.rooms.find(r => r.id === fx.strandedRoomId)!.management_menu
    .find(i => i.action === "room.close" && i.args.then === "archive")!;
  expect(closeItem.enabled).toBe(true);

  const actions = new PortalActions(fx.dataDir, new Set(["room.close", "room.restore"]), Date.now, undefined, undefined, OPERATOR);
  cleanup.push(() => { void actions.close(); });
  const closed = await actions.run("room.close", { args: closeItem.args, request_id: "req-close-arch", confirmed: true });
  expect(closed).toMatchObject({
    status: 200,
    body: { ok: true, result: { room_id: fx.strandedRoomId, outcome: "archived", members: [{ id: AGENT_ID, result: "detached from the room" }] } }
  });
  // Zero closing notice message sent to M in R, zero events written to O.
  expect((closed.body as { ok: true; result: { members: Array<{ told?: string }> } }).result.members[0]?.told).toBeUndefined();
  expect(fx.service.getRecentRoomEvents({ room_id: fx.strandedRoomId, limit: 50, event_types: ["message_sent"] }).length).toBe(eventsBefore);
  expect(fx.service.getRecentRoomEvents({ room_id: fx.ownerRoomId, limit: 50 }).length).toBe(ownerEventsBefore);
  expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).room.archived_at).toBeTruthy();

  // Owner room O and worker W remain intact and GC-immune.
  expect(fx.service.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).room.owner).toBe(AGENT_ID);
  expect(fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(0);
  expect(fx.roomDb.prepare("SELECT * FROM managed_room_guards WHERE room_id = ?").all(fx.ownerRoomId)).toHaveLength(1);
  expect(findWorkerGcTarget(fx.roomDb, HOST, fx.socket, fx.store.latestGeneration(WORKER_ID)!, new Date(), fx.store.worker(WORKER_ID)!.desired_version)).toBeNull();

  // Restore brings R back with preserved history and zero resurrected members.
  const restored = await actions.run("room.restore", { args: { room_id: fx.strandedRoomId }, request_id: "req-restore" });
  expect(restored.status).toBe(200);
  const restoredState = fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true });
  expect(restoredState.room.archived_at).toBeNull();
  expect(restoredState.members.filter(m => !m.agent_id.startsWith("human:"))).toHaveLength(0);
  expect(restoredState.members.map(m => m.agent_id)).not.toContain(AGENT_ID);
  expect(fx.service.listNotes({ room_id: fx.strandedRoomId }).notes).toHaveLength(1);
  expect(fx.service.listGoals({ room_id: fx.strandedRoomId, all: true })).toHaveLength(1);
  expect(() => fx.service.joinPath({ agent_id: AGENT_ID, room_id: fx.strandedRoomId, context_path: fx.strandedDir, process_metadata: fx.metadata }))
    .toThrow(/removed from the room/i);
});

test("fail-closed positive ownership proof rejects every single missing, mismatched, ambiguous, or unavailable clause", async () => {
  const check = async (mutate: (fx: Awaited<ReturnType<typeof setupStrandedFixture>>) => void, expectAvailable = false) => {
    const fx = await setupStrandedFixture();
    mutate(fx);
    const snap = readPortalSnapshot(fx.dataDir);
    const room = snap.rooms.find(r => r.id === fx.strandedRoomId)!;
    const agent = room.agents.find(a => a.id === AGENT_ID);
    const detach = agent?.menu.find(i => i.action === "member.detach");
    const close = room.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!;
    if (expectAvailable) {
      expect(detach?.enabled).toBe(true);
      expect(close.enabled).toBe(true);
    } else {
      expect(detach).toBeUndefined();
      expect(close.enabled).toBe(false);
    }
  };

  // Positive control: an ended separate worker record belonging to R does NOT falsely block foreign detach.
  await check(fx => {
    fx.store.addWorker({
      worker_id: "w-old-ended-local",
      harness: "claude",
      cwd: fx.strandedDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, OPERATOR.agent_id, AT);
    fx.store.db.prepare("UPDATE workers SET desired = 'stopped' WHERE worker_id = 'w-old-ended-local'").run();
  }, true);

  // 1. Server state unavailable fails closed and keeps Close disabled ("Worker state unavailable").
  {
    const fx = await setupStrandedFixture();
    const snap = buildPortalSnapshot(fx.service, { kind: "unavailable", reason: "database" }, OPERATOR.agent_id, new Date());
    const room = snap.rooms.find(r => r.id === fx.strandedRoomId)!;
    expect(room.agents.find(a => a.id === AGENT_ID)!.menu.find(i => i.action === "member.detach")).toBeUndefined();
    expect(room.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!.reason).toBe("Worker state unavailable");
  }

  // 2. Empty endpoint secret.
  await check(fx => {
    fx.roomDb.prepare("UPDATE member_wake_endpoints SET secret = '' WHERE room_id = ? AND agent_id = ?").run(fx.strandedRoomId, AGENT_ID);
  });

  // 3. Mismatched generation in endpoint address vs live server generation.
  await check(fx => {
    fx.roomDb.prepare("UPDATE member_wake_endpoints SET address = ? WHERE room_id = ? AND agent_id = ?")
      .run(`${fx.socket}#${WORKER_ID}@2`, fx.strandedRoomId, AGENT_ID);
  });

  // 4. Mismatched delivery_token_hash on server generation.
  await check(fx => {
    fx.store.db.prepare("UPDATE generations SET delivery_token_hash = 'deadbeef' WHERE worker_id = ?").run(WORKER_ID);
  });

  // 5. Mismatched pid on server generation.
  await check(fx => {
    fx.store.db.prepare("UPDATE generations SET pid = ? WHERE worker_id = ?").run(LIVE_PID + 99999, WORKER_ID);
  });

  // 6. Mismatched process_started_at on server generation.
  await check(fx => {
    fx.store.db.prepare("UPDATE generations SET process_started_at = 'other-start' WHERE worker_id = ?").run(WORKER_ID);
  });

  // 7. Mismatched session_id on server generation.
  await check(fx => {
    fx.store.db.prepare("UPDATE generations SET session_id = 'other-session' WHERE worker_id = ?").run(WORKER_ID);
  });

  // 8. Mismatched harness_host_id on target room member.
  await check(fx => {
    fx.roomDb.prepare("UPDATE room_members SET harness_host_id = 'remote-host' WHERE room_id = ? AND agent_id = ?").run(fx.strandedRoomId, AGENT_ID);
  });

  // 9. Cross-harness mismatch between member and server worker.
  await check(fx => {
    fx.roomDb.prepare("UPDATE room_members SET harness_name = 'claude' WHERE room_id = ? AND agent_id = ?").run(fx.strandedRoomId, AGENT_ID);
  });

  // 10. Worker is a keeper.
  await check(fx => {
    const spec = JSON.parse(fx.store.worker(WORKER_ID)!.spec_json);
    spec.keeper = { alias: "k-1", remote_control: false };
    fx.store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = ?").run(JSON.stringify(spec), WORKER_ID);
  });

  // 11. Worker is stopping (desired = 'stopped').
  await check(fx => {
    fx.store.db.prepare("UPDATE workers SET desired = 'stopped' WHERE worker_id = ?").run(WORKER_ID);
  });

  // 12. Worker has two live generations (ambiguous).
  await check(fx => {
    fx.store.recordGeneration({
      worker_id: WORKER_ID, generation: 2, pid: LIVE_PID, pgid: LIVE_PID,
      process_started_at: LIVE_STARTED, session_id: SESSION_RAW, state: "idle", started_at: AT, delivery_token_hash: TOKEN_HASH
    });
  });

  // 13. Another worker shares the delivery token hash (ambiguous ownership).
  await check(fx => {
    fx.store.addWorker({
      worker_id: "w-dup-owner", harness: "codex", cwd: fx.ownerDir,
      permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" }, env: []
    }, OPERATOR.agent_id, AT);
    fx.store.recordGeneration({
      worker_id: "w-dup-owner", generation: 1, pid: LIVE_PID + 1, pgid: LIVE_PID + 1,
      process_started_at: LIVE_STARTED, session_id: "other-sess", state: "idle", started_at: AT, delivery_token_hash: TOKEN_HASH
    });
  });

  // 14. Missing active managed_room_memberships row in owner room O (spec.cwd alone MUST fail closed!).
  await check(fx => {
    fx.roomDb.prepare("DELETE FROM managed_room_memberships WHERE room_id = ?").run(fx.ownerRoomId);
  });

  // 15. Owner room O's managed_room_memberships has a non-null departure.
  await check(fx => {
    fx.roomDb.prepare("UPDATE managed_room_memberships SET departure = 'left', departed_at = ? WHERE room_id = ?").run(AT, fx.ownerRoomId);
  });

  // 16. Owner room O is archived.
  await check(fx => {
    fx.roomDb.prepare("UPDATE path_rooms SET archived_at = ? WHERE room_id = ?").run(AT, fx.ownerRoomId);
  });

  // 17. Owner room O's live wake endpoint is missing.
  await check(fx => {
    fx.roomDb.prepare("DELETE FROM member_wake_endpoints WHERE room_id = ?").run(fx.ownerRoomId);
  });

  // 18. Two active owner rooms BOTH corroborated by worker.cwd (true ambiguous ownership).
  {
    const fx = await setupStrandedFixture();
    const candidates = fx.service.inspectForeignHostedCandidates(fx.strandedRoomId);
    expect(candidates).toHaveLength(1);
    const owner = candidates[0]!.owners[0]!;
    const duplicateOwnerCandidate = {
      ...candidates[0]!,
      owners: [owner, { ...owner, room_id: "duplicate-corroborated-owner" }]
    };
    const resolve = roomResolver(context_path => fx.service.peekRoomForPath({ context_path }));
    expect(resolveForeignHostedMembers([duplicateOwnerCandidate], readForeignHostedWorkerRecords(fx.store), fx.strandedDir, resolve).size).toBe(0);
  }

  // 19. spec.cwd disagrees with authoritative owner room O.
  await check(fx => {
    const otherDir = path.join(fx.root, "other-unrelated");
    fs.mkdirSync(otherDir);
    fs.writeFileSync(path.join(otherDir, "package.json"), "{}");
    const spec = JSON.parse(fx.store.worker(WORKER_ID)!.spec_json);
    spec.cwd = otherDir;
    fx.store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = ?").run(JSON.stringify(spec), WORKER_ID);
  });
});

test("target-room safety blocks (stick, reserved, guard, pending delivery, move, closing) and confirmation drift refuse with zero writes", async () => {
  // Stick holder in R blocks both member.detach and room.close.
  {
    const fx = await setupStrandedFixture();
    const detachArgs = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    await fx.service.waitForTurn({ room_id: fx.strandedRoomId, agent_id: AGENT_ID, max_wait_ms: 0, auto_claim: true, allow_solo_claim: true });
    const blocked = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
    expect(blocked.agents[0]!.menu[0]).toMatchObject({ action: "member.detach", enabled: false, reason: "Holds stick in this room" });
    expect(blocked.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!.enabled).toBe(false);
    expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/Holds stick/);
    expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members).toHaveLength(1);
  }

  // Managed guard in R blocks detach.
  {
    const fx = await setupStrandedFixture();
    const detachArgs = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    fx.roomDb.prepare(`INSERT OR REPLACE INTO managed_room_guards
      (host_id, address, token_hash, room_id, agent_id, lease_id, pid, process_started_at)
      VALUES (?, ?, ?, ?, ?, 'lease-r', ?, ?)`)
      .run(HOST, fx.address, TOKEN_HASH, fx.strandedRoomId, AGENT_ID, LIVE_PID, LIVE_STARTED);
    expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/Holds stick/);
  }

  // Reserved stick recipient in R blocks detach.
  {
    const fx = await setupStrandedFixture();
    const detachArgs = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    fx.roomDb.prepare("UPDATE path_rooms SET reserved_for = ? WHERE room_id = ?").run(AGENT_ID, fx.strandedRoomId);
    const blocked = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
    expect(blocked.agents[0]!.menu[0]).toMatchObject({ action: "member.detach", enabled: false, reason: "Holds stick in this room" });
    expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/Holds stick/);
  }

  // Pending delivery in R (unacknowledged batch, wake_pending, interrupt) blocks detach & close.
  for (const kind of ["batch", "wake_pending", "interrupt"] as const) {
    const fx = await setupStrandedFixture();
    const detachArgs = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    if (kind === "batch") {
      fx.roomDb.prepare(`INSERT INTO native_delivery_batches
        (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, created_at, source, delivery_mode)
        VALUES ('r-batch', ?, ?, ?, ?, '[1]', ?, 'native', 'managed_writing')`)
        .run(fx.strandedRoomId, AGENT_ID, SESSION_ID, HOST, AT);
    } else if (kind === "wake_pending") {
      fx.roomDb.prepare("UPDATE member_wake_endpoints SET wake_pending = 1 WHERE room_id = ? AND agent_id = ?")
        .run(fx.strandedRoomId, AGENT_ID);
    } else {
      const seq = fx.service.getRecentRoomEvents({ room_id: fx.strandedRoomId, limit: 1 })[0]!.event_seq;
      fx.roomDb.prepare(`INSERT INTO interrupt_deliveries
        (room_id, agent_id, event_seq, harness_session_id, host_id, transport, status)
        VALUES (?, ?, ?, ?, ?, 'server', 'pending')`)
        .run(fx.strandedRoomId, AGENT_ID, seq, SESSION_ID, HOST);
    }
    const blocked = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
    expect(blocked.agents[0]!.menu[0]).toMatchObject({ action: "member.detach", enabled: false, reason: "Pending delivery in this room" });
    expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/Pending delivery/);
  }

  // Room closing blocks standalone detach.
  {
    const fx = await setupStrandedFixture();
    const detachArgs = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    fx.roomDb.prepare(`INSERT INTO room_down_attempts
      (attempt_id, room_id, actor, phase, started_at, deadline_at)
      VALUES ('down-1', ?, ?, 'closing', ?, ?)`)
      .run(fx.strandedRoomId, OPERATOR.agent_id, AT, AT);
    const blocked = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
    expect(blocked.agents[0]!.menu[0]).toMatchObject({ action: "member.detach", enabled: false, reason: "Room closing" });
    expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/Room closing/);
  }

  // Room moving blocks standalone detach and archive close.
  {
    const fx = await setupStrandedFixture();
    const detachArgs = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    const moveDestDir = path.join(fx.root, "move-dest");
    fs.mkdirSync(moveDestDir);
    fs.writeFileSync(path.join(moveDestDir, "package.json"), "{}");
    const destJoin = fx.service.joinPath({ agent_id: OPERATOR.agent_id, context_path: moveDestDir });
    fx.roomDb.prepare(`INSERT INTO room_moves
      (source_room_id, destination_path, destination_room_id, plan_json, started_at)
      VALUES (?, ?, ?, '{}', ?)`)
      .run(fx.strandedRoomId, moveDestDir, destJoin.room_id, AT);
    const blocked = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
    expect(blocked.agents[0]!.menu[0]).toMatchObject({ action: "member.detach", enabled: false, reason: "Room moving" });
    expect(blocked.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!.enabled).toBe(false);
    expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/Room moving/);
  }

  // Confirmation drift: desired_version bump invalidates both member.detach and room.close.
  {
    const fx = await setupStrandedFixture();
    const snap = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
    const detachArgs = snap.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    const closeArgs = snap.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!.args as {
      room_id: string; name: string; then: "archive"; members: string;
    };
    fx.store.db.prepare("UPDATE workers SET desired_version = desired_version + 1 WHERE worker_id = ?").run(WORKER_ID);
    expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/changed/);
    await expect(closePortalRoom(fx.commands, fx.dataDir, { operator: OPERATOR }, closeArgs)).rejects.toThrow(/changed/);
    expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members).toHaveLength(1);
  }

  // Non-operator caller is refused with zero writes.
  {
    const fx = await setupStrandedFixture();
    const detachArgs = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, {
      agent_id: "codex:nonop", process_metadata: fx.metadata
    }, detachArgs)).toThrow(/operator/i);
    expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members).toHaveLength(1);
  }
});

test("mixed room archive notifies unmanaged member, keeps owned stopped worker, and detaches foreign-hosted member with zero notice", async () => {
  const fx = await setupStrandedFixture();
  fx.service.joinPath({
    agent_id: "claude:ext1", context_path: fx.strandedDir,
    process_metadata: { session_kind: "harness_cli", harness_name: "claude", harness_session_id: "harness:ext-sess",
      harness_pid: process.ppid, harness_process_started_at: LIVE_STARTED, host_id: HOST, harness_host_id: HOST }
  });
  fx.store.addWorker({
    worker_id: "w-local-stopped", harness: "claude", cwd: fx.strandedDir,
    permissions: { harness: "claude", mode: "default" }, env: []
  }, OPERATOR.agent_id, AT);
  fx.store.db.prepare("UPDATE workers SET desired = 'stopped' WHERE worker_id = 'w-local-stopped'").run();

  const snap = readPortalSnapshot(fx.dataDir);
  const closeItem = snap.rooms.find(r => r.id === fx.strandedRoomId)!.management_menu
    .find(i => i.action === "room.close" && i.args.then === "archive")!;
  expect(closeItem.enabled).toBe(true);
  expect(closeItem.note).toContain("Detaches");
  expect(closeItem.note).toContain("owner-room");

  const actions = new PortalActions(fx.dataDir, new Set(["room.close"]), Date.now, undefined, undefined, OPERATOR);
  cleanup.push(() => { void actions.close(); });
  const closed = await actions.run("room.close", { args: closeItem.args, request_id: "req-mixed-close", confirmed: true });
  expect(closed.status).toBe(200);
  const result = (closed.body as { ok: true; result: { outcome: string; members: Array<{ id: string; result: string; told?: string }> } }).result;
  expect(result.outcome).toBe("archived");
  expect(result.members.find(m => m.id === "claude:ext1")).toMatchObject({ result: "removed from the room" });
  expect(result.members.find(m => m.id === AGENT_ID)).toMatchObject({ id: AGENT_ID, result: "detached from the room" });
  expect(result.members.find(m => m.id === AGENT_ID)?.told).toBeUndefined();

  // Closing notice addressed ONLY external member, NEVER foreign-hosted M.
  const notices = fx.service.getRecentRoomEvents({ room_id: fx.strandedRoomId, limit: 20, event_types: ["message_sent"] })
    .filter(ev => ev.payload?.body?.includes("closing this room"));
  expect(notices).toHaveLength(1);
  expect(notices[0]!.to_agent_id === "claude:ext1" || notices[0]!.payload?.recipients?.includes("claude:ext1")).toBe(true);
  expect(notices[0]!.to_agent_id).not.toBe(AGENT_ID);
  expect(notices[0]!.payload?.recipients ?? []).not.toContain(AGENT_ID);

  // Owned stopped worker record kept for Restore; owner room O and w-owner untouched.
  expect(fx.store.worker("w-local-stopped")).toBeTruthy();
  expect(fx.service.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).room.owner).toBe(AGENT_ID);
});

test("CLI parity: tt room detach, tt room archive, and tt room remove share the exact proof and confirmation contract", async () => {
  // 1. tt room detach previews -> rejects wrong token -> detaches cleanly leaving O intact.
  {
    const fx = await setupStrandedFixture({ removeScratchFolder: true });
    let read = captureStdout();
    await runCli(["room", "detach", fx.strandedRoomId, AGENT_ID, "--json"]);
    const preview = JSON.parse(read());
    expect(preview).toMatchObject({
      status: "confirmation_required",
      room_id: fx.strandedRoomId,
      agent_id: AGENT_ID,
      owner_room_id: fx.ownerRoomId,
      worker_id: WORKER_ID
    });
    expect(preview.note).toContain("owner-room");

    await expect(runCli(["room", "detach", fx.strandedRoomId, AGENT_ID, "--confirm", "000000000000000000000000"]))
      .rejects.toThrow(/no longer matches/);

    read = captureStdout();
    await runCli(["room", "detach", fx.strandedRoomId, AGENT_ID, "--confirm", preview.confirmation, "--json"]);
    expect(JSON.parse(read())).toMatchObject({ status: "detached", room_id: fx.strandedRoomId, agent_id: AGENT_ID, owner_room_id: fx.ownerRoomId });
    expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members).toHaveLength(0);
    expect(fx.service.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).room.owner).toBe(AGENT_ID);
  }

  // 2. tt room remove refuses while hosted member is attached; tt room archive previews and archives with zero notice.
  {
    const fx = await setupStrandedFixture({ removeScratchFolder: true });
    await expect(runCli(["room", "remove", fx.strandedRoomId])).rejects.toThrow(/Detach hosted members/);
    expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members).toHaveLength(1);

    let read = captureStdout();
    await runCli(["room", "archive", fx.strandedRoomId, "--json"]);
    const preview = JSON.parse(read());
    expect(preview.status).toBe("confirmation_required");
    expect(preview.note).toContain("Detaches");
    expect(preview.note).toContain("owner-room");

    read = captureStdout();
    await runCli(["room", "archive", fx.strandedRoomId, "--confirm", preview.confirmation, "--json"]);
    const archived = JSON.parse(read());
    expect(archived).toMatchObject({
      status: "archived",
      outcome: "archived",
      members: [{ id: AGENT_ID, result: "detached from the room" }]
    });
    expect(fx.service.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).room.owner).toBe(AGENT_ID);
    expect(readServerSnapshot(fx.dataDir)).toMatchObject({ kind: "ready" });
  }
});

test("unknown process liveness fails closed on preview, member.detach, and archive room.close with zero writes, notices, or stops", async () => {
  // 1. Standalone member.detach refuses when liveness reads unknown.
  {
    const fx = await setupStrandedFixture({ removeScratchFolder: true });
    const snap = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
    const detachArgs = snap.agents[0]!.menu[0]!.args as {
      room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
    };
    const unknownService = new TalkingStickService({ dataDir: fx.dataDir, hostId: HOST, processLivenessChecker: () => "unknown" });
    cleanup.push(() => unknownService.close());
    const unknownCommands = new TalkingStickCommands(unknownService);

    const unknownSnap = buildPortalSnapshot(unknownService, readServerSnapshot(fx.dataDir), OPERATOR.agent_id, new Date());
    const unknownRoom = unknownSnap.rooms.find(r => r.id === fx.strandedRoomId)!;
    expect(unknownRoom.agents.find(a => a.id === AGENT_ID)!.menu.find(i => i.action === "member.detach")).toBeUndefined();
    expect(unknownRoom.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!.enabled).toBe(false);

    const workerBefore = fx.store.worker(WORKER_ID);
    expect(() => detachPortalForeignMember(unknownCommands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/changed/);
    expect(unknownService.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
    expect(fx.roomDb.prepare("SELECT wake_pending FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ?")
      .get(fx.strandedRoomId, AGENT_ID)).toEqual({ wake_pending: 0 });
    expect(fx.store.worker(WORKER_ID)).toEqual(workerBefore);
  }

  // 2. Reversible archive close also refuses when liveness reads unknown (zero writes, zero notices, zero stops).
  {
    const fx = await setupStrandedFixture({ removeScratchFolder: true });
    const snap = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
    const closeArgs = snap.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!.args as {
      room_id: string; name: string; then: "archive"; members: string;
    };
    const unknownService = new TalkingStickService({ dataDir: fx.dataDir, hostId: HOST, processLivenessChecker: () => "unknown" });
    cleanup.push(() => unknownService.close());
    const unknownCommands = new TalkingStickCommands(unknownService);

    const messagesBefore = unknownService.getRecentRoomEvents({ room_id: fx.strandedRoomId, limit: 50, event_types: ["message_sent"] }).length;
    const workerBefore = fx.store.worker(WORKER_ID);
    await expect(closePortalRoom(unknownCommands, fx.dataDir, { operator: OPERATOR }, closeArgs)).rejects.toThrow(/changed/);
    expect(unknownService.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).room.archived_at).toBeNull();
    expect(unknownService.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
    expect(unknownService.getRecentRoomEvents({ room_id: fx.strandedRoomId, limit: 50, event_types: ["message_sent"] }).length).toBe(messagesBefore);
    expect(fx.roomDb.prepare("SELECT wake_pending FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ?")
      .get(fx.strandedRoomId, AGENT_ID)).toEqual({ wake_pending: 0 });
    expect(fx.store.worker(WORKER_ID)).toEqual(workerBefore);
  }
});

test("reopen and reattach on a fresh service and new worker generation preserves O and never resurrects R", async () => {
  const fx = await setupStrandedFixture({ removeScratchFolder: true });
  // Persist cli-sessions credentials for BOTH original joins before archiving R,
  // proving real bridge recovery rebinds O only and never restores R.
  writeCliSessions(resolveCliSessionPath({ dataDir: fx.dataDir }), [
    { agent_id: AGENT_ID, room_id: fx.ownerRoomId, canonical_path: fx.ownerDir, workspace_root: fx.ownerDir,
      recovery_credential: fx.ownerRecoveryCredential, updated_at: AT },
    { agent_id: AGENT_ID, room_id: fx.strandedRoomId, canonical_path: fx.strandedDir, workspace_root: fx.strandedDir,
      recovery_credential: fx.strandedRecoveryCredential, updated_at: AT }
  ]);
  const snap = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
  const closeArgs = snap.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")!.args as {
    room_id: string; name: string; then: "archive"; members: string;
  };
  await closePortalRoom(fx.commands, fx.dataDir, { operator: OPERATOR }, closeArgs);
  // Restore archived R so R is open again before worker restart/reattach.
  fx.service.setRoomArchived({ room_id: fx.strandedRoomId, archived: false, agent_id: OPERATOR.agent_id });

  // Simulate worker restart into generation 2 on the same session in owner room O.
  const gen2Secret = "synthetic-gen2-secret-value";
  const gen2Hash = deliveryTokenHash(gen2Secret);
  const gen2Address = `${fx.socket}#${WORKER_ID}@2`;
  fx.store.db.prepare("UPDATE generations SET ended_at = ? WHERE worker_id = ? AND generation = 1").run(AT, WORKER_ID);
  fx.store.recordGeneration({
    worker_id: WORKER_ID, generation: 2, pid: LIVE_PID, pgid: LIVE_PID,
    process_started_at: LIVE_STARTED, session_id: SESSION_RAW, state: "idle", started_at: AT, delivery_token_hash: gen2Hash
  });

  // Open a completely fresh TalkingStickService against the same dataDir and run real bridge recovery
  // with NO pre-installed gen2 join, SQL endpoint replacement, or manual recordManagedMembership.
  const freshService = new TalkingStickService({ dataDir: fx.dataDir, hostId: HOST });
  cleanup.push(() => freshService.close());
  const bridge = createRoomBridge(freshService, { dataDir: fx.dataDir, hostId: HOST });
  bridge.sessionStarted({ harness: "codex", session_id: SESSION_RAW, pid: LIVE_PID, process_started_at: LIVE_STARTED });
  const recovered = bridge.recover({
    harness: "codex", session_id: SESSION_RAW, pid: LIVE_PID, process_started_at: LIVE_STARTED,
    endpoint_address: gen2Address, delivery_secret: gen2Secret
  });
  expect(recovered.recovered).toEqual([AGENT_ID]);
  expect(recovered.refused).toEqual([]);
  expect(bridge.endpointMembers!(gen2Address).map(row => row.room_id)).toEqual([fx.ownerRoomId]);

  // Owner room O and worker W generation 2 remain intact and GC-immune.
  expect(freshService.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).room.owner).toBe(AGENT_ID);
  expect(freshService.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).members.map(m => m.agent_id)).toContain(AGENT_ID);
  expect(findWorkerGcTarget(fx.roomDb, HOST, fx.socket, fx.store.latestGeneration(WORKER_ID)!, new Date(), fx.store.worker(WORKER_ID)!.desired_version)).toBeNull();

  // Stranded room R stays empty with zero managed memberships and still rejects same-session rejoin.
  expect(freshService.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.filter(m => !m.agent_id.startsWith("human:"))).toHaveLength(0);
  expect(fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(0);
  expect(() => freshService.joinPath({ agent_id: AGENT_ID, room_id: fx.strandedRoomId, context_path: fx.strandedDir, process_metadata: fx.metadata }))
    .toThrow(/removed from the room/i);
});

test("live worker visiting multiple foreign rooms still detaches and archives each dormant foreign room without touching its owning main room", async () => {
  // Reproduces shrooms-g54-1-focus: worker W owned by main room O (worker.cwd -> O) is also an active
  // managed member of two dormant, keeperless foreign rooms R1 and R2 whose folders still exist.
  const fx = await setupStrandedFixture({ removeScratchFolder: false });
  const secondForeignDir = path.join(fx.root, "second-foreign-scratch");
  fs.mkdirSync(secondForeignDir);
  fs.writeFileSync(path.join(secondForeignDir, "package.json"), "{}");
  const secondJoin = fx.service.joinPath({ agent_id: AGENT_ID, context_path: secondForeignDir, process_metadata: fx.metadata });
  fx.roomDb.prepare(`INSERT OR REPLACE INTO member_wake_endpoints
    (room_id, agent_id, transport, address, secret, harness_session_id, host_id, generation, recorded_at, wake_pending, awaiting_wait)
    VALUES (?, ?, 'server', ?, ?, ?, ?, 1, ?, 0, 0)`)
    .run(secondJoin.room_id, AGENT_ID, fx.address, SECRET, SESSION_ID, HOST, AT);
  recordManagedMembership(fx.roomDb, {
    host_id: HOST, address: fx.address, secret: SECRET, harness_session_id: SESSION_ID, room_id: secondJoin.room_id, agent_id: AGENT_ID
  });
  fx.service.sendMessage({ room_id: fx.strandedRoomId, agent_id: AGENT_ID, body: "Preserve this dormant room history" });

  // Both R1 (strandedRoomId) and R2 (secondJoin.room_id) see 2 entries in candidate.owners,
  // yet worker.cwd uniquely corroborates O (fx.ownerRoomId) as the sole owner room.
  const candidates = fx.service.inspectForeignHostedCandidates(fx.strandedRoomId);
  expect(candidates).toHaveLength(1);
  expect(candidates[0]!.owners).toHaveLength(2);

  const snapBefore = readPortalSnapshot(fx.dataDir);
  const r1Before = snapBefore.rooms.find(r => r.id === fx.strandedRoomId)!;
  const r2Before = snapBefore.rooms.find(r => r.id === secondJoin.room_id)!;
  const ownerBefore = snapBefore.rooms.find(r => r.id === fx.ownerRoomId)!;

  // Owner room O never offers foreign member.detach for its own worker.
  expect(ownerBefore.agents.find(a => a.id === AGENT_ID)!.menu.find(i => i.action === "member.detach")).toBeUndefined();

  // Dormant foreign room R1 offers BOTH explicit member.detach AND enabled archive Close room.
  const r1Detach = r1Before.agents.find(a => a.id === AGENT_ID)!.menu.find(i => i.action === "member.detach");
  expect(r1Detach?.enabled).toBe(true);
  expect(r1Before.management_menu.find(i => i.action === "room.close" && i.args.then === "archive")?.enabled).toBe(true);
  expect(r2Before.agents.find(a => a.id === AGENT_ID)!.menu.find(i => i.action === "member.detach")?.enabled).toBe(true);

  // Step 1: Explicit room-only detach from R1 removes ONLY R1's seat; O, W, and R2 stay untouched.
  const detachArgs = r1Detach!.args as {
    room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
  };
  expect(detachArgs.owner_room_id).toBe(fx.ownerRoomId);
  detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs);
  expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members).toEqual([]);
  expect(fx.service.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
  expect(fx.service.getRoomState({ room_id: secondJoin.room_id, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
  expect(fx.store.worker(WORKER_ID)!.desired).toBe("running");
  expect(fx.store.worker(WORKER_ID)!.desired_version).toBe(1);

  // Step 2: Close/archive R1 succeeds cleanly and preserves its history.
  const snapAfterDetach = readPortalSnapshot(fx.dataDir);
  const r1Close = snapAfterDetach.rooms.find(r => r.id === fx.strandedRoomId)!.management_menu
    .find(i => i.action === "room.close" && i.args.then === "archive")!;
  expect(r1Close.enabled).toBe(true);
  await closePortalRoom(fx.commands, fx.dataDir, { operator: OPERATOR }, r1Close.args as { room_id: string; name: string; members: string; then: "archive" });
  expect(fx.service.getRecentRoomEvents({ room_id: fx.strandedRoomId, event_types: ["message_sent"], limit: 5 }).map(e => e.payload?.body))
    .toContain("Preserve this dormant room history");

  // Step 3: Direct archive Close on R2 detaches its foreign seat and archives R2 without stopping or detaching O's worker.
  const r2Close = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === secondJoin.room_id)!.management_menu
    .find(i => i.action === "room.close" && i.args.then === "archive")!;
  expect(r2Close.enabled).toBe(true);
  await closePortalRoom(fx.commands, fx.dataDir, { operator: OPERATOR }, r2Close.args as { room_id: string; name: string; members: string; then: "archive" });
  expect(fx.service.getRoomState({ room_id: fx.ownerRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
  expect(fx.store.worker(WORKER_ID)!.desired).toBe("running");
  expect(fx.store.worker(WORKER_ID)!.desired_version).toBe(1);
});

test("ambiguous multiple cwd-corroborated owner rooms still fail closed (G2)", async () => {
  const fx = await setupStrandedFixture({ removeScratchFolder: true });
  const candidates = fx.service.inspectForeignHostedCandidates(fx.strandedRoomId);
  expect(candidates).toHaveLength(1);
  const realOwner = candidates[0]!.owners[0]!;
  const resolve = roomResolver(context_path => fx.service.peekRoomForPath({ context_path }));
  const proofs = resolveForeignHostedMembers(
    [{ ...candidates[0]!, owners: [realOwner, { ...realOwner, room_id: "second-corroborated-owner" }] }],
    readForeignHostedWorkerRecords(fx.store),
    fx.strandedDir,
    resolve
  );
  expect(proofs.size).toBe(0);
});

test("write-time rechecks in detachForeignHostedMemberWrite refuse stick, guard, and pending delivery independently (G10, G11, G12)", async () => {
  const buildDirectInput = (fx: Awaited<ReturnType<typeof setupStrandedFixture>>) => {
    const joinedAt = fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members
      .find(m => m.agent_id === AGENT_ID)!.joined_at;
    return {
      room_id: fx.strandedRoomId,
      agent_id: AGENT_ID,
      joined_at: joinedAt,
      host_id: HOST,
      address: fx.address,
      token_hash: TOKEN_HASH,
      session_id: SESSION_ID,
      pid: LIVE_PID,
      process_started_at: LIVE_STARTED,
      owner_room_name: "owner-room",
      operator_id: OPERATOR.agent_id,
      process_metadata: OPERATOR.process_metadata,
      verify: () => {}
    };
  };

  // G10: stick acquired before write-time detach check.
  {
    const fx = await setupStrandedFixture({ removeScratchFolder: true });
    const claim = await fx.service.waitForTurn({ room_id: fx.strandedRoomId, agent_id: AGENT_ID, max_wait_ms: 0, auto_claim: true, allow_solo_claim: true });
    expect(claim.status).toBe("your_turn");
    expect(() => fx.service.detachForeignHostedMember(buildDirectInput(fx))).toThrow(/holds the stick/i);
    expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
    expect(fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(1);
    expect(fx.roomDb.prepare("SELECT * FROM revoked_room_members WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(0);
  }

  // G11: managed guard present in R (without holding stick, e.g. unreleased guard after lease change) before write-time detach check.
  {
    const fx = await setupStrandedFixture({ removeScratchFolder: true });
    fx.roomDb.prepare(`INSERT OR REPLACE INTO managed_room_guards
      (host_id, address, token_hash, room_id, agent_id, lease_id, pid, process_started_at)
      VALUES (?, ?, ?, ?, ?, 'synthetic-stranded-guard', ?, ?)`)
      .run(HOST, fx.address, TOKEN_HASH, fx.strandedRoomId, AGENT_ID, LIVE_PID, LIVE_STARTED);
    expect(() => fx.service.detachForeignHostedMember(buildDirectInput(fx))).toThrow(/holds a guard/i);
    expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
    expect(fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(1);
    expect(fx.roomDb.prepare("SELECT * FROM revoked_room_members WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(0);
  }

  // G12: pending delivery present in R (without stick or guard) before write-time detach check.
  {
    const fx = await setupStrandedFixture({ removeScratchFolder: true });
    fx.roomDb.prepare("UPDATE member_wake_endpoints SET wake_pending = 1 WHERE room_id = ? AND agent_id = ?")
      .run(fx.strandedRoomId, AGENT_ID);
    expect(() => fx.service.detachForeignHostedMember(buildDirectInput(fx))).toThrow(/pending delivery/i);
    expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
    expect(fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(1);
    expect(fx.roomDb.prepare("SELECT * FROM revoked_room_members WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(0);
  }
});

test("service.closeRoom refuses direct delete with detached foreign members (G15)", async () => {
  const fx = await setupStrandedFixture({ removeScratchFolder: true });
  const joinedAt = fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members
    .find(m => m.agent_id === AGENT_ID)!.joined_at;
  expect(() => fx.service.closeRoom({
    room_id: fx.strandedRoomId,
    then: "delete",
    observer_id: OPERATOR.agent_id,
    operator_id: OPERATOR.agent_id,
    process_metadata: OPERATOR.process_metadata,
    members: [],
    detached: [{
      agent_id: AGENT_ID,
      joined_at: joinedAt,
      host_id: HOST,
      address: fx.address,
      token_hash: TOKEN_HASH,
      session_id: SESSION_ID,
      pid: LIVE_PID,
      process_started_at: LIVE_STARTED,
      owner_room_name: "owner-room"
    }],
    verify: () => {}
  })).toThrow(/Detach hosted members before deleting/i);
  expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).room.archived_at).toBeNull();
  expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
});

test("detachPortalForeignMember verify hook refuses when the fence drifts between initial proof and write transaction (G16)", async () => {
  const fx = await setupStrandedFixture({ removeScratchFolder: true });
  const snap = readPortalSnapshot(fx.dataDir).rooms.find(r => r.id === fx.strandedRoomId)!;
  const detachArgs = snap.agents[0]!.menu[0]!.args as {
    room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string;
  };

  // Intercept right after initial resolveProof() succeeds and mutate O's joined_at (which changes proof.fence)
  // before the room write transaction runs input.verify().
  const realDetach = fx.commands.detachForeignHostedMember.bind(fx.commands);
  vi.spyOn(fx.commands, "detachForeignHostedMember").mockImplementation(input => {
    fx.roomDb.prepare("UPDATE room_members SET joined_at = ? WHERE room_id = ? AND agent_id = ?")
      .run(new Date(AT_MS + 60_000).toISOString(), fx.ownerRoomId, AGENT_ID);
    return realDetach(input);
  });

  expect(() => detachPortalForeignMember(fx.commands, fx.dataDir, OPERATOR, detachArgs)).toThrow(/changed/i);
  expect(fx.service.getRoomState({ room_id: fx.strandedRoomId, read_only: true }).members.map(m => m.agent_id)).toEqual([AGENT_ID]);
  expect(fx.roomDb.prepare("SELECT * FROM managed_room_memberships WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(1);
  expect(fx.roomDb.prepare("SELECT * FROM revoked_room_members WHERE room_id = ?").all(fx.strandedRoomId)).toHaveLength(0);
});

test("portal shutdown rejects a foreign worker even without a peer in its owner room", async () => {
  const fx = await setupStrandedFixture();
  const actions = new PortalActions(fx.dataDir, new Set(["room.down.preview", "room.down"]), Date.now, undefined, undefined, OPERATOR);
  cleanup.push(() => actions.close());
  const room_id = fx.strandedRoomId;
  for (const id of ["with-peer", "without-peer"]) {
    if (id === "without-peer") fx.roomDb.prepare("DELETE FROM room_members WHERE room_id = ? AND agent_id = ?")
      .run(fx.ownerRoomId, AGENT_ID);
    const result = await actions.run("room.down.preview", { request_id: id, args: { room_id } });
    expect(result).toMatchObject({ status: 409, body: { code: "stale_down_attempt" } });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect((await actions.run("room.down", { request_id: id + "-commit", confirmed: true,
      args: { room_id, confirmation: "forged" } })).status).toBe(409);
    expect(fx.service.getRoomDown(room_id)).toBeNull();
    expect(fx.store.worker(WORKER_ID)?.desired).toBe("running");
  }
});
