import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { resolveContextPath } from "../src/path-resolution.js";
import { TalkingStickService } from "../src/service.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import {
  createHeadlessLookups, headlessBusyMembers, headlessCounts, headlessMarker, headlessTransitions, headlessWhoLines, holdRemedy, routeHeadlessWorkers, unopenedHeadlessRooms, workerState, workersInRoom,
  type HeadlessLookups, type HeadlessWorker
} from "../src/cli/chat-server.js";
import type { ServerWorkerStatus } from "../src/server/snapshot.js";
import type { HoldReason } from "../src/server/state.js";

function worker(overrides: Partial<ServerWorkerStatus> = {}): ServerWorkerStatus {
  return {
    worker_id: "w1", harness: "claude", cwd: "/repo/pkg", created_at: "t", desired: "running", desired_version: 1, hold_reason: null,
    next_start_at: null,
    generation: { generation: 2, state: "idle", pid: 10, session_id: "s1", started_at: "t", ended_at: null, last_model_activity_at: null },
    generation_process_started_at: "start-10", queued_inputs: 0, waiting_steers: 0, oldest_queued_at: null, uncertain_inputs: 0, received_unfinished_inputs: 0, denied_requests: 0,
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
      auth_required: "sign in to the harness in the worker's profile; after signing in, run tt server resume w1",
      wrong_auth_mode: "sign in with a supported subscription auth mode; after signing in, run tt server resume w1",
      auth_check_failed: "tt server resume w1",
      start_timeout: "tt server resume w1",
      deny_undelivered: "tt server resume w1",
      crash_loop: "tt server resume w1", executable_ready: "tt server resume w1",
      resume_failed: "tt server restart w1 --fresh",
      bootstrap_failed: "tt server restart w1 --fresh",
      keeper_superseded: "This keeper alias is now kept by another session. Nothing to do, or run tt server stop w1 to remove this worker.",
      prior_generation_alive: "tt server status",
      prior_generation_unknown: "tt server status",
      overflow: "tt server status",
      start_failed: "tt server status",
      protocol_error: "tt server status",
      gate_ineligible: "tt server status",
      folder_missing: "restore the folder; the server starts it again",
      provider_exhausted: "restore provider usage/quota availability, then run tt server resume w1 (does not replay uncertain inputs)"
    };
    for (const [reason, remedy] of Object.entries(remedies) as Array<[HoldReason, string]>) {
      expect(holdRemedy("w1", reason)).toBe(remedy);
      const contextual = reason === "auth_required" ? "sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w1"
        : reason === "wrong_auth_mode" ? "sign in to claude with a subscription (not an API key or another provider); after signing in, run tt server resume w1"
        : reason === "provider_exhausted" ? "restore claude usage/quota availability, then run tt server resume w1 (does not replay uncertain inputs)" : remedy;
      expect(workerState(worker({ hold_reason: reason }), "running"))
        .toEqual({ state: `held: ${reason}`, held: reason, blocked: true, remedy: contextual });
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
      view({ state: "held: auth_required", held: "auth_required", blocked: true, remedy: "sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w1", denied_requests: 2 }),
      view({ worker_id: "w2", harness: "codex", agent_id: "codex:abc", uncertain_inputs: 1 }),
      view({ worker_id: "w3", harness: "antigravity", agent_id: "antigravity:xyz", state: "working", busy_since: "2026-04-01T10:00:00.000Z", queued_inputs: 2 })
    ], (id) => `name(${id})`, new Date("2026-04-01T10:04:00.000Z"))).toEqual([
      "w1 (claude) · held: auth_required · not joined · 2 denied (tt server approvals) → sign in to claude with your subscription (claude, then /login); after signing in, run tt server resume w1",
      "w2 (codex) · ready · joined as name(codex:abc) · 1 uncertain",
      "w3 (antigravity) · working 4m · joined as name(antigravity:xyz) · 2 waiting · delivery on idle"
    ]);
    expect(headlessCounts([view({ blocked: true }), view({})])).toEqual({ headless: 2, blocked: 1, held: 0, stale: 0, missing: 0 });
  });

  test("routes busy_since and queued_inputs into headlessBusyMembers", () => {
    const routed = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [
      worker({
        worker_id: "w-agy", harness: "antigravity", queued_inputs: 5, outstanding_inputs: 1, oldest_outstanding_at: null,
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

describe("headless routing lookup batching and caching", () => {
  test("batches session lookups, checks each room once per pass, deduplicates paths, and skips keepers", () => {
    const members = [
      { room_id: "r1", agent_id: "claude:1", canonical_path: "/repo/a", harness_name: "claude", harness_session_id: "harness:s1", harness_pid: 101, harness_process_started_at: "t1" },
      { room_id: "r1", agent_id: "codex:2", canonical_path: "/repo/a", harness_name: "codex", harness_session_id: "harness:s2", harness_pid: 102, harness_process_started_at: "t2" },
      { room_id: "r1", agent_id: "antigravity:3", canonical_path: "/repo/a", harness_name: "antigravity", harness_session_id: "harness:s3", harness_pid: 103, harness_process_started_at: "t3" },
      { room_id: "r2", agent_id: "claude:4", canonical_path: "/repo/b", harness_name: "claude", harness_session_id: "harness:s4", harness_pid: 201, harness_process_started_at: "t4" },
      { room_id: "r2", agent_id: "codex:5", canonical_path: "/repo/b", harness_name: "codex", harness_session_id: "harness:s5", harness_pid: 202, harness_process_started_at: "t5" },
      { room_id: "r2", agent_id: "antigravity:6", canonical_path: "/repo/b", harness_name: "antigravity", harness_session_id: "harness:s6", harness_pid: 203, harness_process_started_at: "t6" }
    ];
    const allSessionMembers = vi.fn(() => members);
    const membersForSession = vi.fn(() => []);
    const aliveMembersInRoom = vi.fn((roomId: string) => new Set(members.filter((m) => m.room_id === roomId).map((m) => m.agent_id)));
    const memberAlive = vi.fn(() => true);
    const roomForPath = vi.fn((cwd: string) => ({ room_path: cwd, room_id: null }));

    const workers: ServerWorkerStatus[] = [
      worker({ worker_id: "w1", harness: "claude", cwd: "/repo/a", generation: { generation: 1, state: "busy", pid: 101, session_id: "s1", started_at: "t", ended_at: null, last_model_activity_at: "2026-12-07T10:00:00.000Z" }, generation_process_started_at: "t1" }),
      worker({ worker_id: "w2", harness: "codex", cwd: "/repo/a", generation: { generation: 1, state: "idle", pid: 102, session_id: "s2", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: "t2" }),
      worker({ worker_id: "w3", harness: "antigravity", cwd: "/repo/a", generation: { generation: 1, state: "idle", pid: 103, session_id: "s3", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: "t3" }),
      worker({ worker_id: "w4", harness: "claude", cwd: "/repo/b", generation: { generation: 1, state: "idle", pid: 201, session_id: "s4", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: "t4" }),
      worker({ worker_id: "w5", harness: "codex", cwd: "/repo/b", generation: { generation: 1, state: "idle", pid: 202, session_id: "s5", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: "t5" }),
      worker({ worker_id: "w6", harness: "antigravity", cwd: "/repo/b", generation: { generation: 1, state: "idle", pid: 203, session_id: "s6", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: "t6" }),
      worker({ worker_id: "w-stop-1", desired: "stopped", cwd: "/repo/stopped", generation: null, generation_process_started_at: null }),
      worker({ worker_id: "w-stop-2", desired: "stopped", cwd: "/repo/stopped", generation: null, generation_process_started_at: null }),
      worker({ worker_id: "keeper-k", keeper: "lead", cwd: "/keepers/lead", generation: { generation: 1, state: "idle", pid: 301, session_id: "sk", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: "tk" })
    ];

    const view = routeHeadlessWorkers({ kind: "ready", daemon: "running", workers }, {
      allSessionMembers, membersForSession, aliveMembersInRoom, memberAlive, roomForPath
    });

    expect(allSessionMembers).toHaveBeenCalledTimes(1);
    expect(membersForSession).not.toHaveBeenCalled();
    expect(aliveMembersInRoom).toHaveBeenCalledTimes(2);
    expect(aliveMembersInRoom).toHaveBeenCalledWith("r1");
    expect(aliveMembersInRoom).toHaveBeenCalledWith("r2");
    expect(memberAlive).not.toHaveBeenCalled();
    expect(roomForPath).toHaveBeenCalledTimes(1);
    expect(roomForPath).toHaveBeenCalledWith("/repo/stopped", { stopped: true });

    expect(view.workers.find((w) => w.worker_id === "w1")).toMatchObject({ room_id: "r1", agent_id: "claude:1", state: "working" });
    expect(view.workers.find((w) => w.worker_id === "w6")).toMatchObject({ room_id: "r2", agent_id: "antigravity:6", state: "ready" });
    expect(view.workers.find((w) => w.worker_id === "keeper-k")).toMatchObject({ keeper: "lead", room_id: null, agent_id: null });
    expect(headlessBusyMembers(view.workers).get("claude:1")).toMatchObject({ label: "working", since: "2026-12-07T10:00:00.000Z" });
  });

  test("routeHeadlessWorkers resolves owner-room membership across multiple joined rooms in both orders and refuses ambiguous or foreign-only matches", () => {
    const ownerMember = {
      room_id: "r-owner",
      canonical_path: "/repo/owner",
      agent_id: "claude:owner1",
      harness_name: "claude",
      harness_session_id: "harness:s-multi",
      harness_pid: 401,
      harness_process_started_at: "t401"
    };
    const ownerDuplicate = {
      ...ownerMember,
      agent_id: "claude:owner2"
    };
    const foreignMember = {
      room_id: "r-foreign",
      canonical_path: "/repo/foreign",
      agent_id: "claude:foreign1",
      harness_name: "claude",
      harness_session_id: "harness:s-multi",
      harness_pid: 401,
      harness_process_started_at: "t401"
    };
    const foreignMemberTwo = {
      room_id: "r-foreign-2",
      canonical_path: "/repo/foreign-2",
      agent_id: "claude:foreign2",
      harness_name: "claude",
      harness_session_id: "harness:s-multi",
      harness_pid: 401,
      harness_process_started_at: "t401"
    };
    const multiWorker = worker({
      worker_id: "w-multi",
      harness: "claude",
      cwd: "/repo/owner",
      generation: { generation: 1, state: "idle", pid: 401, session_id: "s-multi", started_at: "t", ended_at: null, last_model_activity_at: null },
      generation_process_started_at: "t401"
    });
    const runWith = (members: typeof ownerMember[], routed: { room_path: string; room_id: string | null } = { room_path: "/repo/owner", room_id: "r-owner" }) =>
      routeHeadlessWorkers({ kind: "ready", daemon: "running", workers: [multiWorker] }, {
        allSessionMembers: () => members,
        membersForSession: () => [],
        aliveMembersInRoom: (roomId) => new Set(members.filter((m) => m.room_id === roomId).map((m) => m.agent_id)),
        memberAlive: () => true,
        roomForPath: () => routed
      });

    // Positive: both membership orders select the cwd owner room's unique member with stale_reason null (roomOpen true).
    for (const ordered of [[foreignMember, ownerMember], [ownerMember, foreignMember]]) {
      const view = runWith(ordered);
      expect(view.workers[0]).toMatchObject({
        worker_id: "w-multi",
        agent_id: "claude:owner1",
        room_id: "r-owner",
        room_path: "/repo/owner",
        stale_reason: null
      });
    }
    // Even if path lookup did not return room_id yet, matching canonical_path in owner room sets roomOpen = true (no room_not_open staleness).
    const canonicalPathView = runWith([foreignMember, ownerMember], { room_path: "/repo/owner", room_id: null });
    expect(canonicalPathView.workers[0]).toMatchObject({
      worker_id: "w-multi",
      agent_id: "claude:owner1",
      room_id: "r-owner",
      room_path: "/repo/owner",
      stale_reason: null
    });

    // Negative 1 (C01): two live matches both inside the owner room -> refuse ambiguous pairing (agent_id === null).
    const twoInOwner = runWith([ownerMember, ownerDuplicate]);
    expect(twoInOwner.workers[0]).toMatchObject({
      worker_id: "w-multi",
      agent_id: null,
      room_id: "r-owner",
      room_path: "/repo/owner"
    });

    // Negative 2 (C02): multiple matches with neither inside the owner room -> refuse pairing (agent_id === null).
    const neitherInOwner = runWith([foreignMember, foreignMemberTwo]);
    expect(neitherInOwner.workers[0]).toMatchObject({
      worker_id: "w-multi",
      agent_id: null,
      room_id: "r-owner",
      room_path: "/repo/owner"
    });
  });

  test("createHeadlessLookups runs one read-only getRoomState per room, caches git resolution, and uses longer TTL for stopped workers", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-server-perf-")));
    const dataDir = path.join(root, "data");
    const roomA = path.join(root, "room-a");
    const roomB = path.join(root, "room-b");
    const unjoinedActive = path.join(root, "unjoined-active");
    const unjoinedStopped = path.join(root, "unjoined-stopped");
    for (const dir of [dataDir, roomA, roomB, unjoinedActive, unjoinedStopped]) fs.mkdirSync(dir, { recursive: true });

    const service = new TalkingStickService({ dataDir });
    try {
      const startedAt = getCurrentProcessStartedAt();
      const join = (dir: string, harness: "claude" | "codex", sess: string, agentId: string) =>
        service.joinPath({
          context_path: dir,
          agent_id: agentId,
          process_metadata: {
            session_kind: "harness_cli",
            harness_name: harness,
            harness_host_id: os.hostname(),
            display_name: harness,
            harness_session_id: `harness:${sess}`,
            harness_pid: process.pid,
            harness_process_started_at: startedAt,
            pid: process.pid,
            process_started_at: startedAt
          }
        });

      const joinedA = join(roomA, "claude", "sa1", "claude:aaaa1111");
      join(roomA, "codex", "sa2", "codex:aaaa2222");
      const joinedB = join(roomB, "claude", "sb1", "claude:bbbb1111");
      join(roomB, "codex", "sb2", "codex:bbbb2222");

      const commands = new TalkingStickCommands(service);
      const getRoomStateSpy = vi.spyOn(commands, "getRoomState");
      const findAllSpy = vi.spyOn(commands, "findAllSessionMembers");
      const findOneSpy = vi.spyOn(commands, "findMembersForSession");
      const peekResolvedSpy = vi.spyOn(commands, "peekResolvedRoom");
      const resolvePathSpy = vi.fn((cwd: string) => resolveContextPath(cwd));

      let nowMs = 1_000_000;
      const liveLookups = createHeadlessLookups(commands, 10_000, () => nowMs, { resolvePath: resolvePathSpy });
      const snapshot = {
        kind: "ready" as const,
        daemon: "running" as const,
        workers: [
          worker({ worker_id: "wa1", harness: "claude", cwd: roomA, generation: { generation: 1, state: "busy", pid: process.pid, session_id: "sa1", started_at: "t", ended_at: null, last_model_activity_at: "2026-12-07T10:00:00.000Z" }, generation_process_started_at: startedAt }),
          worker({ worker_id: "wa2", harness: "codex", cwd: roomA, generation: { generation: 1, state: "idle", pid: process.pid, session_id: "sa2", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: startedAt }),
          worker({ worker_id: "wb1", harness: "claude", cwd: roomB, generation: { generation: 1, state: "idle", pid: process.pid, session_id: "sb1", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: startedAt }),
          worker({ worker_id: "wb2", harness: "codex", cwd: roomB, generation: { generation: 1, state: "idle", pid: process.pid, session_id: "sb2", started_at: "t", ended_at: null, last_model_activity_at: null }, generation_process_started_at: startedAt }),
          worker({ worker_id: "wu-active", harness: "claude", cwd: unjoinedActive, desired: "running", generation: null, generation_process_started_at: null }),
          worker({ worker_id: "wu-stopped", harness: "claude", cwd: unjoinedStopped, desired: "stopped", generation: null, generation_process_started_at: null })
        ]
      };

      const first = routeHeadlessWorkers(snapshot, liveLookups);
      expect(findAllSpy).toHaveBeenCalledTimes(1);
      expect(findOneSpy).not.toHaveBeenCalled();
      expect(getRoomStateSpy).toHaveBeenCalledTimes(2);
      for (const [callArg] of getRoomStateSpy.mock.calls) {
        expect(callArg.read_only).toBe(true);
      }
      expect(resolvePathSpy).toHaveBeenCalledTimes(2);
      expect(peekResolvedSpy).toHaveBeenCalledTimes(2);
      expect(first.workers.find((w) => w.worker_id === "wa1")).toMatchObject({ room_id: joinedA.room_id, agent_id: "claude:aaaa1111", state: "working" });
      expect(first.workers.find((w) => w.worker_id === "wb2")).toMatchObject({ room_id: joinedB.room_id, agent_id: "codex:bbbb2222", state: "ready" });

      // After 15s (> 10s active TTL, < 60s stopped TTL), only the active unjoined path re-queries
      // SQLite (catching newly opened rooms) without re-running git path resolution.
      const openedLater = service.openRoom({ context_path: unjoinedActive });
      peekResolvedSpy.mockClear();
      resolvePathSpy.mockClear();
      nowMs += 15_000;
      const second = routeHeadlessWorkers(snapshot, liveLookups);
      expect(resolvePathSpy).not.toHaveBeenCalled();
      expect(peekResolvedSpy).toHaveBeenCalledTimes(1);
      expect(second.workers.find((w) => w.worker_id === "wu-active")).toMatchObject({ room_id: openedLater.room_id });

      // After the bounded resolve lifetime (60s), aged paths revalidate even without a boundary change,
      // staggered to at most one aged revalidation per pass without starving later workers.
      resolvePathSpy.mockClear();
      nowMs += 60_000;
      routeHeadlessWorkers(snapshot, liveLookups);
      expect(resolvePathSpy).toHaveBeenCalledTimes(1);
      expect(resolvePathSpy).toHaveBeenCalledWith(unjoinedActive);
      resolvePathSpy.mockClear();
      nowMs += 10_000;
      routeHeadlessWorkers(snapshot, liveLookups);
      expect(resolvePathSpy).toHaveBeenCalledTimes(1);
      expect(resolvePathSpy).toHaveBeenCalledWith(unjoinedStopped);
    } finally {
      service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("room reconfirmation uses covering event_type index and picks the latest restart across reopened and resumed", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-reconfirm-perf-")));
    const dataDir = path.join(root, "data");
    const roomDir = path.join(root, "room");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(roomDir, { recursive: true });
    const service = new TalkingStickService({ dataDir });
    try {
      const joined = service.joinPath({ context_path: roomDir, agent_id: "claude:1111aaaa" });
      const roomId = joined.room_id;
      expect(service.getRoomReconfirmation(roomId)).toEqual({ restart_seq: 0, goals: [], blockers: [] });

      const plan = service.db.prepare(`
        EXPLAIN QUERY PLAN
        SELECT MAX(event_seq) AS event_seq FROM (
          SELECT MAX(event_seq) AS event_seq FROM room_events WHERE room_id = ? AND event_type = 'room_reopened'
          UNION ALL
          SELECT MAX(event_seq) AS event_seq FROM room_events WHERE room_id = ? AND event_type = 'room_resumed'
        )
      `).all(roomId, roomId) as Array<{ detail: string }>;
      expect(plan.filter((row) => row.detail.includes("COVERING INDEX room_events_room_type_seq_idx"))).toHaveLength(2);

      const now = new Date().toISOString();
      const insert = service.db.prepare(
        "INSERT INTO room_events (event_id, room_id, turn_id, event_type, from_agent_id, payload_json, created_at) VALUES (?, ?, 1, ?, 'human:op', '{}', ?)"
      );
      const r1 = Number(insert.run("e-reopen", roomId, "room_reopened", now).lastInsertRowid);
      expect(service.getRoomReconfirmation(roomId).restart_seq).toBe(r1);
      const r2 = Number(insert.run("e-resume", roomId, "room_resumed", now).lastInsertRowid);
      expect(service.getRoomReconfirmation(roomId).restart_seq).toBe(r2);
    } finally {
      service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("unjoined routing matches authoritative git on empty .git, invalid HEAD, core.bare=true, and valid nested repos", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-git-parity-")));
    const dataDir = path.join(root, "data");
    const repo = path.join(root, "repo");
    const emptyDotGitNested = path.join(repo, "sub", "nested");
    const brokenHeadNested = path.join(repo, "sub", "broken-head");
    const bareNested = path.join(repo, "sub", "bare-nested");
    const realNested = path.join(repo, "sub", "real-nested");
    for (const dir of [dataDir, repo, path.join(emptyDotGitNested, ".git"), brokenHeadNested, bareNested, realNested]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["init", "-q"], { cwd: brokenHeadNested });
    fs.writeFileSync(path.join(brokenHeadNested, ".git", "HEAD"), "ref: broken\n");
    execFileSync("git", ["init", "-q"], { cwd: bareNested });
    execFileSync("git", ["config", "core.bare", "true"], { cwd: bareNested });
    execFileSync("git", ["init", "-q"], { cwd: realNested });

    const service = new TalkingStickService({ dataDir });
    try {
      const outer = service.openRoom({ context_path: repo });
      const commands = new TalkingStickCommands(service);
      const liveLookups = createHeadlessLookups(commands, 10_000);

      for (const target of [emptyDotGitNested, brokenHeadNested, bareNested]) {
        const expected = commands.peekRoomForPath({ context_path: target });
        expect(expected).toMatchObject({ room_path: repo, room: { room_id: outer.room_id } });
        const routed = routeHeadlessWorkers({
          kind: "ready",
          daemon: "running",
          workers: [worker({ worker_id: "w-unjoined", cwd: target, generation: null, generation_process_started_at: null })]
        }, liveLookups);
        expect(routed.workers[0]).toMatchObject({ room_path: expected.room_path, room_id: outer.room_id });
      }

      const realExpected = commands.peekRoomForPath({ context_path: realNested });
      expect(realExpected).toEqual({ room_path: realNested, room: null });
      let nowMs = 1_000_000;
      const timedLookups = createHeadlessLookups(commands, 10_000, () => nowMs);
      const realRouted = routeHeadlessWorkers({
        kind: "ready",
        daemon: "running",
        workers: [worker({ worker_id: "w-real-nested", cwd: realNested, generation: null, generation_process_started_at: null })]
      }, timedLookups);
      expect(realRouted.workers[0]).toMatchObject({ room_path: realNested, room_id: null });

      // Moving the nested .git aside without removing cwd invalidates the cached boundary on the next TTL tick.
      fs.renameSync(path.join(realNested, ".git"), path.join(realNested, ".git.disabled"));
      nowMs += 10_000;
      const afterBoundaryMove = routeHeadlessWorkers({
        kind: "ready",
        daemon: "running",
        workers: [worker({ worker_id: "w-real-nested", cwd: realNested, generation: null, generation_process_started_at: null })]
      }, timedLookups);
      expect(afterBoundaryMove.workers[0]).toMatchObject({ room_path: repo, room_id: outer.room_id });
    } finally {
      service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("oldest-first aged revalidation refreshes every worker in a 34-worker fleet without starvation", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-fleet-fifo-")));
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const cwds = Array.from({ length: 34 }, (_, i) => {
      const dir = path.join(root, `w-${String(i).padStart(2, "0")}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    const service = new TalkingStickService({ dataDir });
    try {
      const commands = new TalkingStickCommands(service);
      const resolvePathSpy = vi.fn((cwd: string) => ({
        requested_path: cwd,
        canonical_context_path: cwd,
        workspace_root: cwd,
        checkout_root: null,
        declaration: null,
        room_path: cwd
      }));
      let nowMs = 1_000_000;
      const fleetLookups = createHeadlessLookups(commands, 10_000, () => nowMs, { resolvePath: resolvePathSpy });
      const snapshot = {
        kind: "ready" as const,
        daemon: "running" as const,
        workers: cwds.map((cwd, i) => worker({
          worker_id: `w-${i}`, cwd, desired: "running", generation: null, generation_process_started_at: null
        }))
      };

      // Startup pass resolves all 34 paths once.
      routeHeadlessWorkers(snapshot, fleetLookups);
      expect(resolvePathSpy).toHaveBeenCalledTimes(34);

      // Over 10 simulated minutes of 10s sweeps, at most 1 path revalidates per pass and every
      // one of the 34 paths revalidates (no starvation behind the first six workers).
      resolvePathSpy.mockClear();
      const revalidated = new Set<string>();
      for (let tick = 1; tick <= 60; tick++) {
        nowMs += 10_000;
        const before = resolvePathSpy.mock.calls.length;
        routeHeadlessWorkers(snapshot, fleetLookups);
        const calls = resolvePathSpy.mock.calls.slice(before);
        expect(calls.length).toBeLessThanOrEqual(1);
        for (const [cwd] of calls) revalidated.add(cwd);
      }
      expect(revalidated.size).toBe(34);
    } finally {
      service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
