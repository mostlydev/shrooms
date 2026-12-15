import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { resolveDatabasePath } from "../src/db.js";
import { ProtocolError } from "../src/errors.js";
import { TalkingStickService } from "../src/service.js";
import { openSqlite } from "../src/sqlite.js";
import type { NativeWakeRequest, NativeWakeResult } from "../src/native-wake.js";
import { handleKeeperCommand, handleRoomCommand } from "../src/cli/room-admin.js";
import { handleHealthCommand } from "../src/cli/room-commands.js";
import { parseCommand } from "../src/cli/parser.js";
import type { Runtime } from "../src/cli/runtime.js";

const HOST = "g49-test-host";
const OPERATOR = "human:operator";
const MEMBER = "claude:member1";
const KEEPER_A = "codex:keeper-a";
const KEEPER_B = "codex:keeper-b";
const THREAD_A = "019c0000-0000-7000-8000-0000000000aa";
const THREAD_B = "019c0000-0000-7000-8000-0000000000bb";

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) {
    cleanup.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureStdout(): () => string {
  let out = "";
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  cleanup.push(() => {
    process.stdout.write = original;
  });
  return () => out;
}

interface HarnessOptions {
  dataDir?: string;
  now?: () => Date;
  deliver?: (req: NativeWakeRequest) => NativeWakeResult | Promise<NativeWakeResult>;
}

function makeHarness(options: HarnessOptions = {}) {
  const root = makeTempDir("tt-g49-");
  const dataDir = options.dataDir ?? path.join(root, "data");
  const workspace = path.join(root, "room-a");
  const workspace2 = path.join(root, "room-b");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(workspace2, { recursive: true });
  const live = new Set<string>();
  const requests: NativeWakeRequest[] = [];
  let proofAllowed = true;
  let capturedRoot = "proof-root-v1";
  let customDeliver = options.deliver;

  const pidKey = (pid: number | null | undefined, startedAt: string | null | undefined) =>
    `${pid ?? ""}|${(startedAt ?? "").trim()}`;

  const openService = (overrideDeliver?: HarnessOptions["deliver"]) => {
    const service = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: options.now,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = proc.harness_process_started_at ?? proc.process_started_at;
        return live.has(pidKey(pid, started)) ? "alive" : "gone";
      },
      keeperSessionProof: () => proofAllowed,
      keeperProofRootCapturer: () => capturedRoot,
      nativeWakeTransport: {
        deliver: async (request) => {
          if (request.can_send && !request.can_send()) {
            return { outcome: "failed", error: "not_admitted" };
          }
          if (overrideDeliver) return overrideDeliver(request);
          if (customDeliver) return customDeliver(request);
          requests.push(request);
          if (request.on_queue && !request.on_queue()) {
            return { outcome: "failed", error: "not_admitted" };
          }
          return { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => service.close());
    return service;
  };

  const service = openService();
  const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
  const room2Id = service.joinPath({ agent_id: MEMBER, context_path: workspace2 }).room_id;

  const endpointFor = (thread: string, pid: number, startedAt: string) => ({
    transport: "codex_queue" as const,
    address: thread,
    secret: null,
    harness_session_id: `harness:${thread}`,
    host_id: HOST,
    pid,
    process_started_at: startedAt
  });

  const callerFor = (agentId: string, thread: string, pid: number, startedAt: string) => ({
    agent_id: agentId,
    process_metadata: {
      pid,
      process_started_at: startedAt,
      host_id: HOST,
      harness_name: "codex" as const,
      harness_session_id: `harness:${thread}`,
      harness_host_id: HOST,
      harness_pid: pid,
      harness_process_started_at: startedAt
    }
  });

  return {
    root,
    dataDir,
    workspace,
    workspace2,
    roomId,
    room2Id,
    service,
    live,
    requests,
    pidKey,
    openService,
    endpointFor,
    callerFor,
    setProofAllowed: (value: boolean) => { proofAllowed = value; },
    setCapturedRoot: (value: string) => { capturedRoot = value; },
    setDeliver: (fn: HarnessOptions["deliver"]) => { customDeliver = fn; }
  };
}

describe("G49 keeper host-PID recovery, identity fencing, reconciliation, and visibility", () => {
  test("approved same-session Codex move recovers open blockers, refreshes keeper-bound visitor_requests, delivers old and future replies, and updates proof_root", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    const start2 = "Mon Dec 14 02:00:00 2026";
    h.live.add(h.pidKey(1001, start1));

    const ep1 = h.endpointFor(THREAD_A, 1001, start1);
    h.service.registerKeeper({ alias: "shrooms-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "shrooms-keeper" });

    // Keeper asks the room while PID 1001 is live.
    const ask = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 1001, start1),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Report status",
      return_address: ep1
    });

    // App host restarts: PID 1001 dies, PID 1002 comes up on the exact same Codex thread.
    h.live.delete(h.pidKey(1001, start1));

    // Open blocker and reply both fail pre-write while old PID is gone.
    h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Need approval for PR" });
    await h.service.flushWakes();
    const firstReply = await h.service.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "First reply while PID was gone"
    });
    expect(firstReply.return_delivery).toMatchObject({ status: "failed", error: "return_process_gone" });
    expect(h.requests).toHaveLength(0);
    expect(h.service.getRoomKeeper(h.roomId)).toMatchObject({
      reachable: false,
      failed: 1,
      failed_error: "keeper_process_unverified"
    });

    // Approved same-session move (same host, agent, session, transport, thread; new PID/start).
    h.live.add(h.pidKey(1002, start2));
    h.setCapturedRoot("proof-root-v2");
    const ep2 = h.endpointFor(THREAD_A, 1002, start2);
    const takeover = h.service.prepareKeeperTakeover({
      alias: "shrooms-keeper",
      agent_id: KEEPER_A,
      endpoint: ep2
    });
    const moved = takeover.commit();
    expect(moved).toMatchObject({ alias: "shrooms-keeper", reachable: true, reattached: true });

    // Proof root refreshed, designation preserved, visitor_requests return PID updated.
    const inboxRow = h.service.db.prepare<[], { pid: number; process_started_at: string; proof_root: string | null }>(
      "SELECT pid, process_started_at, proof_root FROM keeper_inboxes WHERE alias = 'shrooms-keeper'"
    ).get()!;
    expect(inboxRow).toEqual({ pid: 1002, process_started_at: start2, proof_root: "proof-root-v2" });
    const reqRow = h.service.db.prepare<[string], { return_pid: number; return_process_started_at: string }>(
      "SELECT return_pid, return_process_started_at FROM visitor_requests WHERE request_id = ?"
    ).get(ask.request_id)!;
    expect(reqRow).toEqual({ return_pid: 1002, return_process_started_at: start2 });

    // Immediate flush delivers BOTH the open blocker and earlier reply without another room event.
    await h.service.flushWakes(undefined, KEEPER_A);
    const page = h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 1002, start2));
    expect(page.items).toHaveLength(2);
    expect(page.items.map((item) => item.text).join("\n")).toContain("Need approval for PR");
    expect(page.items.map((item) => item.text).join("\n")).toContain("First reply while PID was gone");
    expect(page.delivery_gaps).toBeUndefined();

    // A future reply to the SAME ask after recovery also delivers cleanly.
    const secondReply = await h.service.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "Second reply after recovery"
    });
    expect(secondReply.return_delivery).toMatchObject({ status: "queued" });
    const page2 = h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 1002, start2));
    expect(page2.items).toHaveLength(3);
    expect(page2.items[2]!.text).toContain("Second reply after recovery");
  });

  test("idempotent registerKeeper reconciles already-repaired same-incarnation registrations", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    h.live.add(h.pidKey(1101, start1));
    const ep1 = h.endpointFor(THREAD_A, 1101, start1);
    h.service.registerKeeper({ alias: "shrooms-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "shrooms-keeper" });

    // Simulate a post-fix failed delivery while PID temporarily disappeared, then PID returned.
    h.live.delete(h.pidKey(1101, start1));
    h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Transient outage blocker" });
    await h.service.flushWakes();
    expect(h.service.getRoomKeeper(h.roomId)).toMatchObject({ failed: 1, failed_error: "keeper_process_unverified" });

    // Process is back with same incarnation; re-running registerKeeper reconciles & queues it.
    h.live.add(h.pidKey(1101, start1));
    h.service.registerKeeper({ alias: "shrooms-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    await h.service.flushWakes(undefined, KEEPER_A);
    const page = h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 1101, start1));
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.text).toContain("Transient outage blocker");
  });

  test("blocking negative control: genuine A->B transfer retires archived and invalid-coverage rows, leaks zero A items to B on B reattach, and A->B->A resurrects nothing", async () => {
    const h = makeHarness();
    const startA1 = "Mon Dec 14 01:00:00 2026";
    const startB1 = "Mon Dec 14 02:00:00 2026";
    const startB2 = "Mon Dec 14 03:00:00 2026";
    const startA2 = "Mon Dec 14 04:00:00 2026";
    h.live.add(h.pidKey(2001, startA1));

    const epA1 = h.endpointFor(THREAD_A, 2001, startA1);
    h.service.registerKeeper({ alias: "shared-alias", agent_id: KEEPER_A, endpoint: epA1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "shared-alias" });
    h.service.setRoomKeeper({ room_id: h.room2Id, agent_id: OPERATOR, alias: "shared-alias" });

    // Keeper A asks room 1 while live.
    const askA = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 2001, startA1),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Question from A",
      return_address: epA1
    });

    // Keeper A goes down -> create failed deliveries across:
    // 1. Active room 1 blocker (keeper_process_unverified)
    // 2. Room 2 notice that will be archived before transfer (connect:ENOENT)
    // 3. Boot digest summary with temporarily invalid coverage (connect:ENOENT)
    // 4. Visitor reply to A's ask (return_process_gone)
    h.live.delete(h.pidKey(2001, startA1));
    h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Secret A blocker" });
    const g2 = h.service.addGoal({ room_id: h.room2Id, agent_id: MEMBER, brief: "Goal in room 2", completion_criterion: "Done" });
    h.service.closeGoal({ room_id: h.room2Id, agent_id: MEMBER, goal_id: g2.goal_id, status: "done", evidence: "Archived room notice" });
    h.service.beginHoldDigestStartup("boot-a");
    h.service.recordWorkerHoldDigests(
      [
        { worker_id: "w1", generation: 1, hold_reason: "crash_loop", cwd: h.workspace, body: "w1 held" },
        { worker_id: "w2", generation: 1, hold_reason: "crash_loop", cwd: h.workspace2, body: "w2 held" }
      ],
      "boot-a",
      (group) => group.map((g) => g.body).join("\n")
    );
    await h.service.flushWakes();
    // Simulate connect:* error_detail on the room-2 notice and digest, archive room 2, and drop digest coverage.
    h.service.db.prepare(
      "UPDATE keeper_deliveries SET error = 'native_wake_failed', error_detail = 'connect:ENOENT' WHERE room_id = ? OR digest_body IS NOT NULL"
    ).run(h.room2Id);
    h.service.db.prepare("UPDATE path_rooms SET archived_at = ? WHERE room_id = ?")
      .run("2026-12-14T01:30:00.000Z", h.room2Id);
    h.service.db.prepare("DELETE FROM keeper_digest_rooms").run();

    await h.service.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: askA.request_id,
      body: "Secret A reply"
    });
    expect(h.requests).toHaveLength(0);

    // Approved genuine transfer to genuinely different keeper B (same alias & inbox_id, different session/thread).
    h.live.add(h.pidKey(2002, startB1));
    const epB1 = h.endpointFor(THREAD_B, 2002, startB1);
    h.service.prepareKeeperTakeover({ alias: "shared-alias", agent_id: KEEPER_B, endpoint: epB1 }).commit();

    // Every pre-transfer A delivery (including archived room 2 and invalid-coverage summary) must be retired with
    // terminal keeper_changed, cleared error_detail, and auto_rearm_eligible = 0.
    const retiredNotices = h.service.db.prepare<[], { status: string; error: string | null; error_detail: string | null; auto_rearm_eligible: number }>(
      "SELECT status, error, error_detail, auto_rearm_eligible FROM keeper_deliveries"
    ).all();
    expect(retiredNotices.length).toBeGreaterThanOrEqual(3);
    for (const row of retiredNotices) {
      expect(row).toEqual({
        status: "failed",
        error: "keeper_changed",
        error_detail: null,
        auto_rearm_eligible: 0
      });
    }
    const retiredReplies = h.service.db.prepare<[], { status: string; error: string | null; error_detail: string | null; auto_rearm_eligible: number }>(
      "SELECT status, error, error_detail, auto_rearm_eligible FROM visitor_reply_deliveries"
    ).all();
    expect(retiredReplies).toEqual([{
      status: "failed",
      error: "keeper_changed",
      error_detail: null,
      auto_rearm_eligible: 0
    }]);

    // B goes down and reattaches on the same B thread, plus timed hold retries run -> ZERO sends of A's items to B!
    h.live.delete(h.pidKey(2002, startB1));
    h.live.add(h.pidKey(2003, startB2));
    h.service.registerKeeper({ alias: "shared-alias", agent_id: KEEPER_B, endpoint: h.endpointFor(THREAD_B, 2003, startB2) });
    h.service.db.prepare("UPDATE keeper_deliveries SET attempted_at = '2000-01-01T00:00:00.000Z'").run();
    expect(h.service.rearmHoldDigests("boot-a")).toBe(0);
    expect(h.service.rearmWorkerHoldDelivery({ worker_id: "w1", generation: 1, hold_reason: "crash_loop" })).toBe(false);
    await h.service.flushWakes();
    expect(h.requests).toHaveLength(0);
    expect(h.service.keeperInboxCatchUp(h.callerFor(KEEPER_B, THREAD_B, 2003, startB2)).items).toEqual([]);

    // Even if room 2 is unarchived and A takes back the alias (A -> B -> A), zero pre-transfer rows resurrect!
    h.service.db.prepare("UPDATE path_rooms SET archived_at = NULL WHERE room_id = ?").run(h.room2Id);
    h.live.delete(h.pidKey(2003, startB2));
    h.live.add(h.pidKey(2004, startA2));
    h.service.prepareKeeperTakeover({
      alias: "shared-alias",
      agent_id: KEEPER_A,
      endpoint: h.endpointFor(THREAD_A, 2004, startA2)
    }).commit();
    await h.service.flushWakes();
    expect(h.requests).toHaveLength(0);
  });

  test("Migration 66 boundary: pre-fix failed rows default auto_rearm_eligible=0, never auto-resend, stale ones become superseded, actionable ones stay read-only in delivery_gaps", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    const start2 = "Mon Dec 14 02:00:00 2026";
    h.live.add(h.pidKey(3001, start1));
    const ep1 = h.endpointFor(THREAD_A, 3001, start1);
    h.service.registerKeeper({ alias: "mig-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "mig-keeper" });

    const ask = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 3001, start1),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Pre-upgrade question",
      return_address: ep1
    });

    // Fail two blockers and one reply while keeper is down.
    h.live.delete(h.pidKey(3001, start1));
    const openBlocker = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Pre-upgrade open blocker" });
    const resolvedBlocker = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Pre-upgrade resolved blocker" });
    await h.service.flushWakes();
    await h.service.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "Pre-upgrade failed reply"
    });
    // Resolve the second blocker so it is already stale before upgrade, and flush while keeper is down.
    h.service.sendMessage({
      room_id: h.roomId,
      agent_id: OPERATOR,
      body: "Resolved pre-upgrade",
      resolves: resolvedBlocker.blocker_id
    });
    await h.service.flushWakes();

    // Roll the DB back to pre-Migration-66 schema (dropping auto_rearm_eligible and recovery_provenance) and close.
    h.service.db.exec(`
      ALTER TABLE keeper_deliveries DROP COLUMN auto_rearm_eligible;
      ALTER TABLE keeper_deliveries DROP COLUMN recovery_provenance;
      ALTER TABLE visitor_reply_deliveries DROP COLUMN auto_rearm_eligible;
      ALTER TABLE visitor_reply_deliveries DROP COLUMN recovery_provenance;
      DELETE FROM schema_migrations WHERE id = 66;
    `);
    h.service.close();

    // Reopen -> Migration 66 runs and defaults every pre-fix row to auto_rearm_eligible = 0, recovery_provenance = 'legacy'.
    const upgraded = h.openService();
    const migratedRows = upgraded.db.prepare<[], { auto_rearm_eligible: number; recovery_provenance: string }>(
      "SELECT auto_rearm_eligible, recovery_provenance FROM keeper_deliveries WHERE status = 'failed'"
    ).all();
    expect(migratedRows.length).toBeGreaterThanOrEqual(2);
    expect(migratedRows.every((r) => r.auto_rearm_eligible === 0 && r.recovery_provenance === "legacy")).toBe(true);

    // Same-session recovery runs on the upgraded DB.
    h.live.add(h.pidKey(3002, start2));
    const ep2 = h.endpointFor(THREAD_A, 3002, start2);
    upgraded.prepareKeeperTakeover({ alias: "mig-keeper", agent_id: KEEPER_A, endpoint: ep2 }).commit();
    await upgraded.flushWakes();

    // ZERO pre-fix rows were auto-resent!
    expect(h.requests).toHaveLength(0);

    // The resolved pre-fix blocker was marked superseded (0 sends); the open pre-fix blocker stays failed (eligible=0).
    const openNotice = upgraded.db.prepare<[string], { status: string; error: string | null; auto_rearm_eligible: number }>(`
      SELECT d.status, d.error, d.auto_rearm_eligible
      FROM keeper_deliveries d JOIN room_events e USING (event_seq)
      WHERE e.payload_json LIKE ?`).get(`%${openBlocker.blocker_id}%`)!;
    expect(openNotice).toEqual({ status: "failed", error: "keeper_process_unverified", auto_rearm_eligible: 0 });

    const staleNotice = upgraded.db.prepare<[string], { status: string; error: string | null; error_detail: string | null; auto_rearm_eligible: number }>(`
      SELECT d.status, d.error, d.error_detail, d.auto_rearm_eligible
      FROM keeper_deliveries d JOIN room_events e USING (event_seq)
      WHERE e.event_type = 'blocker_added' AND e.payload_json LIKE ?`).get(`%${resolvedBlocker.blocker_id}%`)!;
    expect(staleNotice).toEqual({ status: "failed", error: "superseded", error_detail: null, auto_rearm_eligible: 0 });

    // Read-only keeperInboxCatchUp surfaces the actionable pre-fix items in delivery_gaps (never false all-clear).
    const inbox = upgraded.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 3002, start2));
    expect(inbox.items).toEqual([]);
    expect(inbox.delivery_gaps).toMatchObject({
      pending_notices: 0,
      failed_notices: 2,
      legacy_failed_notices: 2,
      pending_replies: 0,
      failed_replies: 1,
      legacy_failed_replies: 1
    });
    expect(inbox.delivery_gaps!.rooms[0]).toMatchObject({
      room_id: h.roomId,
      open_blockers: 1,
      open_blocker_ids: [openBlocker.blocker_id],
      legacy_failed_deliveries: 3
    });

    // A NEW post-fix failure (auto_rearm_eligible=1) DOES auto-recover on the next recovery.
    h.live.delete(h.pidKey(3002, start2));
    upgraded.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Post-fix open blocker" });
    await upgraded.flushWakes();
    expect(h.requests).toHaveLength(0);

    const start3 = "Mon Dec 14 03:00:00 2026";
    h.live.add(h.pidKey(3003, start3));
    upgraded.prepareKeeperTakeover({ alias: "mig-keeper", agent_id: KEEPER_A, endpoint: h.endpointFor(THREAD_A, 3003, start3) }).commit();
    await upgraded.flushWakes();
    expect(h.requests).toHaveLength(1);
    const afterPostFix = upgraded.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 3003, start3));
    expect(afterPostFix.items).toHaveLength(1);
    expect(afterPostFix.items[0]!.text).toContain("Post-fix open blocker");
  });

  test("actionable current-state reconciliation supersedes withdrawn/resolved blockers and stale idle escalations before rearm and before write", async () => {
    const nowMs = Date.parse("2026-12-14T05:00:00.000Z");
    const h = makeHarness({ now: () => new Date(nowMs) });
    const start1 = "Mon Dec 14 01:00:00 2026";
    const start2 = "Mon Dec 14 02:00:00 2026";
    h.live.add(h.pidKey(4001, start1));
    const ep1 = h.endpointFor(THREAD_A, 4001, start1);
    h.service.registerKeeper({ alias: "recon-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "recon-keeper" });

    // Open a goal so idle escalation can trigger.
    const goal = h.service.addGoal({ room_id: h.roomId, agent_id: MEMBER, brief: "Open goal", completion_criterion: "Done" });
    h.live.delete(h.pidKey(4001, start1));

    const bWithdrawn = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Will be withdrawn before rearm" });
    const bResolvedBeforeWrite = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Will be resolved right before write" });
    const bOpen = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Still open blocker" });

    // Trigger a room_idle_escalated keeper delivery while keeper is down.
    const eval1 = h.service.evaluateIdleRoom({ room_id: h.roomId, now: new Date(nowMs), has_busy_worker: false, idle_server_endpoints: [] });
    expect(eval1.action).toBe("none");
    const eval2 = h.service.evaluateIdleRoom({ room_id: h.roomId, now: new Date(nowMs + 20 * 60_000), has_busy_worker: false, idle_server_endpoints: [] });
    expect(eval2.action).toBe("escalated");

    await h.service.flushWakes();
    expect(h.requests).toHaveLength(0);

    // Withdraw bWithdrawn AND close the goal (making the idle escalation episode stale!) BEFORE recovery.
    h.service.withdrawBlocker({ room_id: h.roomId, agent_id: MEMBER, blocker_id: bWithdrawn.blocker_id, reason: "No longer needed" });
    h.service.closeGoal({ room_id: h.roomId, agent_id: MEMBER, goal_id: goal.goal_id, status: "done", evidence: "Finished" });

    // Now bring keeper back; resolve bResolvedBeforeWrite inside transport right before can_send!
    h.live.add(h.pidKey(4002, start2));
    let resolvedInFlight = false;
    h.setDeliver((req) => {
      if (!resolvedInFlight && req.text.includes("Will be resolved right before write")) {
        resolvedInFlight = true;
        h.service.sendMessage({
          room_id: h.roomId,
          agent_id: OPERATOR,
          body: "Resolved mid-flight",
          resolves: bResolvedBeforeWrite.blocker_id
        });
        // Re-check can_send just like the real transport does before writing bytes.
        if (req.can_send && !req.can_send()) {
          return { outcome: "failed", error: "not_admitted" };
        }
      }
      h.requests.push(req);
      if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "not_admitted" };
      return { outcome: "queued" };
    });

    h.service.prepareKeeperTakeover({ alias: "recon-keeper", agent_id: KEEPER_A, endpoint: h.endpointFor(THREAD_A, 4002, start2) }).commit();
    await h.service.flushWakes(undefined, KEEPER_A);

    const deliveredTexts = h.requests.map((r) => r.text).join("\n");
    expect(deliveredTexts).toContain("Still open blocker");
    expect(deliveredTexts).not.toContain("Will be withdrawn before rearm");
    expect(deliveredTexts).not.toContain("Will be resolved right before write");
    expect(deliveredTexts).not.toContain("room_idle_escalated");

    // Verify all 3 stale items were marked superseded with zero sends.
    const staleErrors = h.service.db.prepare<[], { event_type: string; status: string; error: string | null }>(`
      SELECT e.event_type, d.status, d.error
      FROM keeper_deliveries d JOIN room_events e USING (event_seq)
      WHERE d.error = 'superseded' ORDER BY e.event_seq ASC`).all();
    expect(staleErrors.map((r) => r.event_type)).toEqual(["blocker_added", "blocker_added", "room_idle_escalated"]);
    expect(bOpen.blocker_id).toBeTruthy();
  });

  test("visitor_requests refresh skips ordinary visitors, joined requesters, and archived rooms; concurrent flushes write once; late callbacks lose to ACK; restart sweep delivers once", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    const start2 = "Mon Dec 14 02:00:00 2026";
    h.live.add(h.pidKey(5001, start1));
    h.live.add(h.pidKey(5099, start1));
    const ep1 = h.endpointFor(THREAD_A, 5001, start1);
    h.service.registerKeeper({ alias: "race-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "race-keeper" });

    // 1. Ordinary visitor request (not keeper-bound).
    const ordinaryAsk = await h.service.askRoom({
      agent_id: "codex:ordinary-visitor",
      room_id: h.roomId,
      to: [MEMBER],
      body: "Ordinary visitor ask",
      return_address: {
        transport: "codex_queue",
        address: "019c0000-0000-7000-8000-0000000000cc",
        secret: null,
        harness_session_id: "harness:019c0000-0000-7000-8000-0000000000cc",
        host_id: HOST,
        pid: 5099,
        process_started_at: start1
      }
    });
    // 2. Keeper-bound ask in room 2 which will be archived before recovery.
    const archivedAsk = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 5001, start1),
      room_id: h.room2Id,
      to: [MEMBER],
      body: "Ask in soon-archived room",
      return_address: ep1
    });
    h.service.db.prepare("UPDATE path_rooms SET archived_at = ? WHERE room_id = ?")
      .run("2026-12-14T01:30:00.000Z", h.room2Id);

    // 3. Keeper-bound ask in room 1 for restart sweep + concurrent flush + late callback tests.
    const liveAsk = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 5001, start1),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Live keeper ask",
      return_address: ep1
    });

    // Old PID dies; fail both a blocker and a reply.
    h.live.delete(h.pidKey(5001, start1));
    h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Survives restart sweep" });
    await h.service.flushWakes();
    await h.service.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: liveAsk.request_id,
      body: "Reply survives restart sweep"
    });

    // Commit same-session recovery WITHOUT flushing, then simulate a service restart!
    h.live.add(h.pidKey(5002, start2));
    h.service.prepareKeeperTakeover({ alias: "race-keeper", agent_id: KEEPER_A, endpoint: h.endpointFor(THREAD_A, 5002, start2) }).commit();

    // Ordinary visitor and archived room requests were NOT refreshed.
    expect(h.service.db.prepare<[string], { return_pid: number }>(
      "SELECT return_pid FROM visitor_requests WHERE request_id = ?"
    ).get(ordinaryAsk.request_id)!.return_pid).toBe(5099);
    expect(h.service.db.prepare<[string], { return_pid: number }>(
      "SELECT return_pid FROM visitor_requests WHERE request_id = ?"
    ).get(archivedAsk.request_id)!.return_pid).toBe(5001);
    expect(h.service.db.prepare<[string], { return_pid: number }>(
      "SELECT return_pid FROM visitor_requests WHERE request_id = ?"
    ).get(liveAsk.request_id)!.return_pid).toBe(5002);

    h.service.close();

    // Restart: new service instance runs TWO concurrent flushWakes() calls -> strictly 1 write each!
    let deliverCount = 0;
    const restarted = h.openService(async (req) => {
      deliverCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      h.requests.push(req);
      if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "not_admitted" };
      return { outcome: "queued" };
    });
    await Promise.all([restarted.flushWakes(), restarted.flushWakes()]);
    expect(deliverCount).toBe(2); // 1 blocker + 1 reply, strictly once each

    // Late old callback loses to ACK: acknowledge while an old dispatch is in flight.
    let resolveLate!: (result: NativeWakeResult) => void;
    const lateService = h.openService(() => new Promise<NativeWakeResult>((resolve) => {
      resolveLate = resolve;
    }));
    lateService.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "ACK beats late callback" });
    const lateFlush = lateService.flushWakes();
    const token = lateService.db.prepare<[], { token: string }>(
      "SELECT token FROM keeper_deliveries WHERE status = 'dispatching' ORDER BY event_seq DESC LIMIT 1"
    ).get()!.token;
    expect(lateService.acknowledgeNativeDelivery({
      agent_id: KEEPER_A,
      token,
      harness_session_id: `harness:${THREAD_A}`,
      host_id: HOST
    }).status).toBe("acknowledged");
    resolveLate({ outcome: "failed", error: "native_wake_failed", detail: "connect:ECONNREFUSED" });
    await lateFlush;

    const ackedRow = lateService.db.prepare<[string], { status: string; error: string | null; acknowledged_at: string | null }>(
      "SELECT status, error, acknowledged_at FROM keeper_deliveries WHERE token = ?"
    ).get(token)!;
    expect(ackedRow.acknowledged_at).toBeTruthy();
    expect(ackedRow.error).toBeNull();
  });

  test("CLI visibility: tt keeper inbox reports delivery_gaps instead of false all-clear; tt keeper show and tt status surface unreachable/failed keeper durably", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    const start2 = "Mon Dec 14 02:00:00 2026";
    h.live.add(h.pidKey(6001, start1));
    const ep1 = h.endpointFor(THREAD_A, 6001, start1);
    h.service.registerKeeper({ alias: "vis-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "vis-keeper" });

    // Create a failed delivery while keeper is down.
    h.live.delete(h.pidKey(6001, start1));
    const blocker = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Visibility blocker" });
    await h.service.flushWakes();

    const runtime = { commands: new TalkingStickCommands(h.service), close() {} } as unknown as Runtime;
    const readOut = captureStdout();

    // 1. tt keeper show surfaces process unverified + recoverable breakdown + latest error.
    await handleKeeperCommand(runtime, parseCommand(["keeper", "show", "--in", h.roomId, "--text"]));
    expect(readOut()).toContain("process unverified");
    expect(readOut()).toContain("1 failed (1 recoverable; latest: keeper_process_unverified)");

    // 2. tt status --text surfaces durable unreachable + recoverable keeper line independent of new events.
    handleHealthCommand(runtime, parseCommand(["status", h.workspace, "--text"]));
    expect(readOut()).toContain("Keeper:   vis-keeper (process unverified, 1 recoverable, latest: keeper_process_unverified)");

    // 3. Provably legacy failed row (auto_rearm_eligible=0, recovery_provenance='legacy') on a live keeper:
    //    keeperInboxCatchUp is read-only and tt keeper inbox --text refuses a false all-clear.
    h.service.db.prepare("UPDATE keeper_deliveries SET auto_rearm_eligible = 0, recovery_provenance = 'legacy'").run();
    h.live.add(h.pidKey(6002, start2));
    h.service.prepareKeeperTakeover({ alias: "vis-keeper", agent_id: KEEPER_A, endpoint: h.endpointFor(THREAD_A, 6002, start2) }).commit();
    const page = h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 6002, start2));
    expect(page.items).toEqual([]);
    expect(page.delivery_gaps).toMatchObject({
      failed_notices: 1,
      recoverable_failed_notices: 0,
      manual_failed_notices: 1,
      legacy_failed_notices: 1,
      rooms: [expect.objectContaining({
        room_id: h.roomId,
        open_blockers: 1,
        open_blocker_ids: [blocker.blocker_id]
      })]
    });

    const commands = new TalkingStickCommands(h.service);
    commands.keeperInboxCatchUp = () => page;
    const inboxOut = captureStdout();
    await handleKeeperCommand({ commands, close() {} } as unknown as Runtime, parseCommand(["keeper", "inbox", "--text"]));
    const renderedInbox = inboxOut();
    expect(renderedInbox).toContain("Delivery gaps remain (not all clear)");
    expect(renderedInbox).toContain("manual-only failed");
    expect(renderedInbox).toContain("1 pre-upgrade");
    expect(renderedInbox).toContain(`open blockers: ${blocker.blocker_id}`);
    expect(renderedInbox).not.toContain("No unacknowledged keeper deliveries.");

    // 4. Approved takeover via CLI `tt keeper register` flushes wakes immediately without waiting for another event.
    let flushedOnTakeover = false;
    const takeoverCommands = new TalkingStickCommands(h.service);
    takeoverCommands.registerKeeper = () => {
      throw new ProtocolError("keeper_alias_in_use", "in use");
    };
    takeoverCommands.prepareKeeperTakeover = () => ({
      request: {
        caller: { alias: "vis-keeper", agent_id: KEEPER_A, pid: 6002, transport: "codex_queue" },
        rooms: [{ room_id: h.roomId, canonical_path: h.workspace }]
      },
      commit: () => ({
        alias: "vis-keeper",
        agent_id: KEEPER_A,
        transport: "codex_queue",
        reachable: true,
        reattached: true
      })
    });
    takeoverCommands.flushWakes = async () => {
      flushedOnTakeover = true;
    };
    const origCodexThread = process.env.CODEX_THREAD_ID;
    process.env.CODEX_THREAD_ID = THREAD_A;
    try {
      await handleKeeperCommand(
        { commands: takeoverCommands, close() {} } as unknown as Runtime,
        parseCommand(["keeper", "register", "vis-keeper", "--text"]),
        async () => "approved"
      );
    } finally {
      if (origCodexThread === undefined) delete process.env.CODEX_THREAD_ID;
      else process.env.CODEX_THREAD_ID = origCodexThread;
    }
    expect(flushedOnTakeover).toBe(true);
  });

  test("F1: read-only keeperInboxCatchUp preserves pre-Migration-66 and pre-63 compatibility without mutating the database", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    h.live.add(h.pidKey(7001, start1));
    const ep1 = h.endpointFor(THREAD_A, 7001, start1);
    h.service.registerKeeper({ alias: "ro-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "ro-keeper" });

    // Strip migrations 63, 65, and 66 to simulate a pre-63 / pre-66 database on disk.
    const stripToPre63 = (db: TalkingStickService["db"]) => {
      db.exec(`
        DROP TABLE IF EXISTS room_idle_watch;
        ALTER TABLE keeper_deliveries DROP COLUMN keeper_hint_sent;
        ALTER TABLE visitor_reply_deliveries DROP COLUMN keeper_hint_sent;
        ALTER TABLE keeper_deliveries DROP COLUMN auto_rearm_eligible;
        ALTER TABLE keeper_deliveries DROP COLUMN recovery_provenance;
        ALTER TABLE visitor_reply_deliveries DROP COLUMN auto_rearm_eligible;
        ALTER TABLE visitor_reply_deliveries DROP COLUMN recovery_provenance;
        DELETE FROM schema_migrations WHERE id IN (63, 65, 66);
      `);
    };

    // Case 1: empty registered inbox on pre-63/pre-66 read-only DB (verify zero writes via PRAGMA data_version & file mtime).
    stripToPre63(h.service.db);
    h.service.close();

    const dbPath = resolveDatabasePath({ dataDir: h.dataDir });
    const bytesBefore1 = fs.readFileSync(dbPath);
    const roDb1 = openSqlite(dbPath, { readonly: true, timeout: 1000 });
    cleanup.push(() => roDb1.close());
    const roService1 = new TalkingStickService({
      db: roDb1,
      hostId: HOST,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = proc.harness_process_started_at ?? proc.process_started_at;
        return h.live.has(h.pidKey(pid, started)) ? "alive" : "gone";
      }
    });
    expect(roService1.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 7001, start1))).toEqual({
      items: [],
      has_more: false
    });
    expect(roService1.getRoomKeeper(h.roomId)).toMatchObject({
      alias: "ro-keeper",
      recoverable_failed: 0,
      manual_failed: 0,
      legacy_failed: 0,
      in_flight_unknown: 0
    });
    // Verify schema and bytes on disk were not mutated by the read-only reader.
    expect(roDb1.prepare("SELECT id FROM schema_migrations WHERE id IN (63, 65, 66)").all()).toEqual([]);
    roDb1.close();
    expect(fs.readFileSync(dbPath).equals(bytesBefore1)).toBe(true);

    // Case 2: pre-63/pre-66 read-only DB with legacy failed notice and legacy failed reply.
    const rw = h.openService();
    const ask = await rw.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 7001, start1),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Pre-upgrade read-only ask",
      return_address: ep1
    });
    h.live.delete(h.pidKey(7001, start1));
    const blocker = rw.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Pre-upgrade read-only blocker" });
    await rw.flushWakes();
    await rw.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "Pre-upgrade read-only reply"
    });
    stripToPre63(rw.db);
    rw.close();

    h.live.add(h.pidKey(7001, start1));
    const roDb2 = openSqlite(dbPath, { readonly: true, timeout: 1000 });
    cleanup.push(() => roDb2.close());
    const roService2 = new TalkingStickService({
      db: roDb2,
      hostId: HOST,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = proc.harness_process_started_at ?? proc.process_started_at;
        return h.live.has(h.pidKey(pid, started)) ? "alive" : "gone";
      }
    });
    const legacyPage = roService2.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 7001, start1));
    expect(legacyPage.items).toEqual([]);
    expect(legacyPage.delivery_gaps).toMatchObject({
      pending_notices: 0,
      failed_notices: 1,
      legacy_failed_notices: 1,
      pending_replies: 0,
      failed_replies: 1,
      legacy_failed_replies: 1,
      rooms: [expect.objectContaining({
        room_id: h.roomId,
        open_blockers: 1,
        open_blocker_ids: [blocker.blocker_id],
        failed_deliveries: 2,
        legacy_failed_deliveries: 2,
        idle_wait: null
      })]
    });
    expect(roDb2.prepare("SELECT id FROM schema_migrations WHERE id IN (63, 65, 66)").all()).toEqual([]);
  });

  test("F2: delivery_gaps exposes room blockers and idle_wait only under exact current designation, never on foreign or reassigned rooms", async () => {
    const h = makeHarness();
    const workspace3 = path.join(h.root, "room-c");
    fs.mkdirSync(workspace3, { recursive: true });
    const startA = "Mon Dec 14 01:00:00 2026";
    const startB = "Mon Dec 14 01:05:00 2026";
    h.live.add(h.pidKey(8001, startA));
    h.live.add(h.pidKey(8002, startB));
    h.live.add(h.pidKey(8099, startA));
    const memberMeta = {
      pid: 8099,
      process_started_at: startA,
      host_id: HOST,
      harness_name: "claude" as const,
      harness_session_id: "harness:member-lead",
      harness_host_id: HOST,
      harness_pid: 8099,
      harness_process_started_at: startA
    };
    h.service.joinPath({ agent_id: MEMBER, context_path: h.workspace, process_metadata: memberMeta });
    h.service.joinPath({ agent_id: MEMBER, context_path: h.workspace2, process_metadata: memberMeta });
    const room3Id = h.service.joinPath({ agent_id: MEMBER, context_path: workspace3, process_metadata: memberMeta }).room_id;
    const epA = h.endpointFor(THREAD_A, 8001, startA);
    const epB = h.endpointFor(THREAD_B, 8002, startB);

    h.service.registerKeeper({ alias: "keeper-a", agent_id: KEEPER_A, endpoint: epA });
    h.service.registerKeeper({ alias: "keeper-b", agent_id: KEEPER_B, endpoint: epB });
    // room1 starts designated to A (will be reassigned to B); room2 is foreign (designated to B); room3 stays A's.
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "keeper-a" });
    h.service.setRoomKeeper({ room_id: h.room2Id, agent_id: OPERATOR, alias: "keeper-b" });
    h.service.setRoomKeeper({ room_id: room3Id, agent_id: OPERATOR, alias: "keeper-a" });

    // Record open goal + open blocker + active idle_wait in ALL three rooms.
    const setupRoomDecision = (targetRoomId: string, label: string) => {
      const g = h.service.addGoal({ room_id: targetRoomId, agent_id: MEMBER, brief: `Goal ${label}`, completion_criterion: "Done" });
      const b = h.service.addBlocker({ room_id: targetRoomId, agent_id: MEMBER, body: `Blocker ${label}` });
      const ep = h.service.getRoomState({ room_id: targetRoomId }).room;
      expect(ep.room_id).toBe(targetRoomId);
      const waitCheck = h.service.evaluateIdleRoom({
        room_id: targetRoomId,
        now: new Date("2026-12-14T02:00:00.000Z"),
        has_busy_worker: false,
        idle_server_endpoints: []
      });
      expect(waitCheck.action).toBe("none");
      // Read the exact episode key from room_idle_watch to record a genuine active idle_wait.
      const watch = h.service.db.prepare<[string], { episode_key: string }>(
        "SELECT episode_key FROM room_idle_watch WHERE room_id = ?"
      ).get(targetRoomId)!;
      h.service.recordRoomIdleWait({
        room_id: targetRoomId,
        agent_id: MEMBER,
        episode_key: watch.episode_key,
        goal_ids: [g.goal_id],
        blocker_ids: [b.blocker_id],
        reason: `Waiting on ${label} decision`
      });
      return b;
    };

    const askReassigned = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 8001, startA),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Ask before reassignment",
      return_address: epA
    });
    const askForeign = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 8001, startA),
      room_id: h.room2Id,
      to: [MEMBER],
      body: "Foreign visitor ask in B's room",
      return_address: epA
    });
    const askOwn = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 8001, startA),
      room_id: room3Id,
      to: [MEMBER],
      body: "Ask in A's own room",
      return_address: epA
    });

    // A goes away; unrelated blockers & idle waits open in all 3 rooms, and all 3 replies fail return_process_gone.
    h.live.delete(h.pidKey(8001, startA));
    setupRoomDecision(h.roomId, "reassigned-room");
    setupRoomDecision(h.room2Id, "foreign-B-room");
    const ownBlocker = setupRoomDecision(room3Id, "own-A-room");
    await h.service.flushWakes();

    await h.service.replyToRequestAndWake({ agent_id: MEMBER, request_id: askReassigned.request_id, body: "Reply in reassigned room" });
    await h.service.replyToRequestAndWake({ agent_id: MEMBER, request_id: askForeign.request_id, body: "Reply in foreign room" });
    await h.service.replyToRequestAndWake({ agent_id: MEMBER, request_id: askOwn.request_id, body: "Reply in own room" });

    // Reassign room1 away from A to B.
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "keeper-b" });

    // A comes back live on the same incarnation and reads its inbox (without flushing).
    h.live.add(h.pidKey(8001, startA));
    const page = h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 8001, startA));
    expect(page.delivery_gaps).toBeDefined();
    const byId = new Map(page.delivery_gaps!.rooms.map((r) => [r.room_id, r]));

    // 1. Foreign room (designated to B): scoped reply gap visible, ZERO leaked blockers or idle_wait!
    expect(byId.get(h.room2Id)).toEqual({
      room_id: h.room2Id,
      path: fs.realpathSync(h.workspace2),
      open_blockers: 0,
      open_blocker_ids: [],
      pending_deliveries: 0,
      failed_deliveries: 1,
      recoverable_failed_deliveries: 1,
      manual_failed_deliveries: 0,
      legacy_failed_deliveries: 0,
      in_flight_deliveries: 0,
      idle_wait: null
    });

    // 2. Reassigned room (moved from A to B): scoped reply gap visible, ZERO leaked blockers or idle_wait!
    expect(byId.get(h.roomId)).toEqual({
      room_id: h.roomId,
      path: fs.realpathSync(h.workspace),
      open_blockers: 0,
      open_blocker_ids: [],
      pending_deliveries: 0,
      failed_deliveries: 1,
      recoverable_failed_deliveries: 1,
      manual_failed_deliveries: 0,
      legacy_failed_deliveries: 0,
      in_flight_deliveries: 0,
      idle_wait: null
    });

    // 3. Own currently designated room: open blockers and active idle_wait ARE exposed!
    expect(byId.get(room3Id)).toMatchObject({
      room_id: room3Id,
      path: fs.realpathSync(workspace3),
      open_blockers: 1,
      open_blocker_ids: [ownBlocker.blocker_id],
      idle_wait: {
        open_blocker_ids: [ownBlocker.blocker_id],
        reason: "Waiting on own-A-room decision"
      }
    });
  });

  test("F3: unacknowledged dispatching rows outside readable held items surface as scoped in-flight gaps without token or resend", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    h.live.add(h.pidKey(9001, start1));
    const ep1 = h.endpointFor(THREAD_A, 9001, start1);
    h.service.registerKeeper({ alias: "inflight-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "inflight-keeper" });

    const ask = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 9001, start1),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Interrupted dispatch ask",
      return_address: ep1
    });
    const blocker = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Interrupted dispatch blocker" });
    h.service.replyToRequest({ agent_id: MEMBER, request_id: ask.request_id, body: "Interrupted dispatch reply" });

    // Simulate process interruption right after pending -> dispatching claim with delivery_mode NULL.
    h.service.db.prepare("UPDATE keeper_deliveries SET status = 'dispatching', delivery_mode = NULL").run();
    h.service.db.prepare("UPDATE visitor_reply_deliveries SET status = 'dispatching', delivery_mode = NULL").run();

    const noticeToken = h.service.db.prepare<[], { token: string }>("SELECT token FROM keeper_deliveries").get()!.token;
    const replyToken = h.service.db.prepare<[], { token: string }>("SELECT token FROM visitor_reply_deliveries").get()!.token;

    // Re-registering and flushing MUST perform zero transport writes (never resend unknown in-flight).
    h.service.registerKeeper({ alias: "inflight-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    await h.service.flushWakes(undefined, KEEPER_A);
    expect(h.requests).toHaveLength(0);

    // Inbox reports empty items AND scoped in-flight gaps (no false all-clear, no tokens leaked).
    const page = h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 9001, start1));
    expect(page.items).toEqual([]);
    expect(page.delivery_gaps).toMatchObject({
      pending_notices: 0,
      failed_notices: 0,
      in_flight_notices: 1,
      pending_replies: 0,
      failed_replies: 0,
      in_flight_replies: 1,
      rooms: [expect.objectContaining({
        room_id: h.roomId,
        open_blockers: 1,
        open_blocker_ids: [blocker.blocker_id],
        in_flight_deliveries: 2
      })]
    });
    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain(noticeToken);
    expect(serialized).not.toContain(replyToken);
    expect(h.service.getRoomKeeper(h.roomId)).toMatchObject({ in_flight_unknown: 1 });
  });

  test("F4: ACK during dispatching held send excludes the row from move counts and genuine transfer retirement while preserving ACK", async () => {
    const h = makeHarness();
    const startA = "Mon Dec 14 01:00:00 2026";
    const startB = "Mon Dec 14 02:00:00 2026";
    h.live.add(h.pidKey(9101, startA));
    const epA = h.endpointFor(THREAD_A, 9101, startA);
    h.service.registerKeeper({ alias: "ack-race", agent_id: KEEPER_A, endpoint: epA });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "ack-race" });

    h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Acked during on_queue" });
    let ackedToken = "";
    h.setDeliver((req) => {
      expect(req.on_queue?.()).toBe(true);
      const heldPage = h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 9101, startA));
      expect(heldPage.items).toHaveLength(1);
      ackedToken = heldPage.items[0]!.token;
      expect(h.service.acknowledgeNativeDelivery({
        agent_id: KEEPER_A,
        token: ackedToken,
        harness_session_id: `harness:${THREAD_A}`,
        host_id: HOST
      }).status).toBe("acknowledged");
      return { outcome: "queued" };
    });

    await h.service.flushWakes();
    expect(ackedToken).toBeTruthy();

    // ACK won; late queued result skipped, AND move state reports ZERO dispatching deliveries.
    expect(h.service.getRoomKeeperMoveState(h.roomId)).toMatchObject({
      pending_deliveries: 0,
      dispatching_deliveries: 0
    });
    expect(h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 9101, startA))).toEqual({
      items: [],
      has_more: false
    });

    // Subsequent genuine transfer to B must NOT overwrite the already-acknowledged dispatching row!
    h.live.add(h.pidKey(9102, startB));
    h.service.prepareKeeperTakeover({
      alias: "ack-race",
      agent_id: KEEPER_B,
      endpoint: h.endpointFor(THREAD_B, 9102, startB)
    }).commit();

    const row = h.service.db.prepare<[string], { status: string; error: string | null; acknowledged_at: string | null }>(
      "SELECT status, error, acknowledged_at FROM keeper_deliveries WHERE token = ?"
    ).get(ackedToken)!;
    expect(row.acknowledged_at).toBeTruthy();
    expect(row.error).toBeNull();
    expect(row.status).not.toBe("failed");
  });

  test("R1: mixed room separates recoverable, manual-only, and provably pre-upgrade counts at read time without new events or widening retry eligibility", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    h.live.add(h.pidKey(9201, start1));
    const ep1 = h.endpointFor(THREAD_A, 9201, start1);
    h.service.registerKeeper({ alias: "mixed-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "mixed-keeper" });

    // 1. Open legacy blocker (auto_rearm_eligible=0, recovery_provenance='legacy')
    const legacyOpen = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Legacy open decision" });
    // 2. Resolved legacy blocker (stale -> excluded immediately at read time without re-registration!)
    const legacyResolved = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Legacy resolved decision" });
    // 3. Post-fix recoverable failure (auto_rearm_eligible=1, recovery_provenance='tracked')
    h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Post-fix recoverable decision" });

    // Fail the 3 blockers while keeper is down.
    h.live.delete(h.pidKey(9201, start1));
    await h.service.flushWakes();

    // Mark the first two as provably pre-upgrade legacy, and resolve the second one.
    const markLegacy = (bodyNeedle: string) => {
      h.service.db.prepare(`UPDATE keeper_deliveries SET auto_rearm_eligible = 0, recovery_provenance = 'legacy'
        WHERE event_seq IN (SELECT event_seq FROM room_events WHERE payload_json LIKE ?)`).run(`%${bodyNeedle}%`);
    };
    markLegacy("Legacy open decision");
    markLegacy("Legacy resolved decision");
    h.service.sendMessage({ room_id: h.roomId, agent_id: OPERATOR, resolves: legacyResolved.blocker_id, body: "Resolved" });
    // Deliver a post-fix non-retryable failure (not_admitted -> auto_rearm_eligible=0, recovery_provenance='tracked'!)
    h.live.add(h.pidKey(9201, start1));
    h.setDeliver(() => ({ outcome: "failed", error: "not_admitted" }));
    await h.service.flushWakes(); // fails the operator resolution notice with not_admitted (tracked, manual-only, NOT legacy!)

    // Simulate restart without any new room event.
    h.service.close();
    h.setDeliver(undefined);
    const restarted = h.openService();

    // Read-time summary immediately excludes the resolved legacy blocker, separates recoverable (1)
    // from manual-only (2 = 1 provably legacy + 1 post-fix not_admitted), and NEVER labels not_admitted as pre-upgrade!
    const summary = restarted.getRoomKeeper(h.roomId)!;
    expect(summary).toMatchObject({
      recoverable_failed: 1,
      manual_failed: 2,
      legacy_failed: 1,
      in_flight_unknown: 0
    });

    const page = restarted.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 9201, start1));
    expect(page.delivery_gaps).toMatchObject({
      failed_notices: 3,
      recoverable_failed_notices: 1,
      manual_failed_notices: 2,
      legacy_failed_notices: 1,
      rooms: [expect.objectContaining({
        room_id: h.roomId,
        open_blocker_ids: expect.arrayContaining([legacyOpen.blocker_id])
      })]
    });

    // CLI surfaces distinguish recoverable vs manual review (1 pre-upgrade) with /goals or room history guidance.
    const runtime = { commands: new TalkingStickCommands(restarted), close() {} } as unknown as Runtime;
    const out = captureStdout();
    handleHealthCommand(runtime, parseCommand(["status", h.workspace, "--text"]));
    expect(out()).toContain("1 recoverable");
    expect(out()).toContain("2 manual review (1 pre-upgrade)");
    expect(out()).toContain("/goals");

    // Re-registering + flushing recovers ONLY the 1 post-fix recoverable row — never widens retry to legacy or not_admitted!
    restarted.registerKeeper({ alias: "mixed-keeper", agent_id: KEEPER_A, endpoint: ep1 });
    await restarted.flushWakes(undefined, KEEPER_A);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]!.text).toContain("Post-fix recoverable decision");
  });

  test("archive + PID change + restore reconciles bound requests (designated and distinct visitor keeper) without re-registration, skips unrelated rooms, and blocks different-keeper transfer", async () => {
    const h = makeHarness();
    const start1 = "Mon Dec 14 01:00:00 2026";
    const start2 = "Mon Dec 14 02:00:00 2026";
    const start3 = "Mon Dec 14 03:00:00 2026";
    const workspace3 = path.join(h.root, "room-transfer-archive");
    fs.mkdirSync(workspace3, { recursive: true });
    const room3Id = h.service.joinPath({ agent_id: MEMBER, context_path: workspace3 }).room_id;

    // Register Keeper A (designated for room1 & room2) and distinct visitor Keeper B (not designated for room1).
    h.live.add(h.pidKey(9301, start1));
    h.live.add(h.pidKey(9302, start1));
    const epA1 = h.endpointFor(THREAD_A, 9301, start1);
    const epB1 = h.endpointFor(THREAD_B, 9302, start1);
    h.service.registerKeeper({ alias: "arch-a", agent_id: KEEPER_A, endpoint: epA1 });
    h.service.registerKeeper({ alias: "arch-b", agent_id: KEEPER_B, endpoint: epB1 });
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "arch-a" });
    h.service.setRoomKeeper({ room_id: h.room2Id, agent_id: OPERATOR, alias: "arch-a" });

    // Both A (designated) and B (distinct visitor keeper) ask room1; A also asks unrelated room2.
    const askA = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 9301, start1),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Designated ask before archive",
      return_address: epA1
    });
    const askB = await h.service.askRoom({
      ...h.callerFor(KEEPER_B, THREAD_B, 9302, start1),
      room_id: h.roomId,
      to: [MEMBER],
      body: "Visitor keeper ask before archive",
      return_address: epB1
    });
    const askOtherRoom = await h.service.askRoom({
      ...h.callerFor(KEEPER_A, THREAD_A, 9301, start1),
      room_id: h.room2Id,
      to: [MEMBER],
      body: "Ask in unrelated room2",
      return_address: epA1
    });

    // Queue pending replies without flushing, add goals to retain rooms, leave, and archive room1 & room2.
    h.service.replyToRequest({ agent_id: MEMBER, request_id: askA.request_id, body: "Pending reply to A" });
    h.service.replyToRequest({ agent_id: MEMBER, request_id: askB.request_id, body: "Pending reply to B" });
    h.service.addGoal({ room_id: h.roomId, agent_id: MEMBER, brief: "Retain room1", completion_criterion: "Done" });
    h.service.addGoal({ room_id: h.room2Id, agent_id: MEMBER, brief: "Retain room2", completion_criterion: "Done" });
    h.service.leaveRoom({ room_id: h.roomId, agent_id: MEMBER });
    h.service.leaveRoom({ room_id: h.room2Id, agent_id: MEMBER });
    h.service.setRoomArchived({ room_id: h.roomId, archived: true, agent_id: OPERATOR });
    h.service.setRoomArchived({ room_id: h.room2Id, archived: true, agent_id: OPERATOR });

    // Both old PIDs die; both A and B complete approved same-thread host PID moves while rooms are archived.
    h.live.delete(h.pidKey(9301, start1));
    h.live.delete(h.pidKey(9302, start1));
    h.live.add(h.pidKey(9401, start2));
    h.live.add(h.pidKey(9402, start2));
    h.service.prepareKeeperTakeover({ alias: "arch-a", agent_id: KEEPER_A, endpoint: h.endpointFor(THREAD_A, 9401, start2) }).commit();
    h.service.prepareKeeperTakeover({ alias: "arch-b", agent_id: KEEPER_B, endpoint: h.endpointFor(THREAD_B, 9402, start2) }).commit();

    // While archived: flush stays muted (pending, zero sends) and return_pid stays untouched at old PIDs.
    await h.service.flushWakes();
    expect(h.requests).toHaveLength(0);
    expect(h.service.db.prepare<[string], { return_pid: number }>("SELECT return_pid FROM visitor_requests WHERE request_id = ?").get(askA.request_id)!.return_pid).toBe(9301);
    expect(h.service.db.prepare<[string], { return_pid: number }>("SELECT return_pid FROM visitor_requests WHERE request_id = ?").get(askB.request_id)!.return_pid).toBe(9302);
    expect(h.service.db.prepare<[string], { return_pid: number }>("SELECT return_pid FROM visitor_requests WHERE request_id = ?").get(askOtherRoom.request_id)!.return_pid).toBe(9301);
    expect(h.service.db.prepare<[], { status: string }>("SELECT status FROM visitor_reply_deliveries ORDER BY event_seq").all().map((r) => r.status)).toEqual(["pending", "pending"]);

    // Restore ONLY room1 (no fresh registration!) -> room1 requests refresh; unrelated room2 stays untouched.
    h.service.setRoomArchived({ room_id: h.roomId, archived: false, agent_id: OPERATOR });
    expect(h.service.db.prepare<[string], { return_pid: number }>("SELECT return_pid FROM visitor_requests WHERE request_id = ?").get(askA.request_id)!.return_pid).toBe(9401);
    expect(h.service.db.prepare<[string], { return_pid: number }>("SELECT return_pid FROM visitor_requests WHERE request_id = ?").get(askB.request_id)!.return_pid).toBe(9402);
    expect(h.service.db.prepare<[string], { return_pid: number }>("SELECT return_pid FROM visitor_requests WHERE request_id = ?").get(askOtherRoom.request_id)!.return_pid).toBe(9301);

    // Flush delivers both pending replies ONCE (queued, never return_process_gone).
    await h.service.flushWakes();
    expect(h.requests).toHaveLength(2);
    expect(h.service.db.prepare<[], { status: string; error: string | null }>("SELECT status, error FROM visitor_reply_deliveries ORDER BY event_seq").all()).toEqual([
      { status: "queued", error: null },
      { status: "queued", error: null }
    ]);

    // A later reply to A's same ask after restore also delivers cleanly with the refreshed PID.
    h.service.joinPath({ agent_id: MEMBER, context_path: h.workspace });
    const laterReply = await h.service.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: askA.request_id,
      body: "Future reply after restore"
    });
    expect(laterReply.return_delivery).toMatchObject({ status: "queued" });
    expect(h.requests).toHaveLength(3);

    // Negative control: genuinely different keeper takeover while room3 is archived must NOT refresh or deliver on restore.
    const THREAD_C = "019c0000-0000-7000-8000-0000000000cc";
    const THREAD_D = "019c0000-0000-7000-8000-0000000000dd";
    h.live.add(h.pidKey(9501, start1));
    const epC1 = h.endpointFor(THREAD_C, 9501, start1);
    h.service.registerKeeper({ alias: "arch-transfer", agent_id: "codex:keeper-c", endpoint: epC1 });
    h.service.setRoomKeeper({ room_id: room3Id, agent_id: OPERATOR, alias: "arch-transfer" });
    const askC = await h.service.askRoom({
      ...h.callerFor("codex:keeper-c", THREAD_C, 9501, start1),
      room_id: room3Id,
      to: [MEMBER],
      body: "Ask by C before archive",
      return_address: epC1
    });
    h.service.replyToRequest({ agent_id: MEMBER, request_id: askC.request_id, body: "Secret reply for C" });
    h.service.addGoal({ room_id: room3Id, agent_id: MEMBER, brief: "Retain room3", completion_criterion: "Done" });
    h.service.leaveRoom({ room_id: room3Id, agent_id: MEMBER });
    h.service.setRoomArchived({ room_id: room3Id, archived: true, agent_id: OPERATOR });

    h.live.delete(h.pidKey(9501, start1));
    h.live.add(h.pidKey(9502, start3));
    h.service.prepareKeeperTakeover({
      alias: "arch-transfer",
      agent_id: "codex:keeper-d",
      endpoint: h.endpointFor(THREAD_D, 9502, start3)
    }).commit();

    const callsBeforeRestore = h.requests.length;
    h.service.setRoomArchived({ room_id: room3Id, archived: false, agent_id: OPERATOR });
    await h.service.flushWakes();
    expect(h.requests).toHaveLength(callsBeforeRestore);
    expect(h.service.db.prepare<[string], { return_pid: number }>("SELECT return_pid FROM visitor_requests WHERE request_id = ?").get(askC.request_id)!.return_pid).toBe(9501);
    expect(h.service.db.prepare<[string], { status: string; error: string | null }>(
      "SELECT status, error FROM visitor_reply_deliveries WHERE request_id = ?"
    ).get(askC.request_id)).toEqual({ status: "failed", error: "keeper_changed" });
  });

  test.each(["before_can_send", "before_on_queue"] as const)(
    "N2: archive landing %s returns only that exact unacked pre-write claim to muted pending with 0 sends while archived and 1 send on restore, without unwinding held/uncertain or ACKed writes",
    async (archiveTiming) => {
      const h = makeHarness();
      const start1 = "Mon Dec 14 01:00:00 2026";
      h.live.add(h.pidKey(9601, start1));
      const ep1 = h.endpointFor(THREAD_A, 9601, start1);
      h.service.registerKeeper({ alias: "n2-keeper", agent_id: KEEPER_A, endpoint: ep1 });
      h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "n2-keeper" });
      h.service.setRoomKeeper({ room_id: h.room2Id, agent_id: OPERATOR, alias: "n2-keeper" });

      // Room 1: recordWorkerHold notice (no open blockers so room can archive).
      h.service.addGoal({ room_id: h.roomId, agent_id: MEMBER, brief: "Retain hold room", completion_criterion: "Done" });
      h.service.recordWorkerHold({
        worker_id: "w-n2",
        generation: 1,
        hold_reason: "crash_loop",
        cwd: h.workspace,
        body: "Worker held before archive race"
      });
      h.service.leaveRoom({ room_id: h.roomId, agent_id: MEMBER });

      // Room 2: keeper-bound visitor reply.
      const ask = await h.service.askRoom({
        ...h.callerFor(KEEPER_A, THREAD_A, 9601, start1),
        room_id: h.room2Id,
        to: [MEMBER],
        body: "Ask before archive race",
        return_address: ep1
      });
      h.service.replyToRequest({ agent_id: MEMBER, request_id: ask.request_id, body: "Reply before archive race" });
      h.service.addGoal({ room_id: h.room2Id, agent_id: MEMBER, brief: "Retain reply room", completion_criterion: "Done" });
      h.service.leaveRoom({ room_id: h.room2Id, agent_id: MEMBER });

      let archivedRoom1 = false;
      let archivedRoom2 = false;
      const runTransport = async (req: NativeWakeRequest): Promise<NativeWakeResult> => {
        const isRoom1 = req.text.includes("Worker held before archive race");
        const isRoom2 = req.text.includes("Reply before archive race");
        if (archiveTiming === "before_can_send") {
          if (isRoom1 && !archivedRoom1) {
            archivedRoom1 = true;
            h.service.setRoomArchived({ room_id: h.roomId, archived: true, agent_id: OPERATOR });
          }
          if (isRoom2 && !archivedRoom2) {
            archivedRoom2 = true;
            h.service.setRoomArchived({ room_id: h.room2Id, archived: true, agent_id: OPERATOR });
          }
        }
        if (req.can_send && !req.can_send()) {
          return { outcome: "failed", error: "not_admitted" };
        }
        if (archiveTiming === "before_on_queue") {
          if (isRoom1 && !archivedRoom1) {
            archivedRoom1 = true;
            h.service.setRoomArchived({ room_id: h.roomId, archived: true, agent_id: OPERATOR });
          }
          if (isRoom2 && !archivedRoom2) {
            archivedRoom2 = true;
            h.service.setRoomArchived({ room_id: h.room2Id, archived: true, agent_id: OPERATOR });
          }
        }
        if (req.on_queue && !req.on_queue()) {
          return { outcome: "failed", error: "not_admitted" };
        }
        h.requests.push(req);
        return { outcome: "queued" };
      };
      // Use a fresh service instance with direct custom transport so `can_send` runs inside our hook.
      h.service.close();
      const s = new TalkingStickService({
        dataDir: h.dataDir,
        hostId: HOST,
        processLivenessChecker: (proc) => {
          const pid = proc.harness_pid ?? proc.pid;
          const started = proc.harness_process_started_at ?? proc.process_started_at;
          return h.live.has(h.pidKey(pid, started)) ? "alive" : "gone";
        },
        nativeWakeTransport: { deliver: runTransport }
      });
      cleanup.push(() => s.close());
      // Replace reference used by closure.
      const prevService = h.service;
      (h as { service: TalkingStickService }).service = s;

      await s.flushWakes();

      // Zero writes while archived; both rows returned cleanly to muted pending (NOT superseded / NOT not_admitted!).
      expect(h.requests).toHaveLength(0);
      expect(s.db.prepare<[string], { status: string; error: string | null }>(
        "SELECT status, error FROM keeper_deliveries WHERE room_id = ?"
      ).get(h.roomId)).toEqual({ status: "pending", error: null });
      expect(s.db.prepare<[string], { status: string; error: string | null }>(
        "SELECT status, error FROM visitor_reply_deliveries WHERE room_id = ?"
      ).get(h.room2Id)).toEqual({ status: "pending", error: null });

      // Restoring both rooms and flushing delivers each row exactly once.
      s.setRoomArchived({ room_id: h.roomId, archived: false, agent_id: OPERATOR });
      s.setRoomArchived({ room_id: h.room2Id, archived: false, agent_id: OPERATOR });
      await s.flushWakes();
      expect(h.requests).toHaveLength(2);
      expect(h.requests.map((r) => r.text).join("\n")).toContain("Worker held before archive race");
      expect(h.requests.map((r) => r.text).join("\n")).toContain("Reply before archive race");

      // Negative control: archive AFTER on_queue held the row must NOT unwind a held/uncertain write.
      const workspace3 = path.join(h.root, `room-held-${archiveTiming}`);
      fs.mkdirSync(workspace3, { recursive: true });
      const room3Id = s.joinPath({ agent_id: MEMBER, context_path: workspace3 }).room_id;
      s.setRoomKeeper({ room_id: room3Id, agent_id: OPERATOR, alias: "n2-keeper" });
      s.addGoal({ room_id: room3Id, agent_id: MEMBER, brief: "Retain held room", completion_criterion: "Done" });
      s.recordWorkerHold({
        worker_id: `w-held-${archiveTiming}`,
        generation: 1,
        hold_reason: "crash_loop",
        cwd: workspace3,
        body: "Held write cannot unwind on late archive"
      });
      s.leaveRoom({ room_id: room3Id, agent_id: MEMBER });

      let lateArchived = false;
      const sHeld = new TalkingStickService({
        dataDir: h.dataDir,
        hostId: HOST,
        processLivenessChecker: (proc) => {
          const pid = proc.harness_pid ?? proc.pid;
          const started = proc.harness_process_started_at ?? proc.process_started_at;
          return h.live.has(h.pidKey(pid, started)) ? "alive" : "gone";
        },
        nativeWakeTransport: {
          deliver: (req) => {
            expect(req.can_send?.()).toBe(true);
            expect(req.on_queue?.()).toBe(true);
            if (!lateArchived) {
              lateArchived = true;
              sHeld.setRoomArchived({ room_id: room3Id, archived: true, agent_id: OPERATOR });
            }
            return { outcome: "ambiguous", error: "codex_queue_timeout" };
          }
        }
      });
      cleanup.push(() => sHeld.close());
      await sHeld.flushWakes(room3Id);
      expect(sHeld.db.prepare<[string], { status: string; error: string | null }>(
        "SELECT status, error FROM keeper_deliveries WHERE room_id = ?"
      ).get(room3Id)).toEqual({ status: "ambiguous", error: "codex_queue_timeout" });
      void prevService;
    }
  );
});

