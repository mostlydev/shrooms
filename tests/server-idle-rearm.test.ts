import { ReadObserver, renderWorkerView, turnDigest } from "../src/worker-view.js";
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
import { BOOT_STAGGER_MS, Server } from "../src/server/daemon.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { startIntakeServer } from "../src/server/intake.js";
import { createRoomBridge, type RoomBridge } from "../src/server/room-bridge.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import type { WorkerSpec } from "../src/server/adapter.js";
import { FakeAdapter, type FakeHandle } from "./fixtures/server-fake.js";

const HOST = "host-rearm";
const OP = "human:op:chat:1";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function settle(ms = 40): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function setup(options: {
  harness?: "claude" | "codex" | "antigravity";
  wrapBridge?: (bridge: RoomBridge, ctx: { service: TalkingStickService; store: ServerStore }) => RoomBridge;
} = {}) {
  const harness = options.harness ?? "claude";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-rearm-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "package.json"), "{}\n");
  let clock = new Date("2026-12-13T14:00:00.000Z");
  const service = new TalkingStickService({
    dataDir,
    hostId: HOST,
    now: () => clock,
    processLivenessChecker: () => "alive",
    receiverLivenessChecker: () => "gone",
    nativeWakeTransport: createSystemNativeWakeTransport(),
    wakeTransport: { deliver() { return { delivered: false, definite_failure: true }; } }
  });
  cleanup.push(() => service.close());
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => store.close());
  const socketPath = path.join(dataDir, "sv", "c.sock");
  const adapter = new FakeAdapter(harness);
  let ids = 0;
  const baseBridge = createRoomBridge(service, { dataDir, hostId: HOST });
  const bridge = options.wrapBridge ? options.wrapBridge(baseBridge, { service, store }) : baseBridge;
  const server = new Server({
    store,
    adapters: { [harness]: adapter },
    processLiveness: () => "alive",
    now: () => clock,
    newId: () => `id-${++ids}`,
    bridge,
    socketPath
  });
  const intake = await startIntakeServer(socketPath, (message) => server.acceptIntake(message));
  cleanup.push(() => intake.close());
  server.reconcileStartup();
  const roomId = service.joinPath({
    agent_id: OP,
    context_path: project,
    process_metadata: { host_id: HOST, pid: 10, process_started_at: "t", session_kind: "human_chat", display_name: "op" }
  }).room_id;
  const spec: WorkerSpec = {
    worker_id: "w1",
    harness,
    cwd: project,
    permissions: harness === "codex"
      ? { harness: "codex", sandbox: "workspace-write", approval: "on-request" }
      : { harness, mode: "default" },
    env: []
  };
  store.addWorker(spec, "human:op", "t");
  const commands = new TalkingStickCommands(service);
  const agent = `${harness}:wk`;
  const identity = (handle: FakeHandle) => {
    const meta: ProcessMetadata = {
      host_id: HOST,
      pid: handle.pid,
      process_started_at: handle.processStartedAt,
      session_kind: "harness_cli",
      display_name: harness,
      harness_name: harness,
      harness_session_id: "harness:native-1",
      harness_host_id: HOST,
      harness_pid: handle.pid,
      harness_process_started_at: handle.processStartedAt
    };
    return { agent_id: agent, process_metadata: meta };
  };
  const workerJoins = (handle: FakeHandle) => {
    const joined = service.joinPath({
      agent_id: agent,
      context_path: project,
      process_metadata: identity(handle).process_metadata,
      recover: true
    });
    commands.registerNativeWakeEndpoints(identity(handle), {
      room_id: roomId,
      env: handle.spec.server_env ?? {},
      host_id: HOST
    });
    return joined;
  };
  const startWorker = async () => {
    await server.tick();
    const handle = adapter.last;
    handle.emit({ type: "session", session_id: "native-1" });
    return handle;
  };
  const direct = async (body: string) => {
    const sent = await service.sendMessageAndWake({ agent_id: OP, room_id: roomId, to_agent_id: agent, body });
    await service.flushWakes();
    return sent.event_seq;
  };
  const ack = (text: string) => {
    const token = /tt ack (\S+)/.exec(text)![1];
    return service.acknowledgeNativeDelivery({
      agent_id: agent,
      token,
      harness_session_id: "harness:native-1",
      host_id: HOST
    });
  };
  const standby = () => service.registerStandby({ agent_id: agent, room_id: roomId, transport: "manual" });
  const endpoint = () => service.db.prepare(
    "SELECT wake_pending, awaiting_wait, batch_id, address, secret, generation FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ? AND transport = 'server'"
  ).get(roomId, agent) as {
    wake_pending: number;
    awaiting_wait: number;
    batch_id: string | null;
    address: string;
    secret: string | null;
    generation: number;
  } | undefined;
  const unreadSeqs = () => (service.db.prepare(
    "SELECT event_seq FROM native_event_receipts WHERE room_id = ? AND agent_id = ? AND consumed_at IS NULL ORDER BY event_seq"
  ).all(roomId, agent) as Array<{ event_seq: number }>).map(row => row.event_seq);
  const openBatches = () => service.db.prepare(
    "SELECT token, delivery_mode, event_seqs_json FROM native_delivery_batches WHERE room_id = ? AND agent_id = ? AND acknowledged_at IS NULL ORDER BY rowid"
  ).all(roomId, agent) as Array<{ token: string; delivery_mode: string | null; event_seqs_json: string }>;
  const enqueueStaleBatch = (handle: FakeHandle, token: string, seqs: number[], text: string) => {
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json)
      VALUES (?, ?, ?, 'harness:native-1', ?, ?)`).run(token, roomId, agent, HOST, JSON.stringify(seqs));
    const outcome = server.acceptIntake({
      type: "deliver",
      worker_id: "w1",
      generation: handle.generation,
      token: handle.spec.server_env!.TT_SERVER_TOKEN,
      batch_token: token,
      text
    });
    expect(outcome).toEqual({ outcome: "queued" });
  };
  const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };
  return {
    root, service, store, server, adapter, roomId, project, agent, socketPath,
    workerJoins, startWorker, direct, ack, standby, endpoint, unreadSeqs, openBatches, enqueueStaleBatch, advance
  };
}

describe("G49-1 idle worker recovery after overlapping stale refusals", () => {
  test("real daemon drainOnce recovers remaining unread work after ACK + standby + two overlapping stale envelopes with no subsequent event", async () => {
    const wakePendingAfterRefusal: number[] = [];
    const flushCalls: Array<{ endpoint_address: string; delivery_secret: string }> = [];
    const ctx = await setup({
      wrapBridge: (bridge, { service }) => ({
        ...bridge,
        fence(input) {
          try {
            bridge.fence(input);
          } catch (error) {
            const ep = service.db.prepare(
              "SELECT wake_pending FROM member_wake_endpoints WHERE transport = 'server'"
            ).get() as { wake_pending: number } | undefined;
            wakePendingAfterRefusal.push(ep?.wake_pending ?? -1);
            throw error;
          }
        },
        async flushServerEndpointWake(input) {
          flushCalls.push(input);
          return bridge.flushServerEndpointWake!(input);
        }
      })
    });
    const { service, store, socketPath, workerJoins, startWorker, direct, ack, standby, endpoint, unreadSeqs, enqueueStaleBatch } = ctx;
    const handle = await startWorker();
    workerJoins(handle);

    const m1 = await direct("first task");
    await until(() => handle.submitted.length === 1 && ctx.openBatches()[0]?.delivery_mode === "managed_written");
    expect(handle.submitted[0].text).toContain(`#${m1} `);

    // m2 and m3 arrive while worker is busy on B1 (endpoint awaiting_wait=1 -> no new batch yet).
    const m2 = service.sendMessage({ agent_id: OP, room_id: ctx.roomId, to_agent_id: ctx.agent, body: "second secret payload" }).event_seq;
    const m3 = service.sendMessage({ agent_id: OP, room_id: ctx.roomId, to_agent_id: ctx.agent, body: "third secret payload" }).event_seq;

    // Two overlapping unfenced batches sit in daemon intake: B2 ([m1, m2]) and B3 ([m1, m2, m3]).
    enqueueStaleBatch(handle, "stale-b2", [m1, m2], `stale envelope b2 #${m1} #${m2}`);
    enqueueStaleBatch(handle, "stale-b3", [m1, m2, m3], `stale envelope b3 #${m1} #${m2} #${m3}`);

    // Worker ACKs B1 (m1 consumed) and calls standby -> endpoint.batch_id = NULL, wake_pending = 0.
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");
    standby();
    expect(endpoint()).toMatchObject({ wake_pending: 0, awaiting_wait: 0, batch_id: null });

    // Worker finishes turn 1 and becomes idle with NO subsequent event ever arriving.
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    // Daemon rejects both stale batches, rearms ONLY after the last covering batch (B3) is released,
    // and flushes ONCE to deliver ONE fresh envelope containing ONLY m2 and m3.
    await until(() => handle.submitted.length === 2);
    expect(store.auditRows("w1").filter(row => row.action === "intake_refused")).toHaveLength(2);
    // B2 left m2/m3 covered by open B3 -> wake_pending stayed 0; B3 released -> wake_pending armed to 1.
    expect(wakePendingAfterRefusal).toEqual([0, 1]);
    expect(flushCalls).toHaveLength(1);
    expect(handle.submitted).toHaveLength(2);
    expect(handle.submitted[1].text).toContain(`#${m2} `);
    expect(handle.submitted[1].text).toContain(`#${m3} `);
    expect(handle.submitted[1].text).not.toContain(`#${m1} `);
    expect(handle.submitted[1].text).not.toContain("stale envelope");
    expect(unreadSeqs()).toEqual([m2, m3]);

    // Audit records counts/generation only — never message bodies or delivery secrets.
    await until(() => store.auditRows("w1").some(row => row.action === "intake_rearm_flushed"));
    const rearmAudits = store.auditRows("w1").filter(row => row.action === "intake_rearm_flushed");
    expect(rearmAudits).toHaveLength(1);
    expect(JSON.parse(rearmAudits[0].detail!)).toEqual({ generation: 1, flushed: 1 });
    for (const row of store.auditRows("w1")) {
      expect(row.detail ?? "").not.toContain("secret payload");
      expect(row.detail ?? "").not.toContain(handle.spec.server_env!.TT_SERVER_TOKEN);
    }

    // No second sweep and no periodic nudge needed.
    await settle();
    expect(handle.submitted).toHaveLength(2);
    expect(flushCalls).toHaveLength(1);
    expect(await service.flushServerWakes(socketPath)).toBe(0);
  });

  test("standby + send on a supervised worker builds disjoint batches instead of overlapping stale envelopes", async () => {
    const { workerJoins, startWorker, direct, ack, standby, store, openBatches } = await setup();
    const handle = await startWorker();
    workerJoins(handle);

    const m1 = await direct("first");
    await until(() => handle.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");

    const m2 = await direct("second");
    standby();
    const m3 = await direct("third");
    standby();
    const m4 = await direct("fourth");
    expect(handle.submitted).toHaveLength(1);

    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => handle.submitted.length === 2);
    expect(handle.submitted[1].text).toContain(`#${m2} `);
    expect(handle.submitted[1].text).not.toContain(`#${m3} `);

    expect(ack(handle.submitted[1].text).status).toBe("acknowledged");
    standby();
    handle.emit({ type: "turn_completed", native_turn_id: "t2", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => handle.submitted.length === 3);
    expect(handle.submitted[2].text).toContain(`#${m3} `);
    expect(handle.submitted[2].text).not.toContain(`#${m2} `);

    expect(ack(handle.submitted[2].text).status).toBe("acknowledged");
    standby();
    handle.emit({ type: "turn_completed", native_turn_id: "t3", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });
    await until(() => handle.submitted.length === 4);
    expect(handle.submitted[3].text).toContain(`#${m4} `);
    expect(handle.submitted[3].text).not.toContain(`#${m3} `);
    expect(store.auditRows("w1").filter(row => row.action === "intake_refused")).toHaveLength(0);
  });

  test("unsent release after ACK + standby rearms wake_pending=1 and delivers remaining unread once", async () => {
    const { service, roomId, agent, workerJoins, startWorker, direct, ack, standby, endpoint, openBatches } = await setup();
    const handle = await startWorker();
    workerJoins(handle);

    // Start and ACK first batch.
    await direct("first");
    await until(() => handle.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    // Create a second unread event and a managed_writing batch whose endpoint.batch_id was cleared by standby.
    const m2 = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: agent, body: "unsent recovery" }).event_seq;
    const ep = endpoint()!;
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode)
      VALUES ('b-unsent', ?, ?, 'harness:native-1', ?, ?, 'managed_writing')`)
      .run(roomId, agent, HOST, JSON.stringify([m2]));
    service.db.prepare("UPDATE member_wake_endpoints SET wake_pending = 0, awaiting_wait = 0, batch_id = NULL WHERE room_id = ? AND agent_id = ?")
      .run(roomId, agent);
    standby();
    // Covered by open managed_writing batch -> standby must NOT rearm.
    expect(endpoint()?.wake_pending).toBe(0);

    // Release b-unsent as definitely unsent -> must atomically set wake_pending = 1 even with batch_id = NULL.
    expect(service.fenceManagedDelivery({
      room_id: roomId,
      agent_id: agent,
      endpoint_address: ep.address,
      delivery_secret: ep.secret!,
      batch_token: "b-unsent",
      transition: "unsent"
    })).toEqual({ status: "unsent" });
    expect(endpoint()?.wake_pending).toBe(1);

    await service.flushWakes();
    await until(() => handle.submitted.length === 2);
    expect(handle.submitted[1].text).toContain(`#${m2} `);
    expect(handle.submitted[1].text).toContain("unsent recovery");
    await settle();
    expect(handle.submitted).toHaveLength(2);
  });

  test("registerStandby rearms uncovered unread work and does not rearm when only open fenced or unfenced batches cover it", async () => {
    const { service, roomId, agent, workerJoins, startWorker, standby, endpoint, openBatches } = await setup();
    const handle = await startWorker();
    workerJoins(handle);

    // 1. Unread event with NO open batch and wake_pending=0 -> standby must rearm and deliver on flush.
    const m1 = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: agent, body: "uncovered standby" }).event_seq;
    service.db.prepare("UPDATE member_wake_endpoints SET wake_pending = 0, awaiting_wait = 0, batch_id = NULL WHERE room_id = ? AND agent_id = ?")
      .run(roomId, agent);
    standby();
    expect(endpoint()?.wake_pending).toBe(1);
    await service.flushWakes();
    await until(() => handle.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
    expect(handle.submitted[0].text).toContain(`#${m1} `);

    // 2. Only unread is covered by an open managed_written batch -> standby must NOT rearm.
    standby();
    expect(endpoint()?.wake_pending).toBe(0);
    await service.flushWakes();
    await settle();
    expect(handle.submitted).toHaveLength(1);

    // 3. Only unread is covered by an open codex_queue_held batch -> standby must NOT rearm.
    const m2 = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: agent, body: "held batch" }).event_seq;
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode)
      VALUES ('b-held', ?, ?, 'harness:native-1', ?, ?, 'codex_queue_held')`)
      .run(roomId, agent, HOST, JSON.stringify([m2]));
    service.db.prepare("UPDATE member_wake_endpoints SET wake_pending = 0, awaiting_wait = 0, batch_id = NULL WHERE room_id = ? AND agent_id = ?")
      .run(roomId, agent);
    standby();
    expect(endpoint()?.wake_pending).toBe(0);

    // 4. Only unread is covered by an open unfenced (NULL-mode) batch -> standby must NOT rearm.
    const m3 = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: agent, body: "open null mode" }).event_seq;
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode)
      VALUES ('b-null', ?, ?, 'harness:native-1', ?, ?, NULL)`)
      .run(roomId, agent, HOST, JSON.stringify([m3]));
    standby();
    expect(endpoint()?.wake_pending).toBe(0);
  });

  test("already-read receipts and pre-consumed worker_approval_denied alone produce zero rearm and zero wakes", async () => {
    const { service, store, roomId, agent, socketPath, workerJoins, startWorker, direct, ack, standby, endpoint, openBatches, enqueueStaleBatch } = await setup({ harness: "codex" });
    const handle = await startWorker();
    workerJoins(handle);

    const m1 = await direct("already read");
    await until(() => handle.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");

    // Record a worker_approval_denied notice and mark it pre-consumed as prepareNativeEnvelope does.
    service.recordWorkerApprovalDenied({
      endpoint_address: handle.spec.server_env!.TT_SERVER_ENDPOINT,
      session_id: "native-1",
      pid: handle.pid,
      process_started_at: handle.processStartedAt,
      approval_id: "app-1",
      body: "shell request refused"
    });
    const denialSeq = (service.db.prepare(
      "SELECT event_seq FROM room_events WHERE room_id = ? AND event_type = 'worker_approval_denied'"
    ).get(roomId) as { event_seq: number }).event_seq;
    service.db.prepare(
      "INSERT OR IGNORE INTO native_event_receipts (room_id, agent_id, event_seq, consumed_at) VALUES (?, ?, ?, ?)"
    ).run(roomId, agent, denialSeq, "2026-12-13T14:00:01.000Z");

    enqueueStaleBatch(handle, "stale-read-only", [m1], "stale read only");
    enqueueStaleBatch(handle, "stale-denial-only", [m1, denialSeq], "stale with pre-consumed denial");
    standby();

    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    await until(() => store.auditRows("w1").filter(row => row.action === "intake_refused").length === 2);
    await settle();
    expect(endpoint()?.wake_pending).toBe(0);
    expect(handle.submitted).toHaveLength(1);
    expect(store.auditRows("w1").filter(row => row.action === "intake_rearm_flushed")).toHaveLength(0);
    expect(await service.flushServerWakes(socketPath)).toBe(0);

    // A fresh unreceipted denial notice may still ride along once an ordinary unread message arrives.
    service.recordWorkerApprovalDenied({
      endpoint_address: handle.spec.server_env!.TT_SERVER_ENDPOINT,
      session_id: "native-1",
      pid: handle.pid,
      process_started_at: handle.processStartedAt,
      approval_id: "app-2",
      body: "second request refused"
    });
    const m2 = await direct("ordinary follow-up");
    await until(() => handle.submitted.length === 2);
    expect(handle.submitted[1].text).toContain(`#${m2} `);
    expect(handle.submitted[1].text).toContain("second request refused");
  });

  test("reconstruction excludes receipts covered by another open batch (including NULL-mode and fenced modes)", async () => {
    const { service, store, roomId, agent, workerJoins, startWorker, direct, ack, standby, openBatches, enqueueStaleBatch } = await setup();
    const handle = await startWorker();
    workerJoins(handle);

    const m1 = await direct("first");
    await until(() => handle.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");

    const mHeld = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: agent, body: "fenced held" }).event_seq;
    const mOpen = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: agent, body: "reserved null mode" }).event_seq;
    const mFree = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: agent, body: "free uncovered" }).event_seq;

    // mHeld is in a codex_queue_held batch; mOpen is in an open NULL-mode batch (not in intake yet); mFree is only in stale-b.
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode)
      VALUES ('b-held-2', ?, ?, 'harness:native-1', ?, ?, 'codex_queue_held')`)
      .run(roomId, agent, HOST, JSON.stringify([mHeld]));
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode)
      VALUES ('b-open-null', ?, ?, 'harness:native-1', ?, ?, NULL)`)
      .run(roomId, agent, HOST, JSON.stringify([mOpen]));
    enqueueStaleBatch(handle, "stale-mixed", [m1, mFree], "stale mixed");
    standby();

    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    await until(() => handle.submitted.length === 2);
    expect(store.auditRows("w1").filter(row => row.action === "intake_refused")).toHaveLength(1);
    expect(handle.submitted[1].text).toContain(`#${mFree} `);
    expect(handle.submitted[1].text).not.toContain(`#${m1} `);
    expect(handle.submitted[1].text).not.toContain(`#${mHeld} `);
    expect(handle.submitted[1].text).not.toContain(`#${mOpen} `);
  });

  test("out-of-scope private messages never trigger rearm or leak into reconstructed envelopes", async () => {
    const { service, store, roomId, project, agent, workerJoins, startWorker, direct, ack, standby, endpoint, openBatches, enqueueStaleBatch } = await setup();
    const handle = await startWorker();
    workerJoins(handle);

    const peer = "claude:peer";
    service.joinPath({ agent_id: peer, context_path: project });

    const m1 = await direct("first");
    await until(() => handle.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");

    // Directed DM to peer + synthetic stray receipt row for agent -> must remain strictly out of scope.
    const dm = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: peer, body: "private peer secret" }).event_seq;
    service.db.prepare("INSERT OR IGNORE INTO native_event_receipts (room_id, agent_id, event_seq) VALUES (?, ?, ?)").run(roomId, agent, dm);

    enqueueStaleBatch(handle, "stale-scope", [m1], "stale scope");
    standby();

    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    await until(() => store.auditRows("w1").filter(row => row.action === "intake_refused").length === 1);
    await settle();
    expect(endpoint()?.wake_pending).toBe(0);
    expect(handle.submitted).toHaveLength(1);
  });

  test("replaced endpoint/generation or held worker prevents stale-drain flush for the old generation", async () => {
    const flushCalls: Array<{ endpoint_address: string; delivery_secret: string }> = [];
    const ctx = await setup({
      wrapBridge: (bridge, { service }) => ({
        ...bridge,
        fence(input) {
          try {
            bridge.fence(input);
          } catch (error) {
            // Simulate endpoint secret rotation / replacement right between refusal and post-drain flush.
            service.registerNativeWakeEndpoint({
              agent_id: "claude:wk",
              room_id: ctx.roomId,
              transport: "server",
              address: `${ctx.socketPath}#w1@2`,
              secret: "rotated-secret-gen-2",
              harness_session_id: "harness:native-1",
              host_id: HOST
            });
            throw error;
          }
        },
        async flushServerEndpointWake(input) {
          flushCalls.push(input);
          return bridge.flushServerEndpointWake!(input);
        }
      })
    });
    const { service, store, workerJoins, startWorker, direct, ack, standby, enqueueStaleBatch } = ctx;
    const handle = await startWorker();
    workerJoins(handle);
    const oldAddress = handle.spec.server_env!.TT_SERVER_ENDPOINT;
    const oldSecret = handle.spec.server_env!.TT_SERVER_TOKEN;

    const m1 = await direct("first");
    await until(() => handle.submitted.length === 1 && ctx.openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");
    const m2 = service.sendMessage({ agent_id: OP, room_id: ctx.roomId, to_agent_id: ctx.agent, body: "after rotate" }).event_seq;
    enqueueStaleBatch(handle, "stale-rotate", [m1, m2], "stale rotate");
    standby();

    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    await until(() => store.auditRows("w1").filter(row => row.action === "intake_refused").length === 1);
    await settle();
    // Even if daemon invokes flushServerEndpointWake with old generation's address/secret, service refuses it (returns 0).
    expect(await service.flushServerEndpointWakes({ endpoint_address: oldAddress, delivery_secret: oldSecret })).toBe(0);
    // Gen 1 handle must NOT receive m2.
    expect(handle.submitted).toHaveLength(1);
    expect(store.auditRows("w1").filter(row => row.action === "intake_rearm_flushed")).toHaveLength(0);
  });

  test("endpoint rotation with new pending wake between discovery and reservation writes nothing and preserves replacement wake", async () => {
    const { root, service, roomId, agent, socketPath, workerJoins, startWorker, direct, ack, standby, endpoint, openBatches } = await setup();
    const handle = await startWorker();
    workerJoins(handle);
    const oldAddress = handle.spec.server_env!.TT_SERVER_ENDPOINT;
    const oldSecret = handle.spec.server_env!.TT_SERVER_TOKEN;

    // Complete first turn and leave a pending uncovered unread message on generation 1.
    const m1 = await direct("first");
    await until(() => handle.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");
    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    const m2 = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: agent, body: "old-gen pending" }).event_seq;
    standby();
    expect(endpoint()).toMatchObject({
      address: oldAddress,
      secret: oldSecret,
      generation: 1,
      wake_pending: 1,
      awaiting_wait: 0,
      batch_id: null
    });

    // Seed an unrelated pending interrupt row to prove flushServerEndpointWakes never runs generic flushWakes.
    service.db.prepare(`INSERT INTO interrupt_deliveries
      (room_id, agent_id, event_seq, harness_session_id, host_id, status)
      VALUES (?, ?, ?, 'harness:native-1', ?, 'pending')`).run(roomId, agent, m1, HOST);

    // Open a second independent SQLite writer on the same data directory.
    const otherWriter = new TalkingStickService({
      dataDir: path.join(root, "data"),
      hostId: HOST,
      processLivenessChecker: () => "alive",
      receiverLivenessChecker: () => "gone",
      nativeWakeTransport: { deliver() { throw new Error("otherWriter should not deliver"); } },
      wakeTransport: { deliver() { return { delivered: false, definite_failure: true }; } }
    });
    cleanup.push(() => otherWriter.close());

    // Intercept the exact boundary between flushServerEndpointWakes discovery and dispatchWake reservation.
    const internal = service as unknown as {
      dispatchWake: (r: string, a: string, pinned?: unknown) => Promise<boolean>;
    };
    const realDispatchWake = internal.dispatchWake.bind(service);
    let raced = false;
    let mNewGen = 0;
    const newAddress = `${socketPath}#w1@2`;
    const newSecret = "gen-2-secret-after-discovery";
    internal.dispatchWake = async (r, a, pinned) => {
      if (!raced) {
        raced = true;
        // Second SQLite writer rotates the server endpoint to generation 2 and enqueues a new wake.
        otherWriter.registerNativeWakeEndpoint({
          agent_id: agent,
          room_id: roomId,
          transport: "server",
          address: newAddress,
          secret: newSecret,
          harness_session_id: "harness:native-1",
          host_id: HOST
        });
        mNewGen = otherWriter.sendMessage({
          agent_id: OP,
          room_id: roomId,
          to_agent_id: agent,
          body: "new-gen pending wake"
        }).event_seq;
      }
      return realDispatchWake(r, a, pinned);
    };

    try {
      const flushed = await service.flushServerEndpointWakes({
        endpoint_address: oldAddress,
        delivery_secret: oldSecret
      });
      expect(raced).toBe(true);
      expect(flushed).toBe(0);
    } finally {
      internal.dispatchWake = realDispatchWake;
    }

    // Zero writes occurred for the old flush (neither old nor replacement got a batch),
    // the replacement endpoint still has wake_pending=1 intact, and the pending interrupt was untouched.
    expect(handle.submitted).toHaveLength(1);
    expect(mNewGen).toBeGreaterThan(m2);
    expect(endpoint()).toMatchObject({
      address: newAddress,
      secret: newSecret,
      generation: 2,
      wake_pending: 1,
      awaiting_wait: 0,
      batch_id: null
    });
    expect(service.db.prepare(
      "SELECT COUNT(*) AS count FROM native_delivery_batches WHERE room_id = ? AND agent_id = ? AND acknowledged_at IS NULL"
    ).get(roomId, agent)).toEqual({ count: 0 });
    expect(service.db.prepare(
      "SELECT status FROM interrupt_deliveries WHERE room_id = ? AND agent_id = ? AND event_seq = ?"
    ).get(roomId, agent, m1)).toEqual({ status: "pending" });
  });

  test("daemon skips stale-drain flush when worker becomes held or restart_next before flush runs", async () => {
    const flushCalls: Array<{ endpoint_address: string; delivery_secret: string }> = [];
    const ctx = await setup({
      wrapBridge: (bridge, { store }) => ({
        ...bridge,
        fence(input) {
          try {
            bridge.fence(input);
          } catch (error) {
            store.requestRestart("w1", false, OP, "2026-12-13T14:00:05.000Z");
            throw error;
          }
        },
        async flushServerEndpointWake(input) {
          flushCalls.push(input);
          return bridge.flushServerEndpointWake!(input);
        }
      })
    });
    const { service, store, workerJoins, startWorker, direct, ack, standby, enqueueStaleBatch } = ctx;
    const handle = await startWorker();
    workerJoins(handle);

    const m1 = await direct("first");
    await until(() => handle.submitted.length === 1 && ctx.openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");
    const m2 = service.sendMessage({ agent_id: OP, room_id: ctx.roomId, to_agent_id: ctx.agent, body: "held behind restart" }).event_seq;
    enqueueStaleBatch(handle, "stale-restart", [m1, m2], "stale restart");
    standby();

    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    await until(() => store.auditRows("w1").filter(row => row.action === "intake_refused").length === 1);
    await settle();
    expect(flushCalls).toHaveLength(0);
    expect(handle.submitted).toHaveLength(1);
  });

  test("worker restart cleans dead-generation unfenced batches while keeping managed_written fenced", async () => {
    const { service, store, server, adapter, roomId, socketPath, workerJoins, startWorker, direct, standby, endpoint, openBatches, advance } = await setup();
    const first = await startWorker();
    workerJoins(first);

    // 1. Written batch on generation 1 stays fenced across restart (uncertain, never replayed).
    first.submitOutcome = "written";
    const mWritten = await direct("written on gen1");
    await until(() => first.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
    // 2. Unwritten queued batch on generation 1 arrives while worker is busy.
    const mUnwritten = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: "claude:wk", body: "unwritten gen1" }).event_seq;
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode)
      VALUES ('gen1-unfenced', ?, 'claude:wk', 'harness:native-1', ?, ?, NULL)`)
      .run(roomId, HOST, JSON.stringify([mUnwritten]));

    // Crash gen 1 -> restart into gen 2.
    first.emit({ type: "exited", code: null, signal: "SIGKILL" });
    advance(BOOT_STAGGER_MS + 10_000);
    await server.tick();
    const second = adapter.last;
    expect(second.generation).toBe(2);
    workerJoins(second);

    // Dead gen-1 unfenced batch is gone; managed_written batch remains fenced.
    expect(service.db.prepare("SELECT token FROM native_delivery_batches WHERE token = 'gen1-unfenced'").get()).toBeUndefined();
    expect(service.db.prepare("SELECT delivery_mode FROM native_delivery_batches WHERE delivery_mode = 'managed_written'").get())
      .toEqual({ delivery_mode: "managed_written" });

    // Gen 2 standby + flush delivers ONLY mUnwritten once and never replays mWritten.
    standby();
    expect(endpoint()?.wake_pending).toBe(1);
    expect(await service.flushServerWakes(socketPath)).toBe(1);
    await until(() => second.submitted.length === 1);
    expect(second.submitted[0].text).toContain(`#${mUnwritten} `);
    expect(second.submitted[0].text).not.toContain(`#${mWritten} `);
    expect(await service.flushServerWakes(socketPath)).toBe(0);
    expect(store.worker("w1")?.hold_reason).toBeNull();
  });

  test("concurrent arrival during stale drain delivers every unread event once with zero duplication or loss", async () => {
    let injectedConcurrent = false;
    let mConcurrent = 0;
    const ctx = await setup({
      wrapBridge: (bridge, { service }) => ({
        ...bridge,
        fence(input) {
          try {
            bridge.fence(input);
          } catch (error) {
            if (!injectedConcurrent) {
              injectedConcurrent = true;
              // Simulate a concurrent sender posting a new event mid-drain.
              mConcurrent = service.sendMessage({
                agent_id: OP,
                room_id: ctx.roomId,
                to_agent_id: ctx.agent,
                body: "concurrent arrival mid-drain"
              }).event_seq;
            }
            throw error;
          }
        }
      })
    });
    const { service, workerJoins, startWorker, direct, ack, standby, enqueueStaleBatch } = ctx;
    const handle = await startWorker();
    workerJoins(handle);

    const m1 = await direct("first");
    await until(() => handle.submitted.length === 1 && ctx.openBatches()[0]?.delivery_mode === "managed_written");
    expect(ack(handle.submitted[0].text).status).toBe("acknowledged");

    const m2 = service.sendMessage({ agent_id: OP, room_id: ctx.roomId, to_agent_id: ctx.agent, body: "remaining unread" }).event_seq;
    enqueueStaleBatch(handle, "stale-concurrent-1", [m1, m2], "stale concurrent 1");
    standby();

    handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
    handle.emit({ type: "state", state: "idle" });

    await until(() => handle.submitted.length === 2);
    expect(mConcurrent).toBeGreaterThan(m2);
    const delivered = handle.submitted.slice(1).map(s => s.text).join("\n");
    expect(delivered).toContain(`#${m2} `);
    expect(delivered).toContain(`#${mConcurrent} `);
    expect(delivered).not.toContain(`#${m1} `);
    // Each remaining unread event appears exactly once.
    expect(delivered.match(new RegExp(`#${m2} `, "g"))).toHaveLength(1);
    expect(delivered.match(new RegExp(`#${mConcurrent} `, "g"))).toHaveLength(1);
    await settle();
    expect(handle.submitted).toHaveLength(2);
  });

  test("non-server hook ACK with unrelated unread and standby arm no wake, while batch-scoped ACK stays intact", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-nonserver-f2-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const roomDir = path.join(root, "room");
    fs.mkdirSync(roomDir, { recursive: true });

    let wakeDeliveries = 0;
    const service = new TalkingStickService({
      dataDir: path.join(root, "data"),
      hostId: HOST,
      processLivenessChecker: () => "alive",
      receiverLivenessChecker: () => "gone",
      nativeWakeTransport: {
        deliver() {
          wakeDeliveries += 1;
          return { outcome: "queued" };
        }
      },
      wakeTransport: { deliver() { return { delivered: false, definite_failure: true }; } }
    });
    cleanup.push(() => service.close());

    const roomId = service.joinPath({
      agent_id: OP,
      context_path: roomDir,
      process_metadata: { host_id: HOST, pid: 10, process_started_at: "t", session_kind: "human_chat", display_name: "op" }
    }).room_id;
    const codexAgent = "codex:nonserver";
    service.joinPath({
      agent_id: codexAgent,
      context_path: roomDir,
      process_metadata: {
        host_id: HOST,
        pid: 20,
        process_started_at: "t2",
        session_kind: "harness_cli",
        display_name: "codex",
        harness_name: "codex",
        harness_session_id: "codex-sess-1",
        harness_host_id: HOST,
        harness_pid: 20,
        harness_process_started_at: "t2"
      }
    });
    service.registerNativeWakeEndpoint({
      room_id: roomId,
      agent_id: codexAgent,
      transport: "codex_queue",
      address: "codex-thread-1",
      secret: null,
      harness_session_id: "codex-sess-1",
      host_id: HOST
    });

    const m1 = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: codexAgent, body: "hook batch msg" }).event_seq;
    const m2 = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: codexAgent, body: "unrelated unread" }).event_seq;
    // Clear wake_pending on the non-server endpoint so we test whether hook ACK or standby arms it.
    service.db.prepare(
      "UPDATE member_wake_endpoints SET wake_pending = 0, awaiting_wait = 0, batch_id = NULL WHERE room_id = ? AND agent_id = ?"
    ).run(roomId, codexAgent);

    // Seed a hook batch (no endpoint batch_id) covering m1 only.
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, source)
      VALUES ('hook-batch-1', ?, ?, 'codex-sess-1', ?, ?, 'codex_hook')`)
      .run(roomId, codexAgent, HOST, JSON.stringify([m1]));

    // 1. Hook ACK with unrelated unread (m2) must NOT arm the non-server endpoint or dispatch a wake.
    const acked = service.acknowledgeNativeDelivery({
      token: "hook-batch-1",
      agent_id: codexAgent,
      harness_session_id: "codex-sess-1",
      host_id: HOST
    });
    expect(acked.status).toBe("acknowledged");
    const epAfterHookAck = service.db.prepare(
      "SELECT wake_pending, awaiting_wait, batch_id FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ? AND transport = 'codex_queue'"
    ).get(roomId, codexAgent) as { wake_pending: number; awaiting_wait: number; batch_id: string | null };
    expect(epAfterHookAck).toEqual({ wake_pending: 0, awaiting_wait: 0, batch_id: null });
    await service.flushWakes(roomId, codexAgent);
    expect(wakeDeliveries).toBe(0);

    // 2. registerStandby must NOT arm the non-server endpoint either.
    service.registerStandby({ room_id: roomId, agent_id: codexAgent, transport: "manual" });
    const epAfterStandby = service.db.prepare(
      "SELECT wake_pending, awaiting_wait, batch_id FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ? AND transport = 'codex_queue'"
    ).get(roomId, codexAgent) as { wake_pending: number; awaiting_wait: number; batch_id: string | null };
    expect(epAfterStandby).toEqual({ wake_pending: 0, awaiting_wait: 0, batch_id: null });

    // 3. Batch-scoped non-server ACK still preserves master behavior when batch_id matches.
    const m3 = service.sendMessage({ agent_id: OP, room_id: roomId, to_agent_id: codexAgent, body: "after batch" }).event_seq;
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, source)
      VALUES ('queue-batch-1', ?, ?, 'codex-sess-1', ?, ?, 'native_wake')`)
      .run(roomId, codexAgent, HOST, JSON.stringify([m2]));
    service.db.prepare(`UPDATE member_wake_endpoints
      SET wake_pending = 0, awaiting_wait = 1, batch_id = 'queue-batch-1'
      WHERE room_id = ? AND agent_id = ? AND transport = 'codex_queue'`)
      .run(roomId, codexAgent);
    service.acknowledgeNativeDelivery({
      token: "queue-batch-1",
      agent_id: codexAgent,
      harness_session_id: "codex-sess-1",
      host_id: HOST
    });
    const epAfterBatchAck = service.db.prepare(
      "SELECT wake_pending, awaiting_wait, batch_id, wake_event_seq FROM member_wake_endpoints WHERE room_id = ? AND agent_id = ? AND transport = 'codex_queue'"
    ).get(roomId, codexAgent) as { wake_pending: number; awaiting_wait: number; batch_id: string | null; wake_event_seq: number | null };
    expect(epAfterBatchAck).toEqual({ wake_pending: 1, awaiting_wait: 0, batch_id: null, wake_event_seq: m3 });
  });

  test("steered Codex batch is not fenced out of shared UNFENCED_WAKE_RECEIPT for interrupts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-nonserver-f1-"));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const roomDir = path.join(root, "room");
    fs.mkdirSync(roomDir, { recursive: true });

    const service = new TalkingStickService({
      dataDir: path.join(root, "data"),
      hostId: HOST,
      processLivenessChecker: () => "alive",
      receiverLivenessChecker: () => "gone",
      nativeWakeTransport: { deliver() { return { outcome: "queued" }; } },
      wakeTransport: { deliver() { return { delivered: false, definite_failure: true }; } }
    });
    cleanup.push(() => service.close());

    const roomId = service.joinPath({
      agent_id: OP,
      context_path: roomDir,
      process_metadata: { host_id: HOST, pid: 10, process_started_at: "t", session_kind: "human_chat", display_name: "op" }
    }).room_id;
    const codexAgent = "codex:steered";
    service.joinPath({
      agent_id: codexAgent,
      context_path: roomDir,
      process_metadata: {
        host_id: HOST,
        pid: 21,
        process_started_at: "t3",
        session_kind: "harness_cli",
        display_name: "codex",
        harness_name: "codex",
        harness_session_id: "codex-steer-1",
        harness_host_id: HOST,
        harness_pid: 21,
        harness_process_started_at: "t3"
      }
    });
    service.registerNativeWakeEndpoint({
      room_id: roomId,
      agent_id: codexAgent,
      transport: "codex_queue",
      address: "codex-thread-steer",
      secret: null,
      harness_session_id: "codex-steer-1",
      host_id: HOST
    });

    const m1 = service.sendMessage({
      agent_id: OP,
      room_id: roomId,
      to_agent_id: codexAgent,
      body: "urgent steered note",
      delivery_hint: "interrupt"
    }).event_seq;
    // Mark m1 inside an open 'steered' batch (non-server Codex steer mode).
    service.db.prepare(`INSERT INTO native_delivery_batches
      (token, room_id, agent_id, harness_session_id, host_id, event_seqs_json, delivery_mode)
      VALUES ('steered-batch-1', ?, ?, 'codex-steer-1', ?, ?, 'steered')`)
      .run(roomId, codexAgent, HOST, JSON.stringify([m1]));
    service.db.prepare(
      "UPDATE interrupt_deliveries SET status = 'pending', error = NULL WHERE room_id = ? AND agent_id = ? AND event_seq = ?"
    ).run(roomId, codexAgent, m1);

    await service.flushWakes(roomId, codexAgent);
    const interrupt = service.db.prepare(
      "SELECT status, error FROM interrupt_deliveries WHERE room_id = ? AND agent_id = ? AND event_seq = ?"
    ).get(roomId, codexAgent, m1) as { status: string; error: string | null };
    expect(interrupt).toEqual({ status: "queued", error: null });
  });
});

