import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerSnapshot } from "../src/server/snapshot.js";
import { ServerStore } from "../src/server/state.js";
import { removeStoppedWorker, requestWorkerControl } from "../src/server/worker-control.js";
import { TalkingStickService } from "../src/service.js";

const HOST = "fixture-host";
const OPERATOR = "human:operator";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const step of cleanup.splice(0).reverse()) step(); });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-retired-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  let now = Date.parse("2026-12-29T10:00:00.000Z");
  const at = () => new Date(now).toISOString();
  const started = "2026-12-29T09:00:00.000Z";
  const gone = new Set<number>();
  const unknown = new Set<number>();
  const open = () => new TalkingStickService({ dataDir, hostId: HOST, now: () => new Date(now), processLivenessChecker: metadata => {
    const pid = Number(metadata.harness_pid ?? metadata.pid);
    return unknown.has(pid) ? "unknown" : gone.has(pid) ? "gone" : "alive";
  } });
  let service = open();
  cleanup.push(() => service.close());
  const paths = serverPaths(prepareServerRoot(dataDir).dir);
  const store = new ServerStore(paths.database);
  cleanup.push(() => store.close());
  const folder = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return fs.realpathSync(dir);
  };
  const cwd = folder("room");
  const addWorker = (worker: string, dir = cwd) => store.addWorker({ worker_id: worker, harness: "claude", cwd: dir,
    permissions: { harness: "claude", mode: "default" }, env: [] }, OPERATOR, at());
  /** A worker process starts and its session joins the room. */
  const run = (worker: string, generation: number, pid: number, session: string, agent = `claude:${session}`, dir = cwd) => {
    now += 1_000;
    store.recordGeneration({ worker_id: worker, generation, pid, process_started_at: started, pgid: pid, session_id: session, state: "idle", started_at: at() });
    return join(worker, generation, pid, session, agent, dir);
  };
  const join = (worker: string | null, generation: number, pid: number, session: string, agent = `claude:${session}`, dir = cwd, host = HOST, harness = "claude") => {
    const { room_id } = service.joinPath({ context_path: dir, agent_id: agent, process_metadata: { host_id: host, pid, process_started_at: started,
      session_kind: "harness_cli", display_name: harness, harness_name: harness, harness_session_id: `harness:${session}`, harness_host_id: host,
      harness_pid: pid, harness_process_started_at: started } });
    if (worker) service.registerNativeWakeEndpoint({ room_id, agent_id: agent, transport: "server", address: `${paths.legacySocket}#${worker}@${generation}`,
      secret: `secret-${session}`, harness_session_id: `harness:${session}`, host_id: HOST });
    return room_id;
  };
  const die = (worker: string, generation: number, pid: number, reason = "crashed") => {
    now += 1_000;
    gone.add(pid);
    store.endGeneration(worker, generation, at(), { reason, code: 0, signal: null });
  };
  const sessionEnd = (session: string, pid: number) => service.recordSessionLifecycle({ harness: "claude", sessionId: session, pid,
    processStartedAt: started, event: "SessionEnd" });
  const view = (room: string) => {
    const snapshot = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR, new Date(now));
    const entry = snapshot.rooms.find(item => item.id === room);
    return {
      lost: snapshot.needs.filter(need => need.kind === "lost_agent" && need.room_id === room).map(need => need.subject_id),
      others: snapshot.needs.filter(need => need.kind !== "lost_agent").map(need => need.kind),
      count: entry?.counts.lost, agents: new Map(entry?.agents.map(agent => [agent.id, agent]))
    };
  };
  return { get service() { return service; }, store, paths, gone, unknown, cwd, folder, at, addWorker, run, join, die, sessionEnd, view,
    advance: (ms: number) => { now += ms; }, reopen: () => { service.close(); service = open(); } };
}

