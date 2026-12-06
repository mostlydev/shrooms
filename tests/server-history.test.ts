import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { CRASH_LIMIT, CRASH_WINDOW_MS, HISTORY_PRUNE_INTERVAL_MS, Server } from "../src/server/daemon.js";
import { AUDIT_ROWS_KEPT, ENDED_GENERATIONS_KEPT, HISTORY_PRUNED_ACTION, HISTORY_RECORDS_KEPT } from "../src/server/history.js";
import { latestPaneHandoff, restorePaneHandoff, type PaneHandoffRecord } from "../src/server/pane-handoff.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import type { WorkerSpec } from "../src/server/adapter.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const base = Date.parse("2026-01-01T00:00:00.000Z");
const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();

function spec(workerId: string, cwd: string): WorkerSpec {
  return { worker_id: workerId, harness: "claude", cwd, permissions: { harness: "claude", mode: "default" },
    env: [{ name: "PATH", from: "inherit" }] };
}

/**
 * w1: 31 generations. Generation 5 never ended (a prior process still unproven),
 * the rest ended, and the latest left its room. Every generation has two inputs
 * and one denied request; gen 1 enrolled a session nobody resumes, gen 2 one
 * that the latest generation still resumes. w2: a stopped worker whose latest
 * pane handoff, like w1's membership stop, is older than 5,000 audit rows.
 */
function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-server-history-"));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => store.close());
  store.addWorker(spec("w1", dataDir), "human:op", at(0));
  store.addWorker(spec("w2", dataDir), "human:op", at(0));
  for (let generation = 1; generation <= 31; generation++) {
    const session = generation === 1 ? "s-old" : generation === 2 || generation === 31 ? "s-shared" : `s-${generation}`;
    store.recordGeneration({ worker_id: "w1", generation, pid: 1000 + generation, process_started_at: "start",
      pgid: null, session_id: session, state: "idle", started_at: at(generation) });
    for (const suffix of ["a", "b"]) {
      const inputId = `i-${generation}-${suffix}`;
      if (suffix === "a" && generation <= 2) {
        store.claimBootstrap("w1", session, inputId, generation, at(generation));
      } else {
        store.journalInput({ input_id: inputId, worker_id: "w1", generation, mode: "start_turn", source: "tt_envelope",
          created_at: at(generation) });
      }
    }
    store.recordRefusedApproval({ approval_id: `a-${generation}`, worker_id: "w1", generation, native_request_id: "r",
      tool: "Bash", summary: "ls", detail: "{}",
      // Generation 11's request is the newest one recorded, so tt server approvals lists it.
      requested_at: generation === 11 ? at(10_000) : at(generation) });
    if (generation !== 5) store.endGeneration("w1", generation, at(generation + 0.5), { code: 1 });
  }
  for (let crash = 0; crash < 10; crash++) store.recordCrash("w1", at(100 + crash));
  store.recordGeneration({ worker_id: "w2", generation: 1, pid: 2001, process_started_at: "start",
    pgid: null, session_id: "s-w2", state: "idle", started_at: at(1) });
  store.endGeneration("w2", 1, at(2), { code: 0 });

  const handoff = (state: PaneHandoffRecord["state"], extra: Partial<PaneHandoffRecord> = {}): PaneHandoffRecord => ({
    handoff_id: "h1", state, room_id: "room", room_path: dataDir, harness: "claude", generation: 1, pid: 2001,
    process_started_at: "start", session_id: "s-w2", mode: "resume", at: at(3), ...extra });
  store.audit(at(3), "human:op", "pane_handoff", "w2", handoff("recorded"));
  const stopped = store.setDesired("w2", "stopped", "human:op", at(3));
  store.audit(at(3), "human:op", "pane_handoff", "w2", handoff("stop_requested", { desired_version: stopped.desired_version }));
  for (const generation of [30, 31]) {
    store.audit(at(40), "server", "membership_stop", "w1", { reason: "kicked", room_id: "room", agent_id: "claude:w1",
      generation, pid: 1000 + generation, desired_version: 2 });
  }
  store.setDesired("w1", "stopped", "server", at(40));
  const insert = store.db.prepare("INSERT INTO audit (at, actor, action, worker_id, detail) VALUES (?, 'server', 'exit', ?, NULL)");
  store.transaction(() => { for (let row = 0; row < AUDIT_ROWS_KEPT + 100; row++) insert.run(at(200), row % 2 ? "w1" : "w2"); });
  return { dataDir, store };
}

