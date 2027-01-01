import fs from "node:fs";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { createHeadlessLookups, headlessWhoLines, routeHeadlessWorkers } from "../src/cli/chat-server.js";
import { heldDeliveryRemedy, heldDeliveryReminder, heldDeliverySteerText } from "../src/held-delivery.js";
import { steerHeldDeliveryFromPortal } from "../src/portal/held-delivery.js";
import { SERVER_CONTROL_CAPABILITIES, acquireOwnerLock } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerWorkers, withHeldDeliveries } from "../src/server/snapshot.js";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  TalkingStickCommands,
  TalkingStickService,
  createSystemNativeWakeTransport,
  resolveCliSessionPath,
  writeCliSessions,
  type ProcessMetadata
} from "../src/index.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { BOOT_STAGGER_MS, Server } from "../src/server/daemon.js";
import type { ProcessInspection } from "../src/process-utils.js";
import { NATIVE_EVENT_TEXT_MAX_BYTES } from "../src/native-wake.js";
import { startIntakeServer } from "../src/server/intake.js";
import { ENROLMENT_TURN_MS, MEMBERSHIP_RECOVERY_MS, recordManagedGuard, listReleasedManagedGuards } from "../src/server/membership-gc.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import type { WorkerSpec } from "../src/server/adapter.js";
import { FakeAdapter, type FakeHandle } from "./fixtures/server-fake.js";

function failStopOnce(handle: FakeHandle): void {
  const stop = handle.stop.bind(handle);
  let failed = false;
  handle.stop = async () => {
    if (!failed) {
      failed = true;
      throw new Error("stop failed");
    }
    await stop();
  };
}

function departures(service: TalkingStickService): Array<string | null> {
  return (service.db.prepare("SELECT departure FROM managed_room_memberships ORDER BY agent_id")
    .all() as Array<{ departure: string | null }>).map(row => row.departure);
}

// End to end over the real room database, the server's database and its
// intake socket: tt delivers to the server, which fences, writes into a
// fake worker, and leaves the acknowledgement to the model's own tt ack.

const HOST = "host-b";
const OP = "human:op:chat:1";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function until(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function setup(options: { prompt?: boolean; gcClock?: boolean; bootstrap?: boolean; inspect?: (pid: number) => ProcessInspection | null | undefined;
  signal?: (pid: number, signal: NodeJS.Signals) => void; tickWaitMs?: number; preparedRoot?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-svb-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "package.json"), "{}\n");
  let stateDir = dataDir;
  if (options.preparedRoot) {
    const prevStateDir = process.env.TT_SERVER_STATE_DIR;
    process.env.TT_SERVER_STATE_DIR = path.join(root, "server");
    cleanup.push(() => {
      if (prevStateDir === undefined) delete process.env.TT_SERVER_STATE_DIR;
      else process.env.TT_SERVER_STATE_DIR = prevStateDir;
    });
    stateDir = prepareServerRoot(dataDir).dir;
  }
  let clock = new Date("2026-10-26T09:00:00.000Z");
  const service = new TalkingStickService({ dataDir, hostId: HOST, ...(options.gcClock ? { now: () => clock } : {}), processLivenessChecker: () => "alive",
    receiverLivenessChecker: () => "gone", nativeWakeTransport: createSystemNativeWakeTransport(),
    wakeTransport: { deliver() { return { delivered: false, definite_failure: true }; } } });
  cleanup.push(() => service.close());
  const store = new ServerStore(serverDatabasePath(stateDir));
  cleanup.push(() => store.close());
  const socketPath = path.join(dataDir, "sv", "c.sock");
  const adapter = new FakeAdapter("claude");
  if (options.prompt === false) adapter.caps = { prompt: false, resume: true, interrupt: false, approvals: false };
  let ids = 0;
  const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "alive",
    ...(options.inspect ? { guardInspector: { inspect: options.inspect } } : {}),
    ...(options.signal ? { guardSignaler: { kill: options.signal } } : {}),
    tickWaitMs: options.tickWaitMs, now: () => clock, newId: () => `id-${++ids}`, bridge: createRoomBridge(service, { dataDir, hostId: HOST }), socketPath,
    ...(options.bootstrap ? { bootstrap: true } : {}) });
  const intake = await startIntakeServer(socketPath, (message) => server.acceptIntake(message));
  cleanup.push(() => intake.close());
  server.reconcileStartup();
  const roomId = service.joinPath({ agent_id: OP, context_path: project,
    process_metadata: { host_id: HOST, pid: 10, process_started_at: "t", session_kind: "human_chat", display_name: "op" } }).room_id;
  const spec: WorkerSpec = { worker_id: "w1", harness: "claude", cwd: project,
    permissions: { harness: "claude", mode: "default" }, env: [] };
  store.addWorker(spec, "human:op", "t");
  const commands = new TalkingStickCommands(service);
  const identity = (handle: FakeHandle) => {
    const meta: ProcessMetadata = { host_id: HOST, pid: handle.pid, process_started_at: handle.processStartedAt,
      session_kind: "harness_cli", display_name: "claude", harness_name: "claude", harness_session_id: "harness:native-1",
      harness_host_id: HOST, harness_pid: handle.pid, harness_process_started_at: handle.processStartedAt };
    return { agent_id: "claude:wk", process_metadata: meta };
  };
  /** What the worker's own tt join does: join, then register its endpoint from its environment. */
  const workerJoins = (handle: FakeHandle) => {
    const joined = service.joinPath({ agent_id: "claude:wk", context_path: project, process_metadata: identity(handle).process_metadata,
      recover: true });
    commands.registerNativeWakeEndpoints(identity(handle), { room_id: roomId, env: handle.spec.server_env ?? {}, host_id: HOST });
    return joined;
  };
  const startWorker = async () => {
    await server.tick();
    const handle = adapter.last;
    handle.emit({ type: "session", session_id: "native-1" });
    return handle;
  };
  const direct = async (body: string) => {
    const sent = await service.sendMessageAndWake({ agent_id: OP, room_id: roomId, to_agent_id: "claude:wk", body });
    await service.flushWakes();
    return sent.event_seq;
  };
  const batches = () => service.db.prepare("SELECT token, delivery_mode, acknowledged_at, event_seqs_json FROM native_delivery_batches")
    .all() as Array<{ token: string; delivery_mode: string | null; acknowledged_at: string | null; event_seqs_json: string }>;
  const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };
  return { service, store, server, adapter, roomId, socketPath, dataDir, stateDir, project, workerJoins, startWorker, direct, batches, advance, identity };
}