test.each(["crash", "session end"])("a worker's replaced session stops being reported once its next one joins (%s)", how => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "old");
  if (how === "session end") f.sessionEnd("old", 501);
  f.die("w1", 1, 501);
  // A new session has started for the worker, but until it joins, the room has lost someone.
  f.store.recordGeneration({ worker_id: "w1", generation: 2, pid: 502, process_started_at: f.at(), pgid: 502, session_id: "new", state: "starting", started_at: f.at() });
  expect(f.view(room)).toMatchObject({ lost: ["claude:old"], count: 1 });
  f.store.db.prepare("DELETE FROM generations WHERE generation = 2").run();
  f.run("w1", 2, 502, "new");
  expect(f.view(room)).toMatchObject({ lost: [], count: 0 });
  // The member and the room's history are still there, and say what happened.
  expect(f.view(room).agents.get("claude:old")).toMatchObject({ state: "lost", doing: "Replaced by claude", retired: { reason: "replaced", by: "claude:new" } });
  const events = f.service.getRecentRoomEvents({ room_id: room, limit: 50 });

  // A refresh, and a restart of everything that reads it, agree.
  f.reopen();
  expect(f.view(room)).toMatchObject({ lost: [], count: 0 });
  expect(f.service.getRecentRoomEvents({ room_id: room, limit: 50 })).toEqual(events);

  // Losing the new one is one real loss. It does not bring the old notice back.
  f.die("w1", 2, 502);
  f.store.hold("w1", "crash_loop", f.at());
  expect(f.view(room)).toMatchObject({ lost: ["claude:new"], count: 1 });
});

test("a live session with the same name or harness does not hide a loss", () => {
  const f = setup();
  f.addWorker("w1");
  f.addWorker("w2");
  const room = f.run("w1", 1, 501, "lost");
  f.run("w2", 1, 601, "other");
  f.run("w2", 2, 602, "other-next");
  f.join(null, 0, 701, "person");
  f.die("w1", 1, 501);
  f.store.hold("w1", "crash_loop", f.at());
  f.advance(45 * 60_000);
  expect(f.view(room)).toMatchObject({ lost: ["claude:lost"], count: 1 });
  expect(f.view(room).agents.get("claude:lost")).not.toHaveProperty("retired");
});

test("a replacement in another room leaves the loss in this one", () => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "old");
  f.die("w1", 1, 501);
  f.run("w1", 2, 502, "new", "claude:new", f.folder("elsewhere"));
  expect(f.view(room).lost).toEqual(["claude:old"]);
});

test("the same session back under another name retires the old one", () => {
  const f = setup();
  const room = f.join(null, 0, 501, "s1", "claude:before");
  f.gone.add(501);
  expect(f.view(room).lost).toEqual(["claude:before"]);
  f.advance(1_000);
  f.join(null, 0, 502, "s1", "claude:after");
  expect(f.view(room)).toMatchObject({ lost: [], count: 0 });
  expect(f.view(room).agents.get("claude:before")).toMatchObject({ retired: { reason: "rejoined", by: "claude:after" } });
});

test("a worker someone stopped is not reported, one the server stopped after losing it is", () => {
  const f = setup();
  f.addWorker("w1");
  f.addWorker("w2");
  const room = f.run("w1", 1, 501, "asked");
  f.run("w2", 1, 601, "vanished");
  requestWorkerControl(f.store, "stop", "w1", OPERATOR, f.at());
  f.die("w1", 1, 501, "stopped");
  f.store.requestGenerationStop({ worker_id: "w2", generation: 1, pid: 601, process_started_at: "2026-12-29T09:00:00.000Z", desired_version: 1 },
    "server", f.at(), { reason: "recovery_expired", room_id: room, agent_id: "claude:vanished" });
  f.die("w2", 1, 601, "stopped");
  expect(f.view(room)).toMatchObject({ lost: ["claude:vanished"], count: 1 });
  expect(f.view(room).agents.get("claude:asked")).toMatchObject({ doing: "Stopped", retired: { reason: "stopped" } });
});

test("a removed worker's member is retired, and a later worker of the same name starts clean", () => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "removed");
  f.sessionEnd("removed", 501);
  requestWorkerControl(f.store, "stop", "w1", OPERATOR, f.at());
  f.die("w1", 1, 501, "stopped");
  removeStoppedWorker(f.store, path.dirname(f.paths.database), "w1", OPERATOR, f.at());
  expect(f.view(room)).toMatchObject({ lost: [], count: 0 });
  expect(f.view(room).agents.get("claude:removed")).toMatchObject({ doing: "Worker removed", retired: { reason: "removed" } });

  f.advance(60_000);
  f.addWorker("w1");
  f.run("w1", 1, 801, "second");
  f.die("w1", 1, 801);
  f.store.hold("w1", "crash_loop", f.at());
  expect(f.view(room)).toMatchObject({ lost: ["claude:second"], count: 1 });
});

