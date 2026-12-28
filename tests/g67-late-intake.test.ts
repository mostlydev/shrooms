import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickCommands, TalkingStickService, createSystemNativeWakeTransport, type ProcessMetadata } from "../src/index.js";
import { Server } from "../src/server/daemon.js";
import { startIntakeServer, type IntakeAnswer, type IntakeMessage } from "../src/server/intake.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

// The server can take an envelope after its sender stopped waiting, for example
// when a loaded host stalls it. What the sender then shows must be settled from
// the server's journal, never by sending again.

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const HOST = "test-host";
const OP = "human:op:chat:1";
const SENDER_WAIT_MS = 80;

async function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g67-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const service = new TalkingStickService({ dataDir, hostId: HOST, processLivenessChecker: () => "alive", receiverLivenessChecker: () => "gone",
    nativeWakeTransport: createSystemNativeWakeTransport({ timeout_ms: SENDER_WAIT_MS }) });
  cleanup.push(() => service.close());
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => store.close());
  const socketPath = path.join(dataDir, "sv", "c.sock");
  const adapter = new FakeAdapter("claude");
  const daemon = (processLiveness: "gone" | "unknown") => new Server({ store, adapters: { claude: adapter },
    processLiveness: () => processLiveness, bridge: createRoomBridge(service, { dataDir, hostId: HOST }), socketPath });
  const server = daemon("gone");
  // How the server treats the next envelope; the default answers at once.
  const intake = { accept: async (message: IntakeMessage): Promise<IntakeAnswer> => server.acceptIntake(message) };
  const listener = await startIntakeServer(socketPath, (message) => intake.accept(message));
  cleanup.push(() => listener.close());
  server.reconcileStartup();
  const roomId = service.joinPath({ agent_id: OP, context_path: project,
    process_metadata: { host_id: HOST, pid: 10, process_started_at: "t", session_kind: "human_chat", display_name: "op" } }).room_id;
  store.addWorker({ worker_id: "w1", harness: "claude", cwd: project, permissions: { harness: "claude", mode: "default" }, env: [] }, OP, "t");
  const start = async () => {
    await server.tick();
    const handle = adapter.last;
    handle.emit({ type: "session", session_id: "native-1" });
    const metadata: ProcessMetadata = { host_id: HOST, pid: handle.pid, process_started_at: handle.processStartedAt,
      session_kind: "harness_cli", display_name: "claude", harness_name: "claude", harness_session_id: "harness:native-1",
      harness_host_id: HOST, harness_pid: handle.pid, harness_process_started_at: handle.processStartedAt };
    service.joinPath({ agent_id: "claude:wk", context_path: project, process_metadata: metadata, recover: true });
    new TalkingStickCommands(service).registerNativeWakeEndpoints({ agent_id: "claude:wk", process_metadata: metadata },
      { room_id: roomId, env: handle.spec.server_env ?? {}, host_id: HOST });
    // A long turn is under way, as on the liaison that prompted this.
    handle.emit({ type: "turn_started", native_turn_id: "long" });
    return handle;
  };
  const send = (body: string) => service.sendMessageAndWake({ agent_id: OP, room_id: roomId, to_agent_id: "claude:wk", body });
  const shown = () => service.db.prepare(
    "SELECT last_status, last_error, last_error_detail, awaiting_wait FROM member_wake_endpoints WHERE agent_id = 'claude:wk'").get();
  const envelopes = () => store.db.prepare("SELECT state FROM inputs WHERE source = 'tt_envelope'").all();
  const restarted = () => { const next = daemon("unknown"); next.reconcileStartup(); return next; };
  return { restarted, service, store, server, adapter, intake, start, send, shown, envelopes, root };
}

