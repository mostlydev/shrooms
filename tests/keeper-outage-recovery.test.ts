import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  TalkingStickService,
  type NativeWakeRequest,
  type NativeWakeResult,
  type ProcessInspection,
  type ProcessInspector,
  type VisitorReturnAddressInput
} from "../src/index.js";
import { renderKeeperApprovalPage } from "../src/keeper-approval-page.js";
import { keeperListHint, keeperListLines } from "../src/cli/keeper-picker.js";
import { handleKeeperCommand } from "../src/cli/room-admin.js";
import { parseCommand } from "../src/cli/parser.js";
import { TalkingStickCommands } from "../src/commands.js";
import { ProtocolError } from "../src/errors.js";
import type { Runtime } from "../src/cli/runtime.js";
import { runServer } from "../src/server/run.js";

const HOST = "fixture-host";
const OTHER_HOST = "other-host";
const OPERATOR = "human:operator";
const MEMBER = "agy:worker";
const KEEPER_A = "codex:keeper-alpha";
const KEEPER_B = "codex:keeper-beta";
const THREAD_A = "019d0000-0000-7000-8000-0000000000a1";
const THREAD_B = "019d0000-0000-7000-8000-0000000000b2";
const START_1 = "Mon Dec 21 09:00:00 2026";
const START_2 = "Tue Dec 22 10:00:00 2026";
const START_REUSED = "Wed Dec 23 11:00:00 2026";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function makeTempDir(prefix = "tt-keeper-outage-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeInspector(map: Map<number, ProcessInspection | null | undefined>): ProcessInspector {
  return {
    inspect(pid: number) {
      return map.has(pid) ? map.get(pid) : null;
    }
  };
}

function endpointFor(thread: string, pid: number, startedAt: string, hostId = HOST): VisitorReturnAddressInput {
  return {
    transport: "codex_queue",
    address: thread,
    secret: null,
    harness_session_id: `harness:${thread}`,
    host_id: hostId,
    pid,
    process_started_at: startedAt
  };
}

function callerFor(agentId: string, thread: string, pid: number, startedAt: string, hostId = HOST) {
  return {
    agent_id: agentId,
    process_metadata: {
      harness_name: "codex",
      harness_session_id: `harness:${thread}`,
      harness_host_id: hostId,
      harness_pid: pid,
      harness_process_started_at: startedAt,
      host_id: hostId,
      pid,
      process_started_at: startedAt
    }
  };
}

