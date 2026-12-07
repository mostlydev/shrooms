import { describe, expect, test } from "vitest";
import {
  headlessBusyMembers, headlessCounts, headlessMarker, headlessTransitions, headlessWhoLines, holdRemedy, routeHeadlessWorkers, unopenedHeadlessRooms, workerState, workersInRoom,
  type HeadlessLookups, type HeadlessWorker
} from "../src/cli/chat-server.js";
import type { ServerWorkerStatus } from "../src/server/snapshot.js";
import type { HoldReason } from "../src/server/state.js";

function worker(overrides: Partial<ServerWorkerStatus> = {}): ServerWorkerStatus {
  return {
    worker_id: "w1", harness: "claude", cwd: "/repo/pkg", created_at: "t", desired: "running", desired_version: 1, hold_reason: null,
    next_start_at: null,
    generation: { generation: 2, state: "idle", pid: 10, session_id: "s1", started_at: "t", ended_at: null, last_model_activity_at: null },
    generation_process_started_at: "start-10", queued_inputs: 0, waiting_steers: 0, oldest_queued_at: null, uncertain_inputs: 0, denied_requests: 0,
    folder_missing: false, hold_boot_count: 0, stale: false, stale_reason: null,
    ...overrides
  };
}

function lookups(overrides: Partial<HeadlessLookups> = {}): HeadlessLookups {
  return {
    membersForSession: () => [],
    memberAlive: () => true,
    roomForPath: (cwd) => ({ room_path: cwd === "/repo/pkg" ? "/repo" : cwd, room_id: cwd === "/repo/pkg" ? "root" : null }),
    ...overrides
  };
}

describe("headless worker state", () => {
  test("a restart the server has not finished shows as restarting, before and after the old generation ends", () => {
    expect(workerState(worker({ restart_pending: true }), "running").state).toBe("restarting");
    const ended = { generation: 2, state: "idle" as const, pid: 10, session_id: "s1", started_at: "t", ended_at: "t2", last_model_activity_at: null };
    expect(workerState(worker({ restart_pending: true, generation: ended }), "running").state).toBe("restarting");
    expect(workerState(worker({ generation: ended }), "running").state).toBe("exited");
  });

  test("every hold names the server table's remedy", () => {
    const remedies: Record<HoldReason, string> = {
      auth_required: "tt server resume w1",
      wrong_auth_mode: "tt server resume w1",
      auth_check_failed: "tt server resume w1",
      start_timeout: "tt server resume w1",
      deny_undelivered: "tt server resume w1",
      crash_loop: "tt server resume w1", executable_ready: "tt server resume w1",
      resume_failed: "tt server restart w1 --fresh",
      bootstrap_failed: "tt server restart w1 --fresh",
      prior_generation_alive: "tt server status",
      prior_generation_unknown: "tt server status",
      overflow: "tt server status",
      start_failed: "tt server status",
      protocol_error: "tt server status",
      gate_ineligible: "tt server status",
      folder_missing: "restore the folder; the server starts it again"
    };
    for (const [reason, remedy] of Object.entries(remedies) as Array<[HoldReason, string]>) {
      expect(holdRemedy("w1", reason)).toBe(remedy);
      expect(workerState(worker({ hold_reason: reason }), "running"))
        .toEqual({ state: `held: ${reason}`, held: reason, blocked: true, remedy });
    }
  });

  test("shows the executable failure and explicit permission mode in /who", () => {
    const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [
      worker({ hold_reason: "start_failed", unrestricted: true, start_error: "Cannot resolve the claude executable.",
        start_remedy: "Run tt server install, then tt server resume w1." })
    ] }, lookups());
    expect(headlessWhoLines(view.workers, id => id)).toEqual([
      "w1 (claude) · held: start_failed · not joined · unrestricted · Cannot resolve the claude executable. → Run tt server install, then tt server resume w1."
    ]);
  });

  test("a hold outranks the desired state, which outranks the daemon and the generation", () => {
    expect(workerState(worker({ hold_reason: "crash_loop", desired: "paused" }), "stopped").state).toBe("held: crash_loop");
    expect(workerState(worker({ desired: "paused" }), "stopped")).toMatchObject({ state: "paused", blocked: false });
    expect(workerState(worker({ desired: "stopped" }), "stopped")).toMatchObject({ state: "stopped", blocked: false });
    expect(workerState(worker(), "stopped")).toEqual({ state: "server not running", held: null, blocked: true, remedy: "tt server run" });
    // An unconfirmed owner is unknown, never reported as stopped.
    expect(workerState(worker(), "unknown")).toMatchObject({ state: "server state unknown", blocked: false });
    expect(workerState(worker(), "running")).toMatchObject({ state: "ready", blocked: false });
    expect(workerState(worker({ generation: null }), "running").state).toBe("starting");
    const retrying = { generation: 1, state: "retrying" as const, pid: null, session_id: "s1", started_at: "t", ended_at: null, last_model_activity_at: null };
    expect(workerState(worker({ generation: retrying, next_start_at: "soon" }), "running"))
      .toEqual({ state: "retrying", held: null, blocked: false, remedy: null });
    const ended = { generation: 2, state: "dead" as const, pid: 10, session_id: "s1", started_at: "t", ended_at: "later", last_model_activity_at: null };
    expect(workerState(worker({ generation: ended, next_start_at: "soon" }), "running").state).toBe("restarting");
    expect(workerState(worker({ generation: ended }), "running").state).toBe("exited");
  });

  test("a Codex worker waiting for its login is blocked but not held", () => {
    const waiting = worker({ harness: "codex", generation: { generation: 1, state: "auth_required", pid: 10, session_id: null,
      started_at: "t", ended_at: null, last_model_activity_at: null } });
    expect(workerState(waiting, "running")).toEqual({ state: "waiting for login", held: null, blocked: true,
      remedy: "sign in to codex; it rechecks" });
  });
});