test("busy ACP worker sees five journalled envelopes, two outstanding after audit, one after verified full tool output", async () => {
  const { workerJoins, startWorker, direct, ack, standby, store, openBatches, advance, service, roomId, agent, unreadSeqs } =
    await setup({ harness: "antigravity" });
  const handle = await startWorker();
  workerJoins(handle);
  const first = await direct("long task");
  await until(() => handle.submitted.length === 1 && openBatches()[0]?.delivery_mode === "managed_written");
  ack(handle.submitted[0].text);
  const read = (after: number) => service.waitForEvents({
    room_id: roomId, agent_id: agent, after_event_seq: after, event_type: "message_sent",
    target_agent_id: "self", max_wait_ms: 0
  });
  const snapshot = () => readServerWorkers(store.db, Date.now(), service.db)[0];
  for (let i = 0; i < 3; i++) {
    standby();
    await direct("consumed " + i);
  }
  const cursor = (await read(first)).cursor_event_seq;
  expect(unreadSeqs()).toEqual([]);
  advance(30_000);
  standby();
  const earlier = await direct("still pending");
  const oldest = store.db.prepare<[], { at: string }>("SELECT MAX(created_at) at FROM inputs").get()!.at;
  advance(10_000);
  standby();
  const urgent = await direct("check now");
  advance(41_000);
  const audit = service.getRoomEventsView({ room_id: roomId, agent_id: agent, after_event_seq: cursor, include_all: true });
  expect(audit.events.some(event => event.event_seq === urgent)).toBe(true);
  service.sendMessage({ room_id: roomId, agent_id: agent, to_agent_id: OP, body: "answered" });
  expect(unreadSeqs()).toEqual([earlier, urgent]);
  expect(snapshot()).toMatchObject({ queued_inputs: 5, outstanding_inputs: 2, oldest_outstanding_at: oldest });
  handle.emit({ type: "turn_started", native_turn_id: "t1" });
  const rows = service.pendingWorkerMessages(roomId, agent, earlier);
  expect(rows.map(e => e.event_seq)).toEqual([urgent]);
  const ctx = { endpoint: handle.spec.server_env!.TT_SERVER_ENDPOINT!, secret: handle.spec.server_env!.TT_SERVER_TOKEN!,
    session: "harness:native-1", turn: turnDigest("t1") };
  const large = { ...rows[0], payload: { ...rows[0].payload!, body: "x".repeat(8192) } };
  const bounded = JSON.parse(renderWorkerView(roomId, agent, earlier, [large], ctx));
  expect(bounded).toMatchObject({ after: earlier, more: false, events: [{ event_seq: urgent, payload: {
    body_bytes: 8192, body_truncated: true, read_command: `tt msg read ${urgent} --in ${roomId} --output <file>`
  } }] });
  expect(large.payload.body.startsWith(bounded.events[0].payload.body.replace(/…$/, ""))).toBe(true);
  const frame = renderWorkerView(roomId, agent, earlier, rows, ctx);
  const command = "tt events --read --after " + earlier + " --json";
  const observe = (output: string, cmd = command, status = "completed") => {
    const observer = new ReadObserver();
    observer.observe({ sessionUpdate: "tool_call", toolCallId: "r", rawInput: { command: cmd } }, true);
    const result = observer.observe({ sessionUpdate: "tool_call_update", toolCallId: "r", status,
      content: [{ type: "content", content: { type: "text", text: output } }] }, false);
    if (result) handle.emit({ type: "activity", native_turn_id: "t1", kind: "tool_ended", read: result });
  };
  observe(frame, command + " | cat");
  observe(frame, command, "failed");
  observe(frame.slice(0, -1));
  observe(frame.replace("check now", "edited"));
  for (const change of [{ session: "harness:other" }, { secret: "other" }, { endpoint: "other" }, { turn: turnDigest("previous") }]) {
    observe(renderWorkerView(roomId, agent, earlier, rows, { ...ctx, ...change }));
  }
  expect(unreadSeqs()).toEqual([earlier, urgent]);
  observe(frame);
  observe(frame);
  expect(store.db.prepare("SELECT COUNT(*) AS n FROM worker_read_proofs").get()).toMatchObject({ n: 1 });
  expect(service.acceptWorkerView({ frame, after: earlier }, ctx)).toBe(false);
  expect(unreadSeqs()).toEqual([earlier]);
  expect(snapshot()).toMatchObject({ queued_inputs: 5, outstanding_inputs: 1, oldest_outstanding_at: oldest });
  expect(handle.submitted).toHaveLength(1);
  standby();
  const late = await direct("late arrival");
  handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
  handle.emit({ type: "state", state: "idle" });
  await until(() => handle.submitted.length === 2);
  expect(handle.submitted[1].text).toContain(`#${earlier} `);
  ack(handle.submitted[1].text);
  standby();
  handle.emit({ type: "turn_completed", native_turn_id: "t2", outcome: "success" });
  handle.emit({ type: "state", state: "idle" });
  await until(() => handle.submitted.length === 3);
  expect(handle.submitted[2].text).toContain(`#${late} `);
  expect(handle.submitted.slice(1).map(x => x.text).join("")).not.toContain("check now");
  ack(handle.submitted[2].text);
  standby();
  handle.emit({ type: "turn_completed", native_turn_id: "t3", outcome: "success" });
  handle.emit({ type: "state", state: "idle" });
  await settle();
  expect(handle.submitted).toHaveLength(3);
  expect(unreadSeqs()).toEqual([]);
});

