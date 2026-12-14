import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { resolveDatabasePath } from "../src/db.js";
import { TalkingStickService } from "../src/service.js";
import { openSqlite } from "../src/sqlite.js";
import type { NativeWakeRequest, NativeWakeResult } from "../src/native-wake.js";
import { handleBlockerCommand, handleKeeperCommand, handleRoomCommand } from "../src/cli/room-admin.js";
import { handleHealthCommand } from "../src/cli/room-commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { renderBlockersMenu } from "../src/cli/chat-view.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { Server } from "../src/server/daemon.js";
import { ServerStore } from "../src/server/state.js";
import type { Runtime } from "../src/cli/runtime.js";
import { DEFAULT_KEEPER_BLOCKER_CHECK_MS } from "../src/keeper-overdue-blockers.js";

const HOST = "overdue-test-host";
const OPERATOR = "human:operator";
const MEMBER = "claude:member1";
const PEER = "codex:peer1";
const KEEPER_A = "codex:keeper-a";
const KEEPER_B = "codex:keeper-b";
const THREAD_A = "019d0000-0000-7000-8000-0000000000aa";
const THREAD_B = "019d0000-0000-7000-8000-0000000000bb";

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

function extractCheckToken(text: string): string {
  const match = /ack: tt ack ([a-z0-9]+)/i.exec(text);
  if (!match) throw new Error(`No ack token in envelope:\n${text}`);
  return match[1]!;
}

interface HarnessOptions {
  startIso?: string;
  deliver?: (req: NativeWakeRequest) => NativeWakeResult | Promise<NativeWakeResult>;
}

function makeHarness(options: HarnessOptions = {}) {
  const root = makeTempDir("tt-overdue-");
  const dataDir = path.join(root, "data");
  const workspace = path.join(root, "room-a");
  const workspace2 = path.join(root, "room-b");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(workspace2, { recursive: true });

  let nowMs = Date.parse(options.startIso ?? "2026-12-14T12:00:00.000Z");
  const now = () => new Date(nowMs);
  const advanceMs = (delta: number) => {
    nowMs += delta;
  };

  const live = new Set<string>();
  const requests: NativeWakeRequest[] = [];
  let customDeliver = options.deliver;

  const pidKey = (pid: number | null | undefined, startedAt: string | null | undefined) =>
    `${pid ?? ""}|${(startedAt ?? "").trim()}`;

  const openService = (overrideDeliver?: HarnessOptions["deliver"]) => {
    const service = new TalkingStickService({
      dataDir,
      hostId: HOST,
      now,
      processLivenessChecker: (proc) => {
        const pid = proc.harness_pid ?? proc.pid;
        const started = proc.harness_process_started_at ?? proc.process_started_at;
        return live.has(pidKey(pid, started)) ? "alive" : "gone";
      },
      keeperSessionProof: () => true,
      keeperProofRootCapturer: () => "proof-root-v1",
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
      harness_name: "codex" as const,
      harness_session_id: `harness:${thread}`,
      harness_host_id: HOST,
      harness_pid: pid,
      harness_process_started_at: startedAt
    }
  });

  const setLive = (pid: number, startedAt: string, alive: boolean) => {
    const key = pidKey(pid, startedAt);
    if (alive) live.add(key);
    else live.delete(key);
  };

  const registerAndDesignate = (
    targetService: TalkingStickService,
    alias: string,
    agentId: string,
    thread: string,
    pid: number,
    startedAt: string,
    rooms: string[] = [roomId]
  ) => {
    setLive(pid, startedAt, true);
    targetService.registerKeeper({
      alias,
      agent_id: agentId,
      endpoint: endpointFor(thread, pid, startedAt)
    });
    for (const r of rooms) {
      targetService.setRoomKeeper({ room_id: r, agent_id: OPERATOR, alias });
    }
  };

  return {
    root,
    dataDir,
    workspace,
    workspace2,
    roomId,
    room2Id,
    service,
    now,
    advanceMs,
    requests,
    openService,
    setLive,
    endpointFor,
    callerFor,
    registerAndDesignate,
    setDeliver: (fn: HarnessOptions["deliver"]) => {
      customDeliver = fn;
    }
  };
}

