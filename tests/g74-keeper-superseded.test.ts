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
});