test("a removed worker whose session never reported its end is retired too", () => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "removed");
  requestWorkerControl(f.store, "stop", "w1", OPERATOR, f.at());
  f.die("w1", 1, 501, "stopped");
  removeStoppedWorker(f.store, path.dirname(f.paths.database), "w1", OPERATOR, f.at());
  expect(f.view(room)).toMatchObject({ lost: [], count: 0 });
});

test("a lost member holding the stick stays reported after a replacement", () => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "holder");
  f.service.db.prepare("UPDATE path_rooms SET owner = 'claude:holder', state = 'owned' WHERE room_id = ?").run(room);
  f.die("w1", 1, 501);
  f.run("w1", 2, 502, "next");
  expect(f.view(room).lost).toEqual(["claude:holder"]);
  f.service.db.prepare("UPDATE path_rooms SET owner = NULL, state = 'idle' WHERE room_id = ?").run(room);
  expect(f.view(room).lost).toEqual([]);
});

test("a lost member whose process cannot be checked stays reported", () => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "old");
  f.sessionEnd("old", 501);
  f.die("w1", 1, 501);
  f.run("w1", 2, 502, "new");
  expect(f.view(room).lost).toEqual([]);
  f.gone.delete(501);
  f.unknown.add(501);
  expect(f.view(room)).toMatchObject({ lost: ["claude:old"], count: 1 });
});

test("an earlier removal says nothing about a later worker of the same name, even once its run is no longer on record", () => {
  const f = setup();
  f.addWorker("w1");
  requestWorkerControl(f.store, "stop", "w1", OPERATOR, f.at());
  removeStoppedWorker(f.store, path.dirname(f.paths.database), "w1", OPERATOR, f.at());
  f.advance(60_000);
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "later");
  f.die("w1", 1, 501);
  f.store.db.prepare("DELETE FROM generations").run();
  f.store.hold("w1", "crash_loop", f.at());
  expect(f.view(room)).toMatchObject({ lost: ["claude:later"], count: 1 });
});

test("a session end that arrives after the replacement joined does not bring the notice back", () => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "old");
  f.die("w1", 1, 501);
  f.run("w1", 2, 502, "new");
  expect(f.view(room).lost).toEqual([]);
  f.advance(1_000);
  expect(f.sessionEnd("old", 501)).toBe(1);
  expect(f.view(room)).toMatchObject({ lost: [], count: 0 });
  expect(f.view(room).agents.get("claude:old")).toMatchObject({ retired: { reason: "replaced", by: "claude:new" } });
  expect(f.view(room).agents.get("claude:new")).toMatchObject({ state: "idle" });
});

test("an archived room reports nobody as lost, and a restored one only real losses", () => {
  const f = setup();
  f.addWorker("w1");
  f.addWorker("w2");
  const room = f.run("w1", 1, 501, "old");
  f.run("w2", 1, 601, "vanished");
  f.die("w1", 1, 501);
  f.run("w1", 2, 502, "new");
  f.die("w2", 1, 601);
  f.store.hold("w2", "crash_loop", f.at());
  const archive = (at: string | null) => f.service.db.prepare("UPDATE path_rooms SET archived_at = ? WHERE room_id = ?").run(at, room);
  archive(f.at());
  expect(f.view(room).lost).toEqual([]);
  archive(null);
  expect(f.view(room)).toMatchObject({ lost: ["claude:vanished"], count: 1 });
});

test("blockers, holds and other losses stay while an obsolete notice goes", () => {
  const f = setup();
  f.addWorker("w1");
  f.addWorker("w2");
  const room = f.run("w1", 1, 501, "old");
  f.run("w2", 1, 601, "held");
  f.service.addBlocker({ room_id: room, agent_id: "claude:held", body: "Choose" });
  f.die("w1", 1, 501);
  f.run("w1", 2, 502, "new");
  f.die("w2", 1, 601);
  f.store.hold("w2", "crash_loop", f.at());
  const view = f.view(room);
  expect(view.others).toEqual(expect.arrayContaining(["blocker", "held_worker"]));
  expect(view).toMatchObject({ lost: ["claude:held"], count: 1 });
});