describe("single legacy keeper notice review", () => {
  async function fixture() {
    const h = makeHarness();
    const started = "Mon Dec 14 01:00:00 2026";
    const key = h.pidKey(9201, started);
    h.live.add(key);
    const caller = h.callerFor(KEEPER_A, THREAD_A, 9201, started);
    const service = h.service;
    service.registerKeeper({ alias: "review", agent_id: KEEPER_A, endpoint: h.endpointFor(THREAD_A, 9201, started) });
    service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "review" });
    h.live.delete(key);
    const actor = { room_id: h.roomId, agent_id: MEMBER };
    const close = (evidence: string) => {
      const goal = service.addGoal({ ...actor, brief: "Build", completion_criterion: "Tested" });
      return service.closeGoal({ ...actor, goal_id: goal.goal_id, status: "done", evidence }).closure_event_seq!;
    };
    const seq = close("private proof");
    const other = close("other proof");
    service.addBlocker({ ...actor, body: "Open decision" });
    await service.flushWakes();
    service.db.exec("UPDATE keeper_deliveries SET auto_rearm_eligible = 0, recovery_provenance = 'legacy'");
    h.live.add(key);
    return { ...h, caller, seq, other, close, key };
  }

  test.each(["attempted_at", "error"])("a different %s restores the gap and needs a separate review", async field => {
    const { service: s, caller, seq, roomId } = await fixture();
    const mark = (proof: string) => s.keeperNotice(caller, seq, proof);
    const first = mark(s.keeperNotice(caller, seq).fingerprint);
    expect(s.getRoomKeeper(roomId)?.failed).toBe(2);
    s.db.prepare(`UPDATE keeper_deliveries SET ${field} = ? WHERE event_seq = ?`).run("changed", seq);
    expect(s.getRoomKeeper(roomId)?.failed).toBe(3);
    const inbox = s.keeperInboxCatchUp(caller);
    expect(inbox.delivery_gaps?.legacy_failed_notices).toBe(3);
    expect(inbox.reviewable_notices).toContainEqual({ event_seq: seq, event_type: "goal_closed" });
    expect(() => mark(first.fingerprint)).toThrow(/changed/);
    const next = s.keeperNotice(caller, seq);
    expect(next.reviewed_at).toBeNull();
    const second = mark(next.fingerprint);
    expect(second.reviewed_at).toBeTruthy();
    expect(mark(next.fingerprint)).toEqual(second);
    expect(s.getRoomKeeper(roomId)?.failed).toBe(2);
    expect(s.db.prepare("SELECT fingerprint FROM keeper_notice_reviews WHERE event_seq = ? ORDER BY rowid").all(seq))
      .toEqual([{ fingerprint: first.fingerprint }, { fingerprint: second.fingerprint }]);
  });

  test.each(["type", "evidence"])("rejects contradictory event %s even with an otherwise matching closed goal", async field => {
    const { service: s, caller, seq, other } = await fixture();
    const proof = s.keeperNotice(caller, seq).fingerprint;
    if (field === "type") {
      s.db.prepare("UPDATE room_events SET event_type = 'blocker_added' WHERE event_seq = ?").run(seq);
    } else {
      s.db.prepare("UPDATE room_events SET payload_json = json_set(payload_json, '$.evidence', 'different') WHERE event_seq = ?").run(seq);
    }
    expect(s.keeperInboxCatchUp(caller).reviewable_notices).toEqual([{ event_seq: other, event_type: "goal_closed" }]);
    expect(() => s.keeperNotice(caller, seq)).toThrow(/No matching/);
    expect(() => s.keeperNotice(caller, seq, proof)).toThrow(/No matching/);
  });

  test("reattaching the same keeper session invalidates its earlier inspection", async () => {
    const { service: s, caller, seq, live, key, pidKey, endpointFor, callerFor } = await fixture();
    const proof = s.keeperNotice(caller, seq).fingerprint;
    const started = "Mon Dec 14 02:00:00 2026";
    live.delete(key);
    live.add(pidKey(9202, started));
    s.registerKeeper({ alias: "review", agent_id: KEEPER_A, endpoint: endpointFor(THREAD_A, 9202, started) });
    const replacement = callerFor(KEEPER_A, THREAD_A, 9202, started);
    expect(() => s.keeperNotice(replacement, seq, proof)).toThrow(/changed/);
    const fresh = s.keeperNotice(replacement, seq);
    expect(fresh.reviewed_at).toBeNull();
    expect(s.keeperNotice(replacement, seq, fresh.fingerprint).reviewed_at).toBeTruthy();
  });

  test("a different host cannot inspect or mark even with identical session and process metadata", async () => {
    const { service: s, caller, seq, dataDir } = await fixture();
    const proof = s.keeperNotice(caller, seq).fingerprint;
    const remote = new TalkingStickService({ dataDir, hostId: "other-host", processLivenessChecker: () => "alive" });
    cleanup.push(() => remote.close());
    expect(() => remote.keeperNotice(caller, seq)).toThrow(/No matching/);
    expect(() => remote.keeperNotice(caller, seq, proof)).toThrow(/No matching/);
    expect(s.keeperNotice(caller, seq).reviewed_at).toBeNull();
  });

  test("only the inspected closure leaves actionable counts, without ACK, replay or losing failure history", async () => {
    const h = await fixture();
    const { service: s, caller, seq, other } = h;
    const deliveries = () => s.db.prepare("SELECT * FROM keeper_deliveries ORDER BY event_seq").all();
    const before = deliveries();
    const page = s.keeperInboxCatchUp(caller);
    expect(page.delivery_gaps).toMatchObject({ legacy_failed_notices: 3 });
    expect(JSON.stringify(page)).not.toContain("private proof");
    expect(page.reviewable_notices).toEqual([seq, other].map(event_seq => ({ event_seq, event_type: "goal_closed" })));
    const notice = s.keeperNotice(caller, seq);
    expect(notice).toMatchObject({ evidence: "private proof", goal_id: "G1", reviewed_at: null });
    expect(JSON.stringify(notice)).not.toContain((before[0] as { token: string }).token);
    expect(s.keeperInboxCatchUp(caller)).toEqual(page);
    expect(() => s.keeperNotice(caller, other, notice.fingerprint)).toThrow();
    const reviewed = s.keeperNotice(caller, seq, notice.fingerprint);
    expect(reviewed.reviewed_at).toBeTruthy();
    expect(s.keeperNotice(caller, seq, notice.fingerprint)).toEqual(reviewed);
    await s.flushWakes();
    expect(deliveries()).toEqual(before);
    expect(h.requests).toEqual([]);
    s.close();
    const reopened = h.openService();
    expect(reopened.keeperNotice(caller, seq)).toEqual(reviewed);
    expect(reopened.getRoomKeeper(h.roomId)).toMatchObject({ failed: 2, manual_failed: 2, legacy_failed: 2 });
    const out = captureStdout();
    await handleRoomCommand({ commands: new TalkingStickCommands(reopened), close() {} },
      parseCommand(["room", "brief", h.roomId, "--json"]));
    expect(JSON.parse(out()).keeper).toMatchObject({ failed: 2, manual_failed: 2, legacy_failed: 2 });
    expect(reopened.keeperInboxCatchUp(caller)).toMatchObject({
      reviewable_notices: [{ event_seq: other, event_type: "goal_closed" }],
      delivery_gaps: { legacy_failed_notices: 2, failed_notices: 2 }
    });
  });

  test("inspection and review recheck the caller, current designation and failure in the transaction", async () => {
    const { service: s, caller, seq, key, live, roomId } = await fixture();
    const proof = s.keeperNotice(caller, seq).fingerprint;
    for (const wrong of [
      { ...caller, agent_id: KEEPER_B },
      { ...caller, process_metadata: { ...caller.process_metadata, harness_host_id: "elsewhere" } },
      { ...caller, process_metadata: { ...caller.process_metadata, harness_session_id: "other" } },
      { ...caller, process_metadata: { ...caller.process_metadata, harness_process_started_at: "later" } },
      { ...caller, process_metadata: { ...caller.process_metadata, harness_pid: 9202 } }
    ]) {
      expect(() => s.keeperNotice(wrong, seq)).toThrow();
      expect(() => s.keeperNotice(wrong, seq, proof)).toThrow();
    }
    live.delete(key);
    expect(() => s.keeperNotice(caller, seq, proof)).toThrow();
    live.add(key);
    s.db.prepare("UPDATE keeper_deliveries SET attempted_at = 'later' WHERE event_seq = ?").run(seq);
    expect(() => s.keeperNotice(caller, seq, proof)).toThrow(/changed/);
    const newProof = s.keeperNotice(caller, seq).fingerprint;
    s.db.prepare("UPDATE room_keepers SET designation_epoch = 'replacement' WHERE room_id = ?").run(roomId);
    expect(() => s.keeperNotice(caller, seq, newProof)).toThrow(/changed/);
    s.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: null });
    expect(() => s.keeperNotice(caller, seq)).toThrow();
    expect(() => s.keeperNotice(caller, seq, newProof)).toThrow();
    expect(s.db.prepare("SELECT * FROM keeper_notice_reviews").all()).toEqual([]);
  });

  test("concurrent arrivals do not expand the review or reconcile an open blocker", async () => {
    const { service: s, caller, seq, other, close, key, live, openService } = await fixture();
    const proof = s.keeperNotice(caller, seq).fingerprint;
    const blocker = s.db.prepare<[], { event_seq: number }>("SELECT MAX(event_seq) AS event_seq FROM keeper_deliveries").get()!;
    expect(() => s.keeperNotice(caller, blocker.event_seq)).toThrow();
    live.delete(key);
    const newest = close("arrived during review");
    await s.flushWakes();
    live.add(key);
    expect(() => s.keeperNotice(caller, newest)).toThrow();
    s.db.prepare("UPDATE keeper_deliveries SET recovery_provenance='legacy', auto_rearm_eligible=0 WHERE event_seq=?").run(newest);
    const second = openService();
    const confirmed = second.keeperNotice(caller, seq, proof);
    expect(s.keeperNotice(caller, seq, proof)).toEqual(confirmed);
    expect(s.keeperInboxCatchUp(caller).reviewable_notices?.map(n => n.event_seq)).toEqual([other, newest]);
    expect(s.db.prepare("SELECT event_seq FROM keeper_notice_reviews").all()).toEqual([{ event_seq: seq }]);
  });

  test.each([
    "error='superseded'", "status='pending'", "acknowledged_at='before'", "recovery_provenance='tracked'",
    "auto_rearm_eligible=1", "inbox_id='other'", "keeper_inbox='other'", "transport='claude_inbox'", "host_id='other'",
    "agent_id='other'", "harness_session_id='other'", "digest_body='digest'"
  ])("refuses changed delivery %s after inspection", async assignment => {
    const { service: s, caller, seq } = await fixture();
    const proof = s.keeperNotice(caller, seq).fingerprint;
    s.db.prepare(`UPDATE keeper_deliveries SET ${assignment} WHERE event_seq=?`).run(seq);
    expect(() => s.keeperNotice(caller, seq, proof)).toThrow();
    expect(() => s.keeperNotice(caller, seq)).toThrow();
    expect(s.db.prepare("SELECT * FROM keeper_notice_reviews").all()).toEqual([]);
  });

  test("requires matching durable closure evidence and an unarchived room", async () => {
    const { service: s, caller, seq, other } = await fixture();
    const proof = s.keeperNotice(caller, seq).fingerprint;
    s.db.prepare("UPDATE room_goals SET evidence='changed' WHERE closure_event_seq=?").run(seq);
    expect(() => s.keeperNotice(caller, seq, proof)).toThrow();
    s.db.exec("UPDATE path_rooms SET archived_at='archived'");
    expect(() => s.keeperNotice(caller, other)).toThrow();
  });

  test("pre-review read-only schema leaves all gaps visible until normal migration", async () => {
    const { service: s, caller, seq, roomId, openService, dataDir } = await fixture();
    s.db.exec("DROP TABLE keeper_notice_reviews; DELETE FROM schema_migrations WHERE id=68");
    s.close();
    const file = resolveDatabasePath({ dataDir });
    const before = fs.readFileSync(file);
    const db = openSqlite(file, { readonly: true });
    try {
      const ro = new TalkingStickService({ db, hostId: HOST, processLivenessChecker: () => "alive" });
      expect(ro.keeperInboxCatchUp(caller).delivery_gaps?.legacy_failed_notices).toBe(3);
      expect(ro.getRoomKeeper(roomId)?.manual_failed).toBe(3);
      expect(() => ro.keeperNotice(caller, seq)).toThrow();
    } finally { db.close(); }
    expect(fs.readFileSync(file)).toEqual(before);
    expect(openService().keeperNotice(caller, seq).reviewed_at).toBeNull();
  });

  test("CLI rejects overrides, bulk input, missing proof and unexpected flags", async () => {
    const { service, seq } = await fixture();
    const runtime = { commands: new TalkingStickCommands(service), close() {} };
    for (const flags of [["--agent", KEEPER_A], ["--all"], ["--mark-reviewed"], ["--mark-reviewed", "yes"], ["2"]]) {
      await expect(handleKeeperCommand(runtime, parseCommand(["keeper", "notice", String(seq), ...flags]))).rejects.toThrow(/Usage/);
    }
  });
});