const UNCERTAIN = { last_status: "ambiguous", last_error_detail: "write:timeout", awaiting_wait: 1 };
const QUEUED = { last_status: "queued", last_error: null, last_error_detail: null, awaiting_wait: 1 };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("an envelope journalled after its sender gave up", () => {
  test("is shown as queued once the server has it, and is delivered once when the turn ends", async () => {
    const t = await setup();
    const handle = await t.start();
    t.intake.accept = async (message) => { await pause(SENDER_WAIT_MS * 3); return t.server.acceptIntake(message); };
    await t.send("status please");
    expect(t.shown()).toMatchObject(UNCERTAIN);
    expect(t.envelopes()).toEqual([]);
    await expect.poll(t.shown).toEqual(QUEUED);
    expect(t.envelopes()).toEqual([{ state: "journalled" }]);
    expect(handle.submitted).toHaveLength(0);
    handle.emit({ type: "turn_completed", native_turn_id: "long", outcome: "success" });
    await expect.poll(() => handle.submitted.length).toBe(1);
    expect(handle.submitted[0].text).toContain("status please");
    await pause(50);
    expect(handle.submitted).toHaveLength(1);
  });

  test("whose answer alone was lost is settled by the next pass", async () => {
    const t = await setup();
    await t.start();
    t.intake.accept = (message) => { t.server.acceptIntake(message); return new Promise(() => {}); };
    await t.send("status please");
    expect(t.shown()).toMatchObject(UNCERTAIN);
    expect(t.server.confirmIntake()).toBe(1);
    expect(t.shown()).toEqual(QUEUED);
    expect(t.server.confirmIntake()).toBe(0);
    expect(t.envelopes()).toHaveLength(1);
  });

  test("no longer leaves the member showing a failed wake", async () => {
    const t = await setup();
    await t.start();
    t.intake.accept = (message) => { t.server.acceptIntake(message); return new Promise(() => {}); };
    await t.send("status please");
    const error = () => (t.service.db.prepare("SELECT standby_last_error FROM room_members WHERE agent_id = 'claude:wk'")
      .get() as { standby_last_error: string | null }).standby_last_error;
    expect(error()).toBe("wake_delivery_failed");
    // Another route's own failure is not this batch's to clear.
    t.service.db.prepare(`INSERT INTO member_wake_endpoints (room_id, agent_id, transport, address, harness_session_id, host_id,
      generation, recorded_at, last_status) SELECT room_id, agent_id, 'cmux', 'other', harness_session_id, host_id, 1, recorded_at, 'failed'
      FROM member_wake_endpoints WHERE agent_id = 'claude:wk'`).run();
    const other = t.service.db.prepare("DELETE FROM member_wake_endpoints WHERE transport = 'cmux'");
    const again = t.service.db.prepare("UPDATE member_wake_endpoints SET last_status = 'ambiguous' WHERE transport = 'server'");
    expect(t.server.confirmIntake()).toBe(1);
    expect(error()).toBe("wake_delivery_failed");
    other.run();
    again.run();
    expect(t.server.confirmIntake()).toBe(1);
    expect(error()).toBeNull();
  });

  test("stays uncertain on a restarted server that does not hold the worker", async () => {
    const t = await setup();
    await t.start();
    t.intake.accept = (message) => { t.server.acceptIntake(message); return new Promise(() => {}); };
    await t.send("status please");
    const replacement = t.restarted();
    expect(replacement.confirmIntake()).toBe(0);
    expect(t.shown()).toMatchObject(UNCERTAIN);
  });

  test("stays uncertain when the server has no record of it, and is not sent again", async () => {
    const t = await setup();
    const handle = await t.start();
    let seen = 0;
    t.intake.accept = () => { seen++; return new Promise(() => {}); };
    await t.send("status please");
    expect(t.server.confirmIntake()).toBe(0);
    expect(t.shown()).toMatchObject(UNCERTAIN);
    await t.server.tick();
    await t.service.flushWakes();
    expect(seen).toBe(1);
    expect(handle.submitted).toHaveLength(0);
  });

  test.each([
    ["its generation has ended", (t: Awaited<ReturnType<typeof setup>>) => t.store.endGeneration("w1", 1, "t", {})],
    ["the token is not the one that generation was given", (t: Awaited<ReturnType<typeof setup>>) =>
      t.store.db.prepare("UPDATE generations SET delivery_token_hash = 'other'").run()],
    ["the record belongs to another worker", (t: Awaited<ReturnType<typeof setup>>) =>
      t.store.db.prepare("UPDATE inputs SET worker_id = 'w2'").run()],
    ["the record is not a room envelope", (t: Awaited<ReturnType<typeof setup>>) =>
      t.store.db.prepare("UPDATE inputs SET source = 'operator'").run()]
  ])("stays uncertain when %s", async (_name, change) => {
    const t = await setup();
    await t.start();
    t.intake.accept = (message) => { t.server.acceptIntake(message); return new Promise(() => {}); };
    await t.send("status please");
    change(t);
    expect(t.server.confirmIntake()).toBe(0);
    expect(t.shown()).toMatchObject(UNCERTAIN);
  });
});