describe("keeper outage recovery and liveness handling", () => {
  test("unknown liveness at claim, canSend, and fence defers both notices and replies to pending without terminal loss, and never reverts codex_queue_held", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    let nowMs = Date.parse("2026-12-24T01:00:00.000Z");
    const clock = () => new Date(nowMs);

    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4101, { pid: 4101, ppid: 1, startTime: START_1, command: "codex" }]
    ]);
    const inspector = makeInspector(procs);
    const delivered: NativeWakeRequest[] = [];
    let flipBeforeCanSend = false;
    let flipBeforeFence = false;
    let triggerDoubleFenceAfterHeld = false;

    const svc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: clock,
      processInspector: inspector,
      nativeWakeTransport: {
        deliver(req) {
          if (flipBeforeCanSend) {
            procs.set(4101, undefined);
          }
          if (req.can_send && !req.can_send()) {
            return { outcome: "failed", error: "native_wake_unavailable", local: true };
          }
          if (flipBeforeFence) {
            procs.set(4101, undefined);
          }
          if (req.on_queue && !req.on_queue()) {
            return { outcome: "failed", error: "native_wake_unavailable", local: true };
          }
          if (triggerDoubleFenceAfterHeld) {
            // Once delivery_mode is codex_queue_held, a later unknown reading must NEVER revert to pending.
            procs.set(4101, undefined);
            expect(req.can_send?.()).toBe(false);
            expect(req.on_queue?.()).toBe(false);
            return { outcome: "ambiguous", error: "codex_queue_unconfirmed" };
          }
          delivered.push(req);
          return { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => svc.close());

    const roomId = svc.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    const ep = endpointFor(THREAD_A, 4101, START_1);
    svc.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: ep });
    svc.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk" });
    const ask = await svc.askRoom({
      ...callerFor(KEEPER_A, THREAD_A, 4101, START_1),
      room_id: roomId,
      to: [MEMBER],
      body: "Status?",
      return_address: ep
    });

    // 1. Unknown (sandboxed ps -> undefined) at CLAIM: both notice and reply stay pending/keeper_liveness_unverified.
    procs.set(4101, undefined);
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Claim-stage unknown blocker" });
    await svc.flushWakes();
    const replyClaim = await svc.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "Claim-stage unknown reply"
    });
    expect(replyClaim.return_delivery).toMatchObject({ status: "pending", error: "keeper_liveness_unverified" });
    expect(delivered).toHaveLength(0);

    const claimNotice = svc.db.prepare<[], { status: string; error: string | null; attempted_at: string | null; auto_rearm_eligible: number }>(
      "SELECT status, error, attempted_at, auto_rearm_eligible FROM keeper_deliveries ORDER BY event_seq DESC LIMIT 1"
    ).get()!;
    expect(claimNotice).toMatchObject({ status: "pending", error: "keeper_liveness_unverified", auto_rearm_eligible: 1 });
    expect(claimNotice.attempted_at).toBeTruthy();

    // Active sandboxed flushWakes() must NOT re-claim or overwrite attempted_at on deferred rows.
    const savedAttemptedAt = claimNotice.attempted_at;
    nowMs += 60_000;
    await svc.flushWakes();
    const afterSandboxedFlush = svc.db.prepare<[], { attempted_at: string | null }>(
      "SELECT attempted_at FROM keeper_deliveries ORDER BY event_seq DESC LIMIT 1"
    ).get()!;
    expect(afterSandboxedFlush.attempted_at).toBe(savedAttemptedAt);

    // Unsandboxed sweep delivers both once backoff elapses.
    procs.set(4101, { pid: 4101, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 5 * 60_000;
    const sweep1 = await svc.flushRecoverableKeeperDeliveries();
    expect(sweep1).toMatchObject({ dispatched_notices: 1, dispatched_replies: 1 });
    expect(delivered).toHaveLength(2);
    expect(delivered.map((r) => r.text).join("\n")).toContain("Claim-stage unknown blocker");
    expect(delivered.map((r) => r.text).join("\n")).toContain("Claim-stage unknown reply");

    // 2. Unknown at canSend: neither notice nor reply becomes terminal keeper_changed.
    flipBeforeCanSend = true;
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "CanSend unknown blocker" });
    await svc.flushWakes();
    procs.set(4101, { pid: 4101, ppid: 1, startTime: START_1, command: "codex" });
    const replyCanSend = await svc.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "CanSend unknown reply"
    });
    flipBeforeCanSend = false;
    expect(replyCanSend.return_delivery).toMatchObject({ status: "pending", error: "keeper_liveness_unverified" });
    expect(delivered).toHaveLength(2);

    procs.set(4101, { pid: 4101, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 6 * 60_000;
    const sweep2 = await svc.flushRecoverableKeeperDeliveries();
    expect(sweep2).toMatchObject({ dispatched_notices: 1, dispatched_replies: 1 });
    expect(delivered).toHaveLength(4);

    // 3. Unknown at fence: returns both notice and reply to pending without losing them.
    flipBeforeFence = true;
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Fence unknown blocker" });
    await svc.flushWakes();
    procs.set(4101, { pid: 4101, ppid: 1, startTime: START_1, command: "codex" });
    const replyFence = await svc.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "Fence unknown reply"
    });
    flipBeforeFence = false;
    expect(replyFence.return_delivery).toMatchObject({ status: "pending", error: "keeper_liveness_unverified" });
    expect(delivered).toHaveLength(4);

    procs.set(4101, { pid: 4101, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 6 * 60_000;
    const sweep3 = await svc.flushRecoverableKeeperDeliveries();
    expect(sweep3).toMatchObject({ dispatched_notices: 1, dispatched_replies: 1 });
    expect(delivered).toHaveLength(6);

    // 4. Once delivery_mode is codex_queue_held, unknown MUST NOT revert to pending or set auto_rearm_eligible=1.
    svc.withdrawBlocker({ room_id: roomId, agent_id: MEMBER, blocker_id: "B1", reason: "make room for 4th blocker" });
    await svc.flushWakes();
    const beforeHeldCount = delivered.length;
    triggerDoubleFenceAfterHeld = true;
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Post-held unknown blocker" });
    await svc.flushWakes();
    procs.set(4101, { pid: 4101, ppid: 1, startTime: START_1, command: "codex" });
    await svc.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "Post-held unknown reply"
    });
    triggerDoubleFenceAfterHeld = false;
    expect(delivered).toHaveLength(beforeHeldCount);

    const heldNotice = svc.db.prepare<[], { status: string; delivery_mode: string | null; auto_rearm_eligible: number }>(
      "SELECT status, delivery_mode, auto_rearm_eligible FROM keeper_deliveries ORDER BY event_seq DESC LIMIT 1"
    ).get()!;
    expect(heldNotice).toEqual({ status: "ambiguous", delivery_mode: "codex_queue_held", auto_rearm_eligible: 0 });

    const heldReply = svc.db.prepare<[], { status: string; delivery_mode: string | null; auto_rearm_eligible: number }>(
      "SELECT status, delivery_mode, auto_rearm_eligible FROM visitor_reply_deliveries ORDER BY event_seq DESC LIMIT 1"
    ).get()!;
    expect(heldReply).toEqual({ status: "ambiguous", delivery_mode: "codex_queue_held", auto_rearm_eligible: 0 });

    procs.set(4101, { pid: 4101, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 10 * 60_000;
    const sweepHeld = await svc.flushRecoverableKeeperDeliveries();
    expect(sweepHeld).toMatchObject({ dispatched_notices: 0, dispatched_replies: 0 });
  });

  test("start-time mismatch surfaces as needing attention, never waits silently, and never qualifies for same_session reattach wording", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4201, { pid: 4201, ppid: 1, startTime: START_1, command: "codex" }],
      [4202, { pid: 4202, ppid: 1, startTime: START_2, command: "codex" }]
    ]);
    const svc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        deliver(req) {
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "native_wake_unavailable" };
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "native_wake_unavailable" };
          return { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => svc.close());

    const roomId = svc.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    svc.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: endpointFor(THREAD_A, 4201, START_1) });
    svc.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk" });

    // First, a sandboxed worker (ps blocked) parks a blocker as pending/keeper_liveness_unverified.
    procs.set(4201, undefined);
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Deferred before reuse" });
    await svc.flushWakes();
    expect(svc.db.prepare<[], { status: string; error: string }>(
      "SELECT status, error FROM keeper_deliveries ORDER BY event_seq DESC LIMIT 1"
    ).get()).toEqual({ status: "pending", error: "keeper_liveness_unverified" });

    // Now the unsandboxed server sees PID 4201 is live with a DIFFERENT start time (reused PID / mismatch).
    procs.set(4201, { pid: 4201, ppid: 1, startTime: START_REUSED, command: "other-process" });

    // New delivery does NOT park as pending — fails immediately as keeper_process_unverified.
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Mismatch blocker" });
    await svc.flushWakes();
    const latest = svc.db.prepare<[], { status: string; error: string; auto_rearm_eligible: number }>(
      "SELECT status, error, auto_rearm_eligible FROM keeper_deliveries ORDER BY event_seq DESC LIMIT 1"
    ).get();
    expect(latest).toEqual({ status: "failed", error: "keeper_process_unverified", auto_rearm_eligible: 1 });

    // Sweep settles the earlier sandbox-deferred pending row to failed/keeper_process_unverified and flags mismatch.
    const sweep = await svc.flushRecoverableKeeperDeliveries({ backoffMs: 0 });
    expect(sweep.dispatched_notices).toBe(0);
    expect(sweep.deferred_settled).toBe(1);
    expect(sweep.mismatch_keepers).toEqual(["desk"]);

    // listKeepers & keeperListLines surface mismatch clearly (never "live", never "cannot verify from here", never "UNREACHABLE").
    const listed = svc.listKeepers();
    expect(listed[0]).toMatchObject({
      alias: "desk",
      reachable: false,
      liveness_status: "process_mismatch",
      delivery_issues: { recoverable_failed: 2, manual_failed: 0, pending: 0, in_flight_unknown: 0 }
    });
    const lines = keeperListLines(listed);
    expect(lines[0]).toContain("process mismatch — needs attention");
    expect(lines[0]).toContain("2 failed (2 recoverable)");
    expect(keeperListHint(listed)).toContain("Process mismatch (needs attention): desk");

    // prepareKeeperTakeover must NOT treat start-time mismatch as `gone` / same_session!
    const takeover = svc.prepareKeeperTakeover({
      alias: "desk",
      agent_id: KEEPER_A,
      endpoint: endpointFor(THREAD_A, 4202, START_2)
    });
    expect(takeover.request.same_session).toBeUndefined();
    const html = renderKeeperApprovalPage(takeover.request, { route: "/approve", token: "tok", styleNonce: "nonce" });
    expect(html).toContain("Move a keeper designation");
    expect(html).toContain("Replacement warning");
    expect(html).not.toContain("Reattach keeper after process restart");

    // keeperInboxCatchUp reports the mismatch explicitly for the matching session.
    expect(() => svc.keeperInboxCatchUp(callerFor(KEEPER_A, THREAD_A, 4202, START_2)))
      .toThrow(/desk.*PID 4201.*start time no longer matches/);
  });

  test("concurrent sweeps send once, refused connections stay bounded by backoff, and unrelated rows/checks/member wakes stay untouched", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    let nowMs = Date.parse("2026-12-24T02:00:00.000Z");
    const clock = () => new Date(nowMs);
    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4301, { pid: 4301, ppid: 1, startTime: START_1, command: "codex" }],
      [4302, { pid: 4302, ppid: 1, startTime: START_2, command: "codex" }]
    ]);

    let failConnect = false;
    const sentA: string[] = [];
    const sentB: string[] = [];
    const makeSvc = (sink: string[]) => new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: clock,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        async deliver(req) {
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          // Yield to let concurrent sweep race on SQLite claim.
          await new Promise((r) => setTimeout(r, 10));
          if (failConnect) {
            return { outcome: "failed", error: "claude_inbox_unreachable", detail: "connect:ECONNREFUSED" };
          }
          sink.push(req.text);
          return { outcome: "queued" };
        }
      }
    });

    const svc1 = makeSvc(sentA);
    const svc2 = makeSvc(sentB);
    cleanup.push(() => svc1.close(), () => svc2.close());

    const roomId = svc1.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    const msg = svc1.sendMessage({ room_id: roomId, agent_id: MEMBER, body: "Seed event for interrupt" });

    const ep1 = endpointFor(THREAD_A, 4301, START_1);
    svc1.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: ep1 });
    svc1.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk" });

    // Ask room while live, then create an overdue blocker + pre-write failed overdue check.
    const ask = await svc1.askRoom({
      ...callerFor(KEEPER_A, THREAD_A, 4301, START_1),
      room_id: roomId,
      to: [MEMBER],
      body: "Check build",
      return_address: ep1
    });

    // Park a deferred notice + deferred reply via sandboxed liveness.
    procs.set(4301, undefined);
    const b1 = svc1.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Concurrent sweep blocker" });
    await svc1.flushWakes();
    await svc1.replyToRequestAndWake({ agent_id: MEMBER, request_id: ask.request_id, body: "Concurrent sweep reply" });

    // Seed protected rows that the sweep MUST NEVER touch:
    // - legacy pre-fix failed row (auto_rearm_eligible = 0)
    // - already queued, ambiguous, dispatching rows
    // - failed overdue check row (attempt_count = 1, retry_ready_at = NULL)
    const inbox = svc1.db.prepare<[], { inbox_id: string }>("SELECT inbox_id FROM keeper_inboxes WHERE alias = 'desk'").get()!;
    const epoch = svc1.db.prepare<[string], { designation_epoch: string }>("SELECT designation_epoch FROM room_keepers WHERE room_id = ?").get(roomId)!.designation_epoch;
    const bLegacy = svc1.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Legacy failed blocker" });
    const bLegacySeq = svc1.db.prepare<[], { seq: number }>("SELECT MAX(event_seq) AS seq FROM keeper_deliveries").get()!.seq;
    svc1.db.prepare(`UPDATE keeper_deliveries
      SET status = 'failed', error = 'keeper_process_unverified', auto_rearm_eligible = 0, attempted_at = '2026-01-01T00:00:00.000Z'
      WHERE event_seq = ?`).run(bLegacySeq);
    const bAmbig = svc1.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Ambiguous blocker" });
    const bAmbigSeq = svc1.db.prepare<[], { seq: number }>("SELECT MAX(event_seq) AS seq FROM keeper_deliveries").get()!.seq;
    svc1.db.prepare(`UPDATE keeper_deliveries
      SET status = 'ambiguous', error = 'codex_queue_timeout', auto_rearm_eligible = 0, attempted_at = '2026-01-01T00:00:00.000Z'
      WHERE event_seq = ?`).run(bAmbigSeq);
    svc1.db.prepare(`INSERT INTO keeper_blocker_checks
      (room_id, blocker_id, designation_epoch, check_kind, wait_id, token, inbox_id, agent_id,
       harness_session_id, host_id, transport, status, due_at, claimed_at, attempted_at,
       attempt_count, retry_eligible, last_failed_at, retry_ready_at)
      VALUES (?, ?, ?, 'initial_overdue', 0, 'chk12345', ?, ?, ?, ?, 'codex_queue',
              'failed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
              1, 1, '2026-01-01T00:00:00.000Z', NULL)`)
      .run(roomId, Number(b1.blocker_id.slice(1)), epoch, inbox.inbox_id, KEEPER_A, `harness:${THREAD_A}`, HOST);

    // Also seed a return_process_gone reply whose visitor_requests.return_pid does NOT match the live keeper -> MUST be skipped.
    const askOldPid = await svc1.askRoom({
      ...callerFor(KEEPER_A, THREAD_A, 4301, START_1),
      room_id: roomId,
      to: [MEMBER],
      body: "Old pid question",
      return_address: ep1
    });
    svc1.db.prepare("UPDATE visitor_requests SET return_pid = 9999, return_process_started_at = ? WHERE request_id = ?")
      .run(START_2, askOldPid.request_id);
    const oldPidReply = await svc1.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: askOldPid.request_id,
      body: "Reply on old pid"
    });
    expect(oldPidReply.return_delivery).toMatchObject({ status: "failed", error: "return_process_gone" });
    svc1.db.prepare("UPDATE visitor_reply_deliveries SET attempted_at = '2026-01-01T00:00:00.000Z' WHERE request_id = ?")
      .run(askOldPid.request_id);

    // Register a pending member wake and pending interrupt right before the sweep to prove sweep NEVER dispatches them.
    svc1.db.prepare(`INSERT INTO member_wake_endpoints
      (room_id, agent_id, transport, address, secret, harness_session_id, host_id, generation, wake_pending, recorded_at)
      VALUES (?, ?, 'claude_inbox', '/tmp/member.sock', 'sec', 'harness:member', ?, 1, 1, '2026-12-24T02:00:00.000Z')`)
      .run(roomId, MEMBER, HOST);
    svc1.db.prepare(`INSERT INTO interrupt_deliveries
      (room_id, agent_id, event_seq, harness_session_id, host_id, status)
      VALUES (?, ?, ?, 'harness:member', ?, 'pending')`)
      .run(roomId, MEMBER, msg.event_seq, HOST);

    // 1. Concurrent sweeps on two service instances -> exactly ONE send per eligible row!
    procs.set(4301, { pid: 4301, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 6 * 60_000;
    const [r1, r2] = await Promise.all([
      svc1.flushRecoverableKeeperDeliveries(),
      svc2.flushRecoverableKeeperDeliveries()
    ]);
    expect(sentA.length + sentB.length).toBe(2);
    expect(r1.dispatched_notices + r2.dispatched_notices).toBe(1);
    expect(r1.dispatched_replies + r2.dispatched_replies).toBe(1);

    // Protected rows, overdue checks, visitor_requests.return_pid, member wakes, and interrupts remain untouched.
    expect(svc1.db.prepare<[number], { status: string }>("SELECT status FROM keeper_deliveries WHERE event_seq = ?").get(bLegacySeq)?.status).toBe("failed");
    expect(svc1.db.prepare<[number], { status: string }>("SELECT status FROM keeper_deliveries WHERE event_seq = ?").get(bAmbigSeq)?.status).toBe("ambiguous");
    expect(svc1.db.prepare<[], { attempt_count: number; retry_ready_at: string | null }>("SELECT attempt_count, retry_ready_at FROM keeper_blocker_checks").get())
      .toEqual({ attempt_count: 1, retry_ready_at: null });
    expect(svc1.db.prepare<[string], { return_pid: number }>("SELECT return_pid FROM visitor_requests WHERE request_id = ?").get(askOldPid.request_id)?.return_pid)
      .toBe(9999);
    expect(svc1.db.prepare<[string], { status: string }>("SELECT status FROM visitor_reply_deliveries WHERE request_id = ?").get(askOldPid.request_id)?.status)
      .toBe("failed");
    expect(svc1.db.prepare<[], { wake_pending: number }>("SELECT wake_pending FROM member_wake_endpoints").get()?.wake_pending).toBe(1);
    expect(svc1.db.prepare<[], { status: string }>("SELECT status FROM interrupt_deliveries").get()?.status).toBe("pending");

    // 2. Refused connection over 10 ticks (30s each = 5m) stays strictly bounded by WORKER_HOLD_RETRY_MS.
    failConnect = true;
    let connectAttempts = 0;
    const countingSvc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: clock,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        deliver() {
          // Real transports fail connect:ECONNREFUSED before socket connect / on_queue (never setting codex_queue_held).
          connectAttempts += 1;
          return { outcome: "failed", error: "claude_inbox_unreachable", detail: "connect:ECONNREFUSED" };
        }
      }
    });
    cleanup.push(() => countingSvc.close());

    // Close existing blockers and flush their withdrawal notices before counting refused connects on bConn.
    svc1.withdrawBlocker({ room_id: roomId, agent_id: MEMBER, blocker_id: bLegacy.blocker_id, reason: "cleanup" });
    svc1.withdrawBlocker({ room_id: roomId, agent_id: MEMBER, blocker_id: bAmbig.blocker_id, reason: "cleanup" });
    await svc1.flushWakes();
    connectAttempts = 0;

    countingSvc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Refused connect blocker" });
    const bConnSeq = countingSvc.db.prepare<[], { seq: number }>("SELECT MAX(event_seq) AS seq FROM keeper_deliveries").get()!.seq;
    await countingSvc.flushWakes();
    expect(connectAttempts).toBe(1);

    // Simulate 9 ticks of 30s each (4.5m total < 5m backoff) -> ZERO retries!
    for (let tick = 0; tick < 9; tick++) {
      nowMs += 30_000;
      await countingSvc.flushRecoverableKeeperDeliveries();
    }
    expect(connectAttempts).toBe(1);

    // At 5.0m (tick 10), exactly ONE retry occurs, then 9 more 30s ticks -> still 2 total.
    nowMs += 30_000;
    await countingSvc.flushRecoverableKeeperDeliveries();
    expect(connectAttempts).toBe(2);
    for (let tick = 0; tick < 9; tick++) {
      nowMs += 30_000;
      await countingSvc.flushRecoverableKeeperDeliveries();
    }
    expect(connectAttempts).toBe(2);
    expect(countingSvc.db.prepare<[number], { status: string; auto_rearm_eligible: number }>(
      "SELECT status, auto_rearm_eligible FROM keeper_deliveries WHERE event_seq = ?"
    ).get(bConnSeq)).toEqual({ status: "failed", auto_rearm_eligible: 1 });

    // 3. Genuine A -> B -> A transfer retires bConn and sweep revives NOTHING.
    countingSvc.prepareKeeperTakeover({
      alias: "desk",
      agent_id: KEEPER_B,
      endpoint: endpointFor(THREAD_B, 4302, START_2)
    }).commit();
    countingSvc.prepareKeeperTakeover({
      alias: "desk",
      agent_id: KEEPER_A,
      endpoint: ep1
    }).commit();
    nowMs += 10 * 60_000;
    const afterTransfer = await countingSvc.flushRecoverableKeeperDeliveries();
    expect(afterTransfer).toMatchObject({ dispatched_notices: 0, dispatched_replies: 0 });
    expect(connectAttempts).toBe(2);
  });

  test("Codex process replacement keeps operator approval with honest same_session wording, non-destructive CLI fallback, actionable inbox error, and duplicate-free catch-up", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4401, { pid: 4401, ppid: 1, startTime: START_1, command: "codex" }]
    ]);
    const delivered: string[] = [];
    const svc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        deliver(req) {
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "native_wake_unavailable" };
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "native_wake_unavailable" };
          delivered.push(req.text);
          return { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => svc.close());

    const roomId = svc.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    const ep1 = endpointFor(THREAD_A, 4401, START_1);
    svc.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: ep1 });
    svc.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk" });
    const epochBefore = svc.db.prepare<[string], { designation_epoch: string }>(
      "SELECT designation_epoch FROM room_keepers WHERE room_id = ?"
    ).get(roomId)!.designation_epoch;

    const ask = await svc.askRoom({
      ...callerFor(KEEPER_A, THREAD_A, 4401, START_1),
      room_id: roomId,
      to: [MEMBER],
      body: "Ready?",
      return_address: ep1
    });

    // Codex helper process dies -> PID 4401 is gone, PID 4402 starts on same thread.
    procs.set(4401, null);
    procs.set(4402, { pid: 4402, ppid: 1, startTime: START_2, command: "codex" });

    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Outage blocker" });
    await svc.flushWakes();
    await svc.replyToRequestAndWake({ agent_id: MEMBER, request_id: ask.request_id, body: "Outage reply" });
    expect(delivered).toHaveLength(0);

    // 1. Actionable keeperInboxCatchUp error for the restarted same-session caller; unrelated caller gets zero alias disclosure.
    expect(() => svc.keeperInboxCatchUp(callerFor(KEEPER_A, THREAD_A, 4402, START_2)))
      .toThrow(/Keeper inbox desk is anchored to exited PID 4401.*rooms keeper register desk/);
    expect(() => svc.keeperInboxCatchUp({ agent_id: "codex:stranger" }))
      .not.toThrow(/desk|4401/);

    // 2. Codex automatic reattach remains refused (fail-closed, operator approval required).
    const ep2 = endpointFor(THREAD_A, 4402, START_2);
    expect(() => svc.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: ep2 }))
      .toThrow(/already registered/);

    // 3. prepareKeeperTakeover marks same_session: true ONLY while old PID is gone, and renders honest wording.
    const takeover = svc.prepareKeeperTakeover({ alias: "desk", agent_id: KEEPER_A, endpoint: ep2 });
    expect(takeover.request.same_session).toBe(true);
    expect(takeover.request.previous).toMatchObject({ agent_id: KEEPER_A, reachable: false, pid: 4401 });
    const html = renderKeeperApprovalPage(takeover.request, { route: "/approve", token: "tok", styleNonce: "nonce" });
    expect(html).toContain("Reattach keeper after process restart");
    expect(html).toContain("PID 4401");
    expect(html).toContain("PID 4402");
    expect(html).toContain("Shrooms cannot independently verify that continuity across a process restart, so operator approval is required.");
    expect(html).toContain("preserves room assignments");

    // 4. If old PID is no longer gone at commit time, commit fails closed as stale!
    procs.set(4401, { pid: 4401, ppid: 1, startTime: START_1, command: "codex" });
    expect(() => takeover.commit()).toThrow(/changed while approval was pending/);
    procs.set(4401, null);

    // 5. CLI timed-out approval fallback gives non-destructive re-run guidance rather than unregister-first.
    const commands = new TalkingStickCommands(svc);
    const runtime: Runtime = {
      commands,
      close() {}
    };
    const envKeys = [
      "CODEX_THREAD_ID",
      "TT_AGENT_ID",
      "CLAUDECODE",
      "CMUX_AGENT_LAUNCH_KIND",
      "OPENCODE",
      "TT_HARNESS_AGENT_ID",
      "TT_HARNESS_EXPORT",
      "ANTIGRAVITY_AGENT",
      "ANTIGRAVITY_CONVERSATION_ID",
      "ANTIGRAVITY_TRAJECTORY_ID",
      "GROK_SESSION_ID"
    ] as const;
    const origEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const origOut = process.stdout.write.bind(process.stdout);
    let cliOut = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      cliOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      for (const k of envKeys) delete process.env[k];
      process.env.CODEX_THREAD_ID = THREAD_A;
      const freshTakeover = svc.prepareKeeperTakeover({ alias: "desk", agent_id: KEEPER_A, endpoint: ep2 });
      commands.registerKeeper = () => {
        throw new ProtocolError("keeper_alias_in_use", "That alias is already registered to another session.");
      };
      commands.prepareKeeperTakeover = () => freshTakeover;
      await handleKeeperCommand(runtime, parseCommand(["keeper", "register", "desk", "--text"]), async () => "timed_out");
      expect(cliOut).toContain("Re-run tt keeper register desk from this same session");
      expect(cliOut).toContain("preserve room assignments and pending deliveries");
      expect(cliOut).not.toContain("From the operator shell run tt keeper unregister desk.");
    } finally {
      process.stdout.write = origOut;
      for (const k of envKeys) {
        if (origEnv[k] === undefined) delete process.env[k];
        else process.env[k] = origEnv[k];
      }
    }

    // 6. Approved same_session takeover preserves room + epoch, emits reattached event, recovers both rows once.
    const approved = svc.prepareKeeperTakeover({ alias: "desk", agent_id: KEEPER_A, endpoint: ep2 }).commit();
    expect(approved).toMatchObject({ alias: "desk", reachable: true, reattached: true });
    expect(svc.db.prepare<[string], { designation_epoch: string }>(
      "SELECT designation_epoch FROM room_keepers WHERE room_id = ?"
    ).get(roomId)!.designation_epoch).toBe(epochBefore);
    expect(svc.getRecentRoomEvents({ room_id: roomId, limit: 10 })).toContainEqual(expect.objectContaining({
      event_type: "keeper_changed",
      payload: expect.objectContaining({ body: `Keeper desk reattached on same session (${KEEPER_A})` })
    }));

    await svc.flushWakes(undefined, KEEPER_A);
    expect(delivered).toHaveLength(2);
    // Repeated flush and sweep produce ZERO duplicates.
    await svc.flushWakes(undefined, KEEPER_A);
    await svc.flushRecoverableKeeperDeliveries({ backoffMs: 0 });
    expect(delivered).toHaveLength(2);

    const catchUp = svc.keeperInboxCatchUp(callerFor(KEEPER_A, THREAD_A, 4402, START_2));
    expect(catchUp.items).toHaveLength(2);
    expect(catchUp.delivery_gaps).toBeUndefined();
  });

  test("keeper list shows unknown as 'cannot verify from here' and surfaces current-registration delivery issues without leaking prior registrations", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4501, { pid: 4501, ppid: 1, startTime: START_1, command: "codex" }],
      [4502, { pid: 4502, ppid: 1, startTime: START_2, command: "codex" }]
    ]);
    let failSend = false;
    const svc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        deliver() {
          return failSend
            ? { outcome: "failed", error: "claude_inbox_unreachable", detail: "connect:ECONNREFUSED" }
            : { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => svc.close());

    const roomId = svc.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    svc.registerKeeper({ alias: "live-k", agent_id: KEEPER_A, endpoint: endpointFor(THREAD_A, 4501, START_1) });
    svc.registerKeeper({ alias: "sandbox-k", agent_id: KEEPER_B, endpoint: endpointFor(THREAD_B, 4502, START_2) });
    svc.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "live-k" });

    // Create a recoverable failed delivery on live-k (while live-k is alive).
    failSend = true;
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Failed while live" });
    await svc.flushWakes();
    failSend = false;

    // Seed a historical failed row belonging to a different agent on the same inbox_id -> MUST NOT be counted.
    const inboxId = svc.db.prepare<[], { inbox_id: string }>("SELECT inbox_id FROM keeper_inboxes WHERE alias = 'live-k'").get()!.inbox_id;
    svc.db.prepare(`INSERT INTO keeper_deliveries
      (event_seq, token, room_id, inbox_id, agent_id, harness_session_id, host_id, transport, status, error, auto_rearm_eligible)
      VALUES (99999, 'stale999', ?, ?, 'codex:old-agent', 'harness:old', ?, 'codex_queue', 'failed', 'keeper_process_unverified', 1)`)
      .run(roomId, inboxId, HOST);

    // Make sandbox-k unverifiable (ps blocked) and add a foreign-host inbox.
    procs.set(4502, undefined);
    svc.db.prepare(`INSERT INTO keeper_inboxes
      (inbox_id, alias, agent_id, harness_session_id, host_id, pid, process_started_at, transport, address, secret)
      VALUES ('foreign-1', 'remote-k', 'codex:remote', 'harness:remote', ?, 5555, ?, 'codex_queue', 'remote', NULL)`)
      .run(OTHER_HOST, START_1);

    const listed = svc.listKeepers();
    const liveEntry = listed.find((k) => k.alias === "live-k")!;
    const sandboxEntry = listed.find((k) => k.alias === "sandbox-k")!;
    const remoteEntry = listed.find((k) => k.alias === "remote-k")!;

    expect(liveEntry.reachable).toBe(true);
    expect(liveEntry.liveness_status).toBeUndefined();
    expect(liveEntry.delivery_issues).toEqual({
      pending: 0,
      recoverable_failed: 1,
      manual_failed: 0,
      in_flight_unknown: 0
    });
    expect(sandboxEntry).toMatchObject({ reachable: false, liveness_status: "unverified" });
    expect(remoteEntry).toMatchObject({ reachable: false, liveness_status: "unverified" });

    const lines = keeperListLines(listed);
    expect(lines.find((l) => l.startsWith("live-k"))).toContain("live");
    expect(lines.find((l) => l.startsWith("live-k"))).toContain("1 failed (1 recoverable)");
    expect(lines.find((l) => l.startsWith("sandbox-k"))).toContain("cannot verify from here");
    expect(lines.find((l) => l.startsWith("sandbox-k"))).not.toContain("UNREACHABLE");
    const hint = keeperListHint(listed)!;
    expect(hint).toContain("Cannot verify from here: remote-k, sandbox-k");
    expect(hint).not.toContain("Unreachable:");
    expect(hint).not.toContain("unregister");

    // Foreign-host inbox is strictly skipped by sweep.
    const sweep = await svc.flushRecoverableKeeperDeliveries({ backoffMs: 0 });
    expect(sweep.dispatched_notices).toBe(1);
    expect(sweep.mismatch_keepers).toEqual([]);
  });

  test("daemon tick runs flushRecoverableKeeperDeliveries and delivers sandbox-deferred notices without waking room members", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    // Start 6 minutes behind wall clock so backoff elapses at wall time without triggering 15m overdue checks.
    let nowMs = Date.now() - 6 * 60_000;
    const clock = () => new Date(nowMs);
    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4601, { pid: 4601, ppid: 1, startTime: START_1, command: "codex" }]
    ]);
    const delivered: NativeWakeRequest[] = [];
    const svc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: clock,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        deliver(req) {
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          delivered.push(req);
          return { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => svc.close());

    const roomId = svc.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    svc.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: endpointFor(THREAD_A, 4601, START_1) });
    svc.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk" });

    // Sandboxed worker parks a blocker notice.
    procs.set(4601, undefined);
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Daemon tick recovery blocker" });
    await svc.flushWakes();
    expect(delivered).toHaveLength(0);

    // Unsandboxed daemon sees the keeper alive after backoff and delivers it on tick.
    procs.set(4601, { pid: 4601, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 6 * 60_000;

    const controller = new AbortController();
    const logs: string[] = [];
    const running = runServer({
      dataDir,
      adapters: {},
      service: svc,
      signal: controller.signal,
      tickIntervalMs: 50,
      tmpRoot: dir,
      log: (line) => logs.push(line)
    });

    const deadline = Date.now() + 5_000;
    while (delivered.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    controller.abort();
    await running;

    expect(delivered.map((d) => d.text)).toEqual([expect.stringContaining("Daemon tick recovery blocker")]);
  });

  test("sweep enforces per-pass row cap, applies backoff to flapping unknown pending rows, and recovers return_process_gone only when return_pid matches", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    let nowMs = Date.parse("2026-12-24T04:00:00.000Z");
    const clock = () => new Date(nowMs);
    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4701, { pid: 4701, ppid: 1, startTime: START_1, command: "codex" }]
    ]);
    let flapToUnknownOnCanSend = false;
    let canSendCalls = 0;
    const delivered: string[] = [];
    const svc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: clock,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        deliver(req) {
          if (flapToUnknownOnCanSend) {
            canSendCalls += 1;
            procs.set(4701, undefined);
          }
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          delivered.push(req.text);
          return { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => svc.close());

    const roomId = svc.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    const ep = endpointFor(THREAD_A, 4701, START_1);
    svc.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: ep });
    svc.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk" });

    // 1. Flapping alive -> unknown at canSend respects the 30s pending liveness cutoff (not 5m).
    flapToUnknownOnCanSend = true;
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Flapping blocker" });
    await svc.flushWakes();
    expect(canSendCalls).toBe(1);
    procs.set(4701, { pid: 4701, ppid: 1, startTime: START_1, command: "codex" });
    for (let i = 0; i < 5; i++) {
      nowMs += 5_000;
      await svc.flushRecoverableKeeperDeliveries();
      procs.set(4701, { pid: 4701, ppid: 1, startTime: START_1, command: "codex" });
    }
    expect(canSendCalls).toBe(1);
    nowMs += 5_000;
    await svc.flushRecoverableKeeperDeliveries();
    expect(canSendCalls).toBe(2);
    flapToUnknownOnCanSend = false;

    // 2. Per-pass limit caps total dispatched rows (deferred pending rows become eligible after 30s).
    procs.set(4701, undefined);
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Cap blocker 2" });
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Cap blocker 3" });
    await svc.flushWakes();
    procs.set(4701, { pid: 4701, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 30_000;
    const capped = await svc.flushRecoverableKeeperDeliveries({ limit: 1 });
    expect(capped.dispatched_notices).toBe(1);
    expect(delivered).toHaveLength(1);
    const rest = await svc.flushRecoverableKeeperDeliveries({ limit: 10 });
    expect(rest.dispatched_notices).toBe(2);
    expect(delivered).toHaveLength(3);

    // 3. return_process_gone recovers ONLY when visitor_requests.return_pid/start match the live keeper.
    const ask = await svc.askRoom({
      ...callerFor(KEEPER_A, THREAD_A, 4701, START_1),
      room_id: roomId,
      to: [MEMBER],
      body: "Matching pid question",
      return_address: ep
    });
    procs.set(4701, null);
    const reply = await svc.replyToRequestAndWake({
      agent_id: MEMBER,
      request_id: ask.request_id,
      body: "Transient return_process_gone reply"
    });
    expect(reply.return_delivery).toMatchObject({ status: "failed", error: "return_process_gone" });
    procs.set(4701, { pid: 4701, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 6 * 60_000;
    const recovered = await svc.flushRecoverableKeeperDeliveries();
    expect(recovered.dispatched_replies).toBe(1);
    expect(delivered.at(-1)).toContain("Transient return_process_gone reply");
  });

  test("sweep dispatches selected rows concurrently without one failure hiding others, and daemon logs mismatch only on change", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    let nowMs = Date.now() - 60_000;
    const clock = () => new Date(nowMs);
    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4801, { pid: 4801, ppid: 1, startTime: START_1, command: "codex" }]
    ]);

    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    const delivered: string[] = [];
    const svc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: clock,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        async deliver(req) {
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          const idx = ++calls;
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          try {
            await new Promise((r) => setTimeout(r, 120));
            if (idx === 1) {
              throw new Error("simulated transport rejection");
            }
            delivered.push(req.text);
            return { outcome: "queued" };
          } finally {
            inFlight -= 1;
          }
        }
      }
    });
    cleanup.push(() => svc.close());

    const roomId = svc.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    const ep = endpointFor(THREAD_A, 4801, START_1);
    svc.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: ep });
    svc.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk" });

    const ask = await svc.askRoom({
      ...callerFor(KEEPER_A, THREAD_A, 4801, START_1),
      room_id: roomId,
      to: [MEMBER],
      body: "Parallel check",
      return_address: ep
    });

    // Park 2 notices + 3 replies (5 total rows) while liveness is unverifiable.
    procs.set(4801, undefined);
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Parallel blocker 1" });
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Parallel blocker 2" });
    await svc.flushWakes();
    for (const label of ["Parallel reply 1", "Parallel reply 2", "Parallel reply 3"]) {
      await svc.replyToRequestAndWake({ agent_id: MEMBER, request_id: ask.request_id, body: label });
    }
    expect(delivered).toHaveLength(0);

    // After 30s cutoff, all 5 rows overlap in flight and the 1 throwing call does not hide the other 4.
    procs.set(4801, { pid: 4801, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 35_000;
    const sweep = await svc.flushRecoverableKeeperDeliveries();
    expect(sweep.dispatched_notices).toBe(2);
    expect(sweep.dispatched_replies).toBe(3);
    expect(maxInFlight).toBeGreaterThanOrEqual(4);
    expect(delivered).toHaveLength(4);

    // Daemon logs start-time mismatch once on transition, not on every tick, and logs once when cleared.
    procs.set(4801, { pid: 4801, ppid: 1, startTime: START_REUSED, command: "other" });
    const controller = new AbortController();
    const logs: string[] = [];
    const running = runServer({
      dataDir,
      adapters: {},
      service: svc,
      signal: controller.signal,
      tickIntervalMs: 30,
      tmpRoot: dir,
      log: (line) => logs.push(line)
    });

    // Wait for multiple ticks while mismatch persists.
    const mismatchDeadline = Date.now() + 2_000;
    while (!logs.some((l) => l.includes("keeper process mismatch needs attention: desk")) && Date.now() < mismatchDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 150));
    expect(logs.filter((l) => l.includes("keeper process mismatch needs attention: desk"))).toHaveLength(1);

    // Restore start time -> clears mismatch and logs clearance once.
    procs.set(4801, { pid: 4801, ppid: 1, startTime: START_1, command: "codex" });
    const clearDeadline = Date.now() + 2_000;
    while (!logs.some((l) => l.includes("keeper process mismatch cleared")) && Date.now() < clearDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 120));
    controller.abort();
    await running;

    expect(logs.filter((l) => l.includes("keeper process mismatch needs attention: desk"))).toHaveLength(1);
    expect(logs.filter((l) => l.includes("keeper process mismatch cleared"))).toHaveLength(1);
  });

  test("sweep reports sanitized rejected dispatches in the daemon while preserving sibling successes, retryability, and codex_queue_held ambiguity guards", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const roomDir = path.join(dir, "room");
    fs.mkdirSync(roomDir);

    let nowMs = Date.now() - 60_000;
    const clock = () => new Date(nowMs);
    const procs = new Map<number, ProcessInspection | null | undefined>([
      [4901, { pid: 4901, ppid: 1, startTime: START_1, command: "codex" }]
    ]);
    const delivered: string[] = [];
    const svc = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now: clock,
      processInspector: makeInspector(procs),
      nativeWakeTransport: {
        deliver(req) {
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "native_wake_unavailable", local: true };
          delivered.push(req.text);
          return { outcome: "queued" };
        }
      }
    });
    cleanup.push(() => svc.close());

    const roomId = svc.joinPath({ agent_id: MEMBER, context_path: roomDir }).room_id;
    const ep = endpointFor(THREAD_A, 4901, START_1);
    svc.registerKeeper({ alias: "desk", agent_id: KEEPER_A, endpoint: ep });
    svc.setRoomKeeper({ room_id: roomId, agent_id: OPERATOR, alias: "desk" });

    const ask = await svc.askRoom({
      ...callerFor(KEEPER_A, THREAD_A, 4901, START_1),
      room_id: roomId,
      to: [MEMBER],
      body: "Mixed sweep check",
      return_address: ep
    });

    // Park 3 notices + 1 reply while liveness is unverifiable.
    procs.set(4901, undefined);
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Pre-claim rejected blocker" });
    const preClaimSeq = svc.db.prepare<[], { seq: number }>("SELECT MAX(event_seq) AS seq FROM keeper_deliveries").get()!.seq;
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Sibling ok blocker" });
    const okSeq = svc.db.prepare<[], { seq: number }>("SELECT MAX(event_seq) AS seq FROM keeper_deliveries").get()!.seq;
    svc.addBlocker({ room_id: roomId, agent_id: MEMBER, body: "Post-held rejected blocker" });
    const postHeldSeq = svc.db.prepare<[], { seq: number }>("SELECT MAX(event_seq) AS seq FROM keeper_deliveries").get()!.seq;
    await svc.flushWakes();
    await svc.replyToRequestAndWake({ agent_id: MEMBER, request_id: ask.request_id, body: "Sibling ok reply" });
    const replySeq = svc.db.prepare<[], { seq: number }>("SELECT MAX(event_seq) AS seq FROM visitor_reply_deliveries").get()!.seq;
    expect(delivered).toHaveLength(0);

    // Inject two distinct rejection modes on this sweep only:
    // 1) preClaimSeq rejects before claim with a path + hex secret + newline (must sanitize & remain pending/retryable)
    // 2) postHeldSeq transitions into dispatching + codex_queue_held, then rejects (must stay held/unretried!)
    // Meanwhile okSeq and replySeq succeed cleanly.
    const internal = svc as unknown as {
      dispatchKeeperEvent: (row: { event_seq: number }, retryOnReattach?: boolean) => Promise<boolean>;
    };
    const origDispatchNotice = internal.dispatchKeeperEvent.bind(svc);
    let injectRejections = true;
    internal.dispatchKeeperEvent = async (row, retryOnReattach) => {
      if (injectRejections && row.event_seq === preClaimSeq) {
        const err = Object.assign(
          new Error("database is locked at /private/secret/rooms.sqlite\nsecret=abc123 token 0123456789abcdef0123456789abcdef"),
          { code: "SQLITE_BUSY" }
        );
        throw err;
      }
      if (injectRejections && row.event_seq === postHeldSeq) {
        svc.db.prepare(`UPDATE keeper_deliveries
          SET status = 'dispatching', delivery_mode = 'codex_queue_held', attempted_at = ?
          WHERE event_seq = ? AND status = 'pending'`).run(clock().toISOString(), postHeldSeq);
        throw Object.assign(new Error("database or disk is full; Authorization: Bearer hunter2"), { code: "SQLITE_FULL" });
      }
      return origDispatchNotice(row, retryOnReattach);
    };

    procs.set(4901, { pid: 4901, ppid: 1, startTime: START_1, command: "codex" });
    nowMs += 35_000;

    // Run through the real daemon tick to verify sanitized logging + sibling completion.
    const controller = new AbortController();
    const logs: string[] = [];
    const running = runServer({
      dataDir,
      adapters: {},
      service: svc,
      signal: controller.signal,
      tickIntervalMs: 500,
      tmpRoot: dir,
      log: (line) => logs.push(line)
    });

    const deadline = Date.now() + 5_000;
    while (!logs.some((l) => l.includes("keeper delivery sweep hit 2 dispatch failures")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    controller.abort();
    await running;

    // Successful siblings delivered despite the two rejections.
    expect(delivered).toHaveLength(2);
    expect(delivered.join("\n")).toContain("Sibling ok blocker");
    expect(delivered.join("\n")).toContain("Sibling ok reply");
    expect(svc.db.prepare<[number], { status: string }>("SELECT status FROM keeper_deliveries WHERE event_seq = ?").get(okSeq)?.status).toBe("queued");
    expect(svc.db.prepare<[number], { status: string }>("SELECT status FROM visitor_reply_deliveries WHERE event_seq = ?").get(replySeq)?.status).toBe("queued");

    // Daemon logged sanitized actionable failure summary without leaking raw path, secret, or newline.
    const failureLog = logs.find((l) => l.includes("keeper delivery sweep hit 2 dispatch failures"));
    expect(failureLog).toBeDefined();
    expect(failureLog).toContain(`notice#${preClaimSeq}: SQLITE_BUSY:`);
    expect(failureLog).toContain(`notice#${postHeldSeq}: SQLITE_FULL:`);
    expect(failureLog).toContain("<path>");
    expect(failureLog).toContain("<redacted>");
    expect(failureLog).not.toContain("/private/secret/rooms.sqlite");
    expect(failureLog).not.toContain("abc123");
    expect(failureLog).not.toContain("hunter2");
    expect(failureLog).not.toContain("0123456789abcdef0123456789abcdef");
    expect(failureLog).not.toMatch(/[\r\n]/);

    // Retry and ambiguity protections stay intact after the DB error clears:
    // - preClaimSeq stayed pending and now delivers cleanly once.
    // - postHeldSeq stayed dispatching/codex_queue_held and is NEVER blindly retried.
    injectRejections = false;
    nowMs += 35_000;
    const recoverySweep = await svc.flushRecoverableKeeperDeliveries();
    expect(recoverySweep.dispatched_notices).toBe(1);
    expect(recoverySweep.failed_dispatches).toEqual([]);
    expect(delivered).toHaveLength(3);
    expect(delivered.at(-1)).toContain("Pre-claim rejected blocker");
    expect(svc.db.prepare<[number], { status: string; delivery_mode: string | null }>(
      "SELECT status, delivery_mode FROM keeper_deliveries WHERE event_seq = ?"
    ).get(postHeldSeq)).toEqual({ status: "dispatching", delivery_mode: "codex_queue_held" });

    // Also verify a reply rejection carries request_id cleanly.
    const internalReply = svc as unknown as {
      dispatchVisitorReplyDelivery: (row: { request_id: string; event_seq: number }, retryOnReattach?: boolean) => Promise<boolean>;
    };
    procs.set(4901, undefined);
    await svc.replyToRequestAndWake({ agent_id: MEMBER, request_id: ask.request_id, body: "Reply rejection case" });
    const badReplySeq = svc.db.prepare<[], { seq: number }>("SELECT MAX(event_seq) AS seq FROM visitor_reply_deliveries").get()!.seq;
    procs.set(4901, { pid: 4901, ppid: 1, startTime: START_1, command: "codex" });
    internalReply.dispatchVisitorReplyDelivery = async () => {
      throw Object.assign(new Error("busy on /tmp/dir/rooms.sqlite"), { code: "SQLITE_BUSY" });
    };
    nowMs += 35_000;
    const replySweep = await svc.flushRecoverableKeeperDeliveries();
    expect(replySweep.failed_dispatches).toEqual([
      {
        kind: "reply",
        event_seq: badReplySeq,
        request_id: ask.request_id,
        error: "SQLITE_BUSY: busy on <path>"
      }
    ]);
  });
});