const rows = (store: ServerStore, sql: string) => store.db.prepare(sql).all();
const generations = (store: ServerStore) =>
  (store.db.prepare("SELECT generation FROM generations WHERE worker_id = 'w1' ORDER BY generation").all() as Array<{ generation: number }>)
    .map(row => row.generation);
const readers = (store: ServerStore) => ({
  status: readServerWorkers(store.db).map(({ denied_requests: _denied, ...worker }) => worker),
  handoff: latestPaneHandoff(store.db, "w2"),
  recent: store.recentApprovals(),
  pending: store.pendingApprovals(),
  latest: store.latestGeneration("w1"),
  next: store.nextGenerationNumber("w1"),
  crashLoop: store.crashesSince("w1", at(105)) >= CRASH_LIMIT,
  crashes: Math.min(store.crashesSince("w1", at(107)), CRASH_LIMIT)
});
const refusal = (store: ServerStore) => {
  try {
    store.setDesired("w1", "running", "human:op", at(500));
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

test("keeps live and newest ended generations, and every row a reader decides from", () => {
  const { store } = fixture();
  const before = readers(store);
  const refusedBefore = refusal(store);
  expect(refusedBefore).toContain("stopped after its room membership ended");
  expect(before.status.find(worker => worker.worker_id === "w1")!.stop_reason).toBe("kicked");
  expect(before.status.find(worker => worker.worker_id === "w2")!.pane_handoff).toMatchObject({ state: "stop_requested" });
  const oldHandoff = (store.db.prepare("SELECT MIN(id) AS id FROM audit WHERE action = 'pane_handoff'").get() as { id: number }).id;
  const oldStop = (store.db.prepare(`SELECT id FROM audit WHERE action = 'membership_stop'
    AND json_extract(detail, '$.generation') = 30`).get() as { id: number }).id;

  const result = store.pruneHistory({ at: at(600) });

  // Generation 5 never ended; 12-31 are the newest 20 ended ones.
  const kept = [5, ...Array.from({ length: ENDED_GENERATIONS_KEPT }, (_, index) => 12 + index)];
  expect(generations(store)).toEqual(kept);
  expect(rows(store, "SELECT generation FROM generations WHERE worker_id = 'w2'")).toEqual([{ generation: 1 }]);
  // gen 2's enrolment stays with the session the latest generation resumes, and its input with it.
  expect(rows(store, "SELECT session_id, input_id FROM bootstrap_sessions ORDER BY session_id"))
    .toEqual([{ session_id: "s-shared", input_id: "i-2-a" }]);
  const inputGenerations = (store.db.prepare("SELECT DISTINCT generation FROM inputs ORDER BY generation").all() as Array<{ generation: number }>)
    .map(row => row.generation);
  expect(inputGenerations).toEqual([2, ...kept]);
  expect(rows(store, "SELECT COUNT(*) AS count FROM inputs")).toEqual([{ count: kept.length * 2 + 1 }]);
  // The newest request outlives its generation while tt server approvals lists it.
  const approvalGenerations = (store.db.prepare("SELECT generation FROM approvals ORDER BY generation").all() as Array<{ generation: number }>)
    .map(row => row.generation);
  expect(approvalGenerations).toEqual([5, 11, ...kept.slice(1)]);
  expect(rows(store, "SELECT COUNT(*) AS count FROM crashes")).toEqual([{ count: CRASH_LIMIT }]);
  expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

  const audit = store.db.prepare("SELECT id, action, detail FROM audit ORDER BY id").all() as Array<{ id: number; action: string; detail: string | null }>;
  const history = audit.filter(row => row.action !== HISTORY_PRUNED_ACTION);
  const older = history.slice(0, -AUDIT_ROWS_KEPT);
  // Beyond the newest 5,000: only w2's latest handoff and w1's latest-generation stop.
  expect(older.map(row => row.action)).toEqual(["pane_handoff", "membership_stop"]);
  expect(older.map(row => row.id)).not.toContain(oldHandoff);
  expect(older.map(row => row.id)).not.toContain(oldStop);
  expect(JSON.parse(older[1].detail!).generation).toBe(31);
  // This pass's own record sits outside the cap.
  expect(history).toHaveLength(AUDIT_ROWS_KEPT + 2);
  const marker = audit.filter(row => row.action === HISTORY_PRUNED_ACTION);
  expect(marker).toHaveLength(1);
  expect(JSON.parse(marker[0].detail!)).toEqual(result.counts);
  expect(result.counts).toEqual({ generations: 10, inputs: 19, approvals: 9, bootstrap_sessions: 1, crashes: 5, audit: 106 });
  expect(result.workers.w1).toMatchObject({ generations: 10, inputs: 19, approvals: 9, bootstrap_sessions: 1, crashes: 5 });
  expect(result.more).toBe(false);

  // Every reader answers as before. denied_requests counts what remains.
  expect(readers(store)).toEqual(before);
  expect(readServerWorkers(store.db).find(worker => worker.worker_id === "w1")!.denied_requests).toBe(approvalGenerations.length);
  expect(refusal(store)).toBe(refusedBefore);
  const record = latestPaneHandoff(store.db, "w2")!;
  expect(restorePaneHandoff(store, "w2", record, "human:op", at(700), "pane never opened")).toMatchObject({ state: "restored" });
  expect(store.worker("w2")!.desired).toBe("running");
});

test("a second pass deletes and records nothing", () => {
  const { store } = fixture();
  expect(store.pruneHistory({ at: at(600) }).deleted).toBeGreaterThan(0);
  const snapshot = () => ["generations", "inputs", "approvals", "bootstrap_sessions", "crashes", "audit"]
    .map(table => rows(store, `SELECT * FROM ${table} ORDER BY rowid`));
  const before = snapshot();
  expect(store.pruneHistory({ at: at(601) })).toMatchObject({ deleted: 0, more: false });
  expect(snapshot()).toEqual(before);
});

test("each batch deletes at most its limit from each table and converges on the same survivors", () => {
  const { store } = fixture();
  const { store: reference } = fixture();
  reference.pruneHistory({ at: at(600) });
  let batches = 0;
  for (;;) {
    const result = store.pruneHistory({ at: at(600 + batches), batch: 3 });
    batches++;
    // Every table, audit with the trim of this pass's own records included, stays within the limit.
    for (const [table, count] of Object.entries(result.counts)) expect(count, table).toBeLessThanOrEqual(3);
    if (!result.more) break;
    expect(batches).toBeLessThan(100);
  }
  expect(batches).toBeGreaterThan(3);
  for (const table of ["generations", "inputs", "approvals", "bootstrap_sessions", "crashes"]) {
    expect(rows(store, `SELECT * FROM ${table} ORDER BY rowid`), table).toEqual(rows(reference, `SELECT * FROM ${table} ORDER BY rowid`));
  }
  const kept = (s: ServerStore) => rows(s, `SELECT id, action FROM audit WHERE action != '${HISTORY_PRUNED_ACTION}'
    AND id < (SELECT MIN(id) FROM audit WHERE action = 'exit')`);
  expect(kept(store)).toEqual(kept(reference));
  const history = `SELECT COUNT(*) AS count FROM audit WHERE action != '${HISTORY_PRUNED_ACTION}'`;
  expect(rows(store, history)).toEqual(rows(reference, history));
});

test("a batch never deletes more audit rows than its limit, even when it also trims its own records", () => {
  const { store } = fixture();
  // Enough earlier records that this pass's own record puts them over their cap.
  const marker = store.db.prepare("INSERT INTO audit (at, actor, action, worker_id, detail) VALUES (?, 'server', ?, NULL, NULL)");
  for (let row = 0; row < HISTORY_RECORDS_KEPT + 5; row++) marker.run(at(590), HISTORY_PRUNED_ACTION);
  const audit = () => (store.db.prepare("SELECT COUNT(*) AS count FROM audit").get() as { count: number }).count;
  for (let batch = 0; batch < 6; batch++) {
    const before = audit();
    const result = store.pruneHistory({ at: at(600 + batch), batch: 4 });
    expect(result.counts.audit).toBeLessThanOrEqual(4);
    // One record written; ordinary rows and the pass's own old records together never exceed the limit.
    const gone = before + (result.deleted > 0 ? 1 : 0) - audit();
    expect(gone).toBeLessThanOrEqual(4);
    expect(gone).toBeGreaterThanOrEqual(result.counts.audit);
  }
});

test("the pass's own records are trimmed to their cap even when the last history batch used the whole audit limit", () => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-server-history-")));
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => { store.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const insert = store.db.prepare("INSERT INTO audit (at, actor, action, worker_id, detail) VALUES (?, 'server', ?, NULL, NULL)");
  store.transaction(() => {
    for (let row = 0; row < AUDIT_ROWS_KEPT + 2; row++) insert.run(at(1), "exit");
    for (let row = 0; row < HISTORY_RECORDS_KEPT; row++) insert.run(at(2), HISTORY_PRUNED_ACTION);
  });
  const records = () => (store.db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action = ?").get(HISTORY_PRUNED_ACTION) as { count: number }).count;
  const ordinary = () => (store.db.prepare("SELECT COUNT(*) AS count FROM audit WHERE action != ?").get(HISTORY_PRUNED_ACTION) as { count: number }).count;
  const census = store.pruneHistory({ dryRun: true });
  expect(census.counts.audit).toBe(2);
  // Each of the two history batches spends its whole limit of one and writes a record.
  const done = store.pruneHistory({ at: at(600), batch: 1, maxBatches: 100 });
  expect(done.more).toBe(false);
  // Only the two ordinary rows are reported; trimming the records is not.
  expect(done.counts.audit).toBe(2);
  expect(done.deleted).toBe(census.deleted);
  expect(ordinary()).toBe(AUDIT_ROWS_KEPT);
  expect(records()).toBe(HISTORY_RECORDS_KEPT);
  // A batch that only trims records writes none, so a later pass finds nothing at all.
  const before = store.db.prepare("SELECT MAX(id) AS id FROM audit").get();
  expect(store.pruneHistory({ at: at(700), maxBatches: 100 })).toMatchObject({ deleted: 0, more: false });
  expect(store.db.prepare("SELECT MAX(id) AS id FROM audit").get()).toEqual(before);
  // Stopped part-way with records still over their cap, the pass says more remains.
  insert.run(at(3), HISTORY_PRUNED_ACTION);
  insert.run(at(3), HISTORY_PRUNED_ACTION);
  expect(store.pruneHistory({ at: at(800), batch: 1 })).toMatchObject({ deleted: 0, more: true });
  expect(store.pruneHistory({ at: at(801), batch: 1 })).toMatchObject({ deleted: 0, more: false });
  expect(records()).toBe(HISTORY_RECORDS_KEPT);
});

test.each(["constructor", "__proto__", "toString"])("a worker named %s is counted like any other, in a census and in a real pass", (name) => {
  const { store, dataDir } = fixture();
  store.addWorker(spec(name, dataDir), "human:op", at(0));
  for (let crash = 0; crash < CRASH_LIMIT + 1; crash++) store.recordCrash(name, at(300 + crash));
  const census = store.pruneHistory({ dryRun: true });
  expect(Object.hasOwn(census.workers, name)).toBe(true);
  expect(census.workers[name]!.crashes).toBe(1);
  const done = store.pruneHistory({ at: at(600), maxBatches: 1_000 });
  expect(Object.hasOwn(done.workers, name)).toBe(true);
  expect(done.workers[name]!.crashes).toBe(1);
  expect(done.counts).toEqual(census.counts);
  expect(done.deleted).toBe(census.deleted);
});

test("the crash window holds and backs off exactly as before once old crashes are pruned", () => {
  const { store } = fixture();
  store.db.prepare("DELETE FROM crashes").run();
  for (const minutes of [0, 1, 2, 20, 21, 22, 23]) store.recordCrash("w1", at(1_000 + minutes));
  const since = (minutes: number) => new Date(Date.parse(at(1_000 + minutes)) - CRASH_WINDOW_MS).toISOString();
  const decide = () => [23, 24, 40].map(minutes => {
    const count = store.crashesSince("w1", since(minutes)) + 1;
    return count >= CRASH_LIMIT ? "hold" : count;
  });
  const before = decide();
  store.pruneHistory({ at: at(1_100) });
  expect(rows(store, "SELECT COUNT(*) AS count FROM crashes")).toEqual([{ count: CRASH_LIMIT }]);
  expect(decide()).toEqual(before);
});

test("the daemon prunes after startup, then waits out the interval unless a backlog remains", () => {
  const { store } = fixture();
  let clock = new Date(at(600));
  const server = new Server({ store, adapters: {}, processLiveness: () => "gone", now: () => clock });
  expect(server.pruneHistory()).toBe(0);
  server.reconcileStartup();
  expect(server.pruneHistory()).toBeGreaterThan(0);
  store.db.prepare("INSERT INTO crashes (worker_id, at) VALUES ('w1', ?)").run(at(1));
  expect(server.pruneHistory()).toBe(0);
  clock = new Date(clock.getTime() + HISTORY_PRUNE_INTERVAL_MS);
  expect(server.pruneHistory()).toBeGreaterThan(0);
  expect(rows(store, "SELECT COUNT(*) AS count FROM crashes")).toEqual([{ count: CRASH_LIMIT }]);
});

test("a dry run deletes nothing and counts exactly what full passes then delete", () => {
  const { store } = fixture();
  const tables = ["generations", "inputs", "approvals", "bootstrap_sessions", "crashes", "audit"];
  const snapshot = () => tables.map(table => rows(store, `SELECT * FROM ${table} ORDER BY rowid`));
  const before = snapshot();
  const census = store.pruneHistory({ dryRun: true });
  expect(snapshot()).toEqual(before);
  expect(census).toMatchObject({ dry_run: true, more: false });
  // Small batches, so the census must be the total across many passes. The
  // run's own records stay under their cap here, so none of them is deleted.
  const done = store.pruneHistory({ at: at(600), batch: 3, maxBatches: 1_000 });
  expect(done.more).toBe(false);
  expect(done.counts).toEqual(census.counts);
  expect(done.workers).toEqual(census.workers);
  expect(done.deleted).toBe(census.deleted);
  expect(Object.keys(census.workers).sort()).toEqual(["w1", "w2"]);
  expect(store.pruneHistory({ dryRun: true }).deleted).toBe(0);
});


test("history pruning keeps only the latest hold for each still-held worker", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-server-hold-history-"));
  const store = new ServerStore(serverDatabasePath(dataDir));
  cleanup.push(() => { store.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  store.addWorker(spec("held", dataDir), "human:op", at(0));
  store.addWorker(spec("released", dataDir), "human:op", at(0));
  store.hold("held", "bootstrap_failed", at(1));
  store.hold("held", "bootstrap_failed", at(2));
  store.hold("released", "bootstrap_failed", at(2));
  store.releaseHold("released", "bootstrap_failed", at(3));
  const add = store.db.prepare("INSERT INTO audit (at, actor, action) VALUES (?, 'server', 'tick')");
  store.transaction(() => {
    for (let n = 0; n < AUDIT_ROWS_KEPT + 1; n++) add.run(at(4));
  });
  store.pruneHistory({ at: at(10) });
  expect(store.db.prepare("SELECT worker_id, at FROM audit WHERE action = 'hold'").all())
    .toEqual([{ worker_id: "held", at: at(2) }]);
});