describe("routing headless workers to rooms", () => {
  const member = { room_id: "pkg", agent_id: "claude:abc", canonical_path: "/repo/pkg", harness_pid: 10,
    harness_process_started_at: "start-10 " };

  test("the exact live process joins; otherwise the exact cwd decides", () => {
    let asked: [string, string] | null = null;
    const joined = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [worker()] }, lookups({
      membersForSession: (harness, session) => { asked = [harness, session]; return [member]; }
    }));
    expect(asked).toEqual(["claude", "harness:s1"]);
    expect(joined.workers[0]).toMatchObject({ room_path: "/repo/pkg", room_id: "pkg", agent_id: "claude:abc", state: "ready",
      open_path: "/repo/pkg" });

    const notJoined = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [worker()] }, lookups());
    expect(notJoined.workers[0]).toMatchObject({ room_path: "/repo", room_id: "root", agent_id: null });
  });

  test("a keeper the server runs is no room's worker", () => {
    const keepers = "/home/op/.local/share/rooms-keepers";
    const view = routeHeadlessWorkers({ kind: "ready", daemon: "running",
      workers: [worker(), { ...worker(), worker_id: "keeper-lead", keeper: "lead", cwd: keepers }] },
      lookups({ roomForPath: (cwd) => cwd === keepers ? { room_path: keepers, room_id: null } : { room_path: "/repo", room_id: "root" } }));
    // It stays in the view, so a held keeper still reaches the operator, but it opens no room and is no room's worker.
    expect(view.workers.find((entry) => entry.worker_id === "keeper-lead")).toMatchObject({ keeper: "lead", room_id: null });
    expect(unopenedHeadlessRooms(new Set(), view)).toEqual([]);
    expect(workersInRoom(view, { room_id: null, room_path: keepers })).toEqual([]);
    expect(workersInRoom(view, { room_id: "root", room_path: "/repo" }).map((entry) => entry.worker_id)).toEqual([worker().worker_id]);
  });

  test("a reused session id, an ended generation or a departed member never claims a peer", () => {
    const snapshot = (overrides: Partial<ServerWorkerStatus>) =>
      ({ kind: "ready" as const, daemon: "running" as const, workers: [worker(overrides)] });
    const reused = lookups({ membersForSession: () => [{ ...member, harness_pid: 99 }] });
    expect(routeHeadlessWorkers(snapshot({}), reused).workers[0].agent_id).toBeNull();
    const restarted = lookups({ membersForSession: () => [{ ...member, harness_process_started_at: "another start" }] });
    expect(routeHeadlessWorkers(snapshot({}), restarted).workers[0].agent_id).toBeNull();
    const withMember = lookups({ membersForSession: () => [member] });
    const ended = { generation: 2, state: "dead" as const, pid: 10, session_id: "s1", started_at: "t", ended_at: "later", last_model_activity_at: null };
    expect(routeHeadlessWorkers(snapshot({ generation: ended }), withMember).workers[0].agent_id).toBeNull();
    expect(routeHeadlessWorkers(snapshot({ generation_process_started_at: null }), withMember).workers[0].agent_id).toBeNull();
    const departed = lookups({ membersForSession: () => [member], memberAlive: () => false });
    expect(routeHeadlessWorkers(snapshot({}), departed).workers[0].agent_id).toBeNull();
  });

  test("an unresolvable cwd or failed lookup still lists the worker", () => {
    const failing = lookups({
      membersForSession: () => { throw new Error("room database busy"); },
      roomForPath: () => { throw new Error("no such directory"); }
    });
    const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [worker({ cwd: "/gone/dir" })] }, failing);
    expect(view.workers[0]).toMatchObject({ worker_id: "w1", room_path: "/gone/dir", room_id: null, agent_id: null });
  });

  test("snapshot conditions become one notice and no workers", () => {
    expect(routeHeadlessWorkers({ kind: "none" }, lookups())).toEqual({ workers: [], notice: null });
    expect(routeHeadlessWorkers({ kind: "needs_migration" }, lookups()).notice).toContain("tt server migrate");
    expect(routeHeadlessWorkers({ kind: "unavailable", reason: "database" }, lookups()).notice)
      .toBe("Server database is unreadable; see tt server status.");
  });

  test("sibling rooms never share workers", () => {
    const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [
      worker({ worker_id: "a", cwd: "/repo/a" }), worker({ worker_id: "b", cwd: "/repo/b" }), worker({ worker_id: "c", cwd: "/repo/pkg" })
    ] }, lookups({ roomForPath: (cwd) => ({ room_path: cwd, room_id: cwd === "/repo/a" ? "A" : null }) }));
    expect(workersInRoom(view, { room_id: "A", room_path: "/repo/a" }).map((w) => w.worker_id)).toEqual(["a"]);
    expect(workersInRoom(view, { room_id: "B", room_path: "/repo/b" }).map((w) => w.worker_id)).toEqual(["b"]);
    expect(workersInRoom(view, { room_id: null, room_path: "/repo" })).toEqual([]);
  });
});