test.each([false, true])("mixed busy batch delivers remainder in order (later arrival %s)", async (later) => {
  const ctx = await setup({ harness: "antigravity" });
  const { service, workerJoins, startWorker, direct, ack, standby, roomId, agent, enqueueStaleBatch, unreadSeqs } = ctx;
  const handle = await startWorker();
  workerJoins(handle);
  await direct("initial");
  await until(() => handle.submitted.length === 1 && ctx.openBatches()[0]?.delivery_mode === "managed_written");
  ack(handle.submitted[0].text);
  const send = (body: string) => service.sendMessage({ room_id: roomId, agent_id: OP, to_agent_id: agent, body }).event_seq;
  const pending = send("pending one");
  const viewed = send("viewed two");
  enqueueStaleBatch(handle, "mixed", [pending, viewed], "stale mixed");
  await service.waitForEvents({ room_id: roomId, agent_id: agent, target_agent_id: "self",
    event_type: "message_sent", after_event_seq: pending, max_wait_ms: 0 });
  expect(unreadSeqs()).toEqual([pending]);
  standby();
  if (later) await direct("later three");
  handle.emit({ type: "turn_completed", native_turn_id: "t1", outcome: "success" });
  handle.emit({ type: "state", state: "idle" });
  await until(() => handle.submitted.length === 2);
  expect(handle.submitted[1].text).toContain("pending one");
  expect(handle.submitted[1].text).not.toContain("viewed two");
  expect(handle.submitted[1].text).toContain("tt ack mixed");
  expect(ack(handle.submitted[1].text).event_seqs).toEqual([pending]);
  expect(service.db.prepare<[string,string,number], { acknowledged_at: string | null }>("SELECT acknowledged_at FROM native_event_receipts WHERE room_id = ? AND agent_id = ? AND event_seq = ?")
    .get(roomId, agent, viewed)?.acknowledged_at).toBeNull();
  standby();
  handle.emit({ type: "turn_completed", native_turn_id: "t2", outcome: "success" });
  handle.emit({ type: "state", state: "idle" });
  if (later) {
    await until(() => handle.submitted.length === 3);
    expect(handle.submitted[2].text).toContain("later three");
    ack(handle.submitted[2].text);
  }
  await settle();
  expect(handle.submitted).toHaveLength(later ? 3 : 2);
  expect(unreadSeqs()).toEqual([]);
});

