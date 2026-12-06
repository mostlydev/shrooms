import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { Server } from "../src/server/daemon.js";
import type { WorkerSpec } from "../src/server/adapter.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { FakeAdapter } from "./fixtures/server-fake.js";
import type { RoomBridge } from "../src/server/room-bridge.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const REGISTER_LINE = "Use the rooms-keeper skill. Run: rooms keeper register night-desk";

function setup(options: { remote_control?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-server-keeper-"));
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  cleanup.push(() => store.close());
  const adapter = new FakeAdapter("claude");
  const registered = new Set<string>();
  const unregistered: Array<{ alias: string; session_id: string }> = [];
  const bridge: RoomBridge = { fence() {}, recover: () => ({ recovered: [], refused: [] }),
    sessionStarted() {}, lostSessions: () => [], isEnrolled: () => false,
    keeperRegistered: ({ alias, session_id }) => registered.has(`${alias}:${session_id}`),
    unregisterKeeper: (input) => { unregistered.push(input); return registered.delete(`${input.alias}:${input.session_id}`); } };
  const make = () => new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
    bridge, socketPath: "/tmp/keeper.sock", bootstrap: true, dataDir });
  const spec: WorkerSpec = { worker_id: "keeper-night-desk", harness: "claude", cwd: dataDir,
    permissions: { harness: "claude", mode: "default" }, env: [{ name: "PATH", from: "inherit" }],
    resume_session_id: "native-keeper", keeper: { alias: "night-desk", remote_control: options.remote_control ?? true } };
  store.addWorker(spec, "human:op", "t");
  const server = make();
  server.reconcileStartup();
  /** Ends the registration turn the way the real session does once the command has run. */
  const finishRegistration = (ok = true) => {
    const input = adapter.last.submitted[adapter.last.submitted.length - 1];
    if (ok) registered.add(`night-desk:${adapter.last.sessionId()}`);
    adapter.last.emit({ type: "turn_started", native_turn_id: `turn-${input.input_id}`, input_id: input.input_id });
    adapter.last.emit({ type: "turn_completed", native_turn_id: `turn-${input.input_id}`, outcome: "success" });
  };
  return { dataDir, store, adapter, server, make, registered, unregistered, finishRegistration };
}

