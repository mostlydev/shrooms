import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { resolveDatabasePath } from "../src/db.js";
import { TalkingStickService } from "../src/service.js";
import { openSqlite } from "../src/sqlite.js";
import { KEEPER_HINT, type NativeWakeRequest, type NativeWakeResult } from "../src/native-wake.js";
import { handleBlockerCommand, handleKeeperCommand, handleRoomCommand } from "../src/cli/room-admin.js";
import { handleHealthCommand } from "../src/cli/room-commands.js";
import { parseCommand } from "../src/cli/parser.js";
import { runChatSession } from "../src/cli/chat.js";
import { renderBlockersMenu } from "../src/cli/chat-view.js";
import { deriveHumanCliIdentity } from "../src/index.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { Server } from "../src/server/daemon.js";
import { ServerStore } from "../src/server/state.js";
import type { Runtime } from "../src/cli/runtime.js";
import { DEFAULT_KEEPER_BLOCKER_CHECK_MS } from "../src/keeper-overdue-blockers.js";
import { ROOM_DECLARATION_FILE } from "../src/path-resolution.js";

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
    })).toThrow(/verified designated keeper/);

    const wrongKeeperCaller = h.callerFor(KEEPER_B, THREAD_B, pidB, started);
    expect(() => h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      ...wrongKeeperCaller,
      until: "30m",
      reason: "Wrong keeper wait",
      asked_operator: true
    })).toThrow(/verified designated keeper/);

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

    // Privacy check: verified operator (is_operator:true) & verified designated keeper see reason;
    // spoofed human: without is_operator, room member, foreign keeper & unauthenticated viewer do NOT.
    const opView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: { agent_id: OPERATOR, is_operator: true } });
    expect(opView[0]!.state).toBe("waiting_for_operator");
    expect(opView[0]!.explicit_wait?.reason).toBe(privateReason1);
    const spoofHumanView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: { agent_id: OPERATOR } });
    expect(spoofHumanView[0]!.state).toBe("waiting_for_operator");
    expect(spoofHumanView[0]!.explicit_wait?.reason).toBeUndefined();
    const keeperView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: keeperACaller });
    expect(keeperView[0]!.explicit_wait?.reason).toBe(privateReason1);
    const memberView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: { agent_id: MEMBER } });
    expect(memberView[0]!.state).toBe("waiting_for_operator");
    expect(memberView[0]!.explicit_wait?.reason).toBeUndefined();
    const foreignView = h.service.listOverdueBlockers({ room_id: h.roomId, viewer: wrongKeeperCaller });
    expect(foreignView[0]!.explicit_wait?.reason).toBeUndefined();

    // Service-level operator guards: spoofed human: without is_operator denied; real operator without asked_operator:true denied.
    expect(() => h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      agent_id: OPERATOR,
      until: "30m",
      reason: "Spoofed human without operator shell",
      asked_operator: true
    })).toThrow(/from an operator shell/);
    expect(() => h.service.recordKeeperBlockerWait({
      room_id: h.roomId,
      blocker_id: b1.blocker_id,
      agent_id: OPERATOR,
      is_operator: true,
      until: "30m",
      reason: "Operator missing positive attestation"
    })).toThrow(/putting a real question to the operator/);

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

    const operatorShell = { insideHarness: () => false };
    const harnessShell = { insideHarness: () => true };

    // Operator shell without --asked-operator is refused (both roles require positive attestation).
    await expect(handleBlockerCommand(
      runtime,
      parseCommand(["blocker", "wait", bKeeper.blocker_id, "--until", "1h", "--in", h.room2Id, "--agent", OPERATOR, "Missing attestation", "--text"]),
      operatorShell
    )).rejects.toThrow(/putting a real question to the operator/);

    // Harness passing --agent human:operator override is DENIED even with --asked-operator (both injected and real CLAUDECODE env).
    await expect(handleBlockerCommand(
      runtime,
      parseCommand(["blocker", "wait", bKeeper.blocker_id, "--until", "1h", "--in", h.room2Id, "--agent", OPERATOR, "--asked-operator", "Spoofed wait", "--text"]),
      harnessShell
    )).rejects.toThrow(/from an operator shell/);
    process.env.CLAUDECODE = "1";
    await expect(handleBlockerCommand(
      runtime,
      parseCommand(["blocker", "wait", bKeeper.blocker_id, "--until", "1h", "--in", h.room2Id, "--agent", OPERATOR, "--asked-operator", "Env spoofed wait", "--text"])
    )).rejects.toThrow(/from an operator shell/);
    delete process.env.CLAUDECODE;

    // Real operator shell WITH --asked-operator succeeds.
    const readOut = captureStdout();
    await handleBlockerCommand(
      runtime,
      parseCommand(["blocker", "wait", bKeeper.blocker_id, "--until", "1h", "--in", h.room2Id, "--agent", OPERATOR, "--asked-operator", "SECRET_OPERATOR_NOTE_5512", "--text"]),
      operatorShell
    );
    expect(readOut()).toContain("Recorded explicit wait #");

    const portalAfterWait = buildPortalSnapshot(h.service, { kind: "none" }, OPERATOR, h.now());
    const need2 = portalAfterWait.needs.find((n) => n.kind === "blocker" && n.room_id === h.room2Id && n.subject_id === bKeeper.blocker_id);
    expect(need2?.overdue_blocker?.state).toBe("waiting_for_operator");
    expect(JSON.stringify(portalAfterWait)).not.toContain("SECRET_OPERATOR_NOTE_5512");

    // 2. Chat /blockers panel shows overdue age & state (and private reason for verified operator only).
    const rowsOp = h.service.listBlockers({ room_id: h.room2Id, viewer: { agent_id: OPERATOR, is_operator: true } });
    const renderedOp = renderBlockersMenu(
      { rows: rowsOp, selected: 0, offset: 0, reading: false },
      12,
      100,
      { self_agent_id: OPERATOR, name_of: (id) => id, show_turn_events: false, color: false, now: h.now() }
    ).join("\n");
    expect(renderedOp).toContain("explicit wait until");
    expect(renderedOp).toContain("SECRET_OPERATOR_NOTE_5512");

    // 3. CLI `tt blocker list`, `tt room brief`, and `tt status` redact private reason for harness with --agent human: override,
    //    while real operator shell sees it.
    const readSpoofList = captureStdout();
    await handleBlockerCommand(
      runtime,
      parseCommand(["blocker", "list", "--in", h.room2Id, "--agent", OPERATOR, "--text"]),
      harnessShell
    );
    expect(readSpoofList()).toContain("explicit wait until");
    expect(readSpoofList()).not.toContain("SECRET_OPERATOR_NOTE_5512");

    const readSpoofBrief = captureStdout();
    await handleRoomCommand(
      runtime,
      parseCommand(["room", "brief", h.room2Id, "--agent", OPERATOR, "--text"]),
      harnessShell
    );
    expect(readSpoofBrief()).toContain("explicit wait until");
    expect(readSpoofBrief()).not.toContain("SECRET_OPERATOR_NOTE_5512");

    const readSpoofStatus = captureStdout();
    handleHealthCommand(
      runtime,
      parseCommand(["status", h.workspace2, "--agent", OPERATOR, "--text"]),
      harnessShell
    );
    expect(readSpoofStatus()).toContain("explicit wait until");
    expect(readSpoofStatus()).not.toContain("SECRET_OPERATOR_NOTE_5512");

    const readOpList = captureStdout();
    await handleBlockerCommand(
      runtime,
      parseCommand(["blocker", "list", "--in", h.room2Id, "--agent", OPERATOR, "--text"]),
      operatorShell
    );
    expect(readOpList()).toContain("SECRET_OPERATOR_NOTE_5512");

    // 3b. Chat session `/blockers wait` requires --asked-operator AND real operator shell, and redacts private reason inside harness.
    const runChatScript = async (lines: string[], insideHarness: () => boolean) => {
      const input = new PassThrough();
      const output = new PassThrough();
      let captured = "";
      output.on("data", (chunk) => { captured += chunk.toString("utf8"); });
      const done = runChatSession({
        runtime,
        identity: deriveHumanCliIdentity({ agentId: OPERATOR }),
        context_path: h.workspace2,
        room_id: h.room2Id,
        input,
        output,
        terminal: false,
        color: false,
        history: 5,
        show_turn_events: false,
        inside_harness: insideHarness
      });
      for (const line of lines) input.write(`${line}\n`);
      input.end();
      await done;
      return captured;
    };
    const harnessChatOut = await runChatScript([
      `/blockers show ${bKeeper.blocker_id}`,
      `/blockers wait ${bKeeper.blocker_id} 2h --asked-operator Spoofed chat wait`,
      "/quit"
    ], () => true);
    expect(harnessChatOut).not.toContain("SECRET_OPERATOR_NOTE_5512");
    expect(harnessChatOut).toContain("from an operator shell");

    const opChatOut = await runChatScript([
      `/blockers wait ${bKeeper.blocker_id} 2h Missing flag in chat`,
      `/blockers wait ${bKeeper.blocker_id} 2h --asked-operator SECRET_CHAT_NOTE_6611`,
      `/blockers show ${bKeeper.blocker_id}`,
      "/quit"
    ], () => false);
    expect(opChatOut).toContain("putting a real question to the operator");
    expect(opChatOut).toContain("Recorded explicit wait #");
    expect(opChatOut).toContain("SECRET_CHAT_NOTE_6611");

    // 3c. Compact Codex keeper hint never claims empty `items` means do nothing while delivery_gaps or overdue_blockers remain.
    expect(KEEPER_HINT).toContain("items");
    expect(KEEPER_HINT).toContain("delivery_gaps");
    expect(KEEPER_HINT).toContain("overdue_blockers");
    expect(KEEPER_HINT).not.toContain("If empty, do nothing.");

    // 4. CLI `tt status` & `tt room brief` show overdue no-keeper blocker cleanly.
    const readStatusOut = captureStdout();
    handleHealthCommand(runtime, parseCommand(["status", h.workspace, "--agent", OPERATOR, "--text"]), operatorShell);
    expect(readStatusOut()).toContain("Blocker:");
    expect(readStatusOut()).toContain("no keeper designated");

    const readBriefOut = captureStdout();
    await handleRoomCommand(runtime, parseCommand(["room", "brief", h.roomId, "--agent", OPERATOR, "--text"]), operatorShell);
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

  test("R1/R2/Nit: same-session PID change between reserve and can_send unwinds cleanly; proven pre-write failures preserve evidence with bounded recovery/cooldown retry and hard attempt cap; ambiguous never retries; commands.listBlockers ignores include_private_reason", async () => {
    const h = makeHarness();
    const pid1 = 42001;
    const pid2 = 42002;
    const started1 = "2026-12-14T11:55:00Z";
    const started2 = "2026-12-14T12:20:00Z";
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid1, started1, [h.roomId, h.room2Id]);

    // --- R1: PID change between reserve and can_send ---
    const b1 = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "R1 PID change blocker?" });
    await h.service.flushWakes(h.roomId);
    const reqsBeforeR1 = h.requests.length;

    h.advanceMs(15 * 60_000);
    let pidFlipped = false;
    h.setDeliver(async (req) => {
      if (!pidFlipped) {
        pidFlipped = true;
        // Same-session host PID changes between reserve and can_send (liveness of old PID drops, new PID reattaches).
        h.setLive(pid1, started1, false);
        h.setLive(pid2, started2, true);
        h.service.prepareKeeperTakeover({
          alias: "keeper-a",
          agent_id: KEEPER_A,
          endpoint: h.endpointFor(THREAD_A, pid2, started2)
        }).commit();
      }
      if (req.can_send && !req.can_send()) return { outcome: "failed", error: "not_admitted" };
      h.requests.push(req);
      return { outcome: "queued" };
    });
    const r1Gate = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(r1Gate.delivered_batches).toBe(0);
    expect(h.requests).toHaveLength(reqsBeforeR1);
    // Pre-write check was unwound (not permanently retired as keeper_changed).
    const r1Rows = h.service.db.prepare<[string, number], { status: string }>(
      "SELECT status FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ?"
    ).all(h.roomId, Number(b1.blocker_id.slice(1)));
    expect(r1Rows).toHaveLength(0);

    // Next sweep after reattach delivers strictly 1 check for that same epoch.
    h.setDeliver(undefined);
    const r1After = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(r1After.reserved_checks).toBe(1);
    expect(r1After.delivered_batches).toBe(1);
    expect(h.requests).toHaveLength(reqsBeforeR1 + 1);
    expect(h.requests.at(-1)!.text).toContain(b1.blocker_id);

    // --- R2 (verified recovery path): connect:ECONNREFUSED preserves failed evidence, blocks per-tick loop, retries on verified recovery ---
    const b2 = h.service.addBlocker({ room_id: h.room2Id, agent_id: MEMBER, body: "R2 recovery blocker?" });
    await h.service.flushWakes(h.room2Id);
    h.advanceMs(15 * 60_000);

    h.setDeliver(async () => ({ outcome: "failed", error: "native_wake_error", detail: "connect:ECONNREFUSED" }));
    const r2Fail = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(r2Fail.failed_batches).toBe(1);
    const failedRow = h.service.db.prepare<[string, number], { status: string; error_detail: string | null; attempt_count: number; retry_eligible: number; last_failed_at: string | null }>(
      "SELECT status, error_detail, attempt_count, retry_eligible, last_failed_at FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ?"
    ).get(h.room2Id, Number(b2.blocker_id.slice(1)))!;
    expect(failedRow.status).toBe("failed");
    expect(failedRow.error_detail).toBe("connect:ECONNREFUSED");
    expect(failedRow.attempt_count).toBe(1);
    expect(failedRow.retry_eligible).toBe(1);
    expect(failedRow.last_failed_at).not.toBeNull();

    // Immediate next tick (within cooldown, no recovery) sends 0 (no per-tick retry loop).
    h.advanceMs(60_000);
    h.setDeliver(undefined);
    const r2Immediate = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(r2Immediate.reserved_checks).toBe(0);
    expect(r2Immediate.dispatched_batches).toBe(0);

    // Verified same-session recovery unlocks bounded retry immediately; next sweep sends strictly 1.
    const pid3 = 42003;
    const started3 = "2026-12-14T12:36:00Z";
    h.setLive(pid2, started2, false);
    h.setLive(pid3, started3, true);
    h.service.prepareKeeperTakeover({
      alias: "keeper-a",
      agent_id: KEEPER_A,
      endpoint: h.endpointFor(THREAD_A, pid3, started3)
    }).commit();
    const reqsBeforeRecoveryRetry = h.requests.length;
    const r2Recovered = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(r2Recovered.reserved_checks).toBe(1);
    expect(r2Recovered.delivered_batches).toBe(1);
    expect(h.requests).toHaveLength(reqsBeforeRecoveryRetry + 1);
    const deliveredRow = h.service.db.prepare<[string, number], { status: string; attempt_count: number; retry_eligible: number }>(
      "SELECT status, attempt_count, retry_eligible FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ?"
    ).get(h.room2Id, Number(b2.blocker_id.slice(1)))!;
    expect(deliveredRow.status).toBe("queued");
    expect(deliveredRow.attempt_count).toBe(2);
    expect(deliveredRow.retry_eligible).toBe(0);

    // --- R2 (finite cooldown + hard attempt cap = 3) ---
    const b3 = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "R2 cap blocker?" });
    await h.service.flushWakes(h.roomId);
    h.advanceMs(15 * 60_000);
    h.setDeliver(async () => ({ outcome: "failed", error: "native_wake_error", detail: "connect:ECONNREFUSED" }));
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).failed_batches).toBe(1); // attempt 1
    h.advanceMs(14 * 60_000);
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).reserved_checks).toBe(0); // still in cooldown
    h.advanceMs(1 * 60_000);
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).failed_batches).toBe(1); // attempt 2
    h.advanceMs(15 * 60_000);
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).failed_batches).toBe(1); // attempt 3 (cap)
    h.advanceMs(60 * 60_000);
    h.setDeliver(undefined);
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).reserved_checks).toBe(0); // cap stops retries
    const cappedRow = h.service.db.prepare<[string, number], { status: string; attempt_count: number; error_detail: string | null }>(
      "SELECT status, attempt_count, error_detail FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ?"
    ).get(h.roomId, Number(b3.blocker_id.slice(1)))!;
    expect(cappedRow.status).toBe("failed");
    expect(cappedRow.attempt_count).toBe(3);
    expect(cappedRow.error_detail).toBe("connect:ECONNREFUSED");

    // --- R2 (ambiguous never retries even after cooldown and verified recovery) ---
    const b4 = h.service.addBlocker({ room_id: h.room2Id, agent_id: MEMBER, body: "R2 ambiguous blocker?" });
    await h.service.flushWakes(h.room2Id);
    h.advanceMs(15 * 60_000);
    h.setDeliver(async () => ({ outcome: "ambiguous", error: "codex_queue_unconfirmed" }));
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).ambiguous_batches).toBe(1);
    h.advanceMs(60 * 60_000);
    h.setDeliver(undefined);
    expect((await h.service.sweepOverdueKeeperBlockers({ now: h.now() })).reserved_checks).toBe(0);

    // --- Claude Nit: commands.listBlockers strips include_private_reason ---
    h.service.recordKeeperBlockerWait({
      room_id: h.room2Id,
      blocker_id: b4.blocker_id,
      agent_id: OPERATOR,
      is_operator: true,
      asked_operator: true,
      until: "2h",
      reason: "SECRET_NIT_REASON_9988"
    });
    const commands = new TalkingStickCommands(h.service);
    const leakedAttempt = commands.listBlockers({
      room_id: h.room2Id,
      viewer: { agent_id: MEMBER, include_private_reason: true } as unknown as { agent_id: string }
    });
    const b4Entry = leakedAttempt.find((item) => item.blocker_id === b4.blocker_id);
    expect(b4Entry?.overdue?.state).toBe("waiting_for_operator");
    expect(b4Entry?.overdue?.explicit_wait?.reason).toBeUndefined();
  });

  test("stale initial_overdue reservation retires at both can_send and on_queue when an explicit wait is recorded and already expires before gate resumes, leaving strictly one wait_expired check", async () => {
    for (const gate of ["can_send", "on_queue"] as const) {
      const h = makeHarness();
      const pid = 43001;
      const started = "2026-12-14T11:55:00Z";
      h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.roomId]);

      const blocker = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: `Gate race ${gate}?` });
      await h.service.flushWakes(h.roomId);
      const before = h.requests.length;

      h.advanceMs(15 * 60_000);
      let injected = false;
      const injectExpiredWait = () => {
        if (injected) return;
        injected = true;
        h.service.recordKeeperBlockerWait({
          room_id: h.roomId,
          blocker_id: blocker.blocker_id,
          agent_id: OPERATOR,
          is_operator: true,
          asked_operator: true,
          until: "1m",
          reason: `Wait injected before ${gate}`
        });
        // Advance past the 1m wait's review_at BEFORE gate resumes!
        h.advanceMs(2 * 60_000);
      };

      h.setDeliver(async (req) => {
        if (gate === "can_send") {
          injectExpiredWait();
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "not_admitted" };
        } else {
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "not_admitted" };
          injectExpiredWait();
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "not_admitted" };
        }
        h.requests.push(req);
        return { outcome: "queued" };
      });

      // Stale initial_overdue is retired with ZERO writes.
      const raced = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
      expect(raced.delivered_batches).toBe(0);
      expect(h.requests).toHaveLength(before);

      const initialRow = h.service.db.prepare<[string, number], { status: string; retired_reason: string | null }>(
        "SELECT status, retired_reason FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ? AND check_kind = 'initial_overdue'"
      ).get(h.roomId, Number(blocker.blocker_id.slice(1)))!;
      expect(initialRow.status).toBe("retired");
      expect(initialRow.retired_reason).toBe("explicit_wait_recorded");

      // Repeated sweeps send strictly ONE fresh wait_expired check for that wait_id.
      h.setDeliver(undefined);
      const [s1, s2] = await Promise.all([
        h.service.sweepOverdueKeeperBlockers({ now: h.now() }),
        h.service.sweepOverdueKeeperBlockers({ now: h.now() })
      ]);
      expect(s1.reserved_checks + s2.reserved_checks).toBe(1);
      expect(s1.delivered_batches + s2.delivered_batches).toBe(1);
      expect(h.requests).toHaveLength(before + 1);
      expect(h.requests.at(-1)!.text).toContain("wait expired");

      // One more sweep sends zero duplicates.
      const s3 = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
      expect(s3.reserved_checks).toBe(0);
      expect(h.requests).toHaveLength(before + 1);
    }
  });

  test("unregisterKeeper deletes all checks and waits for the unregistered inbox (including acked/retired/superseded) while preserving other keepers and unrelated no-keeper operator waits", async () => {
    const h = makeHarness();
    const ws3 = path.join(h.root, "room-no-keeper");
    fs.mkdirSync(ws3, { recursive: true });
    const roomNoKeeper = h.service.joinPath({ agent_id: MEMBER, context_path: ws3 }).room_id;

    const pidA = 44001;
    const pidB = 44002;
    const started = "2026-12-14T11:55:00Z";
    h.registerAndDesignate(h.service, "alpha", KEEPER_A, THREAD_A, pidA, started, [h.roomId]);
    h.registerAndDesignate(h.service, "beta", KEEPER_B, THREAD_B, pidB, started, [h.room2Id]);

    const alphaInboxId = h.service.db.prepare<[string], { inbox_id: string }>(
      "SELECT inbox_id FROM keeper_inboxes WHERE alias = ?"
    ).get("alpha")!.inbox_id;
    const betaInboxId = h.service.db.prepare<[string], { inbox_id: string }>(
      "SELECT inbox_id FROM keeper_inboxes WHERE alias = ?"
    ).get("beta")!.inbox_id;

    const bA = h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Alpha blocker?" });
    const bB = h.service.addBlocker({ room_id: h.room2Id, agent_id: MEMBER, body: "Beta blocker?" });
    const bNoKeeper = h.service.addBlocker({ room_id: roomNoKeeper, agent_id: MEMBER, body: "No-keeper blocker?" });
    await h.service.flushWakes(h.roomId);
    await h.service.flushWakes(h.room2Id);

    // Advance 15m and sweep so both alpha and beta get initial_overdue checks; ACK alpha's check.
    h.advanceMs(15 * 60_000);
    await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    const alphaToken = h.service.db.prepare<[string], { token: string }>(
      "SELECT token FROM keeper_blocker_checks WHERE inbox_id = ?"
    ).get(alphaInboxId)!.token;
    expect(h.service.acknowledgeNativeDelivery({
      agent_id: KEEPER_A,
      token: alphaToken,
      harness_session_id: `harness:${THREAD_A}`,
      host_id: HOST
    }).status).toBe("acknowledged");

    // Record superseded + active waits on alpha, active wait on beta, and operator wait (inbox_id IS NULL) on roomNoKeeper.
    h.service.recordKeeperBlockerWait({
      room_id: h.roomId, blocker_id: bA.blocker_id, agent_id: OPERATOR,
      is_operator: true, asked_operator: true, until: "30m", reason: "ALPHA_SUPERSEDED_SECRET"
    });
    h.service.recordKeeperBlockerWait({
      room_id: h.roomId, blocker_id: bA.blocker_id, agent_id: OPERATOR,
      is_operator: true, asked_operator: true, until: "2h", reason: "ALPHA_ACTIVE_SECRET"
    });
    h.service.recordKeeperBlockerWait({
      room_id: h.room2Id, blocker_id: bB.blocker_id, agent_id: OPERATOR,
      is_operator: true, asked_operator: true, until: "2h", reason: "BETA_ACTIVE_SECRET"
    });
    const noKeeperWait = h.service.recordKeeperBlockerWait({
      room_id: roomNoKeeper, blocker_id: bNoKeeper.blocker_id, agent_id: OPERATOR,
      is_operator: true, asked_operator: true, until: "2h", reason: "NO_KEEPER_OPERATOR_WAIT"
    });

    // Unregister alpha: ALL alpha checks (even acked) and ALL alpha waits (even superseded) must be deleted.
    expect(h.service.unregisterKeeper({ alias: "alpha", agent_id: OPERATOR })).toBe(true);

    expect(h.service.db.prepare<[string], { n: number }>(
      "SELECT COUNT(*) AS n FROM keeper_blocker_checks WHERE inbox_id = ?"
    ).get(alphaInboxId)!.n).toBe(0);
    expect(h.service.db.prepare<[string], { n: number }>(
      "SELECT COUNT(*) AS n FROM keeper_blocker_waits WHERE inbox_id = ?"
    ).get(alphaInboxId)!.n).toBe(0);
    expect(h.service.db.prepare<[], { n: number }>(
      "SELECT COUNT(*) AS n FROM keeper_blocker_waits WHERE reason LIKE 'ALPHA_%'"
    ).get()!.n).toBe(0);

    // Beta's checks and waits remain untouched.
    expect(h.service.db.prepare<[string], { n: number }>(
      "SELECT COUNT(*) AS n FROM keeper_blocker_checks WHERE inbox_id = ?"
    ).get(betaInboxId)!.n).toBe(1);
    expect(h.service.db.prepare<[string], { n: number }>(
      "SELECT COUNT(*) AS n FROM keeper_blocker_waits WHERE inbox_id = ?"
    ).get(betaInboxId)!.n).toBe(1);

    // Unrelated operator wait without an inbox (inbox_id IS NULL) remains untouched even after maintenance.
    h.advanceMs(5_000);
    h.service.listRooms();
    const preserved = h.service.db.prepare<[number], { inbox_id: string | null; reason: string }>(
      "SELECT inbox_id, reason FROM keeper_blocker_waits WHERE wait_id = ?"
    ).get(noKeeperWait.wait_id);
    expect(preserved).toEqual({ inbox_id: null, reason: "NO_KEEPER_OPERATOR_WAIT" });
  });

  test("mutes overdue blocker sweeps on an unfinished move destination and delivers once on original deadline after finishRoomMove while skipping resolved or wait-superseded blockers", async () => {
    const h = makeHarness({ startIso: "2026-12-14T12:00:00.000Z" });
    const pid = 45001;
    const started = "2026-12-14T11:55:00Z";
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.roomId]);

    // Begin a real room move and open its destination (unfinished: completed_at IS NULL).
    const destDirRaw = path.join(h.root, "moved-destination");
    fs.mkdirSync(destDirRaw, { recursive: true });
    const destDir = fs.realpathSync(destDirRaw);
    h.service.beginRoomMove({ room_id: h.roomId, actor: OPERATOR, destination: destDir, plan: { panes: [], workers: [] } });
    const { attempt_id } = h.service.startRoomDown({ room_id: h.roomId, agent_id: OPERATOR, timeout_ms: 0 });
    h.service.prepareRoomDownStops(h.roomId, OPERATOR, attempt_id, []);
    h.service.claimRoomDownStop(h.roomId, OPERATOR, attempt_id, MEMBER, "stop");
    h.service.recordRoomDownStop(h.roomId, OPERATOR, attempt_id, MEMBER, "stop", "manual", "External");
    expect(h.service.finishRoomDown(h.roomId, OPERATOR, attempt_id).phase).toBe("down");
    const snapshot = h.service.moveSnapshot(h.roomId, OPERATOR);
    fs.mkdirSync(path.dirname(path.join(destDir, ROOM_DECLARATION_FILE)), { recursive: true });
    fs.copyFileSync(path.join(h.workspace, ROOM_DECLARATION_FILE), path.join(destDir, ROOM_DECLARATION_FILE));
    const move = h.service.openMoveDestination(h.roomId, OPERATOR, snapshot);
    const destRoomId = move.destination_room_id!;
    expect(destRoomId).toBeTruthy();

    // Join a member in the unfinished destination and add 3 tracked blockers at T0.
    const joinedDest = h.service.joinPath({ agent_id: MEMBER, context_path: destDir });
    expect(joinedDest.room_id).toBe(destRoomId);
    const t0Ms = h.now().getTime();
    const expectedDueIso = new Date(t0Ms + DEFAULT_KEEPER_BLOCKER_CHECK_MS).toISOString();
    const bOpen = h.service.addBlocker({ room_id: destRoomId, agent_id: MEMBER, body: "Still open after move?" });
    const bResolved = h.service.addBlocker({ room_id: destRoomId, agent_id: MEMBER, body: "Resolved during move?" });
    const bWaited = h.service.addBlocker({ room_id: destRoomId, agent_id: MEMBER, body: "Explicitly waited during move?" });
    await h.service.flushWakes(destRoomId);
    const waitRec = h.service.recordKeeperBlockerWait({
      room_id: destRoomId,
      blocker_id: bWaited.blocker_id,
      agent_id: OPERATOR,
      is_operator: true,
      asked_operator: true,
      until: "40m",
      reason: "Operator reviewing after move"
    });
    const requestsBefore = h.requests.length;

    // Advance past T0 + 15m while the move is still unfinished: destination MUST be muted with 0 writes and 0 check rows.
    h.advanceMs(20 * 60_000);
    const mutedSweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(mutedSweep.skipped_muted).toBeGreaterThanOrEqual(1); // unfinished destination muted
    expect(mutedSweep.reserved_checks).toBe(0);
    expect(mutedSweep.delivered_batches).toBe(0);
    expect(h.requests).toHaveLength(requestsBefore);
    expect(h.service.db.prepare<[string], { n: number }>(
      "SELECT COUNT(*) AS n FROM keeper_blocker_checks WHERE room_id = ?"
    ).get(destRoomId)!.n).toBe(0);

    // Resolve bResolved before completion, advance to T0 + 25m, and complete the move.
    h.service.sendMessage({ room_id: destRoomId, agent_id: OPERATOR, body: "Resolved in flight", resolves: bResolved.blocker_id });
    h.advanceMs(5 * 60_000); // T0 + 25m
    h.service.finishRoomMove(h.roomId, OPERATOR);

    // Next sweep delivers exactly ONE initial_overdue check (for bOpen only) on the original created_at + 15m deadline.
    const postSweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(postSweep.reserved_checks).toBe(1);
    expect(postSweep.delivered_batches).toBe(1);
    expect(h.requests).toHaveLength(requestsBefore + 1);
    const openCheckRow = h.service.db.prepare<[string, number], { check_kind: string; due_at: string; status: string }>(
      "SELECT check_kind, due_at, status FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ?"
    ).get(destRoomId, Number(bOpen.blocker_id.slice(1)))!;
    expect(openCheckRow).toEqual({
      check_kind: "initial_overdue",
      due_at: expectedDueIso,
      status: "queued"
    });
    const deliveredText = h.requests.at(-1)!.text;
    expect(deliveredText).toContain(bOpen.blocker_id);
    expect(deliveredText).toContain("25m");
    expect(deliveredText).not.toContain(bResolved.blocker_id);
    expect(deliveredText).not.toContain(bWaited.blocker_id);

    // Repeated sweep sends zero duplicates.
    const dupSweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(dupSweep.reserved_checks).toBe(0);
    expect(h.requests).toHaveLength(requestsBefore + 1);

    // Advance to T0 + 40m (wait review_at): delivers strictly ONE wait_expired check for bWaited's wait_id, still zero for bResolved.
    h.advanceMs(15 * 60_000);
    const waitSweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(waitSweep.reserved_checks).toBe(1);
    expect(waitSweep.delivered_batches).toBe(1);
    expect(h.requests).toHaveLength(requestsBefore + 2);
    const waitCheckRow = h.service.db.prepare<[string, number], { check_kind: string; wait_id: number; due_at: string; status: string }>(
      "SELECT check_kind, wait_id, due_at, status FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ?"
    ).get(destRoomId, Number(bWaited.blocker_id.slice(1)))!;
    expect(waitCheckRow).toEqual({
      check_kind: "wait_expired",
      wait_id: waitRec.wait_id,
      due_at: waitRec.review_at,
      status: "queued"
    });
    expect(h.service.db.prepare<[string, number], { n: number }>(
      "SELECT COUNT(*) AS n FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ?"
    ).get(destRoomId, Number(bResolved.blocker_id.slice(1)))!.n).toBe(0);
  });

  test.each(["can_send", "on_queue"] as const)(
    "pre-dispatch gate unwinds overdue check pre-write with zero transport writes when room becomes an unfinished move destination before %s, then delivers once on original deadline after finishRoomMove",
    async (gate) => {
      const h = makeHarness({ startIso: "2026-12-14T12:00:00.000Z" });
      const pid = 45101;
      const started = "2026-12-14T11:55:00Z";
      h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.room2Id]);

      const t0Ms = h.now().getTime();
      const expectedDueIso = new Date(t0Ms + DEFAULT_KEEPER_BLOCKER_CHECK_MS).toISOString();
      const blocker = h.service.addBlocker({ room_id: h.room2Id, agent_id: MEMBER, body: `Move race at ${gate}?` });
      await h.service.flushWakes(h.room2Id);
      const requestsBefore = h.requests.length;

      // Advance to T0 + 20m: sweep reserves the check, then room2 becomes an unfinished move destination right before gate check.
      h.advanceMs(20 * 60_000);
      const destCanonicalPath = h.service.db.prepare<[string], { canonical_path: string }>(
        "SELECT canonical_path FROM path_rooms WHERE room_id = ?"
      ).get(h.room2Id)!.canonical_path;
      let moveInjected = false;
      const injectUnfinishedMove = () => {
        if (moveInjected) return;
        moveInjected = true;
        h.service.db.prepare(`
          INSERT INTO room_moves (source_room_id, destination_path, destination_room_id, snapshot_id, plan_json, started_at, completed_at)
          VALUES (?, ?, ?, NULL, ?, ?, NULL)
        `).run(h.roomId, destCanonicalPath, h.room2Id, JSON.stringify({ panes: [], workers: [] }), h.now().toISOString());
      };

      h.setDeliver(async (req) => {
        if (gate === "can_send") {
          injectUnfinishedMove();
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "not_admitted" };
        } else {
          if (req.can_send && !req.can_send()) return { outcome: "failed", error: "not_admitted" };
          injectUnfinishedMove();
          if (req.on_queue && !req.on_queue()) return { outcome: "failed", error: "not_admitted" };
        }
        h.requests.push(req);
        return { outcome: "queued" };
      });

      const raced = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
      expect(raced.delivered_batches).toBe(0);
      expect(raced.failed_batches).toBe(0);
      expect(h.requests).toHaveLength(requestsBefore);
      // Fresh claim must be unwound cleanly pre-write (0 rows left in keeper_blocker_checks).
      expect(h.service.db.prepare<[string], { n: number }>(
        "SELECT COUNT(*) AS n FROM keeper_blocker_checks WHERE room_id = ?"
      ).get(h.room2Id)!.n).toBe(0);

      // Complete the move via real finishRoomMove, advance to T0 + 25m, and verify one check on original deadline.
      h.service.finishRoomMove(h.roomId, OPERATOR);
      h.advanceMs(5 * 60_000);
      h.setDeliver(undefined);
      const post = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
      expect(post.reserved_checks).toBe(1);
      expect(post.delivered_batches).toBe(1);
      expect(h.requests).toHaveLength(requestsBefore + 1);
      const deliveredRow = h.service.db.prepare<[string, number], { check_kind: string; due_at: string; status: string }>(
        "SELECT check_kind, due_at, status FROM keeper_blocker_checks WHERE room_id = ? AND blocker_id = ?"
      ).get(h.room2Id, Number(blocker.blocker_id.slice(1)))!;
      expect(deliveredRow).toEqual({
        check_kind: "initial_overdue",
        due_at: expectedDueIso,
        status: "queued"
      });
      expect(h.requests.at(-1)!.text).toContain("25m");
    }
  );

  test("preserves completed-source mute independently via roomMoves.source() even when roomDown phase is absent and room is open and unarchived", async () => {
    const h = makeHarness({ startIso: "2026-12-14T12:00:00.000Z" });
    const pid = 45201;
    const started = "2026-12-14T11:55:00Z";
    h.registerAndDesignate(h.service, "keeper-a", KEEPER_A, THREAD_A, pid, started, [h.roomId]);

    // Add a tracked blocker on the source room before completing a real move.
    h.service.addBlocker({ room_id: h.roomId, agent_id: MEMBER, body: "Completed source blocker?" });
    await h.service.flushWakes(h.roomId);

    const destDirRaw = path.join(h.root, "completed-source-dest");
    fs.mkdirSync(destDirRaw, { recursive: true });
    const destDir = fs.realpathSync(destDirRaw);
    h.service.beginRoomMove({ room_id: h.roomId, actor: OPERATOR, destination: destDir, plan: { panes: [], workers: [] } });
    const { attempt_id } = h.service.startRoomDown({ room_id: h.roomId, agent_id: OPERATOR, timeout_ms: 0 });
    h.service.prepareRoomDownStops(h.roomId, OPERATOR, attempt_id, []);
    h.service.claimRoomDownStop(h.roomId, OPERATOR, attempt_id, MEMBER, "stop");
    h.service.recordRoomDownStop(h.roomId, OPERATOR, attempt_id, MEMBER, "stop", "manual", "External");
    expect(h.service.finishRoomDown(h.roomId, OPERATOR, attempt_id).phase).toBe("down");
    const snapshot = h.service.moveSnapshot(h.roomId, OPERATOR);
    fs.mkdirSync(path.dirname(path.join(destDir, ROOM_DECLARATION_FILE)), { recursive: true });
    fs.copyFileSync(path.join(h.workspace, ROOM_DECLARATION_FILE), path.join(destDir, ROOM_DECLARATION_FILE));
    h.service.openMoveDestination(h.roomId, OPERATOR, snapshot);
    h.service.finishRoomMove(h.roomId, OPERATOR);

    // Clear the room_down record on source so roomMoves.source() is the SOLE reason the completed source is muted.
    h.service.db.prepare("DELETE FROM room_down_attempts WHERE room_id = ?").run(h.roomId);
    const sourceRoom = h.service.db.prepare<[string], { state: string; archived_at: string | null }>(
      "SELECT state, archived_at FROM path_rooms WHERE room_id = ?"
    ).get(h.roomId)!;
    const sourceMove = h.service.db.prepare<[string], { completed_at: string | null }>(
      "SELECT completed_at FROM room_moves WHERE source_room_id = ?"
    ).get(h.roomId)!;
    const downRows = h.service.db.prepare<[string], { n: number }>(
      "SELECT COUNT(*) AS n FROM room_down_attempts WHERE room_id = ?"
    ).get(h.roomId)!.n;
    expect(sourceRoom.state).toBe("idle");
    expect(sourceRoom.state).not.toBe("closed");
    expect(sourceRoom.archived_at).toBeNull();
    expect(downRows).toBe(0);
    expect(sourceMove.completed_at).not.toBeNull();

    const requestsBefore = h.requests.length;
    h.advanceMs(20 * 60_000);
    const sweep = await h.service.sweepOverdueKeeperBlockers({ now: h.now() });
    expect(sweep.skipped_muted).toBeGreaterThanOrEqual(1);
    expect(sweep.reserved_checks).toBe(0);
    expect(sweep.delivered_batches).toBe(0);
    expect(h.requests).toHaveLength(requestsBefore);
    expect(h.service.db.prepare<[string], { n: number }>(
      "SELECT COUNT(*) AS n FROM keeper_blocker_checks WHERE room_id = ?"
    ).get(h.roomId)!.n).toBe(0);
  });
});
