import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  TalkingStickCommands,
  TalkingStickService,
  createSystemNativeWakeTransport,
  type ProcessMetadata
} from "../src/index.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { Server } from "../src/server/daemon.js";
import { ServerStore } from "../src/server/state.js";
import { startIntakeServer } from "../src/server/intake.js";
import { formatNativeEventText } from "../src/native-wake.js";
import { DEFAULT_ROOM_IDLE_CHECK_MS, DEFAULT_ROOM_IDLE_GRACE_MS } from "../src/room-idle.js";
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

function makeEnv(clock = new FakeClock(), useSystemTransport = false) {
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
    ...(useSystemTransport ? { nativeWakeTransport: createSystemNativeWakeTransport() } : {})
  });
  cleanup.push(() => service.close());

  const joinAgent = (agentId: string, pid: number, opts?: { sessionId?: string; address?: string; secret?: string }) => {
    const sess = opts?.sessionId ?? `harness:sess-${agentId}`;
    const joined = service.joinPath({
      agent_id: agentId,
      context_path: roomDir,
      process_metadata: {
        host_id: HOST,
        pid,
        process_started_at: "t0",
        session_kind: "harness_cli",
        display_name: agentId,
        harness_name: "codex",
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

    // Envelope is strictly scoped to the lead (never the peer).
    const waited = await service.waitForEvents({
      room_id: lead.room_id,
      agent_id: "agy:lead",
      after_event_seq: woke.event_seq - 1,
      max_wait_ms: 0
    });
    const ev = waited.events.find((e) => e.event_seq === woke.event_seq)!;
    expect(ev.event_type).toBe("room_idle_check");
    expect(ev.to_agent_id).toBe("agy:lead");
    expect(formatNativeEventText({
      token: "tok12345", room_id: lead.room_id, path: "/room", recipient: "agy:lead", events: [ev]
    })).toContain("room_idle_check");
    expect(formatNativeEventText({
      token: "tok12345", room_id: lead.room_id, path: "/room", recipient: "claude:rev", events: [ev]
    })).toBeNull();

    // Repeated sweeps, standby, or ACK do NOT send a second prompt during grace.
    clock.advanceMs(60_000);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "within_grace" });
  });

  test("rooms with blockers still trigger lead check for mixed work; explicit durable wait disposition silences 15m rechecks until partial unblock or new goal rearms", () => {
    const { service, clock, joinAgent } = makeEnv();
    const lead = joinAgent("agy:lead", 101, { address: "sock#lead", secret: "sec-lead" });
    joinAgent("claude:rev", 102, { address: "sock#rev", secret: "sec-rev" });
    service.setLiaison({ room_id: lead.room_id, agent_id: OP, liaison_agent_id: "agy:lead" });
    service.addGoal({ room_id: lead.room_id, agent_id: "agy:lead", brief: "Goal A", completion_criterion: "Done A" });
    service.addGoal({ room_id: lead.room_id, agent_id: "agy:lead", brief: "Goal B", completion_criterion: "Done B" });

    // Cannot record unchanged-decision wait when zero open blockers exist.
    expect(() => service.recordRoomIdleWait({
      room_id: lead.room_id, agent_id: "agy:lead", reason: "nothing blocked"
    })).toThrow(/no open blocker/i);

    const b1 = service.addBlocker({ room_id: lead.room_id, agent_id: "agy:lead", goal_id: "G1", body: "Need decision on Goal A" });
    service.addBlocker({ room_id: lead.room_id, agent_id: "agy:lead", goal_id: "G2", body: "Need decision on Goal B" });
    const eps = [
      { agent_id: "agy:lead", endpoint_address: "sock#lead", delivery_secret: "sec-lead" },
      { agent_id: "claude:rev", endpoint_address: "sock#rev", delivery_secret: "sec-rev" }
    ];

    // First stall at 15:00 STILL wakes the lead even though blockers exist (mixed/unexplained work).
    service.evaluateIdleRoom({ room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    const firstWake = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    });
    expect(firstWake.action).toBe("woke_lead");

    // Non-lead member cannot silence the room's idle checks.
    expect(() => service.recordRoomIdleWait({
      room_id: lead.room_id, agent_id: "claude:rev", reason: "trying to silence"
    })).toThrow(/only the room lead/i);

    // Lead records durable wait explanation covering current open goals + blockers.
    const waitRec = service.recordRoomIdleWait({
      room_id: lead.room_id, agent_id: "agy:lead", reason: "Both G1 and G2 await operator decisions B1 and B2."
    });
    expect(waitRec.open_goal_ids).toEqual(["G1", "G2"]);
    expect(waitRec.open_blocker_ids).toEqual(["B1", "B2"]);

    // Within 15m of wait disposition -> below_threshold (zero writes/wakes/escalations).
    clock.advanceMs(60_000);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "below_threshold" });

    // Next 3 x 15m silent rechecks spend ZERO model turns and ZERO keeper escalations!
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

    // Resolving B1 (while B2 STILL remains open!) changes the episode_key and rearms a fresh 15m clock!
    const res = service.sendMessage({
      room_id: lead.room_id, agent_id: OP, to_agent_id: null, resolves: b1.blocker_id, body: "Approved A."
    });
    expect(res.passive_broadcast).toBeUndefined();
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "idle_started" });

    // 14:59 after partial unblock -> silent; 15:00 -> wakes lead ONCE for the newly unblocked goal!
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS - 1_000);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "below_threshold" });
    clock.advanceMs(1_000);
    const secondWake = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    });
    expect(secondWake.action).toBe("woke_lead");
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

    // Keeper delivery row exists for the escalation event.
    const keeperRows = restarted.db.prepare("SELECT event_seq, digest_body FROM keeper_deliveries WHERE event_seq = ?").all(esc.event_seq);
    expect(keeperRows).toHaveLength(1);

    // Subsequent sweeps NEVER escalate a second time for the same episode.
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(restarted.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "already_escalated" });
  });

  test("suppresses no-goal, archived, down, valid ownership; ignores expired leases/reservations; escalates once on missing/stopped/stale lead", () => {
    const { service, clock, joinAgent } = makeEnv();
    const lead = joinAgent("agy:lead", 101, { address: "sock#lead", secret: "sec-lead" });
    service.setLiaison({ room_id: lead.room_id, agent_id: OP, liaison_agent_id: "agy:lead" });
    const eps = [{ agent_id: "agy:lead", endpoint_address: "sock#lead", delivery_secret: "sec-lead" }];

    // 1. No open goals -> ineligible.
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "ineligible" });

    service.addGoal({ room_id: lead.room_id, agent_id: "agy:lead", brief: "Work", completion_criterion: "Done" });

    // 2. Valid unexpired stick ownership suppresses; EXPIRED lease does NOT suppress.
    service.db.prepare("UPDATE path_rooms SET owner = ?, lease_expires_at = ? WHERE room_id = ?")
      .run("agy:lead", new Date(clock.ms + 60_000).toISOString(), lead.room_id);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "busy" });

    // Expire lease -> idle tracking starts!
    service.db.prepare("UPDATE path_rooms SET lease_expires_at = ? WHERE room_id = ?")
      .run(new Date(clock.ms - 1_000).toISOString(), lead.room_id);
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "idle_started" });

    // 3. Stale/stopped lead (endpoint secret mismatch or absent from idle_server_endpoints) -> zero wake, single local escalation!
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    const noLead = service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false,
      idle_server_endpoints: [{ agent_id: "agy:lead", endpoint_address: "sock#lead", delivery_secret: "wrong-secret" }]
    });
    expect(noLead.action).toBe("escalated");
    if (noLead.action !== "escalated") throw new Error("expected escalated");
    expect(noLead.reason).toBe("no_eligible_lead");
    expect(noLead.keeper_notified).toBe(false);

    // 4. Archived room -> ineligible.
    service.leaveRoom({ room_id: lead.room_id, agent_id: "agy:lead" });
    service.setRoomArchived({ room_id: lead.room_id, archived: true, agent_id: OP });
    expect(service.evaluateIdleRoom({
      room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps
    })).toEqual({ action: "none", reason: "ineligible" });
  });

  test("real isolated Server.checkIdleRooms + IntakeServer delivers room_idle_check to live idle lead only, never wakes stopped/held workers, and distinguishes enqueue from pickup", async () => {
    const clock = new FakeClock();
    const { root, dataDir, roomDir, service, registerKeeper } = makeEnv(clock, true);
    const serverDir = path.join(root, "sv");
    fs.mkdirSync(serverDir, { recursive: true });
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

    // Enroll w-lead using its actual server_env delivery endpoint.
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

    // t = 00:00 -> idle starts, 0 prompts.
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    expect(leadHandle.submitted).toHaveLength(0);

    // t = 14:59 -> still silent!
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS - 1_000);
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
    expect(leadHandle.submitted).toHaveLength(0);

    // t = 15:00 -> w-lead receives the real pushed room_idle_check envelope through IntakeServer;
    // w-stopped and w-held stay untouched (zero handles started, desired/hold unchanged!).
    clock.advanceMs(1_000);
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 0, silent: 0 });
    await server.tick();
    await until(() => leadHandle.submitted.length === 1);
    expect(leadHandle.submitted[0]!.text).toContain("room_idle_check");
    expect(adapter.handles).toHaveLength(1);
    expect(store.worker("w-stopped")!.desired).toBe("stopped");
    expect(store.worker("w-held")!.hold_reason).toBe("protocol_error");

    // Simulate turn completes without any substantive room progress -> returns idle.
    leadHandle.emit({ type: "state", state: "idle" });

    // Enqueue/delivery alone is NOT pickup: after grace expires with no substantive room progress,
    // one keeper escalation fires and no second lead prompt is sent.
    clock.advanceMs(DEFAULT_ROOM_IDLE_GRACE_MS);
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 1, silent: 0 });
    expect(leadHandle.submitted).toHaveLength(1);
  });

  test("atomic commit rollback leaves zero claim and zero event; definitive flush failure escalates once without retrying wake", async () => {
    const clock = new FakeClock();
    const { root, dataDir, roomDir, service, joinAgent, registerKeeper } = makeEnv(clock);
    const lead = joinAgent("claude:lead", 101, { address: "sock#lead", secret: "sec-lead" });
    registerKeeper("shrooms-keeper", lead.room_id);
    service.setLiaison({ room_id: lead.room_id, agent_id: OP, liaison_agent_id: "claude:lead" });
    service.addGoal({ room_id: lead.room_id, agent_id: "claude:lead", brief: "Rollback check", completion_criterion: "Clean" });
    const eps = [{ agent_id: "claude:lead", endpoint_address: "sock#lead", delivery_secret: "sec-lead" }];

    service.evaluateIdleRoom({ room_id: lead.room_id, now: clock.now(), has_busy_worker: false, idle_server_endpoints: eps });
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);

    // Inject an abort on updating room_idle_watch.woken_at AFTER appendEvent runs inside the transaction.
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

    // Rollback must leave zero room_idle_check event and zero woken_at claim!
    const eventsAfterRollback = service.db.prepare<[string], { cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM room_events WHERE room_id = ? AND event_type = 'room_idle_check'"
    ).get(lead.room_id)!;
    expect(eventsAfterRollback.cnt).toBe(0);
    const watchAfterRollback = service.db.prepare<[string], { woken_at: string | null }>(
      "SELECT woken_at FROM room_idle_watch WHERE room_id = ?"
    ).get(lead.room_id)!;
    expect(watchAfterRollback.woken_at).toBeNull();

    // Drop trigger -> commit succeeds, then simulate definitive flush failure (flushed === 0) via Server.
    service.db.exec("DROP TRIGGER fail_idle_watch_wake;");
    const serverDir = path.join(root, "sv-fail");
    fs.mkdirSync(serverDir, { recursive: true });
    const store = new ServerStore(path.join(serverDir, "server.sqlite"));
    cleanup.push(() => store.close());
    const adapter = new FakeAdapter("claude");
    const baseBridge = createRoomBridge(service, { dataDir, hostId: HOST });
    const failingBridge = {
      ...baseBridge,
      flushServerEndpointWake: async () => 0
    };
    const server = new Server({
      store,
      adapters: { claude: adapter },
      processLiveness: () => "alive",
      now: clock.now,
      bridge: failingBridge,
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
    const commands = new TalkingStickCommands(service);
    commands.registerNativeWakeEndpoints({ agent_id: "claude:lead", process_metadata: meta }, {
      room_id: lead.room_id,
      env: h.spec.server_env ?? {},
      host_id: HOST
    });

    // Committed wake fails definitively on flush -> single wake_failed escalation immediately!
    expect(await server.checkIdleRooms()).toEqual({ woke: 1, escalated: 1, silent: 0 });
    const escRow = service.db.prepare<[string], { reason: string }>(
      "SELECT reason FROM room_events WHERE room_id = ? AND event_type = 'room_idle_escalated'"
    ).get(lead.room_id);
    expect(escRow?.reason).toBe("wake_failed");

    // Next sweep does NOT retry wake or send a second escalation!
    clock.advanceMs(DEFAULT_ROOM_IDLE_CHECK_MS);
    expect(await server.checkIdleRooms()).toEqual({ woke: 0, escalated: 0, silent: 0 });
  });

  test("CLI tt msg send room prints passive broadcast hint for agents (not --resolves or humans) and tt room idle-wait records durable wait", () => {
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
    runTt(["join", "--json"], agentEnv);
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

    // Raise blocker, record idle-wait via CLI, then resolve via --resolves (no passive_broadcast!).
    const blocker = JSON.parse(runTt(["blocker", "add", "Need human call", "--json"], agentEnv)) as { blocker_id: string };
    const waitOut = runTt(["room", "idle-wait", "Waiting on B1 decision."], agentEnv);
    expect(waitOut).toContain("G1");
    expect(waitOut).toContain(blocker.blocker_id);

    const resolveJson = JSON.parse(runTt(["msg", "send", "room", "--resolves", blocker.blocker_id, "Resolved it.", "--json"], agentEnv)) as {
      passive_broadcast?: boolean;
    };
    expect(resolveJson.passive_broadcast).toBeUndefined();

    // Human room broadcast has no passive_broadcast flag or hint.
    runTt(["join", "--json"], {});
    const humanOut = runTt(["msg", "send", "room", "Human note."], {});
    expect(humanOut).not.toMatch(/wake nobody/i);
  });
});
