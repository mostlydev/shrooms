import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  TalkingStickCommands,
  TalkingStickService,
  createSystemNativeWakeTransport,
  type NativeWakeTransport,
  type ProcessMetadata
} from "../src/index.js";
import { createChatIdentity, runChatSession } from "../src/cli/chat.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { RoomMoveStore } from "../src/room-move.js";
import { ROOM_DECLARATION_FILE } from "../src/path-resolution.js";
import { Server } from "../src/server/daemon.js";
import { ServerStore } from "../src/server/state.js";
import { startIntakeServer } from "../src/server/intake.js";
import { formatNativeEventText } from "../src/native-wake.js";
import {
  DEFAULT_ROOM_IDLE_CHECK_MS,
  DEFAULT_ROOM_IDLE_GRACE_MS,
  computeRoomIdleEpisode
} from "../src/room-idle.js";
import type { WorkerSpec } from "../src/server/adapter.js";
import { FakeAdapter, type FakeHandle } from "./fixtures/server-fake.js";

const HOST = "test-host-g53";
const OP = "human:op";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) {
    await cleanup.pop()!();
  }
});

class FakeClock {
  ms: number;
  constructor(iso = "2026-12-13T18:00:00.000Z") {
    this.ms = Date.parse(iso);
  }
  now = (): Date => new Date(this.ms);
  advanceMs(delta: number): void {
    this.ms += delta;
  }
}

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeEnv(clock = new FakeClock(), options?: { useSystemTransport?: boolean; nativeWakeTransport?: NativeWakeTransport }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-room-idle-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const roomDir = path.join(root, "workspace");
  fs.mkdirSync(roomDir, { recursive: true });

  const service = new TalkingStickService({
    dataDir,
    hostId: HOST,
    now: clock.now,
    processLivenessChecker: () => "alive",
    receiverLivenessChecker: () => "gone",
    ...(options?.nativeWakeTransport
      ? { nativeWakeTransport: options.nativeWakeTransport }
      : options?.useSystemTransport
        ? { nativeWakeTransport: createSystemNativeWakeTransport() }
        : {})
  });
  cleanup.push(() => service.close());

  const joinAgent = (agentId: string, pid: number, opts?: { sessionId?: string; address?: string; secret?: string; dir?: string; resume?: boolean }) => {
    const sess = opts?.sessionId ?? `harness:sess-${agentId}`;
    const joined = service.joinPath({
      agent_id: agentId,
      context_path: opts?.dir ?? roomDir,
      resume_if_idle: opts?.resume,
      process_metadata: {
        host_id: HOST,
        pid,
        process_started_at: "t0",
        session_kind: "harness_cli",
        display_name: agentId,
        harness_name: "claude",
        harness_session_id: sess,
        harness_host_id: HOST,
        harness_pid: pid,
        harness_process_started_at: "t0"
      }
    });
    if (opts?.address) {
      service.registerNativeWakeEndpoint({
        room_id: joined.room_id,
        agent_id: agentId,
        transport: "server",
        address: opts.address,
        secret: opts.secret ?? "sec-1",
        harness_session_id: sess,
        host_id: HOST
      });
    }
    return joined;
  };

  const registerKeeper = (alias = "room-keeper", roomId?: string) => {
    const thread = `keeper-thread-${alias}`;
    const summary = service.registerKeeper({
      alias,
      agent_id: `codex:keeper-${alias}`,
      endpoint: {
        transport: "codex_queue",
        address: thread,
        secret: null,
        harness_session_id: `harness:${thread}`,
        host_id: HOST,
        pid: 901,
        process_started_at: "t0"
      }
    });
    if (roomId) {
      service.setRoomKeeper({ room_id: roomId, agent_id: OP, alias });
    }
    return summary;
  };

  return { root, dataDir, roomDir, service, clock, joinAgent, registerKeeper };
}

