import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { TransientStartError, type WorkerSpec } from "../src/server/adapter.js";
import { Server } from "../src/server/daemon.js";
import { createRoomBridge } from "../src/server/room-bridge.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { TalkingStickService } from "../src/index.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const HOST = "test-host";

function setup(cost = 0, asynchronous = false, gate?: Promise<void>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g66o-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  let clock = Date.parse("2026-12-28T18:00:00.000Z");
  const service = new TalkingStickService({ dataDir: path.join(dir, "data"), hostId: HOST, processLivenessChecker: () => "alive",
    receiverLivenessChecker: () => "gone" });
  cleanup.push(() => service.close());
  const store = new ServerStore(serverDatabasePath(dir));
  cleanup.push(() => store.close());
  const started: string[] = [];
  const failing = new Set<string>();
  const adapter = new FakeAdapter("claude");
  const start = adapter.start.bind(adapter);
  adapter.start = async (...args: Parameters<typeof start>) => {
    started.push(args[0].worker_id);
    if (asynchronous) await Promise.resolve();
    clock += cost;
    if (gate) await gate;
    if (failing.has(args[0].worker_id)) throw new TransientStartError("start_timeout", "timed out");
    return start(...args);
  };
  const add = (id: string, extra: Partial<WorkerSpec> = {}) => {
    store.addWorker({ worker_id: id, harness: "claude", cwd: project, permissions: { harness: "claude", mode: "default" }, env: [], ...extra },
      "human:op", "2026-12-28T17:00:00.000Z");
    store.recordGeneration({ worker_id: id, generation: 1, pid: 1, process_started_at: "s", pgid: 1, session_id: `native-${id}`,
      state: "idle", started_at: "2026-12-28T17:00:00.000Z" });
  };
  const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone", now: () => new Date(clock),
    ...(gate ? { tickWaitMs: 10 } : {}),
    retryJitter: () => 0.5, bridge: createRoomBridge(service, { dataDir: path.join(dir, "data"), hostId: HOST }) });
  const join = (agent_id: string, session?: string) => service.joinPath({ agent_id, context_path: project, process_metadata: {
    host_id: HOST, pid: 10, process_started_at: "t", session_kind: session ? "harness_cli" : "human_chat", display_name: agent_id,
    ...(session ? { harness_name: "claude", harness_session_id: `harness:${session}`, harness_host_id: HOST, harness_pid: 10,
      harness_process_started_at: "t" } : {}) } });
  const ahead = () => Object.fromEntries(readServerWorkers(store.db, clock, service.db)
    .filter((worker) => worker.recovery).map((worker) => [worker.worker_id, worker.recovery!.ahead]));
  const run = async (steps: number) => {
    for (let step = 0; step < steps; step++) {
      const delay = await server.tick();
      if (delay === null) return;
      clock += Math.max(1, delay);
    }
  };
  return { store, service, server, started, failing, add, join, ahead, run };
}

const KEEPER = { keeper: { alias: "desk", remote_control: false } } as Partial<WorkerSpec>;

test("a keeper starts first, then workers with unread messages, then the rest, and the shown order matches", async () => {
  const t = setup();
  for (const id of ["a-quiet", "b-quiet", "y-unread"]) t.add(id);
  t.add("z-keeper", KEEPER);
  const { room_id } = t.join("human:op");
  t.join("claude:quiet", "native-a-quiet");
  t.join("claude:unread", "native-y-unread");
  t.service.sendMessage({ room_id, agent_id: "human:op", to_agent_ids: ["claude:unread"], body: "please look" });
  t.server.reconcileStartup();
  expect(t.ahead()).toEqual({ "z-keeper": 0, "y-unread": 1, "a-quiet": 2, "b-quiet": 3 });
  await t.run(1);
  // The deadlines the first tick wrote keep that order for every later reader.
  expect(t.ahead()).toEqual({ "y-unread": 0, "a-quiet": 1, "b-quiet": 2 });
  await t.run(10);
  expect(t.started).toEqual(["z-keeper", "y-unread", "a-quiet", "b-quiet"]);
});

test("a keeper that keeps failing waits out its retries while the others start", async () => {
  const t = setup();
  for (const id of ["w1", "w2", "w3"]) t.add(id);
  t.add("z-keeper", KEEPER);
  t.failing.add("z-keeper");
  t.server.reconcileStartup();
  await t.run(40);
  expect(t.started[0]).toBe("z-keeper");
  expect(t.started.filter((id) => id !== "z-keeper")).toEqual(["w1", "w2", "w3"]);
  // The first try and its three retries, then a hold; never an endless front of the line.
  expect(t.started.filter((id) => id === "z-keeper")).toHaveLength(4);
  expect(t.started.lastIndexOf("w1")).toBeLessThan(t.started.lastIndexOf("z-keeper"));
  expect(t.store.worker("z-keeper")!.hold_reason).toBe("start_timeout");
});

test.each([2900, 3000, 3001, 4385])("an async start taking %i ms leaves only the remaining stagger", async cost => {
  const t = setup(cost, true);
  t.add("a");
  t.add("b");
  t.server.reconcileStartup();
  expect(await t.server.tick()).toBe(Math.max(0, 3000 - cost));
  expect(t.started).toEqual(["a"]);
  if (cost >= 3000) {
    expect(await t.server.tick()).toBeNull();
    expect(t.started).toEqual(["a", "b"]);
  }
});

test("crossing a deadline synchronously cannot grant a second start in the same tick", async () => {
  const t = setup(4385);
  t.add("a");
  t.add("b");
  t.server.reconcileStartup();
  const delay = await t.server.tick();
  expect(t.started).toEqual(["a"]);
  expect(delay).toBe(0);
  await t.server.tick();
  expect(t.started).toEqual(["a", "b"]);
});

test("a handshake that outlives the tick keeps its slot without a zero-delay polling loop", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const t = setup(4385, false, gate);
  t.add("a");
  t.add("b");
  t.server.reconcileStartup();
  try {
    expect(await t.server.tick()).toBe(3000);
    expect(await t.server.tick()).toBe(3000);
    expect(t.started).toEqual(["a"]);
  } finally {
    release();
    await new Promise(resolve => setImmediate(resolve));
  }
  await t.run(2);
  expect(t.started).toEqual(["a", "b"]);
});
