import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { StartProtocolError, TransientStartError } from "../src/server/adapter.js";
import { currentHostBootId } from "../src/process-utils.js";
import { Server } from "../src/server/daemon.js";
import { recoveryLabel, workerRecoveries, type RecoveryInput } from "../src/server/recovery.js";
import { readServerWorkers } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { FakeAdapter } from "./fixtures/server-fake.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

const T0 = Date.parse("2026-12-28T18:00:00.000Z");

function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-g66r-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ServerStore(serverDatabasePath(dir));
  cleanup.push(() => store.close());
  const clock = { at: T0 };
  const adapter = new FakeAdapter("claude");
  const add = (id: string, session: string | null = `saved-${id}`) => {
    store.addWorker({ worker_id: id, harness: "claude", cwd: dir, permissions: { harness: "claude", mode: "default" }, env: [] },
      "human:op", new Date(T0).toISOString());
    if (session) store.recordGeneration({ worker_id: id, generation: 1, pid: 4242, process_started_at: "s", pgid: 4242,
      session_id: session, state: "idle", started_at: new Date(T0).toISOString(), host_boot_id: "11111111-1111-4111-8111-111111111111" });
  };
  const server = new Server({ store, adapters: { claude: adapter }, processLiveness: () => "alive", hostBootId: currentHostBootId() ?? "22222222-2222-4222-8222-222222222222",
    now: () => new Date(clock.at), retryJitter: () => 0.5 });
  const recovery = (id: string) => readServerWorkers(store.db, clock.at).find((worker) => worker.worker_id === id)!.recovery;
  return { dir, store, adapter, server, add, clock, recovery };
}

test("after a reboot each worker shows its place in line, the saved conversation, and nothing once it is back", async () => {
  const t = setup();
  for (const id of ["w1", "w2", "w3"]) t.add(id);
  t.server.reconcileStartup();
  expect(t.recovery("w2")).toEqual({ phase: "queued", since: new Date(T0).toISOString(), next_at: null, ahead: 1,
    conversation: "same", cause: "host_rebooted", action: null });

  await t.server.tick();
  expect(t.recovery("w1")).toBeNull();
  expect(t.recovery("w2")).toMatchObject({ phase: "queued", ahead: 0, next_at: expect.any(String) });
  expect(t.recovery("w3")).toMatchObject({ phase: "queued", ahead: 1 });
  expect(recoveryLabel(t.recovery("w3")!)).toBe(" · waiting to start, 1 ahead after a reboot");

  for (let step = 0; step < 10; step++) t.clock.at += Math.max(1, await t.server.tick() ?? 1);
  expect(["w1", "w2", "w3"].map(t.recovery)).toEqual([null, null, null]);
});

test("a worker still recorded from an earlier boot reads as waiting before the server has run", () => {
  const t = setup();
  t.add("w1");
  expect(t.store.latestGeneration("w1")!.ended_at).toBeNull();
  // The reader compares with this host's own boot, which is never that one.
  const expected = process.platform === "win32" ? null : expect.objectContaining({ phase: "queued", cause: "host_rebooted" });
  expect(t.recovery("w1")).toEqual(expected);
});

test("a stopped or paused worker is not recovering", () => {
  const t = setup();
  t.add("w1");
  t.add("w2");
  t.store.setDesired("w1", "stopped", "human:op", "t");
  t.store.setDesired("w2", "paused", "human:op", "t");
  t.server.reconcileStartup();
  expect([t.recovery("w1"), t.recovery("w2")]).toEqual([null, null]);
});

test("a start that timed out shows why and when it tries again", async () => {
  const t = setup();
  t.add("w1");
  t.adapter.start = async () => { throw new TransientStartError("start_timeout", "timed out"); };
  t.server.reconcileStartup();
  await t.server.tick();
  expect(t.recovery("w1")).toMatchObject({ phase: "retrying", cause: "start_timeout", conversation: "same", action: null });
  expect(Date.parse(t.recovery("w1")!.next_at!)).toBeGreaterThan(t.clock.at);
});

test("a lost conversation is blocked with its fix and is never replaced by a new one", async () => {
  const t = setup();
  t.add("w1");
  let starts = 0;
  t.adapter.start = async () => { starts++; throw new StartProtocolError("no such session", { method: "session/resume", phase: "rejected" }); };
  t.server.reconcileStartup();
  for (let step = 0; step < 5; step++) t.clock.at += Math.max(60_000, await t.server.tick() ?? 0);
  expect(starts).toBe(1);
  expect(t.recovery("w1")).toMatchObject({ phase: "blocked", cause: "resume_failed", conversation: "same", since: expect.any(String) });
  expect(t.recovery("w1")!.action).toContain("w1");
});

test("the place in line puts the start under way first, then due time, then id", () => {
  const row = (worker_id: string, extra: Partial<RecoveryInput> = {}): RecoveryInput => ({ worker_id, desired: "running",
    hold_reason: null, folder_missing: false, next_start_at: null, fresh_next: 0, configured_session: null,
    created_at: "2026-12-28T18:00:00.000Z", generation: null, held_at: null, retry_cause: null, remedy: null, rank: 2, ...extra });
  const later = (ms: number) => new Date(T0 + ms).toISOString();
  const found = workerRecoveries([
    row("a", { next_start_at: later(9_000) }), row("b", { next_start_at: later(3_000) }), row("c"), row("k", { rank: 0 }),
    row("z", { generation: { state: "starting", session_id: null, started_at: later(0), ended_at: null, host_boot_id: null, exit_reason: null } }),
    row("held", { hold_reason: "auth_required", remedy: "sign in" })
  ], null, T0);
  expect(Object.fromEntries([...found].map(([id, entry]) => [id, entry.ahead]))).toEqual({ z: 0, k: 1, c: 2, b: 3, a: 4, held: 0 });
  expect(found.get("held")).toMatchObject({ phase: "blocked", conversation: "none", action: "sign in" });
  expect(found.get("c")!.conversation).toBe("new");
});