describe("G53: automatic idle room lead check, silent 15m rechecks, escalation, and passive broadcast hint", () => {
  test("passive agent room broadcast returns explicit hint while human and --resolves preserve normal wakes; #50591 repro wakes lead at 15:00 with no subsequent event", async () => {
    const { service, clock, roomDir, joinAgent } = makeEnv();
    const lead = joinAgent("agy:lead", 101, { address: "sock#lead", secret: "sec-lead" });
    joinAgent("claude:rev", 102, { address: "sock#rev", secret: "sec-rev" });
    service.setLiaison({ room_id: lead.room_id, agent_id: OP, liaison_agent_id: "agy:lead" });
    service.addGoal({ room_id: lead.room_id, agent_id: "agy:lead", brief: "Ship PR #552", completion_criterion: "Merged" });

    // 1. Agent passive room broadcast (#50591 pattern): zero wakes + explicit passive_broadcast hint.
    const passive = service.sendMessage({
      room_id: lead.room_id,
      agent_id: "agy:lead",
      to_agent_id: null,
      body: "Ready for review on PR #552."
    });
    expect(passive.passive_broadcast).toBe(true);
    expect(passive.hint).toMatch(/passive.*wake nobody/i);
    expect(passive.deliveries).toBeUndefined();

    // Human room broadcast still wakes joined agents with no passive_broadcast flag.
    service.joinPath({
      agent_id: OP,
      context_path: roomDir,
      process_metadata: { host_id: HOST, pid: 50, process_started_at: "t0", session_kind: "human_chat", display_name: "op" }
    });
    const humanMsg = service.sendMessage({
      room_id: lead.room_id,
      agent_id: OP,
      to_agent_id: null,
      body: "Please check status."
    });
    expect(humanMsg.passive_broadcast).toBeUndefined();
    expect(humanMsg.deliveries?.length).toBeGreaterThanOrEqual(2);

    const eps = [
      { agent_id: "agy:lead", endpoint_address: "sock#lead", delivery_secret: "sec-lead" },
      { agent_id: "claude:rev", endpoint_address: "sock#rev", delivery_secret: "sec-rev" }
    ];

    // t = 00:00: enters continuous idle.
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "idle_started" });

    // t = 14:59: strictly silent!
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS - 1_000);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "below_threshold" });

    // t = 15:00: wakes ONLY the current liaison with a directed room_idle_check event (no subsequent event needed!).
    clock.advanceMs(1_000);
    const woke = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    });
    expect(woke.action).toBe("woke_lead");
    if (woke.action !== "woke_lead") throw new Error("expected woke_lead");
    expect(woke.lead_agent_id).toBe("agy:lead");
    expect(woke.endpoint).toEqual(eps[0]);

    // Envelope is strictly scoped to the lead (never the peer) and embeds episode_key.
    const waited = await service.waitForEvents({
      room_id: lead.room_id,
      agent_id: "agy:lead",
      after_event_seq: woke.event_seq - 1,
      max_wait_ms: 0
    });
    const ev = waited.events.find((e) => e.event_seq === woke.event_seq)!;
    expect(ev.event_type).toBe("room_idle_check");
    expect(ev.to_agent_id).toBe("agy:lead");
    expect(ev.payload?.idle_episode_key).toBe(woke.episode_key);
    expect(formatNativeEventText({
      token: "tok12345", room_id: lead.room_id, path: "/room", recipient: "agy:lead", events: [ev]
    })).toContain("room_idle_check");
    expect(formatNativeEventText({
      token: "tok12345", room_id: lead.room_id, path: "/room", recipient: "claude:rev", events: [ev]
    })).toBeNull();

    // Status chatter (passive lead broadcast) + bare claim/release (once any reservation expires) MUST NOT reset grace or trigger a second wake!
    service.sendMessage({
      room_id: lead.room_id,
      agent_id: "agy:lead",
      to_agent_id: null,
      body: "Idle check received, still parked."
    });
    const claimed = await service.waitForTurn({ room_id: lead.room_id, agent_id: "agy:lead", max_wait_ms: 0 });
    expect(claimed.status).toBe("your_turn");
    if (claimed.status === "your_turn") {
      service.releaseStick({
        room_id: lead.room_id,
        agent_id: "agy:lead",
        expected_turn_id: claimed.turn_id,
        lease_id: claimed.lease_id,
        handoff: { status: "Still parked", next_action: "None" }
      });
    }
    // Clear any post-release reservation so we test bare claim+release itself (not an active reservation).
    service.db.prepare("UPDATE path_rooms SET reserved_for = NULL, claim_expires_at = NULL WHERE room_id = ?").run(lead.room_id);

    clock.advanceMs(60_000);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "within_grace" });

    // Grace expires -> escalates ONCE (NOT a second woke_lead!) and phrasing says "no recorded progress".
    clock.advanceMs(DEFAULT_ROOM_IDLE_GRACE_MS - 60_000);
    const esc = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    });
    expect(esc.action).toBe("escalated");
    if (esc.action !== "escalated") throw new Error("expected escalated");
    const escEv = service.db.prepare<[number], { payload_json: string }>(
      "SELECT payload_json FROM room_events WHERE event_seq = ?"
    ).get(esc.event_seq)!;
    expect(escEv.payload_json).toContain("no recorded progress");

    // Real addressed peer handoff DOES advance the episode and rearm a fresh 15m clock!
    service.sendMessage({
      room_id: lead.room_id,
      agent_id: "agy:lead",
      to_agent_id: "claude:rev",
      body: "Please review PR #552 now."
    });
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "idle_started" });
  });

  test("stale wait rejects new-goal drift and missing lead; valid bound wait silences 15m rechecks, shows in chat /goals, and rearms on partial unblock", async () => {
    const { service, clock, roomDir, joinAgent } = makeEnv();
    const lead = joinAgent("agy:lead", 101, { address: "sock#lead", secret: "sec-lead" });
    joinAgent("claude:rev", 102, { address: "sock#rev", secret: "sec-rev" });
    service.setLiaison({ room_id: lead.room_id, agent_id: OP, liaison_agent_id: "agy:lead" });
    service.addGoal({ room_id: lead.room_id, agent_id: "agy:lead", brief: "Goal A", completion_criterion: "Done A" });
    const b1 = service.addBlocker({ room_id: lead.room_id, agent_id: "agy:lead", goal_id: "G1", body: "Need decision on Goal A" });
    const eps = [
      { agent_id: "agy:lead", endpoint_address: "sock#lead", delivery_secret: "sec-lead" },
      { agent_id: "claude:rev", endpoint_address: "sock#rev", delivery_secret: "sec-rev" }
    ];

    // Wake lead for G1/B1.
    service.evaluateIdleRoom({ room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    const firstWake = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    });
    expect(firstWake.action).toBe("woke_lead");
    if (firstWake.action !== "woke_lead") throw new Error("expected woke_lead");

    // Add independent Goal B BEFORE lead responds -> stale wait covering only G1/B1 MUST BE REJECTED!
    service.addGoal({ room_id: lead.room_id, agent_id: "agy:lead", brief: "Goal B", completion_criterion: "Done B" });
    expect(() => service.recordRoomIdleWait({
      room_id: lead.room_id,
      agent_id: "agy:lead",
      episode_key: firstWake.episode_key,
      goal_ids: ["G1"],
      blocker_ids: ["B1"],
      reason: "waiting on B1 for G1"
    })).toThrow(/do not match current open goals/i);

    // Add B2 so both open goals genuinely wait on decisions, then verify non-lead is rejected.
    service.addBlocker({ room_id: lead.room_id, agent_id: "agy:lead", goal_id: "G2", body: "Need decision on Goal B" });
    const curEpisode = computeRoomIdleEpisode(service.db, lead.room_id);
    expect(() => service.recordRoomIdleWait({
      room_id: lead.room_id,
      agent_id: "claude:rev",
      episode_key: curEpisode.episode_key,
      goal_ids: ["G1", "G2"],
      blocker_ids: ["B1", "B2"],
      reason: "trying to silence"
    })).toThrow(/only the room lead/i);

    // Record valid bound wait disposition.
    const waitRec = service.recordRoomIdleWait({
      room_id: lead.room_id,
      agent_id: "agy:lead",
      episode_key: curEpisode.episode_key,
      goal_ids: ["G1", "G2"],
      blocker_ids: ["B1", "B2"],
      reason: "Both G1 and G2 await operator decisions B1 and B2."
    });
    expect(waitRec.open_goal_ids).toEqual(["G1", "G2"]);
    expect(waitRec.open_blocker_ids).toEqual(["B1", "B2"]);

    // Verify operator visibility in tt chat (/goals displays active wait scope + reason!).
    const chatIn = new PassThrough();
    const chatOut = new PassThrough();
    let transcript = "";
    chatOut.on("data", (chunk) => { transcript += String(chunk); });
    const session = runChatSession({
      runtime: { commands: new TalkingStickCommands(service), close: () => {} },
      identity: createChatIdentity("op"),
      context_path: roomDir,
      input: chatIn,
      output: chatOut,
      terminal: false,
      color: false,
      history: 10,
      show_turn_events: false,
      poll_ms: 5
    });
    try {
      await until(() => transcript.includes("In the room") || transcript.includes("room"));
      chatIn.write("/goals\n");
      await until(() => transcript.includes("Both G1 and G2 await operator decisions B1 and B2."));
      expect(transcript).toContain("Idle wait (G1, G2 awaiting B1, B2)");
    } finally {
      chatIn.write("/quit\n");
      await session;
    }

    // Within 15m of wait disposition -> below_threshold (zero writes/wakes/escalations).
    clock.advanceMs(60_000);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "below_threshold" });

    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS - 60_000);
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
      const recheck = service.evaluateIdleRoom({
        room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
      });
      expect(recheck.action).toBe("silent_recheck");
    }
    const checksBeforeUnblock = service.db.prepare<[string], { event_type: string }>(
      "SELECT event_type FROM room_events WHERE room_id = ? AND event_type IN ('room_idle_check', 'room_idle_escalated')"
    ).all(lead.room_id);
    expect(checksBeforeUnblock).toHaveLength(1);

    // Resolving B1 (while B2 STILL remains open!) invalidates active wait and rearms a fresh 15m clock!
    const res = service.sendMessage({
      room_id: lead.room_id, agent_id: OP, to_agent_id: null, resolves: b1.blocker_id, body: "Approved A."
    });
    expect(res.passive_broadcast).toBeUndefined();
    expect(service.getRoomIdleWait(lead.room_id)).toBeNull();
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "idle_started" });

    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    const secondWake = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    });
    expect(secondWake.action).toBe("woke_lead");

    // Missing lead (all agents leave) rejects recordRoomIdleWait even from a human operator!
    service.leaveRoom({ room_id: lead.room_id, agent_id: "agy:lead" });
    service.leaveRoom({ room_id: lead.room_id, agent_id: "claude:rev" });
    service.joinPath({
      agent_id: OP,
      context_path: roomDir,
      process_metadata: { host_id: HOST, pid: 50, process_started_at: "t0", session_kind: "human_chat", display_name: "op" }
    });
    const epNoLead = computeRoomIdleEpisode(service.db, lead.room_id);
    expect(() => service.recordRoomIdleWait({
      room_id: lead.room_id,
      agent_id: OP,
      episode_key: epNoLead.episode_key,
      goal_ids: ["G1", "G2"],
      blocker_ids: ["B2"],
      reason: "no lead"
    })).toThrow(/no live room lead/i);
  });

  function idleFixture() {
    const env = makeEnv();
    const { service, clock, joinAgent } = env;
    const agent_id = "agy:lead";
    const join = (resume = false) => joinAgent(agent_id, 101, { address: "sock#lead", resume });
    const { room_id } = join();
    const designate = () => service.setLiaison({ room_id, agent_id: OP, liaison_agent_id: agent_id });
    designate();
    service.addGoal({ room_id, agent_id, brief: "Finish review", completion_criterion: "Approved" });
    const tick = (db = service, queued = false) => db.evaluateIdleRoom({
      room_id, now: clock.now(), has_busy_worker: false, has_queued_input: queued,
      idle_server_endpoints: [{ agent_id, endpoint_address: "sock#lead", delivery_secret: "sec-1" }]
    });
    const finishDown = (attempt: string, onStopping?: () => void) => {
      service.prepareRoomDownStops(room_id, OP, attempt, []);
      onStopping?.();
      service.claimRoomDownStop(room_id, OP, attempt, agent_id, "stop");
      service.recordRoomDownStop(room_id, OP, attempt, agent_id, "stop", "manual", "External");
      expect(service.finishRoomDown(room_id, OP, attempt).phase).toBe("down");
    };
    return { ...env, room_id, agent_id, join, designate, tick, finishDown };
  }

  for (const woken of [false, true]) {
    test.each(["cancel", "cancel without sweep", "reopen", "restore", "resume"] as const)(
      `%s starts a fresh idle interval and grace (previously woken: ${woken})`, (recovery) => {
        const { service, clock, room_id, agent_id, join, designate, tick, finishDown } = idleFixture();
        expect(tick()).toEqual({ action: "none", reason: "idle_started" });
        if (woken) {
          clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
          expect(tick().action).toBe("woke_lead");
        }
        const before = computeRoomIdleEpisode(service.db, room_id);
        const muted = () => expect(tick()).toEqual({ action: "none", reason: "ineligible" });
        if (recovery.startsWith("cancel") || recovery === "reopen") {
          const { attempt_id } = service.startRoomDown({ room_id, agent_id: OP, timeout_ms: 0 });
          if (recovery !== "cancel without sweep") muted();
          if (recovery === "reopen") finishDown(attempt_id, muted);
          clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
          if (recovery !== "cancel without sweep") muted();
          if (recovery.startsWith("cancel")) service.cancelRoomDown(room_id, OP);
          else {
            service.activateRoom(room_id, OP);
            join();
            designate();
          }
        } else {
          service.leaveRoom({ room_id, agent_id });
          if (recovery === "restore") {
            service.setRoomArchived({ room_id, agent_id: OP, archived: true });
            muted();
          }
          clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
          if (recovery === "restore") {
            muted();
            service.setRoomArchived({ room_id, agent_id: OP, archived: false });
          }
          join(recovery === "resume");
          designate();
        }
        expect(tick()).toEqual({ action: "none", reason: "idle_started" });
        expect(computeRoomIdleEpisode(service.db, room_id).episode_key).not.toBe(before.episode_key);
        clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS - 1);
        expect(tick()).toEqual({ action: "none", reason: "below_threshold" });
        clock.advanceMs(1);
        expect(tick().action).toBe("woke_lead");
        clock.advanceMs(DEFAULT_ROOM_IDLE_GRACE_MS - 1);
        expect(tick()).toEqual({ action: "none", reason: "within_grace" });
      }
    );
  }

  function movingFixture() {
    const { service, clock, room_id, roomDir, agent_id, root, joinAgent, tick, finishDown, join, designate } = idleFixture();
    const target = path.join(root, "destination");
    fs.mkdirSync(target);
    const destination = fs.realpathSync(target);
    service.beginRoomMove({ room_id, actor: OP, destination, plan: { panes: [], workers: [] } });
    expect(tick()).toEqual({ action: "none", reason: "ineligible" });
    const { attempt_id } = service.startRoomDown({ room_id, agent_id: OP, timeout_ms: 0 });
    finishDown(attempt_id);
    const snapshot = service.moveSnapshot(room_id, OP);
    fs.mkdirSync(path.dirname(path.join(destination, ROOM_DECLARATION_FILE)), { recursive: true });
    fs.copyFileSync(path.join(roomDir, ROOM_DECLARATION_FILE), path.join(destination, ROOM_DECLARATION_FILE));
    const move = service.openMoveDestination(room_id, OP, snapshot);
    const dest = joinAgent(agent_id, 102, { dir: destination, address: "sock#dest" });
    service.setLiaison({ room_id: dest.room_id, agent_id: OP, liaison_agent_id: agent_id });
    expect(dest.room_id).toBe(move.destination_room_id);
    service.addGoal({ room_id: dest.room_id, agent_id, brief: "Continue", completion_criterion: "Done" });
    const destinationTick = () => service.evaluateIdleRoom({
      room_id: dest.room_id, now: clock.now(), has_busy_worker: false,
      idle_server_endpoints: [{ agent_id, endpoint_address: "sock#dest", delivery_secret: "sec-1" }]
    });
    return { service, clock, room_id, agent_id, dest, tick, destinationTick, join, designate };
  }

  test("an unfinished move mutes both ends until the destination is ready", () => {
    const { service, clock, room_id, tick, destinationTick } = movingFixture();
    expect(destinationTick()).toEqual({ action: "none", reason: "ineligible" });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(destinationTick()).toEqual({ action: "none", reason: "ineligible" });
    service.finishRoomMove(room_id, OP);
    expect(tick()).toEqual({ action: "none", reason: "ineligible" });
    expect(destinationTick()).toEqual({ action: "none", reason: "idle_started" });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS - 1);
    expect(destinationTick()).toEqual({ action: "none", reason: "below_threshold" });
    clock.advanceMs(1);
    expect(destinationTick().action).toBe("woke_lead");
  });

  test("reopening the completed move source starts a fresh clock", () => {
    const { service, room_id, clock, tick, join, designate } = movingFixture();
    service.finishRoomMove(room_id, OP);
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(tick()).toEqual({ action: "none", reason: "ineligible" });
    service.activateRoom(room_id, OP);
    expect(service.getRoomMove(room_id)).toBeNull();
    join();
    designate();
    expect(tick()).toEqual({ action: "none", reason: "idle_started" });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS - 1);
    expect(tick()).toEqual({ action: "none", reason: "below_threshold" });
    clock.advanceMs(1);
    expect(tick().action).toBe("woke_lead");
    expect(tick()).toEqual({ action: "none", reason: "within_grace" });
  });

  test("an unfinished destination rejects failed-wake escalation and retires a pre-upgrade check before dispatch", async () => {
    const { service, clock, destinationTick, dest, agent_id } = movingFixture();
    // Reproduce the old destination lookup only during enqueue. Both later
    // fences see the real incomplete move and an otherwise valid lead check.
    const guard = vi.spyOn(RoomMoveStore.prototype, "retainRoom").mockReturnValue(false);
    let check;
    try {
      expect(destinationTick()).toEqual({ action: "none", reason: "idle_started" });
      clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
      check = destinationTick();
    } finally {
      guard.mockRestore();
    }
    if (check.action !== "woke_lead") throw new Error("Expected a pre-upgrade lead check");
    const receipt = () => service.db.prepare(
      "SELECT consumed_at, acknowledged_at FROM native_event_receipts WHERE room_id = ? AND agent_id = ? AND event_seq = ?"
    ).get(dest.room_id, agent_id, check.event_seq);
    expect(receipt()).toEqual({ consumed_at: null, acknowledged_at: null });
    const changes = () => service.db.prepare("SELECT total_changes() AS count").get();
    const before = changes();
    expect(service.recordFailedIdleWake(check)).toBeNull();
    expect(changes()).toEqual(before);
    expect(await service.flushIdleCheckWake({ ...check, agent_id })).toBe("skipped");
    expect(receipt()).toEqual({ consumed_at: clock.now().toISOString(), acknowledged_at: null });
  });

  test("finishing a move invalidates a wait recorded while the destination was opening", () => {
    const { service, room_id, agent_id, dest, destinationTick } = movingFixture();
    // A lead can already join and explain a wait before the move completes.
    service.addBlocker({ room_id: dest.room_id, agent_id, goal_id: "G1", body: "Need a decision" });
    service.recordRoomIdleWait({
      room_id: dest.room_id, agent_id, episode_key: computeRoomIdleEpisode(service.db, dest.room_id).episode_key,
      goal_ids: ["G1"], blocker_ids: ["B1"], reason: "Awaiting a decision"
    });
    service.finishRoomMove(room_id, OP);
    expect(service.getRoomIdleWait(dest.room_id)).toBeNull();
    expect(destinationTick()).toEqual({ action: "none", reason: "idle_started" });
  });

  test("cancel without an intervening tick invalidates the old check before dispatch", () => {
    const { service, clock, room_id, tick } = idleFixture();
    tick();
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    const check = tick();
    if (check.action !== "woke_lead") throw new Error("Expected a lead check");
    service.startRoomDown({ room_id, agent_id: OP, timeout_ms: 0 });
    clock.advanceMs(DEFAULT_ROOM_IDLE_GRACE_MS);
    service.cancelRoomDown(room_id, OP);
    expect(service.db.prepare("SELECT consumed_at, acknowledged_at FROM native_event_receipts WHERE event_seq = ?")
      .get(check.event_seq)).toEqual({ consumed_at: clock.now().toISOString(), acknowledged_at: null });
    expect(service.db.prepare(`
      SELECT n.consumed_at, n.acknowledged_at FROM native_event_receipts n
      JOIN room_events e ON e.event_seq = n.event_seq WHERE e.event_type = 'down_requested'
    `).all()).toEqual([{ consumed_at: null, acknowledged_at: null }]);
    expect(service.recordFailedIdleWake(check)).toBeNull();
    expect(tick()).toEqual({ action: "none", reason: "idle_started" });
  });

  test("cancel ends an explained wait even if the same goals and blockers remain", () => {
    const { service, clock, room_id, agent_id, tick } = idleFixture();
    service.addBlocker({ room_id, agent_id, goal_id: "G1", body: "Need a decision" });
    tick();
    service.recordRoomIdleWait({
      room_id, agent_id, episode_key: computeRoomIdleEpisode(service.db, room_id).episode_key,
      goal_ids: ["G1"], blocker_ids: ["B1"], reason: "Awaiting a decision"
    });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(tick().action).toBe("silent_recheck");
    service.startRoomDown({ room_id, agent_id: OP, timeout_ms: 0 });
    service.cancelRoomDown(room_id, OP);
    expect(service.getRoomIdleWait(room_id)).toBeNull();
    expect(tick()).toEqual({ action: "none", reason: "idle_started" });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(tick().action).toBe("woke_lead");
  });

  test("queued check without pickup escalates once across restart and repeated ticks", () => {
    const { service, dataDir, clock, registerKeeper, room_id, agent_id, tick } = idleFixture();
    registerKeeper("desk", room_id);
    tick();
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    const check = tick();
    if (check.action !== "woke_lead") throw new Error("Expected a lead check");
    const pending = (reader: TalkingStickService) => reader.db.prepare(`
      SELECT e.event_seq, n.consumed_at, n.acknowledged_at FROM room_events e
      JOIN native_event_receipts n ON n.room_id = e.room_id AND n.event_seq = e.event_seq
      WHERE e.room_id = ? AND e.event_type = 'room_idle_check' AND n.agent_id = ?
    `).all(room_id, agent_id);
    const untouched = [{ event_seq: check.event_seq, consumed_at: null, acknowledged_at: null }];
    expect(pending(service)).toEqual(untouched);
    clock.advanceMs(DEFAULT_ROOM_IDLE_GRACE_MS - 1);
    expect(tick(service, true)).toEqual({ action: "none", reason: "within_grace" });
    const restarted = new TalkingStickService({
      dataDir, hostId: HOST, now: clock.now,
      processLivenessChecker: () => "alive", receiverLivenessChecker: () => "gone"
    });
    cleanup.push(() => restarted.close());
    expect(pending(restarted)).toEqual(untouched);
    clock.advanceMs(1);
    expect(tick(restarted, true)).toMatchObject({
      action: "escalated", reason: "no_progress_after_wake", keeper_notified: true
    });
    for (let i = 0; i < 2; i++) {
      clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
      expect(tick(restarted, true)).toEqual({ action: "none", reason: "already_escalated" });
    }
    expect(pending(restarted)).toEqual(untouched);
    expect(restarted.db.prepare(`
      SELECT d.agent_id FROM room_events e LEFT JOIN keeper_deliveries d ON d.event_seq = e.event_seq
      WHERE e.room_id = ? AND e.event_type = 'room_idle_escalated'
    `).all(room_id)).toEqual([{ agent_id: "codex:keeper-desk" }]);
  });

  test("grace expiry escalates once to designated keeper (even with wedged queued input or brief pickup), revalidates real busy work, and survives restart without duplicate prompts", () => {
    const { dataDir, service, clock, joinAgent, registerKeeper } = makeEnv();
    const lead = joinAgent("agy:lead", 101, { address: "sock#lead", secret: "sec-lead" });
    registerKeeper("shrooms-keeper", lead.room_id);
    service.setLiaison({ room_id: lead.room_id, agent_id: OP, liaison_agent_id: "agy:lead" });
    service.addGoal({ room_id: lead.room_id, agent_id: "agy:lead", brief: "Finish review", completion_criterion: "Approved" });
    const eps = [{ agent_id: "agy:lead", endpoint_address: "sock#lead", delivery_secret: "sec-lead" }];

    service.evaluateIdleRoom({ room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    const woke = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    });
    expect(woke.action).toBe("woke_lead");

    // Simulate daemon restart (new TalkingStickService on same DB): original wake is preserved, NO second prompt!
    const restarted = new TalkingStickService({
      dataDir, hostId: HOST, now: clock.now,
      processLivenessChecker: () => "alive", receiverLivenessChecker: () => "gone"
    });
    cleanup.push(() => restarted.close());
    clock.advanceMs(60_000);
    expect(restarted.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "within_grace" });

    // Brief pickup turn (busy -> idle without substantive progress) + wedged queued input does NOT reset grace!
    restarted.evaluateIdleRoom({ room_id: lead.room_id, now: clock.now(), has_busy_worker: true, idle_server_endpoints: eps });
    clock.advanceMs(DEFAULT_ROOM_IDLE_GRACE_MS - 60_000);

    // If genuinely busy right at grace expiry, revalidation suppresses escalation.
    expect(restarted.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: true, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "busy" });

    // Once idle (even with wedged has_queued_input=true), escalates ONCE to designated keeper!
    const esc = restarted.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, has_queued_input: true, idle_server_endpoints: eps
    });
    expect(esc.action).toBe("escalated");
    if (esc.action !== "escalated") throw new Error("expected escalated");
    expect(esc.reason).toBe("no_progress_after_wake");
    expect(esc.keeper_notified).toBe(true);

    const keeperRows = restarted.db.prepare("SELECT event_seq, digest_body FROM keeper_deliveries WHERE event_seq = ?").all(esc.event_seq);
    expect(keeperRows).toHaveLength(1);

    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(restarted.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "already_escalated" });
  });

  test("suppresses no-goal, archived, valid ownership; ignores expired leases; escalates once on stale lead", () => {
    const { service, clock, joinAgent } = makeEnv();
    const lead = joinAgent("agy:lead", 101, { address: "sock#lead", secret: "sec-lead" });
    service.setLiaison({ room_id: lead.room_id, agent_id: OP, liaison_agent_id: "agy:lead" });
    const eps = [{ agent_id: "agy:lead", endpoint_address: "sock#lead", delivery_secret: "sec-lead" }];

    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "ineligible" });

    service.addGoal({ room_id: lead.room_id, agent_id: "agy:lead", brief: "Work", completion_criterion: "Done" });

    service.db.prepare("UPDATE path_rooms SET owner = ?, lease_expires_at = ? WHERE room_id = ?")
      .run("agy:lead", new Date(clock.ms + 60_000).toISOString(), lead.room_id);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "busy" });

    service.db.prepare("UPDATE path_rooms SET lease_expires_at = ? WHERE room_id = ?")
      .run(new Date(clock.ms - 1_000).toISOString(), lead.room_id);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "idle_started" });

    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    const noLead = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false,
      idle_server_endpoints: [{ agent_id: "agy:lead", endpoint_address: "sock#lead", delivery_secret: "wrong-secret" }]
    });
    expect(noLead.action).toBe("escalated");
    if (noLead.action !== "escalated") throw new Error("expected escalated");
    expect(noLead.reason).toBe("no_eligible_lead");
    expect(noLead.keeper_notified).toBe(false);

    service.leaveRoom({ room_id: lead.room_id, agent_id: "agy:lead" });
    service.setRoomArchived({ room_id: lead.room_id, archived: true, agent_id: OP });
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "ineligible" });
  });

  test("real Server.checkIdleRooms + IntakeServer: delivers to live idle lead only, retires stale check on lead change without dropping unrelated unread, and never false-escalates on concurrent flush or in-flight batch", async () => {
    const clock = new FakeClock();
    const { root, dataDir, roomDir, service, joinAgent, registerKeeper } = makeEnv(clock, { useSystemTransport: true });
    const serverDir = path.join(root, "sv");
    fs.mkdirSync(serverDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(serverDir, 0o700);
    const store = new ServerStore(path.join(serverDir, "server.sqlite"));
    cleanup.push(() => store.close());

    const adapter = new FakeAdapter("claude");
    const socketPath = path.join(serverDir, "c.sock");
    const baseBridge = createRoomBridge(service, { dataDir, hostId: HOST });
    let beforeFlushHook: (() => Promise<void> | void) | null = null;
    const bridge = {
      ...baseBridge,
      flushIdleCheckWake: async (input: Parameters<NonNullable<typeof baseBridge.flushIdleCheckWake>>[0]) => {
        if (beforeFlushHook) {
          const fn = beforeFlushHook;
          beforeFlushHook = null;
          await fn();
        }
        return baseBridge.flushIdleCheckWake!(input);
      }
    };
    const server = new Server({
      store,
      adapters: { claude: adapter },
      processLiveness: () => "alive",
      now: clock.now,
      bridge,
      socketPath,
      roomIdleCheckIntervalMs: DEFAULT_ROOM_IDLE_CHECK_MS,
      roomIdleGraceMs: DEFAULT_ROOM_IDLE_GRACE_MS
    });
    const intake = await startIntakeServer(socketPath, (msg) => server.acceptIntake(msg));
    cleanup.push(() => intake.close());

    const makeSpec = (worker_id: string): WorkerSpec => ({
      worker_id,
      harness: "claude",
      cwd: roomDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    });
    store.addWorker(makeSpec("w-lead"), OP, clock.now().toISOString());
    store.addWorker(makeSpec("w-stopped"), OP, clock.now().toISOString());
    store.setDesired("w-stopped", "stopped", OP, clock.now().toISOString());
    store.addWorker(makeSpec("w-held"), OP, clock.now().toISOString());
    store.db.prepare("UPDATE workers SET hold_reason = 'protocol_error' WHERE worker_id = 'w-held'").run();

    server.reconcileStartup();
    await server.tick();

    const leadHandle: FakeHandle = adapter.last;
    leadHandle.emit({ type: "session", session_id: "native-lead-1" });
    leadHandle.emit({ type: "state", state: "idle" });

    const meta: ProcessMetadata = {
      host_id: HOST,
      pid: leadHandle.pid,
      process_started_at: leadHandle.processStartedAt,
      session_kind: "harness_cli",
      display_name: "claude",
      harness_name: "claude",
      harness_session_id: "harness:native-lead-1",
      harness_host_id: HOST,
      harness_pid: leadHandle.pid,
      harness_process_started_at: leadHandle.processStartedAt
    };
    const joined = service.joinPath({ agent_id: "claude:lead", context_path: roomDir, process_metadata: meta });
    const commands = new TalkingStickCommands(service);
    commands.registerNativeWakeEndpoints({ agent_id: "claude:lead", process_metadata: meta }, {
      room_id: joined.room_id,
      env: leadHandle.spec.server_env ?? {},
      host_id: HOST
    });
    registerKeeper("shrooms-keeper", joined.room_id);
    service.setLiaison({ room_id: joined.room_id, agent_id: OP, liaison_agent_id: "claude:lead" });
    service.addGoal({ room_id: joined.room_id, agent_id: "claude:lead", brief: "Ship G53", completion_criterion: "Verified" });

    // Scenario A (#50628 item 3): lead changes to agy:other between claim and flush ->
    // stale room_idle_check is retired, old claude:lead gets ZERO submissions, ZERO false wake_failed,
    // and unrelated unread peer message to claude:lead still delivers cleanly!
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    beforeFlushHook = () => {
      joinAgent("agy:other", 202, { address: "sock#other", secret: "sec-other" });
      service.setLiaison({ room_id: joined.room_id, agent_id: OP, liaison_agent_id: "agy:other" });
    };
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 0, silent: 0 });
    await server.tick();
    expect(leadHandle.submitted).toHaveLength(0);
    expect(adapter.handles).toHaveLength(1);
    expect(store.worker("w-stopped")!.desired).toBe("stopped");
    expect(store.worker("w-held")!.hold_reason).toBe("protocol_error");

    // Unrelated peer message to claude:lead delivers WITHOUT the retired stale room_idle_check!
    service.sendMessage({ room_id: joined.room_id, agent_id: "agy:other", to_agent_id: "claude:lead", body: "Real peer note." });
    await service.flushWakes(joined.room_id, "claude:lead");
    await server.tick();
    await until(() => leadHandle.submitted.length === 1);
    expect(leadHandle.submitted[0]!.text).toContain("Real peer note.");
    expect(leadHandle.submitted[0]!.text).not.toContain("room_idle_check");
    // Ack and return idle so we can test Scenario B cleanly.
    const ackMatch = /tt ack ([a-z0-9]+)/.exec(leadHandle.submitted[0]!.text);
    if (ackMatch) {
      service.acknowledgeNativeDelivery({
        agent_id: "claude:lead",
        token: ackMatch[1]!,
        harness_session_id: "harness:native-lead-1",
        host_id: HOST
      });
    }
    service.registerStandby({ room_id: joined.room_id, agent_id: "claude:lead", transport: "manual" });
    leadHandle.emit({ type: "state", state: "idle" });

    // Scenario B (#50629 F2 / #50631): concurrent flush delivers prompt FIRST before checkIdleRooms' flush ->
    // claude:lead gets the prompt AND checkIdleRooms returns escalated: 0 (NO false wake_failed!).
    service.setLiaison({ room_id: joined.room_id, agent_id: OP, liaison_agent_id: "claude:lead" });
    service.addGoal({ room_id: joined.room_id, agent_id: "claude:lead", brief: "Second episode", completion_criterion: "Done" });
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    beforeFlushHook = async () => {
      await service.flushWakes(joined.room_id, "claude:lead");
    };
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 0, silent: 0 });
    await server.tick();
    await until(() => leadHandle.submitted.length === 2);
    expect(leadHandle.submitted[1]!.text).toContain("room_idle_check");
    leadHandle.emit({ type: "state", state: "idle" });

    // Grace expires with no substantive progress -> single keeper escalation, no second lead prompt.
    clock.advanceMs(DEFAULT_ROOM_IDLE_GRACE_MS);
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 1, silent: 0 });
    expect(leadHandle.submitted).toHaveLength(2);
  });

  test("atomic commit rollback leaves zero claim and zero event; ONLY event-specific definite transport failure escalates wake_failed (ambiguous waits for grace)", async () => {
    const clock = new FakeClock();
    let transportMode: "ambiguous" | "failed" = "ambiguous";
    const mockTransport: NativeWakeTransport = {
      deliver: async () => (transportMode === "ambiguous"
        ? { outcome: "ambiguous", error: "timeout" }
        : { outcome: "failed", error: "connection_refused" })
    };
    const { root, dataDir, roomDir, service, joinAgent, registerKeeper } = makeEnv(clock, { nativeWakeTransport: mockTransport });
    const lead = joinAgent("claude:lead", 101, { address: "sock#lead", secret: "sec-lead" });
    registerKeeper("shrooms-keeper", lead.room_id);
    service.setLiaison({ room_id: lead.room_id, agent_id: OP, liaison_agent_id: "claude:lead" });
    service.addGoal({ room_id: lead.room_id, agent_id: "claude:lead", brief: "Rollback check", completion_criterion: "Clean" });
    const eps = [{ agent_id: "claude:lead", endpoint_address: "sock#lead", delivery_secret: "sec-lead" }];

    service.evaluateIdleRoom({ room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);

    // 1. Atomic rollback leaves zero room_idle_check event and zero woken_at claim.
    service.db.exec(`
      CREATE TRIGGER fail_idle_watch_wake
      BEFORE UPDATE OF woken_at ON room_idle_watch
      WHEN NEW.woken_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'simulated crash before claim commit');
      END;
    `);
    expect(() => service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toThrow(/simulated crash before claim commit/);
    expect(service.db.prepare<[string], { cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM room_events WHERE room_id = ? AND event_type = 'room_idle_check'"
    ).get(lead.room_id)!.cnt).toBe(0);
    expect(service.db.prepare<[string], { woken_at: string | null }>(
      "SELECT woken_at FROM room_idle_watch WHERE room_id = ?"
    ).get(lead.room_id)!.woken_at).toBeNull();
    service.db.exec("DROP TRIGGER fail_idle_watch_wake;");

    // Wire up Server for transport outcome checks.
    const serverDir = path.join(root, "sv-fail");
    fs.mkdirSync(serverDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(serverDir, 0o700);
    const store = new ServerStore(path.join(serverDir, "server.sqlite"));
    cleanup.push(() => store.close());
    const adapter = new FakeAdapter("claude");
    const bridge = createRoomBridge(service, { dataDir, hostId: HOST });
    const server = new Server({
      store,
      adapters: { claude: adapter },
      processLiveness: () => "alive",
      now: clock.now,
      bridge,
      socketPath: path.join(serverDir, "missing.sock")
    });
    store.addWorker({
      worker_id: "w-lead",
      harness: "claude",
      cwd: roomDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, OP, clock.now().toISOString());
    server.reconcileStartup();
    await server.tick();
    const h = adapter.last;
    h.emit({ type: "session", session_id: "native-fail-1" });
    h.emit({ type: "state", state: "idle" });
    const meta: ProcessMetadata = {
      host_id: HOST,
      pid: h.pid,
      process_started_at: h.processStartedAt,
      session_kind: "harness_cli",
      display_name: "claude",
      harness_name: "claude",
      harness_session_id: "harness:native-fail-1",
      harness_host_id: HOST,
      harness_pid: h.pid,
      harness_process_started_at: h.processStartedAt
    };
    service.joinPath({ agent_id: "claude:lead", context_path: roomDir, process_metadata: meta, recover: true });
    const commands = new TalkingStickCommands(service);
    commands.registerNativeWakeEndpoints({ agent_id: "claude:lead", process_metadata: meta }, {
      room_id: lead.room_id,
      env: h.spec.server_env ?? {},
      host_id: HOST
    });

    // 2. Ambiguous transport outcome does NOT escalate immediately (waits for grace).
    transportMode = "ambiguous";
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 0, silent: 0 });
    expect(service.db.prepare<[string], { cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM room_events WHERE room_id = ? AND event_type = 'room_idle_escalated'"
    ).get(lead.room_id)!.cnt).toBe(0);

    // 3. Genuine definite transport failure on a fresh episode DOES escalate once (wake_failed),
    // and never retries wake or escalates again!
    service.registerStandby({ room_id: lead.room_id, agent_id: "claude:lead", transport: "manual" });
    service.addGoal({ room_id: lead.room_id, agent_id: "claude:lead", brief: "Definite fail episode", completion_criterion: "Done" });
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    transportMode = "failed";
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 1, silent: 0 });
    const escRow = service.db.prepare<[string], { reason: string }>(
      "SELECT reason FROM room_events WHERE room_id = ? AND event_type = 'room_idle_escalated'"
    ).get(lead.room_id);
    expect(escRow?.reason).toBe("wake_failed");

    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
  });

  test("CLI tt msg send room prints passive broadcast hint for agents (not --resolves or humans) and tt room idle-wait requires bound --episode/--goals/--blockers", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-g53-cli-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataDir = path.join(root, "data");
    const roomDir = path.join(root, "room");
    fs.mkdirSync(roomDir, { recursive: true });
    const cli = path.resolve("dist/cli.js");

    const runTt = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !k.startsWith("TT_") && !k.startsWith("ANTIGRAVITY_") && !k.startsWith("CLAUDE") && !k.startsWith("CODEX_") && !k.startsWith("CMUX_") && !k.startsWith("GROK_") && !k.startsWith("OPENCODE")) {
          env[k] = v;
        }
      }
      env.TALKING_STICK_DATA_DIR = dataDir;
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      return execFileSync(process.execPath, [cli, ...args], { cwd: roomDir, env, encoding: "utf8" });
    };

    const agentEnv = { TT_HARNESS_AGENT_ID: "agy:lead" };
    const joined = JSON.parse(runTt(["join", "--json"], agentEnv)) as { room_id: string };
    runTt(["goal", "add", "Test passive hint", "--done-when", "Verified", "--json"], agentEnv);

    // Passive agent room broadcast -> prints explicit hint + JSON passive_broadcast: true
    const passiveText = runTt(["msg", "send", "room", "Passive update."], agentEnv);
    expect(passiveText).toMatch(/passive.*wake nobody/i);
    const passiveJson = JSON.parse(runTt(["msg", "send", "room", "Passive json.", "--json"], agentEnv)) as {
      passive_broadcast?: boolean;
      hint?: string;
    };
    expect(passiveJson.passive_broadcast).toBe(true);
    expect(passiveJson.hint).toMatch(/comma-separated agent IDs/i);

    // Raise blocker, look up exact episode_key, record bound idle-wait via CLI, verify tt room brief shows it!
    const blocker = JSON.parse(runTt(["blocker", "add", "Need human call", "--json"], agentEnv)) as { blocker_id: string };
    const svc = new TalkingStickService({ dataDir });
    const ep = computeRoomIdleEpisode(svc.db, joined.room_id);
    svc.close();

    const waitOut = runTt([
      "room", "idle-wait",
      "--episode", ep.episode_key,
      "--goals", "G1",
      "--blockers", blocker.blocker_id,
      "Waiting on B1 decision."
    ], agentEnv);
    expect(waitOut).toContain("G1");
    expect(waitOut).toContain(blocker.blocker_id);
    expect(waitOut).toContain("Waiting on B1 decision.");

    const briefJson = JSON.parse(runTt(["room", "brief"], agentEnv)) as {
      idle_wait?: { reason: string; open_goal_ids: string[]; open_blocker_ids: string[] } | null;
    };
    expect(briefJson.idle_wait?.reason).toBe("Waiting on B1 decision.");
    expect(briefJson.idle_wait?.open_goal_ids).toEqual(["G1"]);
    expect(briefJson.idle_wait?.open_blocker_ids).toEqual([blocker.blocker_id]);

    // Human tt room brief renders the human-readable idle-wait line.
    runTt(["join", "--json"], {});
    const humanBrief = runTt(["room", "brief"], {});
    expect(humanBrief).toContain("Idle wait (G1 awaiting B1): Waiting on B1 decision.");

    const resolveJson = JSON.parse(runTt(["msg", "send", "room", "--resolves", blocker.blocker_id, "Resolved it.", "--json"], agentEnv)) as {
      passive_broadcast?: boolean;
    };
    expect(resolveJson.passive_broadcast).toBeUndefined();

    // Human room broadcast has no passive_broadcast flag or hint.
    const humanOut = runTt(["msg", "send", "room", "Human note."], {});
    expect(humanOut).not.toMatch(/wake nobody/i);
  });

  test("post-intake write fence (#50638): retires stale room_idle_check inside fenceManagedDelivery('writing'), releases unwritten batch with zero wake_failed, rebuilds unrelated peer work without a new event, and never unwinds managed_writing/managed_written", async () => {
    const clock = new FakeClock();
    const { root, dataDir, roomDir, service, joinAgent, registerKeeper } = makeEnv(clock, { useSystemTransport: true });
    const serverDir = path.join(root, "sv-fence");
    fs.mkdirSync(serverDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(serverDir, 0o700);
    const store = new ServerStore(path.join(serverDir, "server.sqlite"));
    cleanup.push(() => store.close());

    const adapter = new FakeAdapter("claude");
    const socketPath = path.join(serverDir, "c.sock");
    const bridge = createRoomBridge(service, { dataDir, hostId: HOST });
    const server = new Server({
      store,
      adapters: { claude: adapter },
      processLiveness: () => "alive",
      now: clock.now,
      bridge,
      socketPath,
      roomIdleCheckIntervalMs: DEFAULT_ROOM_IDLE_CHECK_MS,
      roomIdleGraceMs: DEFAULT_ROOM_IDLE_GRACE_MS
    });

    let afterIntakeHook: (() => void) | null = null;
    const intake = await startIntakeServer(socketPath, (msg) => {
      const answer = server.acceptIntake(msg);
      if (msg.type !== "poke" && afterIntakeHook) {
        const fn = afterIntakeHook;
        afterIntakeHook = null;
        fn();
      }
      return answer;
    });
    cleanup.push(() => intake.close());

    store.addWorker({
      worker_id: "w-lead",
      harness: "claude",
      cwd: roomDir,
      permissions: { harness: "claude", mode: "default" },
      env: []
    }, OP, clock.now().toISOString());
    server.reconcileStartup();
    await server.tick();

    const leadHandle: FakeHandle = adapter.last;
    leadHandle.emit({ type: "session", session_id: "native-fence-1" });
    leadHandle.emit({ type: "state", state: "idle" });

    const meta: ProcessMetadata = {
      host_id: HOST,
      pid: leadHandle.pid,
      process_started_at: leadHandle.processStartedAt,
      session_kind: "harness_cli",
      display_name: "claude",
      harness_name: "claude",
      harness_session_id: "harness:native-fence-1",
      harness_host_id: HOST,
      harness_pid: leadHandle.pid,
      harness_process_started_at: leadHandle.processStartedAt
    };
    const joined = service.joinPath({ agent_id: "claude:lead", context_path: roomDir, process_metadata: meta });
    const commands = new TalkingStickCommands(service);
    commands.registerNativeWakeEndpoints({ agent_id: "claude:lead", process_metadata: meta }, {
      room_id: joined.room_id,
      env: leadHandle.spec.server_env ?? {},
      host_id: HOST
    });
    registerKeeper("shrooms-keeper", joined.room_id);
    service.setLiaison({ room_id: joined.room_id, agent_id: OP, liaison_agent_id: "claude:lead" });
    service.addGoal({ room_id: joined.room_id, agent_id: "claude:lead", brief: "Post-intake fence", completion_criterion: "Safe" });

    // 1. Exact #50638 race: liaison switches AFTER acceptIntake journals the envelope, BEFORE fenceManagedDelivery('writing').
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    afterIntakeHook = () => {
      joinAgent("agy:other", 202, { address: "sock#other", secret: "sec-other" });
      service.setLiaison({ room_id: joined.room_id, agent_id: OP, liaison_agent_id: "agy:other" });
    };
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 0, silent: 0 });
    await server.tick();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(service.resolveLiaison(joined.room_id, clock.now())).toBe("agy:other");
    expect(leadHandle.submitted).toHaveLength(0);
    expect(service.db.prepare<[string], { cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM room_events WHERE room_id = ? AND event_type = 'room_idle_escalated'"
    ).get(joined.room_id)!.cnt).toBe(0);

    // 2. Mixed batch (unrelated unread peer message + room_idle_check in ONE envelope):
    // post-intake liaison switch retires ONLY the stale room_idle_check and drains the unrelated peer work
    // automatically with NO new event!
    service.setLiaison({ room_id: joined.room_id, agent_id: OP, liaison_agent_id: "claude:lead" });
    // Queue an unrelated peer message (unflushed) BEFORE idle starts so its unread receipt shares the batch.
    service.sendMessage({ room_id: joined.room_id, agent_id: "agy:other", to_agent_id: "claude:lead", body: "Preserve this peer message." });
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    afterIntakeHook = () => {
      service.setLiaison({ room_id: joined.room_id, agent_id: OP, liaison_agent_id: "agy:other" });
    };
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 0, silent: 0 });
    await server.tick();
    await until(() => leadHandle.submitted.length === 1);
    expect(leadHandle.submitted[0]!.text).toContain("Preserve this peer message.");
    expect(leadHandle.submitted[0]!.text).not.toContain("room_idle_check");
    expect(service.db.prepare<[string], { cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM room_events WHERE room_id = ? AND event_type = 'room_idle_escalated'"
    ).get(joined.room_id)!.cnt).toBe(0);

    // Ack & return idle.
    const ack1 = /tt ack ([a-z0-9]+)/.exec(leadHandle.submitted[0]!.text);
    if (ack1) {
      service.acknowledgeNativeDelivery({
        agent_id: "claude:lead",
        token: ack1[1]!,
        harness_session_id: "harness:native-fence-1",
        host_id: HOST
      });
    }
    service.registerStandby({ room_id: joined.room_id, agent_id: "claude:lead", transport: "manual" });
    leadHandle.emit({ type: "state", state: "idle" });

    // 3. Unchanged lead succeeds and transitions cleanly through managed_writing -> managed_written
    // (never unwound even if liaison changes after submission).
    service.setLiaison({ room_id: joined.room_id, agent_id: OP, liaison_agent_id: "claude:lead" });
    service.addGoal({ room_id: joined.room_id, agent_id: "claude:lead", brief: "Unchanged lead succeeds", completion_criterion: "Delivered" });
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 0, silent: 0 });
    await server.tick();
    await until(() => leadHandle.submitted.length === 2);
    expect(leadHandle.submitted[1]!.text).toContain("room_idle_check");
    const ack2 = /tt ack ([a-z0-9]+)/.exec(leadHandle.submitted[1]!.text);
    expect(ack2).not.toBeNull();
    const batchRow = service.db.prepare<[string], { delivery_mode: string | null }>(
      "SELECT delivery_mode FROM native_delivery_batches WHERE token = ?"
    ).get(ack2![1]!);
    expect(batchRow?.delivery_mode).toBe("managed_written");
  });
});
