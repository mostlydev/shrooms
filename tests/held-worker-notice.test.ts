import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickService, type NativeWakeRequest, type VisitorReturnAddressInput } from "../src/index.js";
import { openSqlite } from "../src/sqlite.js";
import { ServerStore, serverDatabasePath, type HoldReason } from "../src/server/state.js";
import { Server } from "../src/server/daemon.js";
import { AuthModeError, type WorkerSpec } from "../src/server/adapter.js";
import { createRoomBridge, heldWorkerNoticeText, type RoomBridge } from "../src/server/room-bridge.js";
import { formatChatEvent } from "../src/cli/chat-format.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

// Identities are pinned so the suite does not depend on the harness running it.
const HOST = "fixture-host";
const MEMBER = "codex:member";
const OPERATOR = "human:operator";
const KEEPER = "codex:keeper";
const OTHER_KEEPER = "codex:other";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function setup(options: { now?: () => Date; keeperLiveness?: () => "alive" | "gone" | "unknown" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-held-notice-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, "data");
  const folder = (name: string) => {
    fs.mkdirSync(path.join(dir, name));
    return fs.realpathSync(path.join(dir, name));
  };
  const workspace = folder("room");
  const otherWorkspace = folder("other");
  const requests: NativeWakeRequest[] = [];
  const service = new TalkingStickService({ dataDir, hostId: HOST,
    processLivenessChecker: () => options.keeperLiveness?.() ?? "alive", ...(options.now ? { now: options.now } : {}),
    nativeWakeTransport: { deliver: (request) => {
      if (request.transport === "codex_queue" && !request.on_queue?.()) return { outcome: "failed", error: "not_admitted" };
      requests.push(request);
      return { outcome: "queued" };
    } } });
  cleanup.push(() => service.close());
  const roomId = service.joinPath({ agent_id: MEMBER, context_path: workspace }).room_id;
  const otherRoomId = service.joinPath({ agent_id: MEMBER, context_path: otherWorkspace }).room_id;
  const endpoint = (name: string): VisitorReturnAddressInput => ({
    transport: "codex_queue", address: name, secret: null, harness_session_id: `harness:${name}`, host_id: HOST,
    pid: 4000 + name.length, process_started_at: "exact start"
  });
  const keeper = (alias: string, agent: string, room: string) => {
    service.registerKeeper({ alias, agent_id: agent, endpoint: endpoint(alias) });
    service.setRoomKeeper({ room_id: room, agent_id: OPERATOR, alias });
  };
  const store = new ServerStore(serverDatabasePath(path.join(dir, "server")));
  cleanup.push(() => store.close());
  const adapter = new FakeAdapter("claude");
  const realBridge = createRoomBridge(service, { dataDir, hostId: HOST });
  const make = (bridge: RoomBridge = realBridge, s = store) => {
    const server = new Server({ store: s, adapters: { claude: adapter }, processLiveness: () => "gone", bridge,
      now: () => new Date("2026-11-29T09:00:00.000Z") });
    server.reconcileStartup();
    return server;
  };
  const spec = (id: string, cwd = workspace): WorkerSpec => ({ worker_id: id, harness: "claude", cwd,
    permissions: { harness: "claude", mode: "default" }, env: [{ name: "PATH", from: "inherit" }] });
  const held = (id: string, reason: HoldReason, cwd = workspace) => {
    store.addWorker(spec(id, cwd), "human:op", "t");
    store.hold(id, reason, "t");
  };
  const generation = (id: string, n: number) => store.recordGeneration({ worker_id: id, generation: n, pid: 100 + n,
    process_started_at: `start-${n}`, pgid: 100 + n, session_id: null, state: "dead", started_at: "t" });
  const notices = () => service.db.prepare<[], { worker_id: string; generation: number; hold_reason: string; room_id: string; event_seq: number }>(
    "SELECT worker_id, generation, hold_reason, room_id, event_seq FROM keeper_worker_notices ORDER BY event_seq").all();
  const events = (room = roomId) => service.db.prepare<[string], { event_seq: number; payload_json: string }>(
    "SELECT event_seq, payload_json FROM room_events WHERE room_id = ? AND event_type = 'worker_held' ORDER BY event_seq").all(room);
  const deliveries = () => service.db.prepare<[], { event_seq: number; status: string; inbox_id: string; room_id: string }>(
    "SELECT event_seq, status, inbox_id, room_id FROM keeper_deliveries ORDER BY event_seq").all();
  return { dir, dataDir, workspace, otherWorkspace, service, roomId, otherRoomId, requests, keeper, store, adapter,
    realBridge, make, spec, held, generation, notices, events, deliveries };
}

