import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { Server } from "../src/server/daemon.js";
import { RemoteControlRefused, type WorkerSpec } from "../src/server/adapter.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { FakeAdapter } from "./fixtures/server-fake.js";
import type { RoomBridge } from "../src/server/room-bridge.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

const REGISTER_LINE = "Use the rooms-keeper skill. Run this one command exactly as written, on its own, with nothing added before or after it: " +
  "rooms keeper register night-desk";

function setup(options: { remote_control?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-server-keeper-"));
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  cleanup.push(() => store.close());
  const adapter = new FakeAdapter("claude");
  const registered = new Set<string>();
  const unregistered: Array<Parameters<NonNullable<RoomBridge["unregisterKeeper"]>>[0]> = [];
  const bridge: RoomBridge = { fence() {}, recover: () => ({ recovered: [], refused: [] }),
    sessionStarted() {}, lostSessions: () => [], isEnrolled: () => false,
    keeperRegistered: ({ alias, session_id, pid, process_started_at }) => registered.has(`${alias}:${session_id}:${pid}:${process_started_at}`),
    // The name on the inbox one of the worker's own processes registered.
    serverKeeperAlias: (processes) => {
      for (const entry of registered) {
        const process = processes.find(item => entry.endsWith(`:${item.session_id}:${item.pid}:${item.process_started_at}`));
        if (process) return entry.slice(0, -`:${process.session_id}:${process.pid}:${process.process_started_at}`.length);
      }
      return null;
    },
    unregisterKeeper: (input) => {
      unregistered.push(input);
      const mine = [...registered].filter((entry) => input.processes.some((process) =>
        entry === `${input.alias}:${process.session_id}:${process.pid}:${process.process_started_at}`));
      for (const entry of mine) registered.delete(entry);
      return mine.length > 0;
    } };
  const clock = { at: Date.parse("2026-11-02T10:00:00.000Z") };
  const make = () => new Server({ store, adapters: { claude: adapter }, processLiveness: () => "gone",
    bridge, socketPath: "/tmp/keeper.sock", bootstrap: true, dataDir, now: () => new Date(clock.at) });
  const spec: WorkerSpec = { worker_id: "keeper-night-desk", harness: "claude", cwd: dataDir,
    permissions: { harness: "claude", mode: "default" }, env: [{ name: "PATH", from: "inherit" }],
    resume_session_id: "native-keeper", keeper: { alias: "night-desk", remote_control: options.remote_control ?? true } };
  store.addWorker(spec, "human:op", "t");
  const server = make();
  server.reconcileStartup();
  /** Ends the registration turn the way the real session does once the command has run. */
  const finishRegistration = (ok = true) => {
    const input = adapter.last.submitted[adapter.last.submitted.length - 1];
    if (ok) registered.add(`night-desk:${adapter.last.sessionId()}:${adapter.last.pid}:${adapter.last.processStartedAt}`);
    adapter.last.emit({ type: "turn_started", native_turn_id: `turn-${input.input_id}`, input_id: input.input_id });
    adapter.last.emit({ type: "turn_completed", native_turn_id: `turn-${input.input_id}`, outcome: "success" });
  };
  /** The rename's one commit: the keeper's own registration now carries another name. */
  const renameRegistration = (to: string) => {
    for (const entry of [...registered]) {
      registered.delete(entry);
      registered.add(`${to}${entry.slice(entry.indexOf(":"))}`);
    }
  };
  return { dataDir, store, adapter, server, make, registered, unregistered, finishRegistration, renameRegistration, clock };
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
    // The earlier process's registration stays on record: the resumed session has the same id,
    // and only the process tells the two apart.
    expect(registered.size).toBe(1);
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

  test("carries a new name to its remote entry once, and keeps the old title on record when the harness will not take it", async () => {
    const { store, adapter, server, finishRegistration, registered, renameRegistration } = setup();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    await server.tick();
    finishRegistration();
    const handle = adapter.last;
    // A new entry carries the name it was asked for, so there is nothing to rename.
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_title: "keeper night-desk", remote_title_tried: null });
    await server.tick();
    await settle();
    expect(handle.renameCalls).toEqual([]);

    // The operator renames it: same record, same entry, and the next tick asks the harness for the new title.
    store.renameKeeper("keeper-night-desk", "night-desk", "day-desk", "human:op", "t2");
    renameRegistration("day-desk");
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ alias: "day-desk", remote_title: "keeper night-desk" });
    await server.tick();
    await settle();
    expect(handle.renameCalls).toEqual([{ entry: String(handle.pid), title: "keeper day-desk" }]);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_title: "keeper day-desk", remote_title_tried: null });
    // Registered under its new name, it is not asked to register again, and the title is not asked for twice.
    await server.tick();
    await settle();
    expect(handle.renameCalls).toHaveLength(1);
    expect(handle.submitted).toHaveLength(1);

    // A harness that will not rename is asked once; the old title stays on record for status.
    handle.renameTaken = false;
    store.renameKeeper("keeper-night-desk", "day-desk", "dusk-desk", "human:op", "t3");
    renameRegistration("dusk-desk");
    await server.tick();
    await settle();
    await server.tick();
    await settle();
    expect(handle.renameCalls).toHaveLength(2);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ alias: "dusk-desk", remote_title: "keeper day-desk", remote_title_tried: "keeper dusk-desk" });

    // A replaced process reattaches the entry under the current name and is asked once more.
    handle.emit({ type: "exited", code: 1, signal: null });
    store.setNextStart("keeper-night-desk", null);
    await server.tick();
    expect(adapter.last.remoteCalls).toEqual([{ enabled: true, name: "keeper dusk-desk", reattach_session_id: `remote-${handle.pid}` }]);
    registered.add(`dusk-desk:${adapter.last.sessionId()}:${adapter.last.pid}:${adapter.last.processStartedAt}`);
    await server.tick();
    await settle();
    expect(adapter.last.renameCalls).toEqual([{ entry: String(handle.pid), title: "keeper dusk-desk" }]);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_title: "keeper dusk-desk", remote_title_tried: null });
  });

  test("takes its name from its registration, so a rename the server's record missed is finished before anything is done in its name", async () => {
    const { store, adapter, server, finishRegistration, renameRegistration } = setup();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    await server.tick();
    finishRegistration();
    const handle = adapter.last;
    await server.tick();
    expect(handle.submitted).toHaveLength(1);

    // The rename committed in the rooms database and the server's copy was never written.
    renameRegistration("day-desk");
    await server.tick();
    await settle();
    // The record follows, the keeper is not asked to register under its old name, and its entry gets the new title.
    expect((JSON.parse(store.worker("keeper-night-desk")!.spec_json) as WorkerSpec).keeper?.alias).toBe("day-desk");
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ alias: "day-desk", remote_title: "keeper day-desk" });
    expect(handle.submitted).toHaveLength(1);
    expect(handle.renameCalls).toEqual([{ entry: String(handle.pid), title: "keeper day-desk" }]);
    expect(store.db.prepare("SELECT actor, detail FROM audit WHERE action = 'keeper_renamed'").all())
      .toEqual([{ actor: "server", detail: JSON.stringify({ from: "night-desk", to: "day-desk" }) }]);
  });

  test("keeps each title answer with the entry it was about and then asks for the latest name", async () => {
    const { store, adapter, server, finishRegistration, renameRegistration, clock } = setup();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    const title = () => store.keeperSession("keeper-night-desk");
    await server.tick();
    finishRegistration();
    const handle = adapter.last;
    handle.renameHeld = [];

    // A to B is asked and not yet answered when the operator renames B back to A.
    renameRegistration("day-desk");
    await server.tick();
    await settle();
    expect(handle.renameHeld.map(held => held.title)).toEqual(["keeper day-desk"]);
    renameRegistration("night-desk");
    await server.tick();
    await settle();
    // One request at a time: the newer name waits for the answer.
    expect(handle.renameCalls).toHaveLength(1);
    handle.renameHeld.shift()!.answer(true);
    await settle();
    // The answer is what Claude's list now shows, though the keeper is called something else again.
    expect(title()).toMatchObject({ alias: "night-desk", remote_title: "keeper day-desk" });
    await server.tick();
    await settle();
    expect(handle.renameHeld.map(held => held.title)).toEqual(["keeper night-desk"]);
    handle.renameHeld.shift()!.answer(true);
    await settle();
    expect(title()).toMatchObject({ remote_title: "keeper night-desk", remote_title_tried: null });

    // No answer is not a refusal: the shown title is unknown, nothing is claimed, and it is asked again later.
    renameRegistration("dusk-desk");
    await server.tick();
    await settle();
    handle.renameHeld.shift()!.answer(new Error("no answer"));
    await settle();
    expect(title()).toMatchObject({ alias: "dusk-desk", remote_title: "", remote_title_tried: null });
    await server.tick();
    await settle();
    expect(handle.renameCalls).toHaveLength(3);
    clock.at += 61_000;
    await server.tick();
    await settle();
    expect(handle.renameHeld.map(held => held.title)).toEqual(["keeper dusk-desk"]);
    // A refusal is definite: asked once, and the title that was last confirmed is unknown here, so none is claimed.
    handle.renameHeld.shift()!.answer(false);
    await settle();
    expect(title()).toMatchObject({ remote_title: "", remote_title_tried: "keeper dusk-desk" });
    clock.at += 61_000;
    await server.tick();
    await settle();
    expect(handle.renameCalls).toHaveLength(4);
    expect(store.db.prepare("SELECT action FROM audit WHERE action LIKE 'keeper_remote_rename%' ORDER BY id").all().map(row => (row as { action: string }).action))
      .toEqual(["keeper_remote_renamed", "keeper_remote_renamed", "keeper_remote_rename_unanswered", "keeper_remote_rename_refused"]);

    // An answer about an entry the keeper no longer has is not recorded against the new one.
    store.recordKeeperRemoteTitle("keeper-night-desk", "https://remote.example/other", "keeper stale", "taken");
    expect(title()?.remote_title).toBe("");
  });

  test("asks for a new remote entry when the earlier one cannot be reattached, and runs without one when that fails too", async () => {
    const { store, adapter, server, finishRegistration } = setup();
    await server.tick();
    finishRegistration();
    const first = adapter.last;
    adapter.prepare = (handle) => {
      handle.remote = async (input) => {
        if (input.reattach_session_id) throw new RemoteControlRefused();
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
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_error: "uncertain", remote_state: "uncertain", generation: 3 });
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
    expect(unregistered).toEqual([{ alias: "night-desk", processes: [
      { session_id: "native-keeper", pid: adapter.handles[0].pid, process_started_at: adapter.handles[0].processStartedAt }] }]);
    expect(registered.size).toBe(0);
    expect(store.worker("keeper-night-desk")).toBeNull();
    expect(store.keeperSession("keeper-night-desk")).toBeNull();
    expect(store.db.prepare("SELECT action FROM audit WHERE action = 'keeper_retired'").all()).toHaveLength(1);
  });

  test("keeps the saved remote entry and asks for no second one when the answer to a reattach is lost", async () => {
    const { store, adapter, server, finishRegistration } = setup();
    await server.tick();
    finishRegistration();
    const first = adapter.last;
    adapter.prepare = (handle) => { handle.remote = async () => { throw new Error("no answer"); }; };
    first.emit({ type: "exited", code: 1, signal: null });
    store.setNextStart("keeper-night-desk", null);
    await server.tick();
    expect(adapter.last.remoteCalls).toEqual([{ enabled: true, name: "keeper night-desk", reattach_session_id: `remote-${first.pid}` }]);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_session_id: `remote-${first.pid}`, remote_error: "uncertain", remote_state: "uncertain", generation: 2 });
    // The next start still reattaches the entry it had.
    adapter.prepare = null;
    adapter.last.emit({ type: "exited", code: 1, signal: null });
    store.setNextStart("keeper-night-desk", null);
    await server.tick();
    expect(adapter.last.remoteCalls[0].reattach_session_id).toBe(`remote-${first.pid}`);
  });

  test("is not forgotten when it was started again while being stopped", async () => {
    const { store, adapter, server, finishRegistration, registered, unregistered } = setup();
    await server.tick();
    finishRegistration();
    store.setDesired("keeper-night-desk", "stopped", "human:op", "t");
    // The operator's start lands after the tick read the stopped record and before it retires the keeper.
    const worker = store.worker("keeper-night-desk")!;
    store.setDesired("keeper-night-desk", "running", "human:op", "t", true);
    await (server as unknown as { reconcileWorker(row: typeof worker): Promise<void> }).reconcileWorker(worker);
    expect(adapter.last.stopped).toBe(true);
    expect(store.worker("keeper-night-desk")?.desired).toBe("running");
    expect(unregistered).toEqual([]);
    expect(registered.size).toBe(1);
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

  test("toggles remote control live with separated desired/confirmed state, refusal, uncertain, and late-response fencing", async () => {
    const { store, adapter, server, finishRegistration } = setup();
    const settle = () => new Promise<void>(resolve => setTimeout(resolve, 15));
    await server.tick();
    finishRegistration();
    const handle = adapter.last;
    const url = `https://remote.example/${handle.pid}`;
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({
      remote_state: "on", remote_url: url, remote_version: 1, generation: 1
    });

    // 1. Live disable confirmed only when remoteControl(false) resolves null.
    let resolveDisable!: (value: { remote_session_id: string; url: string } | null) => void;
    handle.remote = (input) => {
      expect(input).toEqual({ enabled: false });
      return new Promise(resolve => { resolveDisable = resolve; });
    };
    const w0 = store.worker("keeper-night-desk")!;
    store.setKeeperRemoteControl({
      worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
      expected_version: w0.desired_version, enabled: false, actor: "human:op", at: "t1"
    });
    // Desired flipped to false, but live confirmed state is still version 1 until confirmed.
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_state: "on", remote_version: 1 });
    await server.tick();
    resolveDisable(null);
    await settle();
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({
      remote_state: "off", remote_url: null, remote_error: null, remote_version: 2
    });

    // 2. Live enable refused -> remote_state=refused; retry succeeds -> remote_state=on.
    handle.remote = async () => { throw new RemoteControlRefused(); };
    const w1 = store.worker("keeper-night-desk")!;
    store.setKeeperRemoteControl({
      worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
      expected_version: w1.desired_version, enabled: true, actor: "human:op", at: "t2"
    });
    await server.tick();
    await settle();
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({
      remote_state: "refused", remote_error: "unavailable", remote_version: 3
    });
    handle.remote = async () => ({ remote_session_id: "remote-rebuilt", url: "https://remote.example/code/rebuilt" });
    const w2 = store.worker("keeper-night-desk")!;
    store.setKeeperRemoteControl({
      worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
      expected_version: w2.desired_version, enabled: true, actor: "human:op", at: "t3"
    });
    await server.tick();
    await settle();
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({
      remote_state: "on", remote_url: "https://remote.example/code/rebuilt", remote_error: null, remote_version: 4
    });

    // 3. Live disable refusal preserves prior URL and does not prove disable.
    handle.remote = async () => { throw new RemoteControlRefused(); };
    const w3 = store.worker("keeper-night-desk")!;
    store.setKeeperRemoteControl({
      worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
      expected_version: w3.desired_version, enabled: false, actor: "human:op", at: "t4"
    });
    await server.tick();
    await settle();
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({
      remote_state: "refused", remote_url: "https://remote.example/code/rebuilt", remote_error: "unavailable", remote_version: 5
    });

    // 4. Live disable uncertain (lost response) preserves prior URL and does not prove disable.
    handle.remote = async () => { throw new Error("timeout"); };
    const w4 = store.worker("keeper-night-desk")!;
    store.setKeeperRemoteControl({
      worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
      expected_version: w4.desired_version, enabled: false, actor: "human:op", at: "t5"
    });
    await server.tick();
    await settle();
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({
      remote_state: "uncertain", remote_url: "https://remote.example/code/rebuilt", remote_error: "uncertain", remote_version: 6
    });
    // Cannot issue a second bridge enable while uncertain on this generation.
    expect(() => store.setKeeperRemoteControl({
      worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
      expected_version: 6, enabled: true, actor: "human:op", at: "t6"
    })).toThrow(/uncertain/i);

    // 5. Late response is dropped when a newer control change lands before the wire resolves.
    let resolveLate!: (value: null) => void;
    handle.remote = () => new Promise(resolve => { resolveLate = resolve; });
    store.setKeeperRemoteControl({
      worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
      expected_version: 6, enabled: false, actor: "human:op", at: "t7"
    });
    await server.tick();
    // Restart bumps desired_version before the wire call answers.
    store.requestRestart("keeper-night-desk", false, "human:op", "t8");
    resolveLate(null);
    await settle();
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_state: "uncertain", remote_version: 6 });

    // 6. Audit logs never contain remote URLs or remote session IDs.
    const auditText = JSON.stringify(store.db.prepare("SELECT * FROM audit").all());
    expect(auditText).not.toContain("https://remote.example");
    expect(auditText).not.toContain("remote-rebuilt");
  });

  test("regular room members never invoke remoteControl on startup or reconcile", async () => {
    const { store, adapter, server, dataDir, clock } = setup();
    const roomDir = path.join(dataDir, "member-room");
    fs.mkdirSync(roomDir, { recursive: true });
    store.addWorker({
      worker_id: "room-member-claude", harness: "claude", cwd: roomDir,
      permissions: { harness: "claude", mode: "default" }, env: []
    }, "human:op", "t0");
    await server.tick();
    clock.at += 10_000;
    await server.tick();
    const memberHandle = adapter.handles.find(h => h.spec.worker_id === "room-member-claude")!;
    expect(memberHandle).toBeDefined();
    expect(memberHandle.remoteCalls).toEqual([]);
  });

  test("records uncertain on disable timeout (CONTROL_TIMEOUT) and non-null disable reply (D04)", async () => {
    const { store, adapter, server } = setup({ remote_control: true });
    await server.tick();
    const handle = adapter.last;
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_state: "on", remote_version: 1 });

    // 1. Real KEEPER_REMOTE_TIMEOUT_MS timeout on disable -> uncertain (never "off").
    vi.useFakeTimers();
    try {
      handle.remote = () => new Promise(() => {});
      store.setKeeperRemoteControl({
        worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
        expected_version: 1, enabled: false, actor: "human:op", at: "t1"
      });
      await server.tick();
      await vi.advanceTimersByTimeAsync(15_500);
      expect(store.keeperSession("keeper-night-desk")).toMatchObject({
        remote_state: "uncertain", remote_error: "uncertain", remote_version: 2
      });
    } finally {
      vi.useRealTimers();
    }

    // 2. Non-null RemoteControlEntry returned from disable -> uncertain (only null confirms disable).
    handle.remote = async () => ({ remote_session_id: "still-on", url: "https://remote.example/still-on" });
    store.setKeeperRemoteControl({
      worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
      expected_version: 2, enabled: false, actor: "human:op", at: "t2"
    });
    await server.tick();
    await settle();
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({
      remote_state: "uncertain", remote_error: "uncertain", remote_version: 3
    });
  });

  test("commitFenced individually drops late replies on desired_version bump (D02), session swap (D03), and handle swap (D01)", async () => {
    // D02: desired_version-only bump (no restart_next) drops late disable reply.
    {
      const { store, adapter, server } = setup({ remote_control: true });
      await server.tick();
      const handle = adapter.last;
      let resolveLate!: (value: null) => void;
      handle.remote = () => new Promise(resolve => { resolveLate = resolve; });
      store.setKeeperRemoteControl({
        worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
        expected_version: 1, enabled: false, actor: "human:op", at: "t1"
      });
      await server.tick();
      // Bump desired_version ONLY while keeping desired='running' and restart_next=0.
      store.db.prepare("UPDATE workers SET desired_version = desired_version + 1 WHERE worker_id = ?").run("keeper-night-desk");
      resolveLate(null);
      await settle();
      expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_state: "on", remote_version: 1 });
    }

    // D03: session_id change ONLY (same handle, same desired_version, restart_next=0) drops late disable reply.
    {
      const { store, adapter, server } = setup({ remote_control: true });
      await server.tick();
      const handle = adapter.last;
      let resolveLate!: (value: null) => void;
      handle.remote = () => new Promise(resolve => { resolveLate = resolve; });
      store.setKeeperRemoteControl({
        worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
        expected_version: 1, enabled: false, actor: "human:op", at: "t1"
      });
      await server.tick();
      store.db.prepare("UPDATE generations SET session_id = ? WHERE worker_id = ? AND generation = 1").run("swapped-session", "keeper-night-desk");
      resolveLate(null);
      await settle();
      expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_state: "on", remote_version: 1 });
    }

    // D01: handle replacement ONLY (same DB desired_version/generation/session_id, restart_next=0) drops late disable reply.
    {
      const { store, adapter, server } = setup({ remote_control: true });
      await server.tick();
      const handle = adapter.last;
      let resolveLate!: (value: null) => void;
      handle.remote = () => new Promise(resolve => { resolveLate = resolve; });
      store.setKeeperRemoteControl({
        worker_id: "keeper-night-desk", alias: "night-desk", generation: 1, session_id: "native-keeper",
        expected_version: 1, enabled: false, actor: "human:op", at: "t1"
      });
      await server.tick();
      // Replace the active handle map entry without changing the DB row.
      const handlesMap = (server as unknown as { handles: Map<string, unknown> }).handles;
      handlesMap.set("keeper-night-desk", { ...handle });
      resolveLate(null);
      await settle();
      expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_state: "on", remote_version: 1 });
    }
  });

  test("daemon blocks second bridge after uncertain (D05), deduplicates concurrent ticks (D09), and skips title sync while busy (D13)", async () => {
    const { store, adapter, server, finishRegistration, renameRegistration } = setup({ remote_control: true });
    await server.tick();
    finishRegistration(true);
    const handle = adapter.last;
    const startupCalls = handle.remoteCalls.length;
    expect(startupCalls).toBe(1);

    // D09 + D13: hold an in-flight remoteControl call while keeper.remote_control=true,
    // session.remote_state="on", and alias is renamed so keeperRemoteBusy is the ONLY guard
    // stopping syncKeeperRemoteTitle (D13) and duplicate remoteControl calls (D09).
    let resolveToggle!: (value: { remote_session_id: string; url: string }) => void;
    handle.remote = () => new Promise(resolve => { resolveToggle = resolve; });
    renameRegistration("later-desk");
    store.renameKeeper("keeper-night-desk", "night-desk", "later-desk", "human:op", "t1");
    // Bump desired_version while keeping remote_control=true and remote_state="on" so
    // syncKeeperRemoteControl enters applyKeeperRemoteControl and sets keeperRemoteBusy.
    store.db.prepare("UPDATE workers SET desired_version = 2 WHERE worker_id = ?").run("keeper-night-desk");
    await server.tick();
    await server.tick();
    await server.tick();
    // D09: only one remoteControl call per desired_version despite repeated ticks while in flight.
    expect(handle.remoteCalls).toHaveLength(startupCalls + 1);
    // D13: syncKeeperRemoteTitle did not call renameRemoteControl while keeperRemoteBusy held the worker.
    expect(handle.renameCalls).toEqual([]);
    const priorUrl = store.keeperSession("keeper-night-desk")!.remote_url!;
    const priorRemoteId = store.keeperSession("keeper-night-desk")!.remote_session_id!;
    resolveToggle({ remote_session_id: priorRemoteId, url: priorUrl });
    await settle();
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({ remote_state: "on", remote_version: 2 });
    // Now that keeperRemoteBusy is released, the next tick runs syncKeeperRemoteTitle (proving D13 was the active guard).
    await server.tick();
    await settle();
    expect(handle.renameCalls).toHaveLength(1);

    // D05: daemon's own no-second-bridge guard refuses enable on an uncertain generation even if store R10 is bypassed.
    store.recordKeeperRemote("keeper-night-desk", "later-desk", 1, "t3", {
      state: "uncertain", remote_error: "uncertain", version: 2
    });
    const spec = JSON.parse(store.worker("keeper-night-desk")!.spec_json) as WorkerSpec;
    spec.keeper = { ...spec.keeper!, remote_control: true };
    store.db.prepare("UPDATE workers SET spec_json = ?, desired_version = 3 WHERE worker_id = ?")
      .run(JSON.stringify(spec), "keeper-night-desk");
    const callsBeforeEnable = handle.remoteCalls.length;
    await server.tick();
    await settle();
    expect(handle.remoteCalls).toHaveLength(callsBeforeEnable);
    expect(store.keeperSession("keeper-night-desk")).toMatchObject({
      remote_state: "uncertain", remote_error: "uncertain", remote_version: 3
    });
  });
});