test("receipt projection retains unknown, mismatched, direct and potentially written work", async () => {
  const ctx = await setup({ harness: "antigravity" });
  const { service, workerJoins, startWorker, direct, ack, standby, roomId, agent, store } = ctx;
  const handle = await startWorker();
  workerJoins(handle);
  const first = await direct("initial");
  await until(() => handle.submitted.length === 1 && ctx.openBatches()[0]?.delivery_mode === "managed_written");
  ack(handle.submitted[0].text);
  standby();
  const seq = await direct("seen");
  await service.waitForEvents({ room_id: roomId, agent_id: agent, target_agent_id: "self",
    event_type: "message_sent", after_event_seq: first, max_wait_ms: 0 });
  const snapshot = () => readServerWorkers(store.db, Date.now(), service.db)[0];
  expect(snapshot()).toMatchObject({ queued_inputs: 1, outstanding_inputs: 0, oldest_outstanding_at: null });
  const token = ctx.openBatches()[0].token;
  for (const change of ["harness_session_id = 'other'", "host_id = 'other'", "delivery_mode = 'managed_writing'",
    "delivery_mode = 'managed_written'", "delivery_mode = 'uncertain'", "event_seqs_json = '[]'",
    "event_seqs_json = '[9999999]'"]) {
    service.db.exec("SAVEPOINT probe");
    service.db.prepare(`UPDATE native_delivery_batches SET ${change} WHERE token = ?`).run(token);
    expect(snapshot().outstanding_inputs, change).toBe(1);
    service.db.exec("ROLLBACK TO probe; RELEASE probe");
  }
  service.db.prepare("DELETE FROM native_event_receipts WHERE room_id = ? AND agent_id = ? AND event_seq = ?")
    .run(roomId, agent, seq);
  expect(snapshot().outstanding_inputs).toBe(1);
  store.journalInput({ input_id: "local", worker_id: "w1", generation: handle.generation,
    mode: "start_turn", source: "operator", created_at: "2026-12-13T14:01:00.000Z" });
  store.updateInput("local", "w1", handle.generation, "queued", "2026-12-13T14:01:00.000Z");
  expect(snapshot()).toMatchObject({ queued_inputs: 2, outstanding_inputs: 2 });
});

