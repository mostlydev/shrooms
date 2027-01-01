import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TalkingStickService } from "../src/service.js";
import { Server } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { ServerStore } from "../src/server/state.js";
import { holdAction, holdRemedy } from "../src/server/hold-remedy.js";
import { isDownRoomRecovery } from "../src/server/down-room-recovery.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

const HOST = os.hostname();
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error("Timed out waiting for condition"));
      setTimeout(check, 10);
    };
    check();
  });
}

function insertKeeperInbox(
  service: TalkingStickService,
  row: {
    inbox_id: string;
    alias: string;
    agent_id: string;
    harness_session_id: string;
    host_id: string;
    pid: number | null;
    process_started_at: string | null;
    transport: string;
    address: string;
    secret?: string | null;
  }
) {
  service.db.prepare(
    `INSERT INTO keeper_inboxes (
      inbox_id, alias, agent_id, harness_session_id, host_id, pid, process_started_at,
      transport, address, secret
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.inbox_id,
    row.alias,
    row.agent_id,
    row.harness_session_id,
    row.host_id,
    row.pid,
    row.process_started_at,
    row.transport,
    row.address,
    row.secret ?? null
  );
}

function addClaudeKeeperWorker(store: ServerStore, workerId: string, cwd: string, alias: string, remote = true) {
  store.addWorker(
    {
      worker_id: workerId,
      harness: "claude",
      cwd,
      permissions: { harness: "claude", mode: "default" },
      env: [],
      keeper: { alias, remote_control: remote }
    },
    "human:op",
    "2027-01-01T00:00:00.000Z"
  );
}

function seedPriorGeneration(
  store: ServerStore,
  workerId: string,
  gen: { generation: number; session_id: string; pid: number; process_started_at: string }
) {
  store.db.prepare(
    `INSERT INTO generations (
      worker_id, generation, state, pid, pgid, process_started_at, session_id, started_at, ended_at
    ) VALUES (?, ?, 'dead', ?, ?, ?, ?, '2027-01-01T00:00:00.000Z', '2027-01-01T00:01:00.000Z')`
  ).run(workerId, gen.generation, gen.pid, gen.pid, gen.process_started_at, gen.session_id);
}

describe("G74: keeper_superseded hold prevents stale keeper takeover on daemon restart", () => {
  it("classifies keeper_superseded outside FRESH_HOLDS, RESUME_HOLDS, and down-room recovery", () => {
    expect(holdAction("keeper_superseded")).toBeNull();
    expect(holdRemedy("keeper-a", "keeper_superseded")).toContain("kept by another session");
    expect(holdRemedy("keeper-a", "keeper_superseded")).toContain("tt server stop keeper-a");
    expect(isDownRoomRecovery("keeper_superseded", "running", false)).toBe(false);
  });

  it("holds keeper_superseded with zero spawns, zero inputs, zero remote calls when alias is held by a foreign offline inbox", async () => {
    const dataDir = makeTempDir("shrooms-g74-data-");
    const stateDir = makeTempDir("shrooms-g74-state-");
    const workerCwd = makeTempDir("shrooms-g74-cwd-");
    const roomDir = makeTempDir("shrooms-g74-room-");
    const service = new TalkingStickService({ dataDir, hostId: HOST });
    const store = new ServerStore(path.join(stateDir, "server.sqlite"));
    cleanups.push(() => { store.close(); service.close(); });

    const room = service.joinPath({ context_path: roomDir, agent_id: "claude:m1" });
    insertKeeperInbox(service, {
      inbox_id: "inbox-ag-1",
      alias: "medical-apps",
      agent_id: "agy:desktop-1",
      harness_session_id: "harness:conv-desktop-1",
      host_id: HOST,
      pid: 999999, // offline/dead PID
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "antigravity_app",
      address: "conv-desktop-1"
    });
    service.db.prepare("INSERT INTO room_keepers (room_id, inbox_id) VALUES (?, ?)")
      .run(room.room_id, "inbox-ag-1");

    addClaudeKeeperWorker(store, "keeper-medical-keeper", workerCwd, "medical-apps", true);
    seedPriorGeneration(store, "keeper-medical-keeper", {
      generation: 1,
      session_id: "old-claude-sess",
      pid: 50001,
      process_started_at: "Sat Jan  1 00:00:00 2027"
    });

    const adapter = new FakeAdapter("claude");
    const server = new Server({
      store,
      adapters: { claude: adapter },
      bridge: createRoomBridge(service, { dataDir, hostId: HOST }),
      bootstrap: true,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir, "server.sock"),
      stateDir
    });
    cleanups.push(() => server.shutdown());

    server.reconcileStartup();
    await server.tick();

    expect(adapter.handles).toHaveLength(0);
    const worker = store.worker("keeper-medical-keeper")!;
    expect(worker.desired).toBe("running");
    expect(worker.hold_reason).toBe("keeper_superseded");

    // Foreign inbox and room designation remain completely untouched
    const inboxAfter = service.db.prepare("SELECT * FROM keeper_inboxes WHERE alias = 'medical-apps'").get() as { inbox_id: string };
    expect(inboxAfter.inbox_id).toBe("inbox-ag-1");
    const rkAfter = service.db.prepare("SELECT inbox_id FROM room_keepers WHERE room_id = ?").get(room.room_id) as { inbox_id: string };
    expect(rkAfter.inbox_id).toBe("inbox-ag-1");

    // Explicit resume while foreign owner still holds alias re-holds keeper_superseded with 0 spawns
    store.setDesired("keeper-medical-keeper", "running", "human:op", "2027-01-01T00:05:00.000Z", true);
    await server.tick();
    expect(adapter.handles).toHaveLength(0);
    expect(store.worker("keeper-medical-keeper")!.hold_reason).toBe("keeper_superseded");

    // Removing the foreign inbox does NOT automatically release the persistent hold
    service.db.prepare("DELETE FROM room_keepers WHERE room_id = ?").run(room.room_id);
    service.db.prepare("DELETE FROM keeper_inboxes WHERE inbox_id = 'inbox-ag-1'").run();
    await server.tick();
    expect(adapter.handles).toHaveLength(0);
    expect(store.worker("keeper-medical-keeper")!.hold_reason).toBe("keeper_superseded");

    // Explicit resume AFTER foreign inbox is gone starts normally
    store.setDesired("keeper-medical-keeper", "running", "human:op", "2027-01-01T00:06:00.000Z", true);
    await server.tick();
    await until(() => adapter.handles.length === 1);
    expect(adapter.handles).toHaveLength(1);
    expect(store.worker("keeper-medical-keeper")!.hold_reason).toBeNull();
  });

  it("catches foreign alias transfer mid-spawn before remote control or register prompt, and respects foreign host", async () => {
    const dataDir = makeTempDir("shrooms-g74-race-data-");
    const stateDir = makeTempDir("shrooms-g74-race-state-");
    const workerCwd = makeTempDir("shrooms-g74-race-cwd-");
    const service = new TalkingStickService({ dataDir, hostId: HOST });
    const store = new ServerStore(path.join(stateDir, "server.sqlite"));
    cleanups.push(() => { store.close(); service.close(); });

    // Worker 1: same PID/session/start on a DIFFERENT host must be treated as foreign
    addClaudeKeeperWorker(store, "keeper-foreign-host", workerCwd, "remote-alias", true);
    seedPriorGeneration(store, "keeper-foreign-host", {
      generation: 1,
      session_id: "same-sess",
      pid: 60001,
      process_started_at: "Sat Jan  1 00:00:00 2027"
    });
    insertKeeperInbox(service, {
      inbox_id: "inbox-other-host",
      alias: "remote-alias",
      agent_id: "claude:kp",
      harness_session_id: "harness:same-sess",
      host_id: "different-host.local",
      pid: 60001,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "claude_inbox",
      address: "/tmp/other.sock"
    });

    // Worker 2: alias absent before spawn, acquired by a foreign session DURING adapter.start()
    addClaudeKeeperWorker(store, "keeper-race", workerCwd, "race-alias", true);

    const adapter = new FakeAdapter("claude");
    const origStart = adapter.start.bind(adapter);
    adapter.start = async (spec, generation, onSpawn, signal) => {
      const handle = await origStart(spec, generation, onSpawn, signal);
      insertKeeperInbox(service, {
        inbox_id: "inbox-race-winner",
        alias: "race-alias",
        agent_id: "agy:race-desktop",
        harness_session_id: "harness:race-conv",
        host_id: HOST,
        pid: 77777,
        process_started_at: "Sat Jan  1 00:00:00 2027",
        transport: "antigravity_app",
        address: "race-conv"
      });
      return handle;
    };

    let clock = new Date("2027-01-01T00:10:00.000Z");
    const server = new Server({
      store,
      adapters: { claude: adapter },
      bridge: createRoomBridge(service, { dataDir, hostId: HOST }),
      bootstrap: true,
      now: () => clock,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir, "server.sock"),
      stateDir
    });
    cleanups.push(() => server.shutdown());

    server.reconcileStartup();
    await server.tick();
    clock = new Date(clock.getTime() + 4_000);
    await server.tick();
    await until(() => store.worker("keeper-race")!.hold_reason === "keeper_superseded");

    expect(store.worker("keeper-foreign-host")!.hold_reason).toBe("keeper_superseded");
    expect(adapter.handles).toHaveLength(1);
    expect(adapter.handles[0].spec.worker_id).toBe("keeper-race");
    expect(adapter.handles[0].remoteCalls).toEqual([]);
    expect(adapter.handles[0].submitted).toEqual([]);
    expect(adapter.handles[0].stopped).toBe(true);
    expect(store.worker("keeper-race")!.hold_reason).toBe("keeper_superseded");
  });

  it("preserves positive controls: own rename + old alias reused, outage deferral, and existing holds", async () => {
    const dataDir = makeTempDir("shrooms-g74-pos-data-");
    const stateDir = makeTempDir("shrooms-g74-pos-state-");
    const workerCwd = makeTempDir("shrooms-g74-pos-cwd-");
    const service = new TalkingStickService({ dataDir, hostId: HOST });
    const store = new ServerStore(path.join(stateDir, "server.sqlite"));
    cleanups.push(() => { store.close(); service.close(); });

    // Own inbox renamed from "old-name" to "new-name", and "old-name" was reused by a foreign session
    addClaudeKeeperWorker(store, "keeper-renamed", workerCwd, "old-name", false);
    seedPriorGeneration(store, "keeper-renamed", {
      generation: 1,
      session_id: "my-sess-1",
      pid: 70001,
      process_started_at: "Sat Jan  1 00:00:00 2027"
    });
    insertKeeperInbox(service, {
      inbox_id: "inbox-mine-renamed",
      alias: "new-name",
      agent_id: "claude:mine",
      harness_session_id: "harness:my-sess-1",
      host_id: HOST,
      pid: 70001,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "claude_inbox",
      address: "/tmp/mine.sock"
    });
    insertKeeperInbox(service, {
      inbox_id: "inbox-foreign-reused",
      alias: "old-name",
      agent_id: "agy:other",
      harness_session_id: "harness:other-conv",
      host_id: HOST,
      pid: 70002,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "antigravity_app",
      address: "other-conv"
    });

    // Lookup outage test: bridge returns "unavailable" first, then "absent"
    let unavailable = true;
    const baseBridge = createRoomBridge(service, { dataDir, hostId: HOST });
    const wrappedBridge = {
      ...baseBridge,
      keeperAliasOwner(input: Parameters<NonNullable<typeof baseBridge.keeperAliasOwner>>[0]) {
        if (input.alias === "outage-alias" && unavailable) return "unavailable" as const;
        return baseBridge.keeperAliasOwner!(input);
      }
    };
    addClaudeKeeperWorker(store, "keeper-outage", workerCwd, "outage-alias", false);

    // Existing bootstrap_failed hold must NOT be overwritten
    addClaudeKeeperWorker(store, "keeper-existing-hold", workerCwd, "old-name", false);
    store.hold("keeper-existing-hold", "bootstrap_failed", "2027-01-01T00:02:00.000Z");

    let clock = new Date("2027-01-01T00:10:00.000Z");
    const adapter = new FakeAdapter("claude");
    const server = new Server({
      store,
      adapters: { claude: adapter },
      bridge: wrappedBridge,
      bootstrap: true,
      now: () => clock,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir, "server.sock"),
      stateDir
    });
    cleanups.push(() => server.shutdown());

    server.reconcileStartup();
    await server.tick();
    clock = new Date(clock.getTime() + 4_000);
    await server.tick();
    expect(store.worker("keeper-renamed")!.hold_reason).toBeNull();
    expect(adapter.handles).toHaveLength(1);
    expect(adapter.handles[0].spec.worker_id).toBe("keeper-renamed");
    expect(store.worker("keeper-outage")!.hold_reason).toBeNull();
    expect(store.worker("keeper-outage")!.next_start_at).not.toBeNull();
    expect(store.worker("keeper-existing-hold")!.hold_reason).toBe("bootstrap_failed");

    // Once outage clears, outage worker starts normally
    unavailable = false;
    clock = new Date(clock.getTime() + 10_000);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(store.worker("keeper-outage")!.hold_reason).toBeNull();
  });

  it("rechecks ownership after pendingControlWrite, recovers remote control after post-spawn outage, and defers when serverKeeperAlias throws", async () => {
    const dataDir = makeTempDir("shrooms-g74-edge-data-");
    const stateDir = makeTempDir("shrooms-g74-edge-state-");
    const workerCwd = makeTempDir("shrooms-g74-edge-cwd-");
    const service = new TalkingStickService({ dataDir, hostId: HOST });
    const store = new ServerStore(path.join(stateDir, "server.sqlite"));
    cleanups.push(() => { store.close(); service.close(); });

    // Case 1: transfer while dispatchInput awaits pendingControlWrite()
    addClaudeKeeperWorker(store, "keeper-ctrl-wait", workerCwd, "ctrl-alias", false);
    let releaseControl!: () => void;
    const controlBarrier = new Promise<void>((resolve) => { releaseControl = resolve; });
    const adapter1 = new FakeAdapter("claude");
    const origStart1 = adapter1.start.bind(adapter1);
    adapter1.start = async (spec, generation, onSpawn, signal) => {
      const h = await origStart1(spec, generation, onSpawn, signal);
      h.pendingControlWrite = () => controlBarrier;
      return h;
    };
    const server1 = new Server({
      store,
      adapters: { claude: adapter1 },
      bridge: createRoomBridge(service, { dataDir, hostId: HOST }),
      bootstrap: true,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir, "server1.sock"),
      stateDir
    });
    cleanups.push(() => server1.shutdown());
    server1.reconcileStartup();
    await server1.tick();
    expect(adapter1.handles).toHaveLength(1);
    adapter1.handles[0].emit({ type: "session", session_id: "ctrl-sess-1" });
    await server1.tick();
    expect(adapter1.handles[0].submitted).toEqual([]);
    // Transfer alias while dispatchInput is awaiting pendingControlWrite
    insertKeeperInbox(service, {
      inbox_id: "inbox-ctrl-foreign",
      alias: "ctrl-alias",
      agent_id: "agy:desktop-ctrl",
      harness_session_id: "harness:conv-ctrl",
      host_id: HOST,
      pid: 88881,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "antigravity_app",
      address: "conv-ctrl"
    });
    releaseControl();
    await until(() => store.worker("keeper-ctrl-wait")!.hold_reason === "keeper_superseded");
    expect(adapter1.handles[0].submitted).toEqual([]);
    expect(store.worker("keeper-ctrl-wait")!.hold_reason).toBe("keeper_superseded");

    // Case 2: fail ONLY the 2nd (post-spawn) keeperAliasOwner call, then recover -> remote control runs
    const stateDir2 = makeTempDir("shrooms-g74-edge2-state-");
    const store2 = new ServerStore(path.join(stateDir2, "server.sqlite"));
    cleanups.push(() => store2.close());
    addClaudeKeeperWorker(store2, "keeper-post-outage", workerCwd, "post-outage-alias", true);
    const baseBridge = createRoomBridge(service, { dataDir, hostId: HOST });
    let ownerCalls = 0;
    let clock2 = new Date("2027-01-01T00:20:00.000Z");
    const adapter2 = new FakeAdapter("claude");
    const server2 = new Server({
      store: store2,
      adapters: { claude: adapter2 },
      bridge: {
        ...baseBridge,
        keeperAliasOwner(input) {
          ownerCalls += 1;
          if (ownerCalls === 2) return "unavailable";
          return baseBridge.keeperAliasOwner!(input);
        }
      },
      bootstrap: true,
      now: () => clock2,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir2, "server2.sock"),
      stateDir: stateDir2
    });
    cleanups.push(() => server2.shutdown());
    server2.reconcileStartup();
    await server2.tick();
    // First spawn stopped on post-spawn unavailable and scheduled backoff (not held)
    expect(adapter2.handles).toHaveLength(1);
    expect(adapter2.handles[0].stopped).toBe(true);
    expect(adapter2.handles[0].remoteCalls).toEqual([]);
    expect(store2.worker("keeper-post-outage")!.hold_reason).toBeNull();
    // After backoff clears, second spawn runs remote control AND bootstrap cleanly
    clock2 = new Date(clock2.getTime() + 10_000);
    await server2.tick();
    expect(adapter2.handles).toHaveLength(2);
    expect(adapter2.handles[1].remoteCalls).toHaveLength(1);
    adapter2.handles[1].emit({ type: "session", session_id: "post-outage-sess-2" });
    await server2.tick();
    await until(() => adapter2.handles[1].submitted.length === 1);
    expect(adapter2.handles[1].submitted).toHaveLength(1);

    // Case 3: serverKeeperAlias throws once on renamed inbox + reused old alias -> defers instead of false hold
    const stateDir3 = makeTempDir("shrooms-g74-edge3-state-");
    const store3 = new ServerStore(path.join(stateDir3, "server.sqlite"));
    cleanups.push(() => store3.close());
    addClaudeKeeperWorker(store3, "keeper-rename-throw", workerCwd, "old-throw-alias", false);
    seedPriorGeneration(store3, "keeper-rename-throw", {
      generation: 1,
      session_id: "rename-throw-sess",
      pid: 75001,
      process_started_at: "Sat Jan  1 00:00:00 2027"
    });
    insertKeeperInbox(service, {
      inbox_id: "inbox-rt-mine",
      alias: "new-throw-alias",
      agent_id: "claude:rt-mine",
      harness_session_id: "harness:rename-throw-sess",
      host_id: HOST,
      pid: 75001,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "claude_inbox",
      address: "/tmp/rt.sock"
    });
    insertKeeperInbox(service, {
      inbox_id: "inbox-rt-foreign",
      alias: "old-throw-alias",
      agent_id: "agy:rt-other",
      harness_session_id: "harness:rt-other-conv",
      host_id: HOST,
      pid: 75002,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "antigravity_app",
      address: "rt-other-conv"
    });
    let renameThrows = true;
    let clock3 = new Date("2027-01-01T00:30:00.000Z");
    const adapter3 = new FakeAdapter("claude");
    const server3 = new Server({
      store: store3,
      adapters: { claude: adapter3 },
      bridge: {
        ...baseBridge,
        serverKeeperAlias(processes) {
          if (renameThrows) {
            renameThrows = false;
            throw new Error("transient sqlite busy");
          }
          return baseBridge.serverKeeperAlias!(processes);
        }
      },
      bootstrap: true,
      now: () => clock3,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir3, "server3.sock"),
      stateDir: stateDir3
    });
    cleanups.push(() => server3.shutdown());
    server3.reconcileStartup();
    await server3.tick();
    // Deferred, NOT falsely held as keeper_superseded
    expect(store3.worker("keeper-rename-throw")!.hold_reason).toBeNull();
    expect(adapter3.handles).toHaveLength(0);
    // Next tick after transient error resolves rename and starts cleanly
    clock3 = new Date(clock3.getTime() + 10_000);
    await server3.tick();
    expect(store3.worker("keeper-rename-throw")!.hold_reason).toBeNull();
    expect(adapter3.handles).toHaveLength(1);
  });

  it("recovers from unavailable inside beforeSend and retries with updated alias on mid-control own rename", async () => {
    const dataDir = makeTempDir("shrooms-g74-late-data-");
    const workerCwd = makeTempDir("shrooms-g74-late-cwd-");
    const service = new TalkingStickService({ dataDir, hostId: HOST });
    cleanups.push(() => service.close());
    const baseBridge = createRoomBridge(service, { dataDir, hostId: HOST });

    // Case 1: unavailable ONLY on the beforeSend check inside pendingControlWrite -> releases claim and recovers on next tick
    const stateDir1 = makeTempDir("shrooms-g74-late1-state-");
    const store1 = new ServerStore(path.join(stateDir1, "server.sqlite"));
    cleanups.push(() => store1.close());
    addClaudeKeeperWorker(store1, "keeper-late-unavail", workerCwd, "late-unavail-alias", false);
    let release1!: () => void;
    const barrier1 = new Promise<void>((r) => { release1 = r; });
    const adapter1 = new FakeAdapter("claude");
    const orig1 = adapter1.start.bind(adapter1);
    adapter1.start = async (spec, gen, onSpawn, signal) => {
      const h = await orig1(spec, gen, onSpawn, signal);
      h.pendingControlWrite = () => barrier1;
      return h;
    };
    let failNextOwner = false;
    const server1 = new Server({
      store: store1,
      adapters: { claude: adapter1 },
      bridge: {
        ...baseBridge,
        keeperAliasOwner(input) {
          if (failNextOwner) {
            failNextOwner = false;
            return "unavailable";
          }
          return baseBridge.keeperAliasOwner!(input);
        }
      },
      bootstrap: true,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir1, "server1.sock"),
      stateDir: stateDir1
    });
    cleanups.push(() => server1.shutdown());
    server1.reconcileStartup();
    await server1.tick();
    adapter1.handles[0].emit({ type: "session", session_id: "late-u-sess" });
    await server1.tick();
    expect(adapter1.handles[0].submitted).toEqual([]);
    failNextOwner = true;
    release1();
    await new Promise((r) => setTimeout(r, 30));
    expect(adapter1.handles[0].submitted).toEqual([]);
    expect(store1.worker("keeper-late-unavail")!.hold_reason).toBeNull();
    // Next tick retries cleanly on the same generation and submits the prompt
    await server1.tick();
    await until(() => adapter1.handles[0].submitted.length === 1);
    expect(adapter1.handles[0].submitted[0].text).toContain("late-unavail-alias");

    // Case 2: own rename + old alias reused during pendingControlWrite -> never submits stale alias, retries with new alias
    const stateDir2 = makeTempDir("shrooms-g74-late2-state-");
    const store2 = new ServerStore(path.join(stateDir2, "server.sqlite"));
    cleanups.push(() => store2.close());
    addClaudeKeeperWorker(store2, "keeper-late-rename", workerCwd, "night-desk", false);
    seedPriorGeneration(store2, "keeper-late-rename", {
      generation: 1,
      session_id: "night-sess",
      pid: 79001,
      process_started_at: "Sat Jan  1 00:00:00 2027"
    });
    insertKeeperInbox(service, {
      inbox_id: "inbox-night-mine",
      alias: "night-desk",
      agent_id: "claude:night",
      harness_session_id: "harness:night-sess",
      host_id: HOST,
      pid: 79001,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "claude_inbox",
      address: "/tmp/night.sock"
    });
    let release2!: () => void;
    const barrier2 = new Promise<void>((r) => { release2 = r; });
    const adapter2 = new FakeAdapter("claude");
    const orig2 = adapter2.start.bind(adapter2);
    adapter2.start = async (spec, gen, onSpawn, signal) => {
      const h = await orig2(spec, gen, onSpawn, signal);
      h.pendingControlWrite = () => barrier2;
      return h;
    };
    const server2 = new Server({
      store: store2,
      adapters: { claude: adapter2 },
      bridge: baseBridge,
      bootstrap: true,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir2, "server2.sock"),
      stateDir: stateDir2
    });
    cleanups.push(() => server2.shutdown());
    server2.reconcileStartup();
    await server2.tick();
    adapter2.handles[0].emit({ type: "session", session_id: "night-sess" });
    await server2.tick();
    expect(adapter2.handles[0].submitted).toEqual([]);
    // Rename own inbox to "renamed" and give "night-desk" to a foreign Desktop inbox during pendingControlWrite
    service.renameKeeper({ alias: "night-desk", new_alias: "renamed", agent_id: "human:op" });
    insertKeeperInbox(service, {
      inbox_id: "inbox-night-foreign",
      alias: "night-desk",
      agent_id: "agy:foreign-night",
      harness_session_id: "harness:foreign-night-conv",
      host_id: HOST,
      pid: 79002,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "antigravity_app",
      address: "foreign-night-conv"
    });
    release2();
    await new Promise((r) => setTimeout(r, 30));
    // Must NOT have submitted stale "night-desk"
    expect(adapter2.handles[0].submitted).toEqual([]);
    // Next tick submits with updated alias "renamed"
    await server2.tick();
    await until(() => adapter2.handles[0].submitted.length === 1);
    expect(adapter2.handles[0].submitted[0].text).toContain("renamed");
    expect(adapter2.handles[0].submitted[0].text).not.toContain("night-desk");

    // Case 3: does NOT stop a busy keeper mid-turn; waits until turn ends, then holds keeper_superseded
    const stateDir3 = makeTempDir("shrooms-g74-busy-state-");
    const store3 = new ServerStore(path.join(stateDir3, "server.sqlite"));
    cleanups.push(() => store3.close());
    addClaudeKeeperWorker(store3, "keeper-busy", workerCwd, "busy-alias", true);
    const adapter3 = new FakeAdapter("claude");
    const server3 = new Server({
      store: store3,
      adapters: { claude: adapter3 },
      bridge: baseBridge,
      bootstrap: true,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir3, "server3.sock"),
      stateDir: stateDir3
    });
    cleanups.push(() => server3.shutdown());
    server3.reconcileStartup();
    await server3.tick();
    expect(adapter3.handles).toHaveLength(1);
    const busyHandle = adapter3.handles[0];
    busyHandle.emit({ type: "session", session_id: "busy-sess" });
    busyHandle.emit({ type: "turn_started", native_turn_id: "t-1" });
    // Transfer alias while the keeper is mid-turn
    insertKeeperInbox(service, {
      inbox_id: "inbox-busy-foreign",
      alias: "busy-alias",
      agent_id: "agy:busy-desktop",
      harness_session_id: "harness:busy-desktop-conv",
      host_id: HOST,
      pid: 79099,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "antigravity_app",
      address: "busy-desktop-conv"
    });
    await server3.tick();
    // Still running while busy — must NOT cut off the active turn
    expect(busyHandle.stopped).toBe(false);
    expect(busyHandle.submitted).toEqual([]);
    // Once turn finishes, next tick holds keeper_superseded cleanly with zero register prompts
    busyHandle.emit({ type: "turn_completed", native_turn_id: "t-1", outcome: "success" });
    await server3.tick();
    await until(() => store3.worker("keeper-busy")!.hold_reason === "keeper_superseded" && busyHandle.stopped);
    expect(busyHandle.stopped).toBe(true);
    expect(busyHandle.submitted).toEqual([]);

    // Case 4: alias transferred during an active bootstrap turn (with input_id) -> ends as keeper_superseded, NOT bootstrap_failed
    const stateDir4 = makeTempDir("shrooms-g74-bootturn-state-");
    const store4 = new ServerStore(path.join(stateDir4, "server.sqlite"));
    cleanups.push(() => store4.close());
    addClaudeKeeperWorker(store4, "keeper-boot-turn", workerCwd, "boot-turn-alias", false);
    const adapter4 = new FakeAdapter("claude");
    const server4 = new Server({
      store: store4,
      adapters: { claude: adapter4 },
      bridge: baseBridge,
      bootstrap: true,
      processLiveness: () => "alive",
      socketPath: path.join(stateDir4, "server4.sock"),
      stateDir: stateDir4
    });
    cleanups.push(() => server4.shutdown());
    server4.reconcileStartup();
    await server4.tick();
    const bootHandle = adapter4.handles[0];
    bootHandle.emit({ type: "session", session_id: "boot-turn-sess" });
    await server4.tick();
    await until(() => bootHandle.submitted.length === 1);
    const bootInputId = bootHandle.submitted[0].input_id;
    bootHandle.emit({ type: "turn_started", native_turn_id: "work-boot", input_id: bootInputId });
    // Foreign Desktop inbox acquires the alias while the bootstrap turn is running
    insertKeeperInbox(service, {
      inbox_id: "inbox-boot-turn-foreign",
      alias: "boot-turn-alias",
      agent_id: "agy:boot-desktop",
      harness_session_id: "harness:boot-desktop-conv",
      host_id: HOST,
      pid: 79199,
      process_started_at: "Sat Jan  1 00:00:00 2027",
      transport: "antigravity_app",
      address: "boot-desktop-conv"
    });
    await server4.tick();
    // Active bootstrap turn is NOT cut off mid-turn
    expect(bootHandle.stopped).toBe(false);
    // Bootstrap turn completes without enrolling; checkBootstrap holds keeper_superseded (not bootstrap_failed)
    bootHandle.emit({ type: "turn_completed", native_turn_id: "work-boot", outcome: "success" });
    await server4.tick();
    await until(() => store4.worker("keeper-boot-turn")!.hold_reason === "keeper_superseded" && bootHandle.stopped);
    expect(store4.worker("keeper-boot-turn")!.hold_reason).toBe("keeper_superseded");
    expect(bootHandle.submitted).toHaveLength(1);
  });
});