test.skipIf(process.platform === "win32")("the idle-room check starts no process, however many rooms and workers there are", async () => {
  const t = await setup();
  await t.start();
  for (let i = 0; i < 4; i++) {
    const cwd = path.join(t.root, `other-${i}`);
    fs.mkdirSync(cwd);
    const room = t.service.joinPath({ agent_id: OP, context_path: cwd,
      process_metadata: { host_id: HOST, pid: 10, process_started_at: "t", session_kind: "human_chat", display_name: "op" } }).room_id;
    t.service.addGoal({ room_id: room, agent_id: OP, brief: "work", completion_criterion: "done" });
    for (let n = 0; n < 5; n++) {
      t.store.addWorker({ worker_id: `o${i}-${n}`, harness: "claude", cwd, permissions: { harness: "claude", mode: "default" }, env: [] }, OP, "t");
      t.store.setDesired(`o${i}-${n}`, "stopped", OP, "t");
    }
  }
  expect(t.service.listIdleWatchRooms()).toHaveLength(4);
  const bin = path.join(t.root, "bin");
  const log = path.join(t.root, "git.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho x >> '${log}'\nexit 1\n`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try { await t.server.checkIdleRooms(); } finally { process.env.PATH = PATH; }
  expect(fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").length - 1 : 0).toBe(0);
});

describe("a message whose turn was cut short", () => {
  const counts = (t: Awaited<ReturnType<typeof setup>>) => {
    const [{ uncertain_inputs, received_unfinished_inputs }] = readServerWorkers(t.store.db);
    return [uncertain_inputs, received_unfinished_inputs];
  };
  // The envelope starts a turn; the worker's process then dies before the turn ends.
  const interrupted = async (acknowledge: boolean) => {
    const t = await setup();
    t.intake.accept = async (message) => t.server.acceptIntake(message);
    const handle = await t.start();
    handle.emit({ type: "turn_completed", native_turn_id: "long", outcome: "success" });
    await t.send("deploy please");
    await expect.poll(() => handle.submitted.length).toBe(1);
    const ack = () => t.service.acknowledgeNativeDelivery({ agent_id: "claude:wk", harness_session_id: "harness:native-1", host_id: HOST,
      token: /ack: tt ack (\S+)/.exec(handle.submitted[0]!.text)![1]! });
    if (acknowledge) ack();
    handle.emit({ type: "exited", code: 1, signal: null });
    await expect.poll(t.envelopes).toEqual([{ state: "uncertain" }]);
    return { t, handle, ack };
  };

  test("reads as received, not uncertain, once the worker had acknowledged it, and keeps its unknown outcome", async () => {
    const { t, handle } = await interrupted(true);
    expect(counts(t)).toEqual([1, 0]);
    await t.server.tick();
    expect(counts(t)).toEqual([0, 1]);
    expect(t.envelopes()).toEqual([{ state: "uncertain" }]);
    expect(handle.submitted).toHaveLength(1);
  });

  test("stays uncertain without an acknowledgement, and settles on a late one", async () => {
    const { t, ack } = await interrupted(false);
    await t.server.tick();
    expect(counts(t)).toEqual([1, 0]);
    ack();
    await t.server.tick();
    expect(counts(t)).toEqual([0, 1]);
  });

  test("settles on a receipt however old the message is", async () => {
    const { t, ack } = await interrupted(false);
    t.store.db.prepare("UPDATE inputs SET updated_at = '2026-01-01T00:00:00.000Z' WHERE state = 'uncertain'").run();
    ack();
    await t.server.tick();
    expect(counts(t)).toEqual([0, 1]);
  });

  test("stays listed until a later turn of real work succeeds", async () => {
    const { t } = await interrupted(true);
    await t.server.tick();
    const later = new Date(Date.now() + 60_000).toISOString();
    const turn = (id: string, source: string, outcome: "success" | "error" | "interrupted") => {
      t.store.journalInput({ input_id: id, worker_id: "w1", generation: 1, mode: "start_turn", source, batch_token: null, created_at: later });
      t.store.updateInput(id, "w1", 1, "accepted", later, id);
      t.store.completeTurn("w1", 1, id, outcome, later);
      return counts(t);
    };
    expect(turn("startup", "bootstrap", "success")).toEqual([0, 1]);
    expect(turn("reminder", "ack_reminder", "success")).toEqual([0, 1]);
    expect(turn("stopped", "steer", "interrupted")).toEqual([0, 1]);
    expect(turn("failed", "steer", "error")).toEqual([0, 1]);
    expect(turn("worked", "steer", "success")).toEqual([0, 0]);
  });
});