describe("tt to a supervised worker", () => {
  test("a native denial explanation does not also post a room notice", async () => {
    const { service, store, workerJoins, startWorker } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    handle.emit({ type: "approval_requested", native_request_id: "approval", tool: "Bash", summary: "test", detail: "{}" });
    await until(() => store.recentApprovals()[0]?.answer_status === "delivered");
    expect(handle.answers).toEqual([{ id: "approval", decision: "deny" }]);
    expect(service.db.prepare("SELECT 1 FROM room_events WHERE event_type = 'worker_approval_denied'").get()).toBeUndefined();
  });

  test("a direct message is journalled, fenced, written, and acknowledged by the model's own tt ack", async () => {
    const { service, store, adapter, workerJoins, startWorker, direct, batches } = await setup();
    const handle = await startWorker();
    expect(handle.spec.server_env?.TT_SERVER_ENDPOINT).toMatch(/#w1@1$/);
    workerJoins(handle);
    await direct("please review");
    await until(() => adapter.last.submitted.length === 1);
    const written = adapter.last.submitted[0];
    expect(written).toMatchObject({ mode: "start_turn" });
    expect(written.text).toContain("please review");
    const token = /tt ack (\S+)/.exec(written.text)![1];
    await until(() => batches()[0]?.delivery_mode === "managed_written");
    expect(store.input(written.input_id)).toMatchObject({ state: "accepted", source: "tt_envelope", batch_token: token });
    expect(service.acknowledgeNativeDelivery({ agent_id: "claude:wk", token, harness_session_id: "harness:native-1", host_id: HOST }).status)
      .toBe("acknowledged");
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
  });

  test("acknowledging with the envelope's reply id closes that delivery, so later work still arrives", async () => {
    const { service, adapter, workerJoins, startWorker, direct, batches, roomId } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    const asked = await service.askRoom({ agent_id: OP, room_id: roomId, to: ["claude:wk"], body: "status?" });
    await service.flushWakes();
    await until(() => adapter.last.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
    const text = adapter.last.submitted[0].text;
    const token = /tt ack (\S+)/.exec(text)![1];
    const replyId = /tt msg reply (\S+)/.exec(text)![1];
    expect(replyId).toBe(asked.request_id);
    expect(replyId).not.toBe(token);
    const ack = { agent_id: "claude:wk", harness_session_id: "harness:native-1", host_id: HOST };
    // Another session's use of the same id, or an unknown id, is still refused.
    expect(() => service.acknowledgeNativeDelivery({ ...ack, harness_session_id: "harness:other", token: replyId })).toThrow("does not belong");
    expect(() => service.acknowledgeNativeDelivery({ ...ack, token: "nosuchid" })).toThrow("does not belong");
    expect(batches()[0].acknowledged_at).toBeNull();

    expect(service.acknowledgeNativeDelivery({ ...ack, token: replyId }).status).toBe("acknowledged");
    expect(batches()[0].acknowledged_at).not.toBeNull();
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await direct("next task");
    await until(() => adapter.last.submitted.length === 2);
    expect(adapter.last.submitted[1].text).toContain("next task");
  });

  test("an idle worker that never acknowledged is reminded once, shown as held, and never sent the content again", async () => {
    const { service, store, server, adapter, workerJoins, startWorker, direct, batches, roomId } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    await direct("first task");
    await until(() => adapter.last.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
    const token = /tt ack (\S+)/.exec(adapter.last.submitted[0].text)![1];
    const statuses = () => withHeldDeliveries(readServerWorkers(store.db), service.heldDeliveries());

    // Still working: an unacknowledged delivery is normal, and nothing behind it is unread yet.
    expect(server.remindHeldDeliveries()).toBe(0);
    await direct("second task");
    expect(service.heldDeliveries()).toMatchObject([{ worker_id: "w1", generation: 1, token, unread: 1, agent_id: "claude:wk" }]);
    expect(server.remindHeldDeliveries()).toBe(0);
    expect(statuses()[0].held_delivery).toBeUndefined();

    // The turn ends without tt ack. The second message was never dispatched.
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => store.worker("w1") !== null && statuses()[0].generation?.state === "idle");
    expect(adapter.last.submitted).toHaveLength(1);
    expect(statuses()[0].held_delivery).toMatchObject({ token, unread: 1 });
    // The portal's needs dock and tt chat's worker list read the same held state.
    const snapshot = {
      kind: "ready" as const, daemon: "running" as const,
      workers: readServerWorkers(store.db), capabilities: [...SERVER_CONTROL_CAPABILITIES]
    };
    const need = buildPortalSnapshot(service, snapshot, OP, new Date()).needs.find(entry => entry.kind === "held_delivery")!;
    expect(need).toMatchObject({
      id: "held_delivery:w1", subject_id: "w1", room_id: roomId, informational: false,
      actions: ["worker.ack_reminder"],
      held_delivery: { room_id: roomId, token, command: heldDeliveryRemedy("w1", token) }
    });
    expect(need.summary).toContain(`delivery held: waiting for ack of ${token}`);
    expect(need.summary).toContain(`tt server steer w1 "Run: tt ack ${token}"`);
    const stoppedNeed = buildPortalSnapshot(service, { ...snapshot, daemon: "stopped" }, OP, new Date())
      .needs.find(entry => entry.kind === "held_delivery")!;
    expect(stoppedNeed.actions).toEqual([]);
    const oldDaemonNeed = buildPortalSnapshot(service, { ...snapshot, capabilities: [] }, OP, new Date())
      .needs.find(entry => entry.kind === "held_delivery")!;
    expect(oldDaemonNeed.actions).toEqual([]);
    const routed = routeHeadlessWorkers(snapshot, createHeadlessLookups(new TalkingStickCommands(service), 0));
    expect(headlessWhoLines(routed.workers, id => id).join("\n")).toContain(`delivery held: waiting for ack of ${token}`);

    expect(server.remindHeldDeliveries()).toBe(1);
    await until(() => adapter.last.submitted.length === 2);
    const reminder = adapter.last.submitted[1].text;
    expect(reminder).toBe(heldDeliveryReminder({ token, unread: 1 }));
    expect(reminder).toContain(`tt ack ${token}`);
    expect(reminder).not.toContain("first task");
    expect(reminder).not.toContain("second task");

    // One reminder per held delivery, however often the server looks.
    handle.emit({ type: "turn_completed", native_turn_id: "t2", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => statuses()[0].generation?.state === "idle");
    expect(server.remindHeldDeliveries()).toBe(0);
    expect(adapter.last.submitted).toHaveLength(2);

    // An active profile can cycle the server's bounded history while the delivery is still held.
    store.transaction(() => {
      for (let i = 0; i < 5_000; i++) store.audit(new Date().toISOString(), "server", "scratch_unrelated_activity", null, {});
    });
    store.pruneHistory();
    expect(service.heldDeliveries()).toMatchObject([{ token, unread: 1 }]);
    expect(server.remindHeldDeliveries()).toBe(0); // same unacknowledged delivery, not a new one
    expect(adapter.last.submitted).toHaveLength(2);

    // The acknowledgement releases the work behind it.
    service.acknowledgeNativeDelivery({ agent_id: "claude:wk", token, harness_session_id: "harness:native-1", host_id: HOST });
    await service.flushWakes();
    await until(() => adapter.last.submitted.length === 3);
    expect(adapter.last.submitted[2].text).toContain("second task");
    expect(service.heldDeliveries()).toEqual([]);
  });

  test("the portal ack reminder steers an idle worker with the exact ack command, omits the token from room receipts, and refuses once cleared", async () => {
    const { service, store, server, adapter, workerJoins, startWorker, direct, batches, dataDir, stateDir, socketPath, roomId } =
      await setup({ preparedRoot: true });
    const handle = await startWorker();
    workerJoins(handle);
    await direct("first task");
    await until(() => adapter.last.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
    const token = /tt ack (\S+)/.exec(adapter.last.submitted[0].text)![1];
    await direct("second task");
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => withHeldDeliveries(readServerWorkers(store.db), service.heldDeliveries())[0]?.held_delivery?.token === token);

    const paths = serverPaths(stateDir);
    const liveness = () => "alive" as const;
    const releaseLock = acquireOwnerLock(paths.lock, {
      pid: process.pid, process_started_at: "now", socket_path: socketPath,
      capabilities: [...SERVER_CONTROL_CAPABILITIES]
    }, liveness);
    try {
      await expect(steerHeldDeliveryFromPortal(dataDir, { agent_id: "claude:wk", process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token }, { liveness })).rejects.toMatchObject({ code: "operator_only" });
      await expect(steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: "wrong-room", worker_id: "w1", token }, { liveness })).rejects.toMatchObject({ code: "target_active" });
      await expect(steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token: "wrongtok" }, { liveness })).rejects.toMatchObject({ code: "held_delivery_changed" });

      const steerPromise = steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token }, { liveness, timeoutMs: 2_000, pollMs: 20 });
      await until(() => store.pendingControlRequests().length === 1);
      expect(store.pendingControlRequests()[0]).toMatchObject({
        kind: "ack_reminder", steer_text: null, held_delivery_token: token, authorized_room_id: roomId
      });
      await server.tick();
      await until(() => adapter.last.submitted.length === 2);
      expect(adapter.last.submitted[1].text).toBe(`[talking-stick] Steer from ${OP}\n  ${heldDeliverySteerText(token)}\n[/talking-stick]`);
      // Journalled as a reminder, not an instruction: finishing it says nothing about earlier work.
      expect(store.db.prepare("SELECT source FROM inputs WHERE input_id = ?").get(adapter.last.submitted[1].input_id))
        .toEqual({ source: "ack_reminder" });
      handle.emit({ type: "turn_started", native_turn_id: "t-steer", input_id: adapter.last.submitted[1].input_id });
      const result = await steerPromise;
      expect(result).toMatchObject({ room_id: roomId, worker_id: "w1", token, status: "accepted", how: "next_turn", generation: 1 });

      // Room receipt must never publish the ack token.
      const steeredEvents = service.getRecentRoomEvents({ room_id: roomId, limit: 10, event_types: ["worker_steered"] });
      expect(steeredEvents).toHaveLength(1);
      expect(steeredEvents[0].payload?.body).not.toContain(token);
      expect(steeredEvents[0].payload?.body).not.toContain("tt ack");

      service.acknowledgeNativeDelivery({ agent_id: "claude:wk", token, harness_session_id: "harness:native-1", host_id: HOST });
      handle.emit({ type: "turn_completed", native_turn_id: "t-steer", outcome: "success" });
      handle.emit({ type: "state", state: "idle" });
      await service.flushWakes();
      await until(() => adapter.last.submitted.length === 3);
      expect(adapter.last.submitted[2].text).toContain("second task");

      await expect(steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token }, { liveness })).rejects.toMatchObject({ code: "held_delivery_cleared" });
    } finally {
      releaseLock();
    }
  });

  test("the portal ack reminder revalidates at dispatch: ack before dispatch, busy turn, and room mismatch write nothing to the harness", async () => {
    const { service, store, server, adapter, workerJoins, startWorker, direct, batches, dataDir, stateDir, socketPath, roomId, project } =
      await setup({ preparedRoot: true });
    const handle = await startWorker();
    workerJoins(handle);
    const otherProject = path.join(path.dirname(project), "other-project");
    fs.mkdirSync(otherProject);
    const otherRoomId = service.openRoom({ context_path: otherProject }).room_id;

    const paths = serverPaths(stateDir);
    const liveness = () => "alive" as const;
    const releaseLock = acquireOwnerLock(paths.lock, {
      pid: process.pid, process_started_at: "now", socket_path: socketPath,
      capabilities: [...SERVER_CONTROL_CAPABILITIES]
    }, liveness);
    try {
      // Case 1: worker acks AFTER enqueue and BEFORE daemon dispatch -> 409 held_delivery_cleared, no steer written.
      await direct("case1 first");
      await until(() => adapter.last.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
      const token1 = /tt ack (\S+)/.exec(adapter.last.submitted[0].text)![1];
      await direct("case1 second");
      handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
      handle.emit({ type: "state", state: "idle" });
      await until(() => withHeldDeliveries(readServerWorkers(store.db), service.heldDeliveries())[0]?.held_delivery?.token === token1);

      const clearedPromise = steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token: token1 }, { liveness, timeoutMs: 2_000, pollMs: 20 });
      await until(() => store.pendingControlRequests().length === 1);
      // Ack arrives before the daemon dispatches the queued steer.
      service.acknowledgeNativeDelivery({ agent_id: "claude:wk", token: token1, harness_session_id: "harness:native-1", host_id: HOST });
      await server.tick();
      await expect(clearedPromise).rejects.toMatchObject({ code: "held_delivery_cleared" });
      expect(adapter.last.submitted.some(entry => entry.text.includes(`tt ack ${token1}`) && entry.text.includes("Steer from"))).toBe(false);

      // Flush case1 second and establish a fresh held delivery for cases 2 & 3.
      await service.flushWakes();
      await until(() => adapter.last.submitted.length === 2);
      const token2 = /tt ack (\S+)/.exec(adapter.last.submitted[1].text)![1];
      await direct("case2 held behind");
      handle.emit({ type: "turn_completed", native_turn_id: "t2", outcome: "success" });
      handle.emit({ type: "state", state: "idle" });
      await until(() => withHeldDeliveries(readServerWorkers(store.db), service.heldDeliveries())[0]?.held_delivery?.token === token2);

      // Case 2: worker enters a busy active turn AFTER enqueue and BEFORE dispatch -> refused with target_active, never steers active turn.
      adapter.caps = { ...adapter.caps, steer: true };
      const busyPromise = steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token: token2 }, { liveness, timeoutMs: 2_000, pollMs: 20 });
      await until(() => store.pendingControlRequests().length === 1);
      handle.emit({ type: "turn_started", native_turn_id: "t-active" });
      await server.tick();
      await expect(busyPromise).rejects.toMatchObject({ code: "target_active" });
      expect(adapter.last.submitted).toHaveLength(2);
      handle.emit({ type: "turn_completed", native_turn_id: "t-active", outcome: "success" });
      handle.emit({ type: "state", state: "idle" });
      await until(() => withHeldDeliveries(readServerWorkers(store.db), service.heldDeliveries())[0]?.held_delivery?.token === token2);

      // Case 3: worker cwd routes to a different room AFTER enqueue and BEFORE dispatch -> refused with target_active,
      // zero harness write, and zero worker_steered event in either room.
      const beforeEvents = service.getRecentRoomEvents({ room_id: roomId, limit: 20, event_types: ["worker_steered"] }).length;
      const beforeOther = service.getRecentRoomEvents({ room_id: otherRoomId, limit: 20, event_types: ["worker_steered"] }).length;
      const mismatchPromise = steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token: token2 }, { liveness, timeoutMs: 2_000, pollMs: 20 });
      await until(() => store.pendingControlRequests().length === 1);
      const spec = JSON.parse(store.worker("w1")!.spec_json) as WorkerSpec;
      store.db.prepare("UPDATE workers SET spec_json = ? WHERE worker_id = 'w1'").run(JSON.stringify({ ...spec, cwd: otherProject }));
      await server.tick();
      await expect(mismatchPromise).rejects.toMatchObject({ code: "target_active" });
      expect(adapter.last.submitted).toHaveLength(2);
      expect(service.getRecentRoomEvents({ room_id: roomId, limit: 20, event_types: ["worker_steered"] })).toHaveLength(beforeEvents);
      expect(service.getRecentRoomEvents({ room_id: otherRoomId, limit: 20, event_types: ["worker_steered"] })).toHaveLength(beforeOther);

      // Snapshot and enqueue also refuse when cwd routing disagrees with the held endpoint's room.
      const snap = {
        kind: "ready" as const, daemon: "running" as const,
        workers: readServerWorkers(store.db), capabilities: [...SERVER_CONTROL_CAPABILITIES]
      };
      const mismatchedNeed = buildPortalSnapshot(service, snap, OP, new Date()).needs.find(entry => entry.kind === "held_delivery")!;
      expect(mismatchedNeed.actions).toEqual([]);
      await expect(steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token: token2 }, { liveness })).rejects.toMatchObject({ code: "target_active" });
      await expect(steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: otherRoomId, worker_id: "w1", token: token2 }, { liveness })).rejects.toMatchObject({ code: "target_active" });
    } finally {
      releaseLock();
    }
  });

  test("mixed builds fail closed: old daemon lock refuses enqueue, queued ack_reminder fails closed on rollback, and restart scrubs held_delivery_token", async () => {
    const { service, store, adapter, workerJoins, startWorker, direct, batches, dataDir, stateDir, socketPath, roomId } =
      await setup({ preparedRoot: true });
    const handle = await startWorker();
    workerJoins(handle);
    await direct("first task");
    await until(() => adapter.last.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
    const token = /tt ack (\S+)/.exec(adapter.last.submitted[0].text)![1];
    await direct("second task");
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => withHeldDeliveries(readServerWorkers(store.db), service.heldDeliveries())[0]?.held_delivery?.token === token);

    const paths = serverPaths(stateDir);
    const liveness = () => "alive" as const;

    // 1. New portal beside an old daemon (no capabilities in owner.lock): refuses without queueing.
    const releaseOldLock = acquireOwnerLock(paths.lock, {
      pid: process.pid, process_started_at: "old", socket_path: socketPath
    }, liveness);
    try {
      await expect(steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token }, { liveness })).rejects.toMatchObject({ code: "daemon_upgrade_required" });
      expect(store.pendingControlRequests()).toEqual([]);
    } finally {
      releaseOldLock();
    }

    // 2. Queued ack_reminder surviving a rollback to an old daemon (which only accepts 'steer' and 'interrupt'):
    // fails closed with unknown_kind:ack_reminder, zero steer_text stored, zero harness write, zero room receipt.
    const releaseNewLock = acquireOwnerLock(paths.lock, {
      pid: process.pid, process_started_at: "new", socket_path: socketPath,
      capabilities: [...SERVER_CONTROL_CAPABILITIES]
    }, liveness);
    try {
      const pendingPromise = steerHeldDeliveryFromPortal(dataDir, { agent_id: OP, process_metadata: {} },
        { room_id: roomId, worker_id: "w1", token }, { liveness, timeoutMs: 2_000, pollMs: 20 });
      await until(() => store.pendingControlRequests().length === 1);
      const queued = store.pendingControlRequests()[0];
      expect(queued.kind).toBe("ack_reminder");
      expect(queued.steer_text).toBeNull();
      expect(queued.held_delivery_token).toBe(token);

      // Simulate an older daemon's executeClaimedControlRequest (kind !== 'steer' && kind !== 'interrupt').
      store.claimControlRequest(queued.request_id, new Date().toISOString());
      store.completeControlRequest(queued.request_id, {
        state: "failed", outcome: "unsupported", error: `unknown_kind:${queued.kind}`, finished_at: new Date().toISOString()
      });

      await expect(pendingPromise).rejects.toMatchObject({ code: "daemon_upgrade_required" });
      expect(adapter.last.submitted).toHaveLength(1);
      expect(service.getRecentRoomEvents({ room_id: roomId, limit: 10, event_types: ["worker_steered"] })).toEqual([]);
      expect(store.controlRequest(queued.request_id)).toMatchObject({
        state: "failed", outcome: "unsupported", error: "unknown_kind:ack_reminder", steer_text: null, held_delivery_token: null
      });
    } finally {
      releaseNewLock();
    }

    // 3. Restart/shutdown finalization scrubs held_delivery_token alongside steer_text on running rows.
    const row = store.createControlRequest({
      request_id: "restart-scrub-1",
      worker_id: "w1",
      kind: "ack_reminder",
      actor: OP,
      held_delivery_token: token,
      authorized_generation: 1,
      authorized_desired_version: 1,
      authorized_room_id: roomId,
      authorized_is_operator: true,
      created_at: new Date().toISOString()
    });
    expect(store.claimControlRequest(row.request_id, new Date().toISOString())).toBe(true);
    store.failRunningControlRequests(new Date().toISOString(), "daemon_restarted");
    expect(store.controlRequest(row.request_id)).toMatchObject({
      state: "failed", outcome: "uncertain", error: "daemon_restarted", steer_text: null, held_delivery_token: null
    });
  });

  test.each([
    { label: "count", count: 33, body: (index: number) => `backlog item ${index}`, prefix: 32 },
    { label: "bytes", count: 8, body: (index: number) => `backlog item ${index}: ${"x".repeat(3800)}`, prefix: 6 }
  ])("a supervised backlog over the envelope $label limit stays deliverable on the same generation", async ({ count, body, prefix }) => {
    const { service, store, roomId, workerJoins, startWorker, batches } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    const seqs = Array.from({ length: count }, (_, index) => service.sendMessage({ agent_id: OP,
      room_id: roomId, to_agent_id: "claude:wk", body: body(index) }).event_seq);

    await service.flushWakes();
    await until(() => handle.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
    expect(handle.submitted[0].text).toMatch(/· ack: tt ack [a-z0-9]+/);
    expect(Buffer.byteLength(handle.submitted[0].text)).toBeLessThanOrEqual(NATIVE_EVENT_TEXT_MAX_BYTES);
    expect(JSON.parse(batches()[0].event_seqs_json)).toEqual(seqs.slice(0, prefix));
    expect(handle.submitted[0].text).toContain(`#${seqs[prefix - 1]} `);
    expect(handle.submitted[0].text).not.toContain(`#${seqs[prefix]} `);
    expect(service.acknowledgeNativeDelivery({ agent_id: "claude:wk", token: batches()[0].token,
      harness_session_id: "harness:native-1", host_id: HOST }).event_seqs).toEqual(seqs.slice(0, prefix));

    handle.emit({ type: "state", state: "idle" });
    await service.flushWakes();
    await until(() => handle.submitted.length === 2 && batches()[1]?.delivery_mode === "managed_written");
    expect(handle.generation).toBe(1);
    expect(JSON.parse(batches()[1].event_seqs_json)).toEqual(seqs.slice(prefix));
    expect(handle.submitted[1].text).toContain(`#${seqs.at(-1)} `);
    expect(handle.submitted[1].text).not.toContain(`#${seqs[0]} `);
    expect(store.waitingWorkerInputs("w1", 1).count).toBe(0);
  });

  test("a supervised pull-only wake does not fence the event it could not include", async () => {
    const { service, roomId, workerJoins, startWorker, batches, identity } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    const { event_seq: seq } = service.sendMessage({
      agent_id: OP, room_id: roomId, to_agent_id: "claude:wk", body: "large event"
    });
    // Synthesize a stored event that cannot fit even on its own. A long body becomes a reference; a long reason cannot.
    service.db.prepare("UPDATE room_events SET reason = ? WHERE event_seq = ?")
      .run("x".repeat(NATIVE_EVENT_TEXT_MAX_BYTES), seq);

    await service.flushWakes();
    await until(() => handle.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
    expect(handle.submitted[0].text).toContain("tt wait --json");
    expect(handle.submitted[0].text).not.toContain("tt ack");
    expect(JSON.parse(batches()[0].event_seqs_json)).toEqual([]);
    const pulled = await service.waitForEvents({
      ...identity(handle), room_id: roomId, after_event_seq: seq - 1, max_wait_ms: 0
    });
    expect(pulled.events.map(event => event.event_seq)).toContain(seq);
  });

  test("a supervised wake delivers a long message as one reference with its read command", async () => {
    const { service, roomId, workerJoins, startWorker, batches } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    const { event_seq: seq } = service.sendMessage({
      agent_id: OP, room_id: roomId, to_agent_id: "claude:wk", body: "x".repeat(NATIVE_EVENT_TEXT_MAX_BYTES)
    });
    await service.flushWakes();
    await until(() => handle.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
    expect(handle.submitted[0].text).toContain(`tt msg read ${seq} --in ${roomId}`);
    expect(handle.submitted[0].text).toContain("tt ack");
    expect(Buffer.byteLength(handle.submitted[0].text)).toBeLessThanOrEqual(NATIVE_EVENT_TEXT_MAX_BYTES);
    expect(JSON.parse(batches()[0].event_seqs_json)).toEqual([seq]);
  });

  test("peer room messages never reach the worker", async () => {
    const { service, roomId, project, adapter, workerJoins, startWorker, store } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    service.joinPath({ agent_id: "codex:peer", context_path: project });
    await service.sendMessageAndWake({ agent_id: "codex:peer", room_id: roomId, body: "agents chatting" });
    await service.flushWakes();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(adapter.last.submitted).toEqual([]);
    expect(store.db.prepare("SELECT * FROM inputs").all()).toEqual([]);
  });

  test("a prompt-false worker gets no server endpoint", async () => {
    const { startWorker } = await setup({ prompt: false });
    const handle = await startWorker();
    expect(handle.spec.server_env).toBeUndefined();
  });
});

describe("crashes", () => {
  test("between intake and write: nothing was written, and the next generation gets the message", async () => {
    const { service, store, adapter, workerJoins, startWorker, direct, batches, server, advance } = await setup();
    const first = await startWorker();
    workerJoins(first);
    first.emit({ type: "turn_started", native_turn_id: "busy" });
    const seq = await direct("while busy");
    await until(() => store.db.prepare("SELECT 1 FROM inputs").get() !== undefined);
    expect(first.submitted).toEqual([]);
    first.emit({ type: "exited", code: 1, signal: null });
    expect((store.db.prepare("SELECT state FROM inputs").get() as { state: string }).state).toBe("rejected");
    expect(batches()[0].delivery_mode).toBeNull();
    advance(10_000);
    await server.tick();
    const second = adapter.last;
    expect(second.generation).toBe(2);
    expect(second.spec.resume_session_id).toBe("native-1");
    workerJoins(second);
    await service.flushWakes();
    await until(() => second.submitted.length === 1);
    expect(second.submitted[0].text).toContain(`#${seq} `);
  });

  test("the daemon wake sweep delivers an unwritten input after a same-session restart without a new room write", async () => {
    const { service, store, adapter, workerJoins, startWorker, direct, batches, server, advance, socketPath } = await setup();
    const first = await startWorker();
    workerJoins(first);
    first.emit({ type: "turn_started", native_turn_id: "locked" });
    const seq = await direct("waiting while a tool is stuck");
    expect(store.waitingWorkerInputs("w1", 1).count).toBe(1);
    expect(first.submitted).toEqual([]);
    expect(batches()).toEqual([expect.objectContaining({ delivery_mode: null })]);

    store.requestRestart("w1", false, OP, new Date().toISOString());
    await server.tick();
    advance(BOOT_STAGGER_MS + 1);
    await server.tick();
    const second = adapter.last;
    expect(second.generation).toBe(2);
    expect(second.spec.resume_session_id).toBe("native-1");
    workerJoins(second);
    expect(second.submitted).toEqual([]);
    expect(await service.flushServerWakes(socketPath)).toBe(1);
    await until(() => second.submitted.length === 1);
    expect(second.submitted[0].text).toContain(`#${seq} `);
    expect(second.submitted[0].text).toContain("waiting while a tool is stuck");
    expect(await service.flushServerWakes(socketPath)).toBe(0);
    expect(second.submitted).toHaveLength(1);
  });

  test("a stale queued envelope rearms unread asks without a new sender", async () => {
    const { service, store, roomId, socketPath, workerJoins, startWorker, direct } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    handle.emit({ type: "turn_started", native_turn_id: "busy" });
    const read = await direct("read just this one");
    const other = "human:other:chat:2";
    service.joinPath({ agent_id: other, context_path: handle.spec.cwd });
    const ask = await service.askRoom({ agent_id: other, room_id: roomId, to: ["claude:wk"], body: "wait behind it" });
    expect(handle.submitted).toEqual([]);
    const seen = await service.waitForEvents({ room_id: roomId, agent_id: "claude:wk",
      after_event_seq: read - 1, event_type: "message_sent", from_agent_id: OP, max_wait_ms: 0 });
    expect(seen.events.map(event => event.event_seq)).toEqual([read]);
    expect(ask.event_seq).toBeGreaterThan(read);
    expect(service.getRequestReplies({ request_id: ask.request_id }).recipient_status).toMatchObject([
      { delivery: { status: "pending", transport: "server" }, received_at: null }
    ]);
    handle.emit({ type: "turn_completed", native_turn_id: "busy", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => store.auditRows("w1").some(row => row.action === "intake_refused"));
    await until(() => handle.submitted.length === 1);
    expect(handle.submitted[0].text).toContain("wait behind it");
    expect(handle.submitted[0].text).not.toContain("read just this one");
    expect(await service.flushServerWakes(socketPath)).toBe(0);
  });

  test("acknowledging a managed envelope rearms the next ask while its worker still finishes the turn", async () => {
    const { service, roomId, socketPath, workerJoins, startWorker, batches, direct } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    await direct("first batch");
    await until(() => handle.submitted.length === 1 && batches()[0]?.delivery_mode === "managed_written");
    const ask = await service.askRoom({ agent_id: OP, room_id: roomId, to: ["claude:wk"], body: "next ask" });
    expect(service.getRequestReplies({ request_id: ask.request_id }).recipient_status[0].delivery)
      .toMatchObject({ status: "pending", transport: "server" });
    const token = /tt ack (\S+)/.exec(handle.submitted[0].text)![1];
    service.acknowledgeNativeDelivery({ agent_id: "claude:wk", token, harness_session_id: "harness:native-1", host_id: HOST });
    expect(await service.flushServerWakes(socketPath)).toBe(1);
    expect(handle.submitted).toHaveLength(1);
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => handle.submitted.length === 2);
    expect(handle.submitted[1].text).toContain("next ask");
    expect(handle.submitted[1].text).not.toContain("first batch");
    expect(await service.flushServerWakes(socketPath)).toBe(0);
  });

  test("after the write: uncertain, fenced, and never offered to the next generation", async () => {
    const { service, store, adapter, workerJoins, startWorker, direct, batches, server, advance, socketPath } = await setup();
    const first = await startWorker();
    workerJoins(first);
    first.submitOutcome = "written";
    const seq = await direct("maybe ran");
    await until(() => batches()[0]?.delivery_mode === "managed_written");
    first.emit({ type: "exited", code: null, signal: "SIGKILL" });
    expect((store.db.prepare("SELECT state FROM inputs").get() as { state: string }).state).toBe("uncertain");
    advance(10_000);
    await server.tick();
    const second = adapter.last;
    workerJoins(second);
    expect(await service.flushServerWakes(socketPath)).toBe(0);
    expect(second.submitted).toEqual([]);
    const later = await direct("new work");
    await until(() => second.submitted.length === 1);
    expect(second.submitted[0].text).toContain(`#${later} `);
    expect(second.submitted[0].text).not.toContain(`#${seq} `);
    expect(batches().find((batch) => JSON.parse(batch.event_seqs_json).includes(seq))?.delivery_mode).toBe("managed_written");
  });
});

describe("recovery of an owned worker", () => {
  test("a lost membership is rejoined with the worker's own credential and endpoint, and a revoked one is left alone", async () => {
    const { service, store, server, roomId, dataDir, project, workerJoins, startWorker } = await setup();
    const handle = await startWorker();
    const joined = workerJoins(handle);
    writeCliSessions(resolveCliSessionPath({ dataDir }), [{ agent_id: "claude:wk", room_id: roomId, canonical_path: project,
      workspace_root: project, recovery_credential: joined.recovery_credential, updated_at: "t" }]);
    service.recordSessionLifecycle({ harness: "claude", sessionId: "native-1", pid: handle.pid,
      processStartedAt: handle.processStartedAt, event: "SessionEnd" });
    expect(service.getRoomState({ room_id: roomId }).lost_members?.map((lost) => lost.agent_id)).toEqual(["claude:wk"]);
    await server.tick();
    expect(service.getRoomState({ room_id: roomId }).members.map((member) => member.agent_id)).toContain("claude:wk");
    expect(service.db.prepare("SELECT transport FROM member_wake_endpoints WHERE agent_id = 'claude:wk'").all())
      .toEqual([{ transport: "server" }]);
    expect(store.auditRows("w1").map((row) => row.action)).toContain("recovered_membership");
    // No lease, and nothing the model did.
    expect(service.getRoomState({ room_id: roomId }).room.owner).toBeNull();
    expect(store.latestGeneration("w1")!.last_model_activity_at).toBeNull();

    service.recordSessionLifecycle({ harness: "claude", sessionId: "native-1", pid: handle.pid,
      processStartedAt: handle.processStartedAt, event: "SessionEnd" });
    service.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
    await server.tick();
    await server.tick();
    expect(service.getRoomState({ room_id: roomId }).members.map((member) => member.agent_id)).not.toContain("claude:wk");
  });
});

describe("the intake socket", () => {
  const request = async (socketPath: string, chunks: Buffer[]) => {
    const net = await import("node:net");
    return new Promise<string>((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      let reply = "";
      socket.setEncoding("utf8");
      socket.on("data", (data: string) => { reply += data; });
      socket.on("end", () => resolve(reply.trim()));
      socket.on("error", reject);
      socket.on("connect", async () => {
        for (const chunk of chunks) {
          socket.write(chunk);
          await new Promise((done) => setTimeout(done, 5));
        }
      });
    });
  };
  const serve = async (accept: Parameters<typeof startIntakeServer>[1]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-intake-"));
    const socketPath = path.join(dir, "c.sock");
    const intake = await startIntakeServer(socketPath, accept);
    cleanup.push(async () => { await intake.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return socketPath;
  };
  const valid = (text: string) => ({ type: "deliver", worker_id: "w1", generation: 1, token: "t", batch_token: "b", text });

  test("refuses null and malformed lines, and answers failed when accept throws synchronously", async () => {
    const socketPath = await serve(() => { throw new Error("boom"); });
    expect(JSON.parse(await request(socketPath, [Buffer.from("null\n")]))).toEqual({ outcome: "failed", error: "bad_request" });
    expect(JSON.parse(await request(socketPath, [Buffer.from("{nope\n")]))).toEqual({ outcome: "failed", error: "bad_request" });
    expect(JSON.parse(await request(socketPath, [Buffer.from(`${JSON.stringify(valid("x"))}\n`)])))
      .toEqual({ outcome: "failed", error: "internal" });
  });

  test("accepts one request per connection and keeps UTF-8 split across chunks", async () => {
    const seen: string[] = [];
    const socketPath = await serve((message) => { if (message.type === "deliver") seen.push(message.text); return { outcome: "queued" }; });
    const line = Buffer.from(`${JSON.stringify(valid("界👩🏽‍💻 end"))}\n${JSON.stringify(valid("second"))}\n`);
    const split = line.indexOf(Buffer.from("界")) + 1;
    expect(JSON.parse(await request(socketPath, [line.subarray(0, split), line.subarray(split)]))).toEqual({ outcome: "queued" });
    expect(seen).toEqual(["界👩🏽‍💻 end"]);
  });
});

// Codex's review of #206 (#32469).
describe("drain state and resumed generations", () => {
  test("a turn that completes before submit resolves does not strand the next intake", async () => {
    const { service, workerJoins, startWorker, direct } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    handle.submit = async (input) => {
      handle.submitted.push(input);
      handle.emit({ type: "turn_started", input_id: input.input_id, native_turn_id: input.input_id });
      handle.emit({ type: "turn_completed", native_turn_id: input.input_id, outcome: "success" });
      return "accepted";
    };
    await direct("fast first");
    await until(() => handle.submitted.length === 1);
    const token = /tt ack (\S+)/.exec(handle.submitted[0].text)![1];
    service.acknowledgeNativeDelivery({ agent_id: "claude:wk", token, harness_session_id: "harness:native-1", host_id: HOST });
    await direct("fast second");
    await until(() => handle.submitted.length === 2, 1_000);
  });

  test.each(["approval", "disconnected", "auth_required", "unknown"] as const)("a worker in a %s state gets no new turn", async (wait) => {
    const { server, workerJoins, startWorker, direct } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    if (wait === "approval") {
      handle.emit({ type: "turn_started", native_turn_id: "blocked" });
      handle.emit({ type: "approval_requested", native_request_id: "0", tool: "shell", summary: "wait for human", detail: "wait for human" });
    } else if (wait === "unknown") {
      handle.liveness = "unknown";
      await server.tick();
    } else {
      handle.emit({ type: "state", state: wait });
    }
    await direct("normal notification");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(handle.submitted).toHaveLength(0);
  });

  test("a resumed generation re-binds its membership and endpoint itself, with the session's credential", async () => {
    const { service, store, server, adapter, roomId, dataDir, project, workerJoins, startWorker, advance } = await setup();
    const first = await startWorker();
    const joined = workerJoins(first);
    writeCliSessions(resolveCliSessionPath({ dataDir }), [{ agent_id: "claude:wk", room_id: roomId, canonical_path: project,
      workspace_root: project, recovery_credential: joined.recovery_credential, updated_at: "t" }]);
    first.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    await server.tick();
    await server.tick();
    const second = adapter.last;
    expect(second.generation).toBe(2);
    const endpoint = service.db.prepare("SELECT address FROM member_wake_endpoints WHERE agent_id = 'claude:wk'").get() as { address: string };
    expect(endpoint.address).toMatch(/@2$/);
    expect(service.getRoomState({ room_id: roomId }).members.find((member) => member.agent_id === "claude:wk")?.harness_pid).toBe(second.pid);
    expect(service.getRoomState({ room_id: roomId }).room.owner).toBeNull();
    expect(store.auditRows("w1").map((row) => row.action)).toContain("recovered_membership");
  });

  test("a resumed generation recovers a membership lost before the crash, and not one the operator kicked", async () => {
    const { service, server, adapter, roomId, dataDir, project, workerJoins, startWorker, advance } = await setup();
    const first = await startWorker();
    const joined = workerJoins(first);
    writeCliSessions(resolveCliSessionPath({ dataDir }), [{ agent_id: "claude:wk", room_id: roomId, canonical_path: project,
      workspace_root: project, recovery_credential: joined.recovery_credential, updated_at: "t" }]);
    service.recordSessionLifecycle({ harness: "claude", sessionId: "native-1", pid: first.pid,
      processStartedAt: first.processStartedAt, event: "SessionEnd" });
    first.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    await server.tick();
    await server.tick();
    expect(service.getRoomState({ room_id: roomId }).members.map((member) => member.agent_id)).toContain("claude:wk");
    expect((service.db.prepare("SELECT address FROM member_wake_endpoints WHERE agent_id = 'claude:wk'").get() as { address: string }).address)
      .toMatch(/@2$/);

    service.recordSessionLifecycle({ harness: "claude", sessionId: "native-1", pid: adapter.last.pid,
      processStartedAt: adapter.last.processStartedAt, event: "SessionEnd" });
    service.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    await server.tick();
    await server.tick();
    expect(service.getRoomState({ room_id: roomId }).members.map((member) => member.agent_id)).not.toContain("claude:wk");
  });

  test("a present membership is not moved without the session's credential", async () => {
    const { service, server, adapter, roomId, workerJoins, startWorker, advance } = await setup();
    const first = await startWorker();
    workerJoins(first);
    first.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    await server.tick();
    await server.tick();
    expect(adapter.last.generation).toBe(2);
    expect(service.getRoomState({ room_id: roomId }).members.find((member) => member.agent_id === "claude:wk")?.harness_pid).toBe(first.pid);
  });
});

test("a resumed generation does not inherit the old process's stick or reservation", async () => {
  const { service, server, adapter, roomId, dataDir, project, workerJoins, startWorker, advance } = await setup();
  const first = await startWorker();
  const joined = workerJoins(first);
  writeCliSessions(resolveCliSessionPath({ dataDir }), [{ agent_id: "claude:wk", room_id: roomId, canonical_path: project,
    workspace_root: project, recovery_credential: joined.recovery_credential, updated_at: "t" }]);
  service.joinPath({ agent_id: "codex:peer", context_path: project });
  expect((await service.waitForTurn({ room_id: roomId, agent_id: "claude:wk", max_wait_ms: 0 })).status).toBe("your_turn");
  first.emit({ type: "exited", code: null, signal: "SIGKILL" });
  advance(10_000);
  await server.tick();
  await server.tick();
  expect(adapter.last.generation).toBe(2);
  const state = service.getRoomState({ room_id: roomId });
  expect(state.members.find((member) => member.agent_id === "claude:wk")?.harness_pid).toBe(adapter.last.pid);
  expect(state.room).toMatchObject({ owner: null, lease_id: null });
  expect(service.getRoomEvents({ room_id: roomId, include_all: true }).some((event) =>
    event.event_type === "release" && event.reason === "process_replaced")).toBe(true);
});

// Codex's review of #206 (#32481).
describe("re-binding authority", () => {
  test("repairing the same process's endpoint keeps its live stick", async () => {
    const { service, server, roomId, dataDir, project, workerJoins, startWorker } = await setup();
    const handle = await startWorker();
    const joined = workerJoins(handle);
    writeCliSessions(resolveCliSessionPath({ dataDir }), [{ agent_id: "claude:wk", room_id: roomId, canonical_path: project,
      workspace_root: project, recovery_credential: joined.recovery_credential, updated_at: "t" }]);
    const turn = await service.waitForTurn({ agent_id: "claude:wk", room_id: roomId, max_wait_ms: 0, allow_solo_claim: true });
    expect(turn.status).toBe("your_turn");
    const lease = service.getRoomState({ room_id: roomId }).room.lease_id;
    service.db.prepare("DELETE FROM member_wake_endpoints WHERE room_id = ? AND agent_id = 'claude:wk'").run(roomId);
    await server.tick();
    expect(service.getRoomState({ room_id: roomId }).room).toMatchObject({ owner: "claude:wk", lease_id: lease });
    expect(service.db.prepare("SELECT transport FROM member_wake_endpoints WHERE agent_id = 'claude:wk'").all())
      .toEqual([{ transport: "server" }]);
  });

  test("a kick after the server read the membership is never undone by the re-bind", async () => {
    const { service, server, roomId, dataDir, project, workerJoins, startWorker, advance } = await setup();
    const handle = await startWorker();
    const joined = workerJoins(handle);
    writeCliSessions(resolveCliSessionPath({ dataDir }), [{ agent_id: "claude:wk", room_id: roomId, canonical_path: project,
      workspace_root: project, recovery_credential: joined.recovery_credential, updated_at: "t" }]);
    handle.emit({ type: "exited", code: 1, signal: null });
    advance(10_000);
    await server.tick();
    // The kick lands between the server's read and its re-bind.
    const find = service.findMembersForSession.bind(service);
    let kicked = false;
    service.findMembersForSession = (input) => {
      const result = find(input);
      if (!kicked && result.length) {
        kicked = true;
        service.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
      }
      return result;
    };
    await server.tick();
    expect(kicked).toBe(true);
    expect(service.getRoomState({ room_id: roomId }).members.map((member) => member.agent_id)).not.toContain("claude:wk");
  });
});

test("the room's re-bind never recreates a removed membership and refuses a stale snapshot", async () => {
  const { service, roomId, workerJoins, startWorker, identity } = await setup();
  const handle = await startWorker();
  const joined = workerJoins(handle);
  const rebind = (overrides: Partial<Parameters<typeof service.rebindSupervisedMember>[0]> = {}) => service.rebindSupervisedMember({
    room_id: roomId, agent_id: "claude:wk", harness_session_id: "harness:native-1", credential: joined.recovery_credential!,
    prior_pid: handle.pid, prior_process_started_at: handle.processStartedAt,
    process_metadata: { ...identity(handle).process_metadata, harness_pid: 9999, pid: 9999, harness_process_started_at: "new" },
    endpoint_address: "/tmp/sv.sock#w1@2", delivery_secret: "token-2", ...overrides });
  expect(() => rebind({ prior_pid: 1 })).toThrow("changed since the server read it");
  expect(() => rebind({ credential: "wrong" })).toThrow("does not match");
  service.leaveRoom({ room_id: roomId, agent_id: "claude:wk" });
  expect(() => rebind()).toThrow(expect.objectContaining({ code: "unknown_member" }));
  expect(service.getRoomState({ room_id: roomId }).members.map((member) => member.agent_id)).not.toContain("claude:wk");
});

test("a kick from another connection during the re-bind is never undone", async () => {
  const { service, server, roomId, dataDir, project, workerJoins, startWorker, advance } = await setup();
  const handle = await startWorker();
  const joined = workerJoins(handle);
  writeCliSessions(resolveCliSessionPath({ dataDir }), [{ agent_id: "claude:wk", room_id: roomId, canonical_path: project,
    workspace_root: project, recovery_credential: joined.recovery_credential, updated_at: "t" }]);
  handle.emit({ type: "exited", code: 1, signal: null });
  advance(10_000);
  const racer = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive" });
  cleanup.push(() => racer.close());
  racer.db.exec("PRAGMA busy_timeout = 0");
  const verify = service.verifyRecoveryCredential.bind(service);
  let attempted = false;
  let blocked = false;
  service.verifyRecoveryCredential = (input) => {
    const result = verify(input);
    if (!attempted) {
      attempted = true;
      try {
        racer.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
      } catch (error) {
        if (/locked|busy/i.test(String(error))) blocked = true;
        else throw error;
      }
    }
    return result;
  };
  await server.tick();
  expect(attempted).toBe(true);
  // An atomic re-bind holds the write lock, so the kick lands once it commits.
  if (blocked) racer.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
  expect(service.getRoomState({ room_id: roomId }).members.map((member) => member.agent_id)).not.toContain("claude:wk");
});

describe("headless membership cleanup", () => {
  test.each(["left", "kicked"] as const)("stops a worker %s even before the first enrollment tick", async (reason) => {
    const { service, store, server, roomId, workerJoins, startWorker } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    if (reason === "left") service.leaveRoom({ room_id: roomId, agent_id: "claude:wk" });
    else service.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")).toMatchObject({ desired: "stopped", next_start_at: null });
    expect(store.auditRows("w1")).toContainEqual(expect.objectContaining({
      action: "membership_stop", detail: expect.stringContaining(`"reason":"${reason}"`)
    }));
    await server.tick();
    expect(store.latestGeneration("w1")?.generation).toBe(1);
  });

  test("an older CLI resume cannot launch the departed conversation", async () => {
    const { service, store, server, adapter, roomId, workerJoins, startWorker } = await setup({ gcClock: true });
    const first = await startWorker();
    workerJoins(first);
    service.leaveRoom({ room_id: roomId, agent_id: "claude:wk" });
    await server.tick();
    expect(first.stopped).toBe(true);
    store.db.prepare("UPDATE workers SET desired = 'running', desired_version = desired_version + 1 WHERE worker_id = 'w1'").run();
    await server.tick();
    expect(adapter.handles).toHaveLength(1);
    expect(store.worker("w1")?.desired).toBe("stopped");
    store.requestRestart("w1", true, OP, new Date().toISOString());
    await server.tick();
    expect(adapter.last.generation).toBe(2);
    expect(adapter.last.spec.resume_session_id).toBeUndefined();
  });

  test("a kick survives a legacy client re-registering the same generation before the next tick", async () => {
    const { service, store, server, roomId, workerJoins, startWorker, identity } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    service.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
    // Remove only the revocation in this fixture to emulate an older CLI.
    service.db.prepare("DELETE FROM revoked_room_members WHERE room_id = ? AND agent_id = ?").run(roomId, "claude:wk");
    workerJoins(handle);
    expect(service.getRoomState({ room_id: roomId }).members.map(m => m.agent_id)).toContain(identity(handle).agent_id);
    await server.tick();
    expect(store.worker("w1")?.desired).toBe("stopped");
    expect(handle.stopped).toBe(true);
  });

  test("does not start another generation if the process exits after it left", async () => {
    const { service, store, server, roomId, workerJoins, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    service.leaveRoom({ room_id: roomId, agent_id: "claude:wk" });
    handle.emit({ type: "exited", code: 0, signal: null });
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(store.worker("w1")?.desired).toBe("stopped");
    expect(store.latestGeneration("w1")?.generation).toBe(1);
  });

  test("stops a managed worker that never joins once the recovery window ends", async () => {
    const { store, server, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    advance(MEMBERSHIP_RECOVERY_MS - 1);
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(store.worker("w1")?.desired).toBe("running");
    advance(1);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")?.desired).toBe("stopped");
    expect(store.auditRows("w1").map(row => row.action)).toContain("join_timeout");
    expect(store.auditRows("w1").some(row => row.action === "membership_stop")).toBe(false);
    // The stop is shown: the worker is held, whether or not it was ever prompted.
    expect(store.worker("w1")?.hold_reason).toBe("bootstrap_failed");
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM inputs").get()).toEqual({ n: 0 });
    store.setDesired("w1", "running", OP, new Date().toISOString(), true);
    await server.tick();
    expect(store.latestGeneration("w1")?.generation).toBe(2);
    expect(store.worker("w1")?.desired).toBe("running");
  });

  test("a running enrolment turn is given longer than the join window, up to its own limit", async () => {
    const { store, server, startWorker, advance } = await setup({ gcClock: true, bootstrap: true });
    const handle = await startWorker();
    await server.tick();
    expect(handle.submitted).toHaveLength(1);
    handle.emit({ type: "turn_started", native_turn_id: "enrol", input_id: handle.submitted[0].input_id });
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(store.worker("w1")).toMatchObject({ desired: "running", hold_reason: null });
    advance(ENROLMENT_TURN_MS - MEMBERSHIP_RECOVERY_MS - 1);
    await server.tick();
    expect(handle.stopped).toBe(false);
    advance(1);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")).toMatchObject({ desired: "stopped", hold_reason: "bootstrap_failed" });
    expect(store.auditRows("w1").some(row => row.action === "join_timeout")).toBe(true);
  });

  test("an enrolment prompt that was written but has no turn id yet is given the longer window", async () => {
    const { store, server, startWorker, advance } = await setup({ gcClock: true, bootstrap: true });
    const handle = await startWorker();
    // The harness takes the prompt and reports only that it is alive, as while it compacts.
    handle.submitOutcome = "written";
    await server.tick();
    expect(handle.submitted).toHaveLength(1);
    expect(store.input(handle.submitted[0].input_id)).toMatchObject({ state: "written", native_turn_id: null });
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(store.worker("w1")).toMatchObject({ desired: "running", hold_reason: null });
    advance(ENROLMENT_TURN_MS - MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")).toMatchObject({ desired: "stopped", hold_reason: "bootstrap_failed" });
  });

  test("a rejected enrolment prompt beside another running turn is not given the longer window", async () => {
    const { store, server, startWorker, advance } = await setup({ gcClock: true, bootstrap: true });
    const handle = await startWorker();
    handle.submitOutcome = "rejected";
    await server.tick();
    expect(store.input(handle.submitted[0].input_id)).toMatchObject({ state: "rejected" });
    store.releaseHold("w1", "bootstrap_failed", "t");
    handle.emit({ type: "turn_started", native_turn_id: "other" });
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")).toMatchObject({ desired: "stopped", hold_reason: "bootstrap_failed" });
  });

  test("an enrolment turn that ended is not given the longer window, whatever else runs", async () => {
    const { store, server, startWorker, advance } = await setup({ gcClock: true, bootstrap: true });
    const handle = await startWorker();
    await server.tick();
    handle.emit({ type: "turn_started", native_turn_id: "enrol", input_id: handle.submitted[0].input_id });
    handle.emit({ type: "turn_completed", native_turn_id: "enrol", outcome: "success" });
    store.releaseHold("w1", "bootstrap_failed", "t");
    handle.emit({ type: "turn_started", native_turn_id: "other" });
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")).toMatchObject({ desired: "stopped", hold_reason: "bootstrap_failed" });
  });

  test("an enrolment input left by an earlier process does not lengthen the window", async () => {
    const { store, server, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    // Journalled for this session, but not sent to this process by this server.
    expect(store.claimBootstrap("w1", "native-1", "enrol-1", 1, "t")).toBe(true);
    handle.emit({ type: "turn_started", native_turn_id: "other" });
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")).toMatchObject({ desired: "stopped", hold_reason: "bootstrap_failed" });
  });

  test("a join that commits after the empty enrollment snapshot is not timed out", async () => {
    const { service, store, server, workerJoins, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    const real = service.findMembersForSession.bind(service);
    let arm = false;
    service.findMembersForSession = (input) => {
      const rows = real(input);
      // The lookup before the room lock returns the empty snapshot it already captured.
      if (arm && !service.db.inTransaction && rows.length === 0) {
        arm = false;
        workerJoins(handle);
        return rows;
      }
      return real(input);
    };
    advance(MEMBERSHIP_RECOVERY_MS);
    arm = true;
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(store.worker("w1")).toMatchObject({ desired: "running" });
    expect(store.latestGeneration("w1")?.generation).toBe(1);
    expect(store.auditRows("w1").some(row => row.action === "join_timeout")).toBe(false);
    expect(service.findMembersForSession({ harness_name: "claude", harness_session_id: "harness:native-1" })).toHaveLength(1);
  });

  test("a launch that never reports a session still times out", async () => {
    const { store, server, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    handle.sessionId = () => null;
    advance(MEMBERSHIP_RECOVERY_MS - 1);
    await server.tick();
    expect(handle.stopped).toBe(false);
    advance(1);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")?.desired).toBe("stopped");
    expect(store.auditRows("w1").some(row => row.action === "join_timeout")).toBe(true);
  });

  test("a joined process stays up when its handle no longer reports a session", async () => {
    const { store, server, workerJoins, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    handle.sessionId = () => null;
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(store.worker("w1")?.desired).toBe("running");
    expect(store.auditRows("w1").some(row => row.action === "join_timeout")).toBe(false);
  });

  test("an enrolled worker stays up past the join window", async () => {
    const { store, server, workerJoins, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(store.worker("w1")?.desired).toBe("running");
  });

  test("operator stop records a departure without blocking a later generation", async () => {
    const { service, store, server, workerJoins, startWorker } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    failStopOnce(handle);
    store.setDesired("w1", "stopped", OP, new Date().toISOString());
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(departures(service)).toEqual(["left"]);
    expect(store.auditRows("w1").some(row => row.action === "membership_stop")).toBe(false);
    await server.tick();
    expect(handle.stopped).toBe(true);
    store.setDesired("w1", "running", OP, new Date().toISOString(), true);
    await server.tick();
    expect(store.latestGeneration("w1")?.generation).toBe(2);
    expect(store.worker("w1")?.desired).toBe("running");
    expect(store.auditRows("w1").some(row => row.action === "membership_stop")).toBe(false);
  });

  test("resuming the same generation after a failed operator stop keeps it running", async () => {
    const { service, store, server, roomId, workerJoins, startWorker } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    failStopOnce(handle);
    const at = new Date().toISOString();
    store.setDesired("w1", "stopped", OP, at);
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(departures(service)).toEqual(["left"]);
    store.setDesired("w1", "running", OP, at, true);
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(store.worker("w1")).toMatchObject({ desired: "running" });
    expect(store.latestGeneration("w1")?.generation).toBe(1);
    expect(departures(service)).toEqual([null]);
    expect(store.auditRows("w1").some(row => row.action === "membership_stop")).toBe(false);
  });

  test("a real leave still stops a generation whose operator stop was resumed", async () => {
    const { service, store, server, roomId, workerJoins, startWorker } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    failStopOnce(handle);
    const at = new Date().toISOString();
    store.setDesired("w1", "stopped", OP, at);
    await server.tick();
    service.leaveRoom({ room_id: roomId, agent_id: "claude:wk" });
    store.setDesired("w1", "running", OP, at, true);
    expect(departures(service)).toEqual(["left"]);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")?.desired).toBe("stopped");
  });

  test("a kick is kept when the failed operator stop is resumed", async () => {
    const { service, store, server, roomId, workerJoins, startWorker } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    failStopOnce(handle);
    const at = new Date().toISOString();
    store.setDesired("w1", "stopped", OP, at);
    await server.tick();
    service.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
    store.setDesired("w1", "running", OP, at, true);
    expect(departures(service)).toEqual(["kicked"]);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.worker("w1")?.desired).toBe("stopped");
  });

  test("a restart does not record a departure", async () => {
    const { service, store, server, workerJoins, startWorker } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    failStopOnce(handle);
    store.requestRestart("w1", false, OP, new Date().toISOString());
    await server.tick();
    expect(handle.stopped).toBe(false);
    expect(departures(service)).toEqual([null]);
  });

  test("leaves a shared host alive until its other member leaves", async () => {
    const { service, server, startWorker, roomId, project, identity } = await setup({ gcClock: true });
    const handle = await startWorker();
    const worker = identity(handle);
    service.joinPath({ agent_id: worker.agent_id, context_path: project, process_metadata: worker.process_metadata });
    // The other member is already present when the worker registers its server endpoint.
    service.joinPath({ agent_id: "claude:other", context_path: project,
      process_metadata: { ...worker.process_metadata, harness_session_id: "harness:other" } });
    new TalkingStickCommands(service).registerNativeWakeEndpoints(worker, {
      room_id: roomId, env: handle.spec.server_env ?? {}, host_id: HOST
    });
    service.kickMember({ room_id: roomId, agent_id: OP, target_agent_id: "claude:wk", force: true });
    await server.tick();
    expect(handle.stopped).toBe(false);
    service.leaveRoom({ room_id: roomId, agent_id: "claude:other" });
    await server.tick();
    expect(handle.stopped).toBe(true);
  });

  test("stops every generation that shares a process group once each has left", async () => {
    const { service, store, server, adapter, roomId, project, advance } = await setup({ gcClock: true });
    store.addWorker({ worker_id: "w2", harness: "claude", cwd: project,
      permissions: { harness: "claude", mode: "default" }, env: [] }, OP, "t");
    await server.tick();
    advance(BOOT_STAGGER_MS);
    await server.tick();
    const [first, second] = adapter.handles;
    expect(adapter.handles).toHaveLength(2);
    const join = (handle: FakeHandle, agent: string, session: string) => {
      handle.emit({ type: "session", session_id: session });
      const meta: ProcessMetadata = { host_id: HOST, pid: handle.pid, process_started_at: handle.processStartedAt,
        session_kind: "harness_cli", display_name: "claude", harness_name: "claude", harness_session_id: `harness:${session}`,
        harness_host_id: HOST, harness_pid: handle.pid, harness_process_started_at: handle.processStartedAt };
      service.joinPath({ agent_id: agent, context_path: project, process_metadata: meta });
      new TalkingStickCommands(service).registerNativeWakeEndpoints({ agent_id: agent, process_metadata: meta },
        { room_id: roomId, env: handle.spec.server_env ?? {}, host_id: HOST });
    };
    join(first, "claude:a", "s1");
    join(second, "claude:b", "s2");
    store.db.prepare("UPDATE generations SET pgid = 42 WHERE ended_at IS NULL").run();
    service.leaveRoom({ room_id: roomId, agent_id: "claude:a" });
    await server.tick();
    expect(first.stopped).toBe(false);
    expect(second.stopped).toBe(false);
    service.leaveRoom({ room_id: roomId, agent_id: "claude:b" });
    await server.tick();
    expect(first.stopped).toBe(true);
    expect(second.stopped).toBe(true);
    expect(store.worker("w1")?.desired).toBe("stopped");
    expect(store.worker("w2")?.desired).toBe("stopped");
  });

  test("an enrolled sibling survives another generation's join timeout", async () => {
    const { service, store, server, adapter, roomId, project, advance } = await setup({ gcClock: true });
    store.addWorker({ worker_id: "w2", harness: "claude", cwd: project,
      permissions: { harness: "claude", mode: "default" }, env: [] }, OP, "t");
    await server.tick();
    advance(BOOT_STAGGER_MS);
    await server.tick();
    const enrolled = adapter.handles.find(handle => handle.spec.worker_id === "w1");
    const pending = adapter.handles.find(handle => handle.spec.worker_id === "w2");
    expect(enrolled).toBeDefined();
    expect(pending).toBeDefined();
    const join = (handle: FakeHandle, agent: string, session: string) => {
      handle.emit({ type: "session", session_id: session });
      const meta: ProcessMetadata = { host_id: HOST, pid: handle.pid, process_started_at: handle.processStartedAt,
        session_kind: "harness_cli", display_name: "claude", harness_name: "claude", harness_session_id: `harness:${session}`,
        harness_host_id: HOST, harness_pid: handle.pid, harness_process_started_at: handle.processStartedAt };
      service.joinPath({ agent_id: agent, context_path: project, process_metadata: meta });
      new TalkingStickCommands(service).registerNativeWakeEndpoints({ agent_id: agent, process_metadata: meta },
        { room_id: roomId, env: handle.spec.server_env ?? {}, host_id: HOST });
    };
    join(enrolled!, "claude:a", "s1");
    pending!.emit({ type: "session", session_id: "s2" });
    store.db.prepare("UPDATE generations SET pgid = 42 WHERE ended_at IS NULL").run();
    advance(MEMBERSHIP_RECOVERY_MS);
    await server.tick();
    expect(enrolled!.stopped).toBe(false);
    expect(pending!.stopped).toBe(false);
    expect(store.worker("w1")?.desired).toBe("running");
    expect(store.worker("w2")?.desired).toBe("running");
    expect(store.auditRows().some(row => row.action === "join_timeout")).toBe(false);
  });

  test("a restart during the join-timeout probe is not overwritten", async () => {
    const { store, server, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    advance(MEMBERSHIP_RECOVERY_MS);
    const probe = handle.probe.bind(handle);
    handle.probe = async () => {
      store.requestRestart("w1", false, OP, new Date().toISOString());
      return probe();
    };
    await server.tick();
    expect(store.worker("w1")).toMatchObject({ desired: "running", restart_next: 1 });
    expect(handle.stopped).toBe(false);
    expect(store.auditRows("w1").some(row => row.action === "join_timeout")).toBe(false);
  });

  test("a shared stop refuses when sibling identity changes before commit", async () => {
    const { store, server, adapter, project, advance } = await setup({ gcClock: true });
    store.addWorker({ worker_id: "w2", harness: "claude", cwd: project,
      permissions: { harness: "claude", mode: "default" }, env: [] }, OP, "t");
    await server.tick();
    advance(BOOT_STAGGER_MS);
    await server.tick();
    const first = adapter.handles.find(handle => handle.spec.worker_id === "w1")!;
    const second = adapter.handles.find(handle => handle.spec.worker_id === "w2")!;
    store.db.prepare("UPDATE generations SET pgid = 42 WHERE ended_at IS NULL").run();
    const target = () => ({ worker_id: "w1", generation: first.generation, pid: first.pid,
      process_started_at: first.processStartedAt, desired_version: store.worker("w1")!.desired_version });
    const detail = { reason: "left", room_id: "room", agent_id: "claude:a" };
    const sibling = () => ({ worker_id: "w2", generation: second.generation, pid: second.pid,
      process_started_at: second.processStartedAt, desired_version: store.worker("w2")!.desired_version });
    expect(store.requestGenerationStop(target(), "server", "t", detail)).toBe(false);
    expect(store.requestGenerationStop(target(), "server", "t", detail,
      [{ ...sibling(), desired_version: sibling().desired_version + 1 }])).toBe(false);
    expect(store.requestGenerationStop(target(), "server", "t", detail,
      [{ ...sibling(), pid: second.pid + 1 }])).toBe(false);
    const captured = sibling();
    store.requestRestart("w2", false, OP, "t");
    expect(store.requestGenerationStop(target(), "server", "t", detail, [captured])).toBe(false);
    expect(store.worker("w1")?.desired).toBe("running");
    expect(store.worker("w2")).toMatchObject({ desired: "running", restart_next: 1 });
    store.clearRestart("w2");
    expect(store.requestGenerationStop(target(), "server", "t", detail, [sibling()])).toBe(true);
    expect(store.worker("w1")?.desired).toBe("stopped");
    expect(store.worker("w2")?.desired).toBe("running");
    expect(store.auditRows("w1").some(row => row.action === "membership_stop")).toBe(true);
  });

  test("gives a lost membership time to recover and stops it after that window", async () => {
    const { service, store, server, workerJoins, startWorker, advance } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    service.recordSessionLifecycle({ harness: "claude", sessionId: "native-1", pid: handle.pid,
      processStartedAt: handle.processStartedAt, event: "SessionEnd" });
    advance(MEMBERSHIP_RECOVERY_MS - 1);
    await server.tick();
    expect(handle.stopped).toBe(false);
    // This fixture supplies no recovery credential to the server.
    expect(service.findLostMembersForSession({ harness_name: "claude", harness_session_id: "harness:native-1" })).toHaveLength(1);
    advance(1);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.auditRows("w1").some(row => row.action === "membership_stop" && row.detail?.includes("recovery_expired"))).toBe(true);
  });

  test("retiring the room stops its lost worker without waiting for recovery", async () => {
    const { service, store, server, roomId, workerJoins, startWorker } = await setup({ gcClock: true });
    const handle = await startWorker();
    workerJoins(handle);
    service.recordSessionLifecycle({ harness: "claude", sessionId: "native-1", pid: handle.pid,
      processStartedAt: handle.processStartedAt, event: "SessionEnd" });
    expect(service.retireUnoccupiedRoom({ room_id: roomId }).retired).toBe(true);
    await server.tick();
    expect(handle.stopped).toBe(true);
    expect(store.auditRows("w1").some(row => row.action === "membership_stop" && row.detail?.includes("room_removed"))).toBe(true);
  });

  test("an old generation's departure cannot stop a restarted generation", async () => {
    const { service, store, server, workerJoins, startWorker, adapter, roomId } = await setup({ gcClock: true });
    const first = await startWorker();
    workerJoins(first);
    service.leaveRoom({ room_id: roomId, agent_id: "claude:wk" });
    store.requestRestart("w1", false, OP, new Date().toISOString());
    await server.tick();
    await server.tick();
    const second = adapter.last;
    expect(second.generation).toBe(2);
    await server.tick();
    expect(second.stopped).toBe(false);
    expect(store.worker("w1")?.desired).toBe("running");
    expect(store.auditRows("w1").some(row => row.action === "membership_stop")).toBe(false);
  });

  test("reaps only a detached guardian whose recorded lease and exact process have ended", async () => {
    const signals: { pid: number; signal: NodeJS.Signals }[] = [];
    let parent = 4321;
    let guardExited = false;
    const { service, store, server, startWorker, workerJoins, roomId, socketPath } = await setup({ gcClock: true,
      inspect: pid => pid === 12345 && guardExited ? null
        : { pid, ppid: parent, startTime: pid === 12345 ? "guard-start" : "reused-pid", command: "tt guard" },
      signal: (pid, signal) => signals.push({ pid, signal }) });
    const handle = await startWorker();
    workerJoins(handle);
    const env = handle.spec.server_env!;
    service.db.prepare("UPDATE path_rooms SET owner = ?, lease_id = ? WHERE room_id = ?")
      .run("claude:wk", "test-lease", roomId);
    const guard = { pid: 12345, process_started_at: "guard-start", agent_id: "claude:wk", room_id: roomId };
    const proof = { ...guard, host_id: HOST, address: env.TT_SERVER_ENDPOINT!, secret: env.TT_SERVER_TOKEN! };
    recordManagedGuard(service.db, { ...proof, lease_id: "wrong" });
    recordManagedGuard(service.db, { ...proof, lease_id: "test-lease" });
    expect(listReleasedManagedGuards(service.db, HOST, socketPath)).toEqual([]);
    expect(service.db.prepare("SELECT COUNT(*) AS count FROM managed_room_guards").get()).toEqual({ count: 1 });
    recordManagedGuard(service.db, { ...proof, pid: 12346, lease_id: "test-lease" });
    service.leaveRoom({ room_id: roomId, agent_id: "claude:wk" });
    expect(listReleasedManagedGuards(service.db, HOST, socketPath)).toEqual([guard, { ...guard, pid: 12346 }]);
    await server.tick();
    expect(signals).toEqual([]);
    parent = 1;
    await server.tick();
    expect(signals).toEqual([{ pid: guard.pid, signal: "SIGTERM" }]);
    expect(listReleasedManagedGuards(service.db, HOST, socketPath)).toEqual([guard]);
    guardExited = true;
    await server.tick();
    expect(listReleasedManagedGuards(service.db, HOST, socketPath)).toEqual([]);
    expect(store.auditRows().filter(row => row.action === "orphan_guard_term_sent")).toHaveLength(1);
  });
});

describe("boot queue", () => {
  const specFor = (cwd: string, workerId: string): WorkerSpec => ({
    worker_id: workerId, harness: "claude", cwd,
    permissions: { harness: "claude", mode: "default" }, env: []
  });

  test("starts one desired-running worker at a time and staggers the rest", async () => {
    const { store, server, project, advance } = await setup();
    for (const id of ["w2", "w3", "w4"]) store.addWorker(specFor(project, id), OP, "t");
    const startedAt = Date.parse("2026-10-26T09:00:00.000Z");
    expect(await server.tick()).toBe(BOOT_STAGGER_MS);
    expect(server.handle("w1")?.generation).toBe(1);
    expect(server.handle("w2")).toBeUndefined();
    expect(server.handle("w3")).toBeUndefined();
    expect(server.handle("w4")).toBeUndefined();
    expect(store.worker("w2")?.next_start_at).toBe(new Date(startedAt + BOOT_STAGGER_MS).toISOString());
    expect(store.worker("w3")?.next_start_at).toBe(new Date(startedAt + BOOT_STAGGER_MS * 2).toISOString());
    expect(store.worker("w4")?.next_start_at).toBe(new Date(startedAt + BOOT_STAGGER_MS * 3).toISOString());
    advance(BOOT_STAGGER_MS);
    expect(await server.tick()).toBe(BOOT_STAGGER_MS);
    expect(server.handle("w2")?.generation).toBe(1);
    expect(server.handle("w3")).toBeUndefined();
    advance(BOOT_STAGGER_MS);
    expect(await server.tick()).toBe(BOOT_STAGGER_MS);
    expect(server.handle("w3")?.generation).toBe(1);
    expect(server.handle("w4")).toBeUndefined();
    advance(BOOT_STAGGER_MS);
    expect(await server.tick()).toBeNull();
    expect(server.handle("w4")?.generation).toBe(1);
  });

  test("a held worker stays held and a future backoff is not pulled forward", async () => {
    const { store, server, project } = await setup();
    store.addWorker(specFor(project, "w2"), OP, "t");
    store.addWorker(specFor(project, "w3"), OP, "t");
    store.hold("w2", "crash_loop", "t");
    const later = "2026-10-26T09:05:00.000Z";
    store.setNextStart("w3", later);
    await server.tick();
    expect(server.handle("w1")?.generation).toBe(1);
    expect(server.handle("w2")).toBeUndefined();
    expect(server.handle("w3")).toBeUndefined();
    expect(store.worker("w2")).toMatchObject({ desired: "running", hold_reason: "crash_loop", next_start_at: null });
    expect(store.worker("w3")?.next_start_at).toBe(later);
  });

  test("a missing folder holds the worker until the folder returns", async () => {
    const { store, server, project } = await setup();
    const missing = path.join(path.dirname(project), "gone");
    store.addWorker(specFor(missing, "w2"), OP, "t");
    await server.tick();
    expect(server.handle("w1")?.generation).toBe(1);
    expect(server.handle("w2")).toBeUndefined();
    expect(store.worker("w2")).toMatchObject({ desired: "running", hold_reason: "folder_missing" });
    fs.mkdirSync(missing);
    await server.tick();
    expect(server.handle("w2")?.generation).toBe(1);
    expect(store.worker("w2")?.hold_reason).toBeNull();
  });

  test("a missing folder does not replace another hold or a stop", async () => {
    const { store, server, project } = await setup();
    const missing = path.join(path.dirname(project), "gone");
    store.addWorker(specFor(missing, "w2"), OP, "t");
    store.addWorker(specFor(missing, "w3"), OP, "t");
    store.hold("w2", "crash_loop", "t");
    store.setDesired("w3", "stopped", OP, "t");
    await server.tick();
    fs.mkdirSync(missing);
    await server.tick();
    expect(store.worker("w2")).toMatchObject({ desired: "running", hold_reason: "crash_loop" });
    expect(store.worker("w3")).toMatchObject({ desired: "stopped", hold_reason: null });
    expect(server.handle("w2")).toBeUndefined();
    expect(server.handle("w3")).toBeUndefined();
  });

  test("a late tick starts one overdue worker and leaves the next a stagger behind", async () => {
    const { store, server, project, advance } = await setup();
    for (const id of ["w2", "w3", "w4"]) store.addWorker(specFor(project, id), OP, "t");
    await server.tick();
    expect(server.handle("w1")?.generation).toBe(1);
    expect(server.handle("w2")).toBeUndefined();
    advance(9_000);
    await server.tick();
    expect(server.handle("w2")?.generation).toBe(1);
    expect(server.handle("w3")).toBeUndefined();
    const startedAt = Date.parse("2026-10-26T09:00:00.000Z");
    expect(store.worker("w3")?.next_start_at).toBe(new Date(startedAt + 9_000 + BOOT_STAGGER_MS).toISOString());
  });

  test("a tick just before the next deadline keeps three seconds after the worker it starts", async () => {
    const { store, server, project, advance } = await setup();
    for (const id of ["w2", "w3", "w4"]) store.addWorker(specFor(project, id), OP, "t");
    const startedAt = Date.parse("2026-10-26T09:00:00.000Z");
    await server.tick();
    expect(store.worker("w2")?.next_start_at).toBe(new Date(startedAt + BOOT_STAGGER_MS).toISOString());
    expect(store.worker("w3")?.next_start_at).toBe(new Date(startedAt + BOOT_STAGGER_MS * 2).toISOString());
    advance(5_900);
    expect(await server.tick()).toBe(BOOT_STAGGER_MS);
    expect(server.handle("w2")?.generation).toBe(1);
    expect(server.handle("w3")).toBeUndefined();
    expect(store.worker("w3")?.next_start_at).toBe(new Date(startedAt + 5_900 + BOOT_STAGGER_MS).toISOString());
  });

  test("a start already in flight occupies the serialized boot slot until it finishes", async () => {
    const { store, server, adapter, project, advance } = await setup();
    let release = () => {};
    adapter.holdStart = new Promise<void>(resolve => { release = resolve; });
    const first = server.tick();
    await until(() => store.latestGeneration("w1")?.state === "starting");
    store.addWorker(specFor(project, "w2"), OP, "t");
    const second = server.tick();
    expect(await second).toBe(BOOT_STAGGER_MS);
    expect(store.latestGeneration("w2")).toBeNull();
    release();
    await first;
    advance(BOOT_STAGGER_MS);
    await server.tick();
    expect(server.handle("w1")?.generation).toBe(1);
    expect(server.handle("w2")?.generation).toBe(1);
  });

  test.each([false, true])("keeps the one-handshake cap with a bounded tick wait (%s)", async (boundedWait) => {
    const { store, server, adapter, project, advance } = await setup({ tickWaitMs: boundedWait ? 20 : undefined });
    let release = () => {};
    adapter.holdStart = new Promise<void>(resolve => { release = resolve; });
    store.addWorker(specFor(project, "w2"), OP, "t");
    store.addWorker(specFor(project, "w3"), OP, "t");
    const first = server.tick();
    let late: Promise<number | null> | undefined;
    try {
      await until(() => store.latestGeneration("w1")?.state === "starting");
      expect(store.latestGeneration("w2")).toBeNull();
      if (boundedWait) expect(await first).toBe(BOOT_STAGGER_MS);
      advance(BOOT_STAGGER_MS);
      late = server.tick();
      expect(store.latestGeneration("w2")).toBeNull();
      expect(await late).toBe(BOOT_STAGGER_MS);
      expect(store.worker("w2")?.next_start_at).toBe("2026-10-26T09:00:06.000Z");
    } finally {
      release();
      await first;
      await late;
    }
    await until(() => !!server.handle("w1"));
    advance(BOOT_STAGGER_MS);
    await server.tick();
    await until(() => server.handle("w2")?.generation === 1);
    advance(BOOT_STAGGER_MS);
    await server.tick();
    await until(() => server.handle("w3")?.generation === 1);
  });

  test("a missing folder does not stop a worker sharing a process group with a live checkout", async () => {
    const { store, server, adapter, project, advance } = await setup();
    const other = path.join(path.dirname(project), "other");
    fs.mkdirSync(other);
    store.addWorker(specFor(other, "w2"), OP, "t");
    await server.tick();
    advance(BOOT_STAGGER_MS);
    await server.tick();
    const first = adapter.handles.find(handle => handle.spec.worker_id === "w1")!;
    const second = adapter.handles.find(handle => handle.spec.worker_id === "w2")!;
    store.db.prepare("UPDATE generations SET pgid = 42 WHERE ended_at IS NULL").run();
    fs.rmSync(project, { recursive: true });
    await server.tick();
    expect(first.stopped).toBe(false);
    expect(second.stopped).toBe(false);
    expect(server.handle("w1")).toBe(first);
    expect(server.handle("w2")).toBe(second);
    expect(store.worker("w1")).toMatchObject({ desired: "running", hold_reason: "folder_missing" });
    expect(store.worker("w2")).toMatchObject({ desired: "running", hold_reason: null });
    fs.mkdirSync(project);
    await server.tick();
    expect(server.handle("w1")).toBe(first);
    expect(store.worker("w1")?.hold_reason).toBeNull();
  });

  test("both workers sharing a process group can stop when both folders disappear", async () => {
    const { store, server, adapter, project, advance } = await setup();
    const other = path.join(path.dirname(project), "other");
    fs.mkdirSync(other);
    store.addWorker(specFor(other, "w2"), OP, "t");
    await server.tick();
    advance(BOOT_STAGGER_MS);
    await server.tick();
    const handles = [...adapter.handles];
    expect(handles).toHaveLength(2);
    store.db.prepare("UPDATE generations SET pgid = 42 WHERE ended_at IS NULL").run();
    fs.rmdirSync(other);
    fs.rmSync(project, { recursive: true });
    await server.tick();
    expect(handles.every(handle => handle.stopped)).toBe(true);
    expect(store.workers().map(worker => worker.hold_reason)).toEqual(["folder_missing", "folder_missing"]);
  });

  test("a running worker whose folder disappears is held without a crash and starts again when it returns", async () => {
    const { store, server, adapter, project } = await setup();
    await server.tick();
    const first = adapter.handles[0];
    expect(first.generation).toBe(1);
    fs.rmSync(project, { recursive: true });
    await server.tick();
    expect(first.stopped).toBe(true);
    expect(server.handle("w1")).toBeUndefined();
    expect(store.worker("w1")).toMatchObject({ desired: "running", hold_reason: "folder_missing" });
    const crashes = () => store.db.prepare("SELECT COUNT(*) AS count FROM crashes WHERE worker_id = 'w1'").get();
    expect(crashes()).toEqual({ count: 0 });
    fs.mkdirSync(project);
    await server.tick();
    expect(server.handle("w1")?.generation).toBe(2);
    expect(store.worker("w1")?.hold_reason).toBeNull();
    expect(crashes()).toEqual({ count: 0 });
  });
});