/** The one session of a worker, resumed under a second name, and then lost for good. */
function resumedAndLost(f: ReturnType<typeof setup>, between: () => void, after: () => void) {
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "same", "claude:one");
  f.die("w1", 1, 501);
  between();
  f.run("w1", 2, 502, "same", "claude:two");
  after();
  f.die("w1", 2, 502);
  f.store.hold("w1", "crash_loop", f.at());
  f.reopen();
  return room;
}

test.each(["a late session end", "a clock that went back"])("a resumed session lost for good is reported once, after %s", how => {
  const f = setup();
  const late = how === "a late session end";
  const room = resumedAndLost(f, () => { if (!late) f.advance(-3_500); }, () => {
    if (late) { f.advance(500); expect(f.sessionEnd("same", 501)).toBe(1); }
  });
  expect(f.view(room)).toMatchObject({ lost: ["claude:two"], count: 1 });
  expect(f.view(room).agents.get("claude:one")).toMatchObject({ retired: { reason: "replaced", by: "claude:two" } });
  expect(f.view(room).agents.get("claude:two")).not.toHaveProperty("retired");
});

test("a late session end does not turn a session joined by hand around", () => {
  const f = setup();
  const room = f.join(null, 0, 501, "same", "claude:one");
  f.gone.add(501);
  f.advance(1_000);
  f.join(null, 0, 502, "same", "claude:two");
  f.advance(500);
  expect(f.sessionEnd("same", 501)).toBe(1);
  expect(f.view(room)).toMatchObject({ lost: [], count: 0 });
  f.gone.add(502);
  expect(f.view(room)).toMatchObject({ lost: ["claude:two"], count: 1 });
  // Without the date it joined, nothing says which came first.
  f.service.db.prepare("UPDATE lost_room_members SET member_json = '{}'").run();
  expect(f.view(room).lost.sort()).toEqual(["claude:one", "claude:two"]);
});

test("members never retire each other in a circle", () => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "same", "claude:one");
  f.die("w1", 1, 501);
  f.advance(-10_000);
  f.run("w1", 2, 502, "same", "claude:two");
  f.die("w1", 2, 502);
  f.join(null, 0, 503, "same", "claude:hand");
  f.gone.add(503);
  f.store.hold("w1", "crash_loop", f.at());
  // By run, one came before two; by join time two came before hand, and hand before one.
  const view = f.view(room);
  expect(view.lost.length).toBeGreaterThan(0);
  expect(view.agents.get("claude:one")).toMatchObject({ retired: { reason: "replaced", by: "claude:two" } });
  expect(view.lost).toContain("claude:two");
});

test("a session end that arrives after its worker was removed does not bring the notice back", () => {
  const f = setup();
  f.addWorker("w1");
  const room = f.run("w1", 1, 501, "removed");
  requestWorkerControl(f.store, "stop", "w1", OPERATOR, f.at());
  f.die("w1", 1, 501, "stopped");
  removeStoppedWorker(f.store, path.dirname(f.paths.database), "w1", OPERATOR, f.at());
  expect(f.view(room).lost).toEqual([]);
  f.advance(1_000);
  expect(f.sessionEnd("removed", 501)).toBe(1);
  expect(f.view(room)).toMatchObject({ lost: [], count: 0 });
});

test.each([["another host", "other-host", "claude"], ["another harness", HOST, "codex"]])(
  "a process with the same numbers on %s is not the worker's next one", (_, host, harness) => {
    const f = setup();
    f.addWorker("w1");
    const room = f.run("w1", 1, 501, "old");
    f.die("w1", 1, 501);
    f.store.recordGeneration({ worker_id: "w1", generation: 2, pid: 502, process_started_at: "2026-12-29T09:00:00.000Z", pgid: 502,
      session_id: "new", state: "starting", started_at: f.at() });
    f.join(null, 0, 502, "new", `${harness}:elsewhere`, f.cwd, host, harness);
    expect(f.view(room)).toMatchObject({ lost: ["claude:old"], count: 1 });
  });

test("a worker's earlier run never takes over from its last one, whatever the clock says", () => {
  const f = setup();
  const room = resumedAndLost(f, () => f.advance(-3_500), () => undefined);
  // The earlier one cannot be checked, so it is not retired itself.
  f.gone.delete(501);
  f.unknown.add(501);
  expect(f.view(room).lost).toContain("claude:two");
  expect(f.view(room).agents.get("claude:two")).not.toHaveProperty("retired");
});