describe("what chat shows", () => {
  const view = (overrides: Partial<HeadlessWorker>): HeadlessWorker => ({
    worker_id: "w1", harness: "claude", room_path: "/repo", open_path: "/repo", room_id: "root", agent_id: null, state: "ready", held: null,
    blocked: false, remedy: null, busy_since: null, queued_inputs: 0, oldest_queued_at: null, denied_requests: 0, uncertain_inputs: 0, ...overrides
  });

  test("/who lines carry the state, membership, counts and remedy", () => {
    expect(headlessWhoLines([
      view({ state: "held: auth_required", held: "auth_required", blocked: true, remedy: "tt server resume w1", denied_requests: 2 }),
      view({ worker_id: "w2", harness: "codex", agent_id: "codex:abc", uncertain_inputs: 1 }),
      view({ worker_id: "w3", harness: "antigravity", agent_id: "antigravity:xyz", state: "working", busy_since: "2026-04-01T10:00:00.000Z", queued_inputs: 2 })
    ], (id) => `name(${id})`, new Date("2026-04-01T10:04:00.000Z"))).toEqual([
      "w1 (claude) · held: auth_required · not joined · 2 denied (tt server approvals) → tt server resume w1",
      "w2 (codex) · ready · joined as name(codex:abc) · 1 uncertain",
      "w3 (antigravity) · working 4m · joined as name(antigravity:xyz) · 2 waiting"
    ]);
    expect(headlessCounts([view({ blocked: true }), view({})])).toEqual({ headless: 2, blocked: 1, held: 0, stale: 0, missing: 0 });
  });

  test("routes busy_since and queued_inputs into headlessBusyMembers", () => {
    const routed = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [
      worker({
        worker_id: "w-agy", harness: "antigravity", queued_inputs: 1,
        generation: { generation: 2, state: "busy", pid: 10, session_id: "s1", started_at: "2026-04-01T09:00:00.000Z",
          ended_at: null, last_model_activity_at: "2026-04-01T10:00:00.000Z" }
      }),
      worker({ worker_id: "w-idle", harness: "codex", queued_inputs: 0 })
    ] }, lookups({
      membersForSession: (harness) => harness === "antigravity"
        ? [{ room_id: "root", agent_id: "antigravity:live", canonical_path: "/repo", harness_pid: 10, harness_process_started_at: "start-10" }]
        : []
    }));
    const busy = headlessBusyMembers(routed.workers);
    expect(busy.get("antigravity:live")).toEqual({ label: "working", since: "2026-04-01T10:00:00.000Z", queued: 1, oldest_at: null });
    expect(busy.size).toBe(1);
    const denying = headlessBusyMembers([view({
      worker_id: "w-deny", agent_id: "claude:deny", state: "denying a prompt",
      busy_since: "2026-04-01T10:02:00.000Z", queued_inputs: 1
    })]);
    expect(denying.get("claude:deny")).toEqual({ label: "denying a prompt", since: "2026-04-01T10:02:00.000Z", queued: 1, oldest_at: null });
  });

  test("the header marker stays short and names where to look", () => {
    expect(headlessMarker(0, 0)).toEqual([]);
    expect(headlessMarker(1, 0)).toEqual(["1 headless blocked · /who", "1 blocked"]);
    expect(headlessMarker(0, 2)).toEqual(["2 headless blocked in other rooms · /rooms", "2 blocked"]);
    expect(headlessMarker(1, 2)).toEqual(["1 headless blocked · /who · 2 in other rooms", "3 blocked"]);
  });

  test("transitions print once on entering, changing and leaving a block, never on the first read", () => {
    const ready = view({});
    const held = view({ state: "held: crash_loop", held: "crash_loop", blocked: true, remedy: "tt server resume w1" });
    expect(headlessTransitions(null, [held])).toEqual([]);
    expect(headlessTransitions(new Map([["w1", ready]]), [held])).toEqual(["Headless w1 is blocked: held: crash_loop. /who shows the fix."]);
    expect(headlessTransitions(new Map([["w1", held]]), [held])).toEqual([]);
    const other = { ...held, state: "held: deny_undelivered" };
    expect(headlessTransitions(new Map([["w1", held]]), [other])).toEqual(["Headless w1 is blocked: held: deny_undelivered. /who shows the fix."]);
    expect(headlessTransitions(new Map([["w1", held]]), [ready])).toEqual(["Headless w1 is no longer blocked: ready."]);
  });
});