describe("a keeper the server runs", () => {
  test("starts outside every room, turns remote access on and registers itself", async () => {
    const { store, adapter, server, finishRegistration } = setup();
    await server.tick();
    const handle = adapter.last;
    expect(handle.spec.server_env?.TT_SERVER_ENDPOINT).toBeUndefined();
    expect(handle.spec.server_env?.TT_SERVER_TOKEN).toBeUndefined();
    expect(handle.remoteCalls).toEqual([{ enabled: true, name: "keeper night-desk" }]);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ alias: "night-desk",
      remote_session_id: `remote-${handle.pid}`, remote_url: `https://remote.example/${handle.pid}`, remote_error: null, generation: 1 });
    expect(handle.submitted.map((input) => input.text)).toEqual([REGISTER_LINE]);
    finishRegistration();
    await server.tick();
    expect(handle.submitted).toHaveLength(1);
    expect(store.worker("keeper-night-desk")).toMatchObject({ desired: "running", hold_reason: null });
    const [status] = readServerWorkers(store.db);
    expect(status).toMatchObject({ keeper: "night-desk" });
    expect(JSON.stringify(status)).not.toContain("no open room");
  });

  test("is held when its registration turn ends without a registration", async () => {
    const { store, server, finishRegistration } = setup();
    await server.tick();
    finishRegistration(false);
    expect(store.worker("keeper-night-desk")?.hold_reason).toBe("bootstrap_failed");
  });

  test("keeps the same remote entry and registers again after its process is replaced", async () => {
    const { store, adapter, server, finishRegistration, registered } = setup();
    await server.tick();
    finishRegistration();
    const first = adapter.last;
    // The new process has a new inbox, so the earlier registration no longer counts as live.
    registered.clear();
    first.emit({ type: "exited", code: 1, signal: null });
    store.setNextStart("keeper-night-desk", null);
    await server.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.remoteCalls).toEqual([{ enabled: true, name: "keeper night-desk", reattach_session_id: `remote-${first.pid}` }]);
    expect(adapter.last.submitted.map((input) => input.text)).toEqual([REGISTER_LINE]);
    expect(store.keeperSession("keeper-night-desk")?.generation).toBe(2);
  });

  test("sends its registration again after a server stop interrupted the first attempt", async () => {
    const { store, adapter, server, make } = setup();
    await server.tick();
    expect(adapter.last.submitted).toHaveLength(1);
    // The turn never completes: the process ends with the registration unconfirmed.
    adapter.last.emit({ type: "exited", code: 143, signal: null });
    expect(store.worker("keeper-night-desk")?.hold_reason).toBeNull();
    const next = make();
    next.reconcileStartup();
    expect(store.worker("keeper-night-desk")?.hold_reason).toBeNull();
    store.setNextStart("keeper-night-desk", null);
    await next.tick();
    expect(adapter.handles).toHaveLength(2);
    expect(adapter.last.submitted.map((input) => input.text)).toEqual([REGISTER_LINE]);
  });

  test("asks for a new remote entry when the earlier one cannot be reattached, and runs without one when that fails too", async () => {
    const { store, adapter, server, finishRegistration } = setup();
    await server.tick();
    finishRegistration();
    const first = adapter.last;
    adapter.prepare = (handle) => {
      handle.remote = async (input) => {
        if (input.reattach_session_id) throw new Error("gone");
        return { remote_session_id: "remote-new", url: "https://remote.example/new" };
      };
    };
    first.emit({ type: "exited", code: 1, signal: null });
    store.setNextStart("keeper-night-desk", null);
    await server.tick();
    expect(adapter.last.remoteCalls.map((call) => call.reattach_session_id)).toEqual([`remote-${first.pid}`, undefined]);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_session_id: "remote-new", remote_error: null });
    adapter.prepare = (handle) => { handle.remote = async () => { throw new Error("off"); }; };
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    store.setNextStart("keeper-night-desk", null);
    await server.tick();
    expect(adapter.handles).toHaveLength(3);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_error: "unavailable", generation: 3 });
    expect(store.worker("keeper-night-desk")).toMatchObject({ desired: "running", hold_reason: null });
  });

  test("leaves remote access off when started without it", async () => {
    const { store, adapter, server } = setup({ remote_control: false });
    await server.tick();
    expect(adapter.last.remoteCalls).toEqual([]);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_session_id: null, remote_error: null });
    expect(adapter.last.submitted.map((input) => input.text)).toEqual([REGISTER_LINE]);
  });

  test("is unregistered and forgotten once stopped", async () => {
    const { store, adapter, server, finishRegistration, registered, unregistered } = setup();
    await server.tick();
    finishRegistration();
    store.setDesired("keeper-night-desk", "stopped", "human:op", "t");
    await server.tick();
    await server.tick();
    expect(adapter.last.stopped).toBe(true);
    expect(unregistered).toEqual([{ alias: "night-desk", session_id: "native-keeper" }]);
    expect(registered.size).toBe(0);
    expect(store.worker("keeper-night-desk")).toBeNull();
    expect(store.keeperSession("keeper-night-desk")).toBeNull();
    expect(store.db.prepare("SELECT action FROM audit WHERE action = 'keeper_retired'").all()).toHaveLength(1);
  });

  test("keeps its record while paused", async () => {
    const { store, server, finishRegistration, unregistered } = setup();
    await server.tick();
    finishRegistration();
    store.setDesired("keeper-night-desk", "paused", "human:op", "t");
    await server.tick();
    await server.tick();
    expect(store.worker("keeper-night-desk")?.desired).toBe("paused");
    expect(unregistered).toEqual([]);
  });
});