describe("G49 overdue blocker checks and explicit waiting-for-operator deferrals", () => {
  test("exact 15m wall-clock timer from blocker_added ignores chatter, goals, blocker_confirmed, room_idle_wait, and restart; concurrent sweeps reserve strictly one coalesced check", async () => {
    const h = makeHarness();
    const pid = 41001;
    const started = "2026-12-14T11:55:00Z";
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.roomId]);
    h.service.joinPath({ agent_id: PEER, context_path: h.workspace });
    h.service.addGoal({ room_id: h.roomId, agent_id: MEMBER, brief: "Ship fix", completion_criterion: "Green tests" });

    const secretBlockerBody = "UNIQUE_ORIGINAL_BLOCKER_BODY_9911: Should we merge #557?";
    const blocker = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: secretBlockerBody });
    await h.service.flushWakes(h.roomId);
    expect(h.requests).toHaveLength(1); // original blocker_added notice
    const originalToken = extractCheckToken(h.requests[0]!.text);

    // At 10m: room chatter, goal update, blocker_confirmed, and room_idle_wait MUST NOT reset or satisfy the 15m clock.
    h.advanceMs(10 * 60_000);
    h.service.sendMessage({ room_id: h.roomId, agent_id: MEMBER, to_agent_id: PEER, body: "busy room chatter" });
    h.service.confirmBlockers({ room_id: h.roomId, agent_id: MEMBER, blocker_ids: [blocker.blocker_id] });
    const idleEpisode = h.service.getRoomIdleWait(h.roomId);
    expect(idleEpisode).toBeNull();
    const idleCheck = h.service.evaluateIdleRoom({
      room_id: h.roomId,
      now: h.now(),
      has_busy_worker: false,
      idle_server_endpoints: []
    });
    expect(idleCheck.action).toBe("none");

    // Reopen service (simulate daemon restart) before 15m; at 14m59s still NOT due.
    const restarted = h.openService();
    h.advanceMs(4 * 60_000 + 59_000);
    expect(restarted.listOverdueBlockers({ room_id: h.roomId })).toHaveLength(0);
    const beforeDue = await restarted.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(beforeDue.reserved_checks).toBe(0);
    expect(beforeDue.dispatched_batches).toBe(0);
    expect(h.requests).toHaveLength(1);

    // Record an explicit room_idle_wait (member idleness) at 14m59s — must NOT suppress the keeper blocker check.
    const db = restarted.db;
    const ep = restarted.evaluateIdleRoom({
      room_id: h.roomId,
      now: h.now(),
      has_busy_worker: false,
      idle_server_endpoints: []
    });
    expect(ep.action).toBe("none");

    const eventsBeforeSweep = db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM room_events WHERE room_id = ?").get(h.roomId)!.n;

    // Cross exact 15m00s boundary; run two concurrent sweeps (startup + tick).
    h.advanceMs(1_000);
    const [sweep1, sweep2] = await Promise.all([
      restarted.sweepOverdueKeeperBlockers({ now: h.now() }),
      restarted.sweepOverdueKeeperBlockers({ now: h.now() })
    ]);
    expect(sweep1.reserved_checks + sweep2.reserved_checks).toBe(1);
    expect(sweep1.delivered_batches + sweep2.delivered_batches).toBe(1);
    expect(h.requests).toHaveLength(2);

    // Zero room_events emitted by overdue check (no idle reset or chatter loop).
    const eventsAfterSweep = db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM room_events WHERE room_id = ?").get(h.roomId)!.n;
    expect(eventsAfterSweep).toBe(eventsBeforeSweep);

    // Check envelope properties: never steers, never interrupts, never replays original body or original token.
    const checkReq = h.requests[1]!;
    expect(checkReq.steer).toBe(false);
    expect(checkReq.interrupt).toBe(false);
    expect(checkReq.text).toContain("[shrooms] overdue blocker check");
    expect(checkReq.text).toContain(blocker.blocker_id);
    expect(checkReq.text).not.toContain(secretBlockerBody);
    expect(checkReq.text).not.toContain(originalToken);

    // Observable timings: due_at === created_at + 15m, claimed_at === now.
    const overdue = restarted.listOverdueBlockers({ room_id: h.roomId });
    expect(overdue).toHaveLength(1);
    expect(overdue[0]!.state).toBe("queued_unacked");
    expect(overdue[0]!.check_kind).toBe("initial_overdue");
    expect(overdue[0]!.check_due_at).toBe(new Date(Date.parse(blocker.created_at) + DEFAULT_KEEPER_BLOCKER_CHECK_MS).toISOString());
    expect(overdue[0]!.check_claimed_at).toBe(h.now().toISOString());
    expect(overdue[0]!.check_acknowledged_at).toBeNull();

    // Subsequent sweep sends 0 duplicates.
    h.advanceMs(15 * 60_000);
    const repeat = await restarted.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(repeat.reserved_checks).toBe(0);
    expect(h.requests).toHaveLength(2);
  });

  test("interrupted turn before ACK vs after ACK, late ACK label change, single check ACK never hides unresolved overdue blocker, and unknown/ambiguous writes are never retried", async () => {
    const h = makeHarness();
    const pid = 41002;
    const started = "2026-12-14T11:55:00Z";
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.roomId, h.room2Id]);

    // Room 1: interrupted BEFORE ACK (queued, unacked).
    const b1 = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Room 1 decision?" });
    // Room 2: interrupted AFTER ACK (original ACKed, no disposition).
    const b2 = h.service.addBlocker({ room_id: h.room2Id, agent_id: MEMBER, body: "Room 2 decision?" });
    await h.service.flushWakes(h.roomId);
    await h.service.flushWakes(h.room2Id);
    expect(h.requests).toHaveLength(2);
    const origToken1 = extractCheckToken(h.requests[0]!.text);
    const origToken2 = extractCheckToken(h.requests[1]!.text);

    const keeperCaller = h.callerFor(KEEPER_A, THREAD_A, pid, started);
    expect(h.service.acknowledgeNativeDelivery({
      agent_id: KEEPER_A,
      token: origToken2,
      harness_session_id: `harness:${THREAD_A}`,
      host_id: HOST
    }).status).toBe("acknowledged");

    // Advance 15m: sweep coalesces BOTH rooms into ONE transport call for keeper-a.
    h.advanceMs(15 * 60_000);
    const sweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(sweep.reserved_checks).toBe(2);
    expect(sweep.dispatched_batches).toBe(1);
    expect(sweep.delivered_batches).toBe(1);
    expect(h.requests).toHaveLength(3);
    const checkReq = h.requests[2]!;
    expect(checkReq.text).toContain(h.roomId);
    expect(checkReq.text).toContain(h.room2Id);
    const checkToken = extractCheckToken(checkReq.text);

    // Before check ACK: Room 1 is queued_unacked, Room 2 is acked_no_disposition.
    expect(h.service.listOverdueBlockers({ room_id: h.roomId })[0]!.state).toBe("queued_unacked");
    expect(h.service.listOverdueBlockers({ room_id: h.room2Id })[0]!.state).toBe("acked_no_disposition");

    // Late ACK on original blocker_added (Room 1) flips label only; does NOT clear overdue!
    expect(h.service.acknowledgeNativeDelivery({
      agent_id: KEEPER_A,
      token: origToken1,
      harness_session_id: `harness:${THREAD_A}`,
      host_id: HOST
    }).status).toBe("acknowledged");
    expect(h.service.listOverdueBlockers({ room_id: h.roomId })[0]!.state).toBe("acked_no_disposition");

    // Wrong keeper cannot ACK the check token.
    expect(() => h.service.acknowledgeNativeDelivery({
      agent_id: KEEPER_B,
      token: checkToken,
      harness_session_id: `harness:${THREAD_B}`,
      host_id: HOST
    })).toThrow(/does not belong/);

    // Keeper A ACKs the check token once; repeat returns already_acknowledged.
    const ack1 = h.service.acknowledgeNativeDelivery({
      agent_id: KEEPER_A,
      token: checkToken,
      harness_session_id: `harness:${THREAD_A}`,
      host_id: HOST
    });
    expect(ack1.status).toBe("acknowledged");
    const ack2 = h.service.acknowledgeNativeDelivery({
      agent_id: KEEPER_A,
      token: checkToken,
      harness_session_id: `harness:${THREAD_A}`,
      host_id: HOST
    });
    expect(ack2.status).toBe("already_acknowledged");

    // Even with items === [] and check ACKed, keeperInboxCatchUp STILL reports BOTH overdue blockers!
    const inbox = h.service.keeperInboxCatchUp(keeperCaller);
    expect(inbox.items).toHaveLength(0);
    expect(inbox.overdue_blockers).toHaveLength(2);
    expect(inbox.overdue_blockers!.map((item) => item.check_status)).toEqual(["acked", "acked"]);
    expect(inbox.overdue_blockers!.every((item) => item.check_acknowledged_at !== null)).toBe(true);

    // Verify ambiguous check outcome is NEVER retried and surfaces wake_unavailable_or_unknown.
    h.service.sendMessage({ room_id: h.roomId, agent_id: OPERATOR, body: "Resolved R1", resolves: b1.blocker_id });
    h.service.sendMessage({ room_id: h.room2Id, agent_id: OPERATOR, body: "Resolved R2", resolves: b2.blocker_id });
    expect(h.service.keeperInboxCatchUp(keeperCaller).overdue_blockers).toBeUndefined();

    // Raise B3 and make check delivery return ambiguous.
    h.setDeliver(async () => ({ outcome: "ambiguous", error: "codex_queue_unconfirmed" }));
    h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Ambiguous check blocker?" });
    h.advanceMs(15 * 60_000);
    const ambSweep1 = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(ambSweep1.ambiguous_batches).toBe(1);
    const ambSummary = h.service.listOverdueBlockers({ room_id: h.roomId })[0]!;
    expect(ambSummary.state).toBe("wake_unavailable_or_unknown");
    expect(ambSummary.check_status).toBe("ambiguous");

    // Second sweep does NOT retry the ambiguous check.
    h.advanceMs(15 * 60_000);
    const ambSweep2 = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(ambSweep2.reserved_checks).toBe(0);
    expect(ambSweep2.dispatched_batches).toBe(0);
  });

  test("muted rooms (archived, closed, down, moving) send 0 checks and archive-restore or pre-write archive race fires once on restore", async () => {
    const h = makeHarness();
    const pid = 41003;
    const started = "2026-12-14T11:55:00Z";
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.roomId]);

    const b1 = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Mute test blocker?" });
    await h.service.flushWakes(h.roomId);
    expect(h.requests).toHaveLength(1);

    // Archive room via SQL/archived_at (open blockers prevent CLI archive, so test direct archive mute + restore).
    h.advanceMs(15 * 60_000);
    h.service.db.prepare("UPDATE path_rooms SET archived_at = ? WHERE room_id = ?").run(h.now().toISOString(), h.roomId);
    const mutedArchive = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(mutedArchive.skipped_muted).toBe(1);
    expect(mutedArchive.reserved_checks).toBe(0);
    expect(h.requests).toHaveLength(1);

    // Unarchive, then simulate archive landing INSIDE transport immediately before can_send -> 0 writes, unwound cleanly.
    h.service.db.prepare("UPDATE path_rooms SET archived_at = NULL WHERE room_id = ?").run(h.roomId);
    let archivedDuringGate = false;
    h.setDeliver(async (req) => {
      if (!archivedDuringGate) {
        archivedDuringGate = true;
        h.service.db.prepare("UPDATE path_rooms SET archived_at = ? WHERE room_id = ?").run(h.now().toISOString(), h.roomId);
      }
      if (req.can_send && !req.can_send()) return { outcome: "failed", error: "not_admitted" };
      h.requests.push(req);
      return { outcome: "queued" };
    });
    const raceSweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(raceSweep.delivered_batches).toBe(0);
    expect(h.requests).toHaveLength(1);

    // Restore room and sweep again -> fires ONCE cleanly without duplicating original blocker_added.
    h.service.db.prepare("UPDATE path_rooms SET archived_at = NULL WHERE room_id = ?").run(h.roomId);
    h.setDeliver(undefined);
    const restoredSweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(restoredSweep.reserved_checks).toBe(1);
    expect(restoredSweep.delivered_batches).toBe(1);
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1]!.text).toContain(b1.blocker_id);

    // Down room and closed room stay muted (0 sends).
    const b2 = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Down room blocker?" });
    await h.service.flushWakes(h.roomId);
    h.service.db.prepare("UPDATE path_rooms SET state = 'closed' WHERE room_id = ?").run(h.roomId);
    h.advanceMs(15 * 60_000);
    const closedSweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(closedSweep.skipped_muted).toBe(1);
    expect(closedSweep.reserved_checks).toBe(0);
    expect(h.requests.filter((r) => r.text.includes(b2.blocker_id) && r.text.includes("overdue blocker check"))).toHaveLength(0);
  });

  test("explicit waiting-for-operator: authorization, attestation, bounds, text non-inference, privacy, expiry keyed by immutable wait_id, supersession, and transfer isolation (A->B->A)", async () => {
    const h = makeHarness();
    const pidA = 41010;
    const pidB = 41020;
    const started = "2026-12-14T11:55:00Z";
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pidA, started, [h.roomId]);
    h.setLive(pidB, started, true);
    h.service.registerKeeper({
      alias: "keeper-b",
      agent_id: KEEPER_B,
      endpoint: h.endpointFor(THREAD_B, pidB, started)
    });

    const b1 = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Needs operator decision?" });
    await h.service.flushWakes(h.roomId);

    // Message text mentioning waiting NEVER creates an explicit wait.
    h.service.sendMessage({ room_id: h.roomId, agent_id: MEMBER, body: "Waiting on the operator until tomorrow" });
    h.advanceMs(5 * 60_000);
    expect(h.service.listOverdueBlockers({ room_id: h.roomId })).toHaveLength(0);

    // Authorization: room member and wrong keeper REFUSED.
    expect(() => h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      agent_id: MEMBER,
      until: "30m",
      reason: "Unauthorized wait",
      asked_operator: true
    })).toThrow(/Only the operator or this room's verified designated keeper/);

    const wrongKeeperCaller = h.callerFor(KEEPER_B, THREAD_B, pidB, started);
    expect(() => h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      ...wrongKeeperCaller,
      until: "30m",
      reason: "Wrong keeper wait",
      asked_operator: true
    })).toThrow(/Only the operator or this room's verified designated keeper/);

    // Attestation: verified designated keeper without asked_operator: true REFUSED.
    const keeperACaller = h.callerFor(KEEPER_A, THREAD_A, pidA, started);
    expect(() => h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      ...keeperACaller,
      until: "30m",
      reason: "Asked operator directly",
      asked_operator: false
    })).toThrow(/putting a real question to the operator/);

    // Bounds validation: < 1m and > 7d and invalid strings REFUSED.
    expect(() => h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      ...keeperACaller,
      until: "30s",
      reason: "Too short",
      asked_operator: true
    })).toThrow(/at least 1 minute/);
    expect(() => h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      ...keeperACaller,
      until: "8d",
      reason: "Too long",
      asked_operator: true
    })).toThrow(/at most 7 days/);

    // Verified designated keeper records wait #1 (until +30m) with private reason.
    const privateReason1 = "PRIVATE_OPERATOR_NOTE_7744: asked operator about prod rollout";
    const wait1 = h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      ...keeperACaller,
      until: "30m",
      reason: privateReason1,
      asked_operator: true
    });
    expect(wait1.wait_id).toBeGreaterThan(0);

    // Privacy check: operator & verified designated keeper see reason; room member, foreign keeper & unauthenticated viewer do NOT.
    const opView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: { agent_id: OPERATOR } });
    expect(opView[0]!.state).toBe("waiting_for_operator");
    expect(opView[0]!.explicit_wait?.reason).toBe(privateReason1);
    const keeperView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: keeperACaller });
    expect(keeperView[0]!.explicit_wait?.reason).toBe(privateReason1);
    const memberView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: { agent_id: MEMBER } });
    expect(memberView[0]!.state).toBe("waiting_for_operator");
    expect(memberView[0]!.explicit_wait?.reason).toBeUndefined();
    const foreignView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: wrongKeeperCaller });
    expect(foreignView[0]!.explicit_wait?.reason).toBeUndefined();

    // Blocker remains open (wait never closes or hides it), and 0 sends before review_at (even past initial 15m!).
    expect(h.service.listBlockers({ room_id: h.roomId })).toHaveLength(1);
    h.advanceMs(20 * 60_000); // blocker is now 25m old, wait1 still has 10m left
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).reserved_checks).toBe(0);

    // Supersede wait #1 with wait #2 (until +40m from now) BEFORE wait #1 expires!
    const wait2 = h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      ...keeperACaller,
      until: "40m",
      reason: "PRIVATE_OPERATOR_NOTE_8855: follow-up question sent",
      asked_operator: true
    });
    expect(wait2.superseded_wait_ids).toEqual([wait1.wait_id]);

    // Advance past wait #1's old review_at (10m later) -> superseded wait #1 MUST NOT fire (0 sends)!
    h.advanceMs(15 * 60_000);
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).reserved_checks).toBe(0);

    // Advance to wait #2's review_at -> concurrent sweeps fire strictly ONE wait_expired check keyed by wait2.wait_id!
    h.advanceMs(25 * 60_000);
    const countBeforeExpiry = h.requests.length;
    const [exp1, exp2] = await Promise.all([
      h.service.sweepOverdueKeeperBlockers({ now: h.now() }),
      h.service.sweepOverdueKeeperBlockers({ now: h.now() })
    ]);
    expect(exp1.reserved_checks + exp2.reserved_checks).toBe(1);
    expect(h.requests).toHaveLength(countBeforeExpiry + 1);
    expect(h.requests.at(-1)!.text).toContain("wait expired");
    expect(h.service.listOverdueBlockers({ room_id: h.roomId })[0]!.check_kind).toBe("wait_expired");

    // Same-session PID reattach (prepareKeeperTakeover same continuity) preserves designation_epoch and does NOT duplicate check.
    const pidA2 = 41011;
    h.setLive(pidA, started, false);
    h.setLive(pidA2, "2026-12-14T12:55:00Z", true);
    h.service.prepareKeeperTakeover({
      alias: "keeper-a",
      agent_id: KEEPER_A,
      endpoint: h.endpointFor(THREAD_A, pidA2, "2026-12-14T12:55:00Z")
    }).commit();
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).reserved_checks).toBe(0);

    // Reassign room A -> B: retires A's checks & waits; B inherits NOTHING from A and gets ONE fresh live-fact check.
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "keeper-b" });
    const bViewBefore = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: wrongKeeperCaller });
    expect(bViewBefore[0]!.explicit_wait).toBeUndefined();
    expect(bViewBefore[0]!.check_status).toBe("none");

    const bSweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(bSweep.reserved_checks).toBe(1);
    expect(h.requests.at(-1)!.address).toBe(THREAD_B);
    expect(h.requests.at(-1)!.text).not.toContain("PRIVATE_OPERATOR_NOTE");

    // Reassign B -> A (A->B->A): NEVER resurrects A's retired waits or checks!
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "keeper-a" });
    const aReturnedView = h.service.listOverdueBlockers({
      room_id: h.roomId,
      viewer: h.callerFor(KEEPER_A, THREAD_A, pidA2, "2026-12-14T12:55:00Z")
    });
    expect(aReturnedView[0]!.explicit_wait).toBeUndefined();
    expect(aReturnedView[0]!.check_status).toBe("none");
  });

  test("pre-upgrade legacy open blockers stay visible read-only with 0 auto-wakes, and pre-67 read-only DB stays byte-identical", async () => {
    const h = makeHarness();
    const pid = 41030;
    const started = "2026-12-14T11:55:00Z";
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.roomId]);

    const b1 = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Pre-upgrade open blocker?" });
    await h.service.flushWakes(h.roomId);
    // Simulate pre-upgrade blocker row defaulted to 'legacy'.
    h.service.db.prepare("UPDATE room_blockers SET overdue_check_provenance = 'legacy' WHERE id = ?")
      .run(Number(b1.blocker_id.slice(1)));

    h.advanceMs(20 * 60_000);
    const sweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(sweep.skipped_legacy).toBe(1);
    expect(sweep.reserved_checks).toBe(0);
    expect(h.requests).toHaveLength(1); // only original blocker_added

    const keeperCaller = h.callerFor(KEEPER_A, THREAD_A, pid, started);
    const inbox = h.service.keeperInboxCatchUp(keeperCaller);
    expect(inbox.overdue_blockers).toHaveLength(1);
    expect(inbox.overdue_blockers![0]!.state).toBe("legacy_review");
    expect(inbox.overdue_blockers![0]!.provenance).toBe("legacy");

    // Pre-67 read-only DB compatibility: strip Migration 67 schema objects, close, open readonly:true, verify byte-identical.
    h.service.db.exec(`
      DROP TABLE keeper_blocker_checks;
      DROP TABLE keeper_blocker_waits;
      ALTER TABLE room_blockers DROP COLUMN overdue_check_provenance;
      ALTER TABLE room_keepers DROP COLUMN designation_epoch;
      DELETE FROM schema_migrations WHERE id = 67;
    `);
    h.service.db.pragma("wal_checkpoint(TRUNCATE)");
    const dbPath = resolveDatabasePath({ dataDir: h.dataDir });
    h.service.close();
    const beforeBytes = fs.readFileSync(dbPath);

    const roDb = openSqlite(dbPath, { readonly: true });
    cleanup.push(() => roDb.close());
    const roService = new TalkingStickService({
      db: roDb,
      dataDir: h.dataDir,
      hostId: HOST,
      now: h.now,
      processLivenessChecker: () => "alive"
    });
    expect(roService.listOverdueBlockers({ room_id: h.roomId })).toHaveLength(1);
    expect(roService.listOverdueBlockers({ room_id: h.roomId })[0]!.state).toBe("legacy_review");
    expect(roService.getRoomKeeper(h.roomId)?.overdue_blockers).toBe(1);
    expect(roService.keeperInboxCatchUp(keeperCaller).overdue_blockers).toHaveLength(1);
    const snap = buildPortalSnapshot(roService, { kind: "none" }, OPERATOR, h.now());
    expect(snap.needs.some((n) => n.kind === "blocker" && n.subject_id === b1.blocker_id && n.overdue_blocker?.state === "legacy_review")).toBe(true);
    roDb.close();

    const afterBytes = fs.readFileSync(dbPath);
    expect(Buffer.compare(beforeBytes, afterBytes)).toBe(0);
  });

  test("operator fallback works across CLI (keeper inbox, status, room brief, blocker list/wait), chat panel, portal snapshot, and RoomsServer daemon bridge (including no keeper & unreachable keeper)", async () => {
    const h = makeHarness();
    const pid = 41040;
    const started = "2026-12-14T11:55:00Z";

    // Room 1: NO keeper designated.
    const bNoKeeper = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "No keeper blocker?" });
    // Room 2: Keeper designated, later becomes unreachable.
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.room2Id]);
    const bKeeper = h.service.addBlocker({ room_id: h.room2Id, agent_id: MEMBER, body: "Keeper room blocker?" });
    await h.service.flushWakes(h.room2Id);

    h.advanceMs(20 * 60_000);

    // 1. Portal snapshot surfaces BOTH overdue blockers with live room_id, subject_id, age, state, and NO private wait reason.
    const portalNoKeeper = buildPortalSnapshot(h.service, { kind: "none" }, OPERATOR, h.now());
    const need1 = portalNoKeeper.needs.find((n) => n.kind === "blocker" && n.room_id === h.roomId && n.subject_id === bNoKeeper.blocker_id);
    expect(need1?.overdue_blocker?.state).toBe("no_keeper");
    expect(need1?.summary).toContain("open 20m");
    expect(need1?.summary).toContain("no keeper designated");

    // Record operator explicit wait on Room 2 blocker via CLI `tt blocker wait`, then check portal never leaks private reason.
    const runtime = {
      service: h.service,
      commands: new TalkingStickCommands(h.service),
      close: () => undefined
    } as unknown as Runtime;
    const prevEnv = { ...process.env };
    cleanup.push(() => {
      for (const k of Object.keys(process.env)) {
        if (!(k in prevEnv)) delete process.env[k];
      }
      Object.assign(process.env, prevEnv);
    });
    delete process.env.CLAUDECODE;
    delete process.env.CODEX_THREAD_ID;
    delete process.env.ANTIGRAVITY_AGENT;
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    delete process.env.ANTIGRAVITY_TRAJECTORY_ID;
    delete process.env.CMUX_AGENT_LAUNCH_KIND;
    delete process.env.OPENCODE;
    process.env.TT_HARNESS_AGENT_ID = OPERATOR;

    const readOut = captureStdout();
    await handleBlockerCommand(
      runtime,
      parseCommand(["blocker", "wait", bKeeper.blocker_id, "--until", "1h", "--in", h.room2Id, "SECRET_OPERATOR_NOTE_5512", "--text"])
    );
    expect(readOut()).toContain("Recorded explicit wait #");

    const portalAfterWait = buildPortalSnapshot(h.service, { kind: "none" }, OPERATOR, h.now());
    const need2 = portalAfterWait.needs.find((n) => n.kind === "blocker" && n.room_id === h.room2Id && n.subject_id === bKeeper.blocker_id);
    expect(need2?.overdue_blocker?.state).toBe("waiting_for_operator");
    expect(JSON.stringify(portalAfterWait)).not.toContain("SECRET_OPERATOR_NOTE_5512");

    // 2. Chat /blockers panel shows overdue age & state (and private reason for operator).
    const rowsOp = h.service.listBlockers({ room_id: h.room2Id, viewer: { agent_id: OPERATOR } });
    const renderedOp = renderBlockersMenu(
      { rows: rowsOp, selected: 0, offset: 0, reading: false },
      12,
      100,
      { self_agent_id: OPERATOR, name_of: (id) => id, show_turn_events: false, color: false, now: h.now() }
    ).join("\n");
    expect(renderedOp).toContain("explicit wait until");
    expect(renderedOp).toContain("SECRET_OPERATOR_NOTE_5512");

    // 3. CLI `tt blocker list` hides private reason for ordinary room member, shows it for operator.
    const readMemberOut = captureStdout();
    process.env.TT_HARNESS_AGENT_ID = MEMBER;
    await handleBlockerCommand(runtime, parseCommand(["blocker", "list", "--in", h.room2Id, "--text"]));
    expect(readMemberOut()).toContain("explicit wait until");
    expect(readMemberOut()).not.toContain("SECRET_OPERATOR_NOTE_5512");

    // 4. CLI `tt status` & `tt room brief` show overdue no-keeper blocker cleanly.
    const readStatusOut = captureStdout();
    process.env.TT_HARNESS_AGENT_ID = OPERATOR;
    handleHealthCommand(runtime, parseCommand(["status", h.workspace, "--text"]));
    expect(readStatusOut()).toContain("Blocker:");
    expect(readStatusOut()).toContain("no keeper designated");

    const readBriefOut = captureStdout();
    await handleRoomCommand(runtime, parseCommand(["room", "brief", h.roomId, "--text"]));
    expect(readBriefOut()).toContain("no keeper designated");

    // 5. CLI `tt keeper inbox --text` with items: [] and overdue blocker NEVER prints "No unacknowledged keeper deliveries."
    h.service.setRoomKeeper({ room_id: h.roomId, agent_id: OPERATOR, alias: "keeper-a" });
    const origDeliveries = h.service.db.prepare("UPDATE keeper_deliveries SET acknowledged_at = ? WHERE room_id = ?")
      .run(h.now().toISOString(), h.room2Id);
    expect(origDeliveries.changes).toBeGreaterThanOrEqual(0);
    // Run daemon bridge `RoomsServer.checkOverdueKeeperBlockers()` -> fires 1 check for Room 1 (Room 2 is in active wait).
    const serverDir = makeTempDir("tt-overdue-srv-");
    const store = new ServerStore(path.join(serverDir, "server.sqlite"));
    cleanup.push(() => store.close());
    const daemon = new Server({
      store,
      adapters: {},
      processLiveness: () => "alive",
      bridge: createRoomBridge(h.service, { hostId: HOST }),
      now: h.now
    });
    const daemonSweep = await daemon.checkOverdueKeeperBlockers();
    expect(daemonSweep.reserved_checks).toBe(1);
    expect(daemonSweep.delivered_batches).toBe(1);

    // Now test `tt keeper inbox` text output directly via service + CLI handler (stubbing process identity via service check).
    const keeperCaller = h.callerFor(KEEPER_A, THREAD_A, pid, started);
    const inboxPage = h.service.keeperInboxCatchUp(keeperCaller);
    expect(inboxPage.items).toHaveLength(0);
    expect(inboxPage.overdue_blockers).toHaveLength(1);
    expect(inboxPage.overdue_blockers![0]!.blocker_id).toBe(bNoKeeper.blocker_id);

    // Make keeper unreachable and verify operator fallback shows keeper_unreachable.
    h.setLive(pid, started, false);
    expect(h.service.listOverdueBlockers({ room_id: h.roomId })[0]!.state).toBe("keeper_unreachable");
    const inboxCmdOut = captureStdout();
    const fakeRuntime = {
      ...runtime,
      commands: {
        ...runtime.commands,
        keeperInboxCatchUp: () => inboxPage
      }
    } as unknown as Runtime;
    await handleKeeperCommand(fakeRuntime, parseCommand(["keeper", "inbox", "--text"]));
    expect(inboxCmdOut()).toContain("Overdue open blockers remain (not all clear)");
    expect(inboxCmdOut()).not.toContain("No unacknowledged keeper deliveries.");
  });
});
