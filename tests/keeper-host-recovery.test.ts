import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { ProtocolError } from "../src/errors.js";
import { TalkingStickService } from "../src/service.js";
import type { NativeWakeRequest, NativeWakeResult } from "../src/native-wake.js";
import { handleKeeperCommand } from "../src/cli/room-admin.js";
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

    // Roll the DB back to pre-Migration-66 schema (dropping auto_rearm_eligible) and close.
    h.service.db.exec(`
      ALTER TABLE keeper_deliveries DROP COLUMN auto_rearm_eligible;
      ALTER TABLE visitor_reply_deliveries DROP COLUMN auto_rearm_eligible;
      DELETE FROM schema_migrations WHERE id = 66;
    `);
    h.service.close();

    // Reopen -> Migration 66 runs and defaults every pre-fix row to auto_rearm_eligible = 0.
    const upgraded = h.openService();
    const migratedRows = upgraded.db.prepare<[], { auto_rearm_eligible: number }>(
      "SELECT auto_rearm_eligible FROM keeper_deliveries WHERE status = 'failed'"
    ).all();
    expect(migratedRows.length).toBeGreaterThanOrEqual(2);
    expect(migratedRows.every((r) => r.auto_rearm_eligible === 0)).toBe(true);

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

    // 1. tt keeper show surfaces process unverified + failed_error.
    await handleKeeperCommand(runtime, parseCommand(["keeper", "show", "--in", h.roomId, "--text"]));
    expect(readOut()).toContain("process unverified");
    expect(readOut()).toContain("1 failed (keeper_process_unverified)");

    // 2. tt status --text surfaces durable unreachable + failed keeper line independent of new events.
    handleHealthCommand(runtime, parseCommand(["status", h.workspace, "--text"]));
    expect(readOut()).toContain("Keeper:   vis-keeper (process unverified, 1 failed: keeper_process_unverified)");

    // 3. Legacy failed row (auto_rearm_eligible=0) on a live keeper: keeperInboxCatchUp is read-only
    //    and tt keeper inbox --text refuses a false all-clear.
    h.service.db.prepare("UPDATE keeper_deliveries SET auto_rearm_eligible = 0").run();
    h.live.add(h.pidKey(6002, start2));
    h.service.prepareKeeperTakeover({ alias: "vis-keeper", agent_id: KEEPER_A, endpoint: h.endpointFor(THREAD_A, 6002, start2) }).commit();
    const page = h.service.keeperInboxCatchUp(h.callerFor(KEEPER_A, THREAD_A, 6002, start2));
    expect(page.items).toEqual([]);
    expect(page.delivery_gaps).toMatchObject({
      failed_notices: 1,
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
    expect(renderedInbox).toContain("pre-upgrade failed");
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
});