describe("held-worker keeper notices", () => {
  test("reserves, records and enqueues once, and the keeper receives the remedy", async () => {
    const f = setup();
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", "bootstrap_failed");
    f.generation("w1", 3);
    const server = f.make();
    expect(await server.noticeHolds()).toBe(1);
    for (let index = 0; index < 5; index++) {
      await server.tick();
      expect(await server.noticeHolds()).toBe(0);
    }
    expect(f.notices()).toEqual([{ worker_id: "w1", generation: 3, hold_reason: "bootstrap_failed", room_id: f.roomId,
      event_seq: f.events()[0].event_seq }]);
    expect(f.events()).toHaveLength(1);
    expect(f.deliveries()).toMatchObject([{ event_seq: f.events()[0].event_seq, status: "queued", room_id: f.roomId }]);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].address).toBe("alpha");
    expect(f.requests[0].text).toContain(`Server worker w1 is held (bootstrap_failed, generation 3) in ${f.workspace}. ` +
      "Next: tt server restart w1 --fresh");
    expect(f.requests[0].text).toContain("worker_held server");
  });

  test("a new server over the same stores does not repeat a notice", async () => {
    const f = setup();
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", "resume_failed");
    expect(await f.make().noticeHolds()).toBe(1);
    const reopened = new ServerStore(serverDatabasePath(path.join(f.dir, "server")));
    cleanup.push(() => reopened.close());
    const restarted = f.make(createRoomBridge(f.service, { dataDir: f.dataDir, hostId: HOST }), reopened);
    await restarted.tick();
    expect(await restarted.noticeHolds()).toBe(0);
    expect(f.events()).toHaveLength(1);
    expect(f.requests).toHaveLength(1);
  });

  test("a different reason or a new generation is a new notice; the same hold coming back is not", async () => {
    const f = setup();
    f.held("w1", "crash_loop");
    f.generation("w1", 1);
    const server = f.make();
    expect(await server.noticeHolds()).toBe(1);
    f.store.releaseHold("w1", "crash_loop", "t");
    f.store.hold("w1", "crash_loop", "t");
    expect(await server.noticeHolds()).toBe(0);
    f.store.hold("w1", "deny_undelivered", "t");
    expect(await server.noticeHolds()).toBe(1);
    f.generation("w1", 2);
    f.store.hold("w1", "crash_loop", "t");
    expect(await server.noticeHolds()).toBe(1);
    expect(f.notices().map(row => [row.generation, row.hold_reason])).toEqual([
      [1, "crash_loop"], [1, "deny_undelivered"], [2, "crash_loop"]]);
  });

  test("a worker that never started a generation is keyed as generation 0", async () => {
    const f = setup();
    f.held("w1", "folder_missing");
    expect(await f.make().noticeHolds()).toBe(1);
    expect(f.notices()).toMatchObject([{ worker_id: "w1", generation: 0, hold_reason: "folder_missing" }]);
    expect(JSON.parse(f.events()[0].payload_json).body).toContain("(folder_missing, never started)");
  });

  test("a hold the daemon sets during a tick is announced by the next notice pass", async () => {
    const f = setup();
    f.keeper("alpha", KEEPER, f.roomId);
    f.store.addWorker(f.spec("w1"), "human:op", "t");
    f.adapter.failStartWith = () => new AuthModeError("wrong_auth_mode", "signed in with an API key");
    const server = f.make();
    await server.tick();
    expect(f.store.worker("w1")?.hold_reason).toBe("wrong_auth_mode");
    expect(await server.noticeHolds()).toBe(1);
    expect(f.requests[0].text).toContain("Server worker w1 is held (wrong_auth_mode, generation 1)");
    expect(f.requests[0].text).toContain("Next: sign in to claude with a subscription (not an API key or another provider); after signing in, run tt server resume w1");
  });

  test("reserve and enqueue are one transaction: a failed enqueue leaves nothing, and the next pass delivers", async () => {
    const f = setup();
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", "bootstrap_failed");
    const server = f.make();
    f.service.db.exec(`CREATE TEMP TRIGGER fail_keeper_enqueue BEFORE INSERT ON keeper_deliveries
      BEGIN SELECT RAISE(ABORT, 'simulated enqueue failure'); END;`);
    await expect(server.noticeHolds()).rejects.toThrow("simulated enqueue failure");
    expect(f.notices()).toEqual([]);
    expect(f.events()).toEqual([]);
    expect(f.deliveries()).toEqual([]);
    f.service.db.exec("DROP TRIGGER fail_keeper_enqueue");
    expect(await server.noticeHolds()).toBe(1);
    expect(f.requests).toHaveLength(1);
  });

  test("a busy room database delays the notice, not reconciliation", async () => {
    const f = setup();
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", "bootstrap_failed");
    f.store.addWorker(f.spec("w2"), "human:op", "t");
    const server = f.make();
    f.service.db.pragma("busy_timeout = 20");
    const other = openSqlite(path.join(f.dataDir, "rooms.sqlite"));
    cleanup.push(() => other.close());
    other.exec("BEGIN IMMEDIATE");
    await server.tick();
    expect(f.adapter.handles.map(handle => handle.spec.worker_id)).toEqual(["w2"]);
    await expect(server.noticeHolds()).rejects.toThrow(/busy|locked/i);
    other.exec("ROLLBACK");
    expect(f.notices()).toEqual([]);
    expect(await server.noticeHolds()).toBe(1);
    expect(f.requests).toHaveLength(1);
  });

  test("a throwing notice path never stops tick work", async () => {
    const f = setup();
    f.held("w1", "bootstrap_failed");
    f.store.addWorker(f.spec("w2"), "human:op", "t");
    const broken: RoomBridge = { fence() {}, recover: () => ({ recovered: [], refused: [] }), sessionStarted() {},
      lostSessions: () => [], isEnrolled: () => true, noticeHold: () => { throw new Error("room bridge down"); } };
    const server = f.make(broken);
    await expect(server.noticeHolds()).rejects.toThrow("room bridge down");
    await server.tick();
    expect(f.adapter.handles.map(handle => handle.spec.worker_id)).toEqual(["w2"]);
  });

  test("without a designated keeper the notice is recorded in the room only", async () => {
    const f = setup();
    f.held("w1", "resume_failed");
    const server = f.make();
    expect(await server.noticeHolds()).toBe(1);
    expect(await server.noticeHolds()).toBe(0);
    expect(f.events()).toHaveLength(1);
    expect(f.deliveries()).toEqual([]);
    expect(f.requests).toEqual([]);
    const [event] = f.service.getRecentRoomEvents({ room_id: f.roomId, limit: 5, event_types: ["worker_held"] });
    const line = formatChatEvent(event, { color: false, now: new Date(event.created_at), name_of: (id) => id,
      self_agent_id: OPERATOR, show_turn_events: false });
    expect(line).toContain(`· Server worker w1 is held (resume_failed, never started) in ${f.workspace}. ` +
      "Next: tt server restart w1 --fresh · /who");
    expect(line?.split("\n")).toHaveLength(1);
  });

  test("a keeper designated for a different room is not notified", async () => {
    const f = setup();
    f.keeper("other", OTHER_KEEPER, f.otherRoomId);
    f.held("w1", "crash_loop");
    expect(await f.make().noticeHolds()).toBe(1);
    expect(f.events(f.roomId)).toHaveLength(1);
    expect(f.events(f.otherRoomId)).toEqual([]);
    expect(f.deliveries()).toEqual([]);
    expect(f.requests).toEqual([]);
  });

  test("a folder with no room yet is announced once its room exists", async () => {
    const f = setup();
    const loose = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-held-loose-")));
    cleanup.push(() => fs.rmSync(loose, { recursive: true, force: true }));
    f.held("w1", "start_failed", loose);
    const server = f.make();
    expect(await server.noticeHolds()).toBe(0);
    expect(f.notices()).toEqual([]);
    const room = f.service.joinPath({ agent_id: MEMBER, context_path: loose }).room_id;
    expect(await server.noticeHolds()).toBe(1);
    expect(f.notices()).toMatchObject([{ room_id: room }]);
  });

  test("stopped or paused workers are not announced", async () => {
    const f = setup();
    f.held("w1", "crash_loop");
    f.store.setDesired("w1", "paused", "human:op", "t");
    f.store.hold("w1", "crash_loop", "t");
    expect(await f.make().noticeHolds()).toBe(0);
  });

  test("a notice whose keeper could not be verified is retried later with the same event, once", async () => {
    let at = Date.parse("2026-11-29T09:00:00.000Z");
    let liveness: "alive" | "unknown" = "alive";
    const f = setup({ now: () => new Date(at), keeperLiveness: () => liveness });
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", "crash_loop");
    f.generation("w1", 2);
    const server = f.make();

    liveness = "unknown";
    expect(await server.noticeHolds()).toBe(1);
    expect(f.requests).toHaveLength(0);
    const [deferred] = f.service.db.prepare<[], { event_seq: number; token: string; status: string; error: string }>(
      "SELECT event_seq, token, status, error FROM keeper_deliveries").all();
    expect(deferred).toMatchObject({ status: "pending", error: "keeper_liveness_unverified" });

    // Too soon: nothing is re-armed, whatever the keeper's state.
    liveness = "alive";
    at += 60_000;
    expect(await server.noticeHolds()).toBe(0);
    expect(f.requests).toHaveLength(0);

    at += 5 * 60_000;
    expect(await server.noticeHolds()).toBe(0);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].text).toContain("Next: tt server resume w1");
    expect(f.requests[0].text).toContain(deferred.token);
    expect(f.events()).toHaveLength(1);
    expect(f.notices()).toHaveLength(1);

    at += 60 * 60_000;
    expect(await server.noticeHolds()).toBe(0);
    expect(f.requests).toHaveLength(1);
  });

  test("a delivery that becomes a refusal between the eligibility read and the write is left alone", async () => {
    let at = Date.parse("2026-11-29T09:00:00.000Z");
    let liveness: "alive" | "gone" = "alive";
    const f = setup({ now: () => new Date(at), keeperLiveness: () => liveness });
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", "crash_loop");
    const server = f.make();
    liveness = "gone";
    expect(await server.noticeHolds()).toBe(1);
    expect(f.requests).toHaveLength(0);
    at += 6 * 60_000;
    liveness = "alive";
    const key = { worker_id: "w1", generation: 0, hold_reason: "crash_loop" };
    // Another writer settles the row as a refusal after the read found it eligible.
    const rearm = (f.service as unknown as { rearmEligibleDelivery: (...args: unknown[]) => boolean }).rearmEligibleDelivery;
    (f.service as unknown as { rearmEligibleDelivery: (...args: unknown[]) => boolean }).rearmEligibleDelivery = (...args) => {
      f.service.db.prepare("UPDATE keeper_deliveries SET error = 'not_admitted'").run();
      return rearm.apply(f.service, args);
    };
    expect(f.service.rearmWorkerHoldDelivery(key)).toBe(false);
    expect(f.service.db.prepare<[], { status: string; error: string }>("SELECT status, error FROM keeper_deliveries").get())
      .toEqual({ status: "failed", error: "not_admitted" });
    expect(f.requests).toHaveLength(0);
  });

  test("a refused or possibly delivered notice is never sent again", async () => {
    let at = Date.parse("2026-11-29T09:00:00.000Z");
    const f = setup({ now: () => new Date(at) });
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", "crash_loop");
    const server = f.make();
    expect(await server.noticeHolds()).toBe(1);
    expect(f.requests).toHaveLength(1);
    for (const [status, error] of [["failed", "not_admitted"], ["ambiguous", null], ["failed", "keeper_changed"]] as const) {
      f.service.db.prepare("UPDATE keeper_deliveries SET status = ?, error = ?, attempted_at = ?").run(status, error, new Date(at).toISOString());
      at += 60 * 60_000;
      expect(await server.noticeHolds()).toBe(0);
      expect(f.requests).toHaveLength(1);
    }
  });

  test("a worker waiting for its previous process to exit is not announced; one that cannot be checked is", async () => {
    const f = setup();
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", "prior_generation_alive");
    f.generation("w1", 2);
    const server = f.make();
    expect(await server.noticeHolds()).toBe(0);
    expect(f.requests).toHaveLength(0);
    f.store.hold("w1", "prior_generation_unknown", "t");
    expect(await server.noticeHolds()).toBe(1);
    expect(f.requests[0].text).toContain("prior_generation_unknown");
  });

  test.each([
    ["bootstrap_failed", "tt server restart w1 --fresh"],
    ["auth_required", "sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w1"],
    ["wrong_auth_mode", "sign in to claude with a subscription (not an API key or another provider); after signing in, run tt server resume w1"],
    ["resume_failed", "tt server restart w1 --fresh"],
    ["crash_loop", "tt server resume w1"],
    ["folder_missing", "restore the folder; the server starts it again"]
  ] as const)("a %s notice carries its first repair step", async (reason, remedy) => {
    const f = setup();
    f.keeper("alpha", KEEPER, f.roomId);
    f.held("w1", reason);
    f.generation("w1", 2);
    expect(await f.make().noticeHolds()).toBe(1);
    expect(heldWorkerNoticeText({ worker_id: "w1", generation: 2, hold_reason: reason, cwd: f.workspace, harness: "claude" }))
      .toBe(`Server worker w1 is held (${reason}, generation 2) in ${f.workspace}. Next: ${remedy}`);
    expect(f.requests[0].text).toContain(`Next: ${remedy}`);
  });

  test("a missing folder still reaches the room it belonged to", async () => {
    const f = setup();
    const gone = path.join(f.dir, "gone");
    fs.mkdirSync(gone);
    const real = fs.realpathSync(gone);
    const room = f.service.joinPath({ agent_id: MEMBER, context_path: real }).room_id;
    fs.rmSync(real, { recursive: true });
    f.held("w1", "folder_missing", real);
    expect(await f.make().noticeHolds()).toBe(1);
    expect(f.notices()).toMatchObject([{ room_id: room }]);
  });

  test("a pin_unavailable hold notice points to tt server status without leaking model details or remove steps", async () => {
    const f = setup();
    f.keeper("alpha", KEEPER, f.roomId);
    f.store.addWorker({ ...f.spec("w-pin"), model: "grok-4.6" }, "human:op", "t");
    f.generation("w-pin", 1);
    f.store.endGeneration("w-pin", 1, "t", {
      error: 'Configured model "grok-4.6" is unavailable.',
      rpc: { method: "session/set_model", phase: "unsent", pin_unavailable: true }
    });
    f.store.hold("w-pin", "protocol_error", "t");

    f.store.addWorker(f.spec("w-proto"), "human:op", "t");
    f.generation("w-proto", 1);
    f.store.endGeneration("w-proto", 1, "t", {
      error: "bad frame",
      rpc: { method: "session/set_model", phase: "rejected", code: -32602 }
    });
    f.store.hold("w-proto", "protocol_error", "t");

    expect(await f.make().noticeHolds()).toBe(2);
    const pinBody = f.events().map((e) => JSON.parse(e.payload_json).body as string).find((b) => b.includes("w-pin"))!;
    const expectedRemedy = "check tt server status for the configured model; restore its availability before tt server resume w-pin; " +
      "if permanently unavailable, leave w-pin held and start a separate worker";
    expect(pinBody).toBe(`Server worker w-pin is held (configured model unavailable, generation 1) in ${f.workspace}. Next: ${expectedRemedy}.`);
    expect(pinBody.indexOf("tt server status")).toBeLessThan(pinBody.indexOf("tt server resume w-pin"));
    expect(pinBody.indexOf("tt server resume w-pin")).toBeLessThan(pinBody.indexOf("leave w-pin held and start a separate worker"));
    expect(pinBody).not.toContain("grok-4.6");
    expect(pinBody).not.toContain("session/set_model");
    expect(pinBody).not.toMatch(/\b(stop|remove)\b/i);

    const protoBody = f.events().map((e) => JSON.parse(e.payload_json).body as string).find((b) => b.includes("w-proto"))!;
    expect(protoBody).toBe(`Server worker w-proto is held (protocol_error (session/set_model, code -32602), generation 1) in ${f.workspace}. Next: tt server status`);

    // A non-protocol_error hold keeps its ordinary notice even if a stale pin_unavailable marker is passed.
    expect(heldWorkerNoticeText({
      worker_id: "w-crash", generation: 2, hold_reason: "crash_loop", cwd: f.workspace, harness: "grok",
      rpc: { method: "session/set_model", phase: "unsent", pin_unavailable: true }
    })).toBe(`Server worker w-crash is held (crash_loop (session/set_model), generation 2) in ${f.workspace}. Next: tt server resume w-crash`);
  });
});