test("a concurrent write, uncertain claim or generation change beats the full read", async () => {
  const { service, workerJoins, startWorker, roomId, agent, unreadSeqs, enqueueStaleBatch } =
    await setup({ harness: "antigravity" });
  const handle = await startWorker();
  workerJoins(handle);
  handle.emit({ type: "turn_started", native_turn_id: "busy" });
  const send = (body: string) => service.sendMessage({ room_id: roomId, agent_id: OP, to_agent_id: agent, body }).event_seq;
  const a = send("one");
  const b = send("two");
  enqueueStaleBatch(handle, "competing", [a], "queued one");
  const ctx = { endpoint: handle.spec.server_env!.TT_SERVER_ENDPOINT!, secret: handle.spec.server_env!.TT_SERVER_TOKEN!,
    session: "harness:native-1", turn: turnDigest("busy") };
  const events = service.pendingWorkerMessages(roomId, agent, 0);
  const frame = renderWorkerView(roomId, agent, 0, events, ctx);
  for (const mode of ["managed_writing", "managed_written", "codex_queue_held", "uncertain", "recovery_uncertain"]) {
    service.db.prepare("UPDATE native_delivery_batches SET delivery_mode=? WHERE token='competing'").run(mode);
    expect(service.acceptWorkerView({ after: 0, frame }, ctx)).toBe(false);
    expect(service.pendingWorkerMessages(roomId, agent, 0).map(row => row.event_seq)).toEqual([b]);
    expect(unreadSeqs()).toEqual([a, b]);
  }
  service.db.prepare("UPDATE native_delivery_batches SET delivery_mode=NULL WHERE token='competing'").run();
  service.db.prepare("UPDATE member_wake_endpoints SET address='new' WHERE agent_id=?").run(agent);
  expect(service.acceptWorkerView({ after: 0, frame }, ctx)).toBe(false);
  expect(unreadSeqs()).toEqual([a, b]);
});
