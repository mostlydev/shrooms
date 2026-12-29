import { DOWN_ROOM_WORKER_REASON, downRoomRecoveryCommand } from "../server/down-room-recovery.js";
import { heldDeliveryLabel, heldDeliveryRemedy, type HeldDelivery } from "../held-delivery.js";
import fs from "node:fs";
import path from "node:path";
import type { TalkingStickCommands } from "../commands.js";
import { resolveContextPath, type ResolvedContextPath } from "../path-resolution.js";
import { formatTurnErrorLabel, holdRemedy, staleLabel, staleRemedy, type StaleReason } from "../server/hold-remedy.js";
import { isRunningWorker, snapshotProblem, withHeldDeliveries, withRoomStaleness, type ServerDaemonStatus, type ServerSnapshot,
  type ServerWorkerStatus, type WorkerTurnStatus } from "../server/snapshot.js";
import type { DesiredState, GenerationState, HoldReason, SanitizedTurnError, TurnOutcome } from "../server/state.js";
import { formatWorkerTurn } from "./worker-turn-format.js";
import { formatDuration, type BusyMemberInfo } from "./chat-format.js";
import type { NavigatorRoom } from "./room-navigator.js";

export { holdRemedy };

// What chat shows of the server's headless workers: where each one works,
// its state, and the command that unblocks it. Read-only: chat never starts,
// resumes or restarts a worker.

import { ageMs, durationLabel, waitingLabel } from "../server/worker-attention.js";

const GENERATION_LABELS: Record<GenerationState, string> = {
  starting: "starting",
  retrying: "retrying",
  idle: "ready",
  busy: "working",
  awaiting_approval: "denying a prompt",
  awaiting_input: "waiting for input",
  disconnected: "disconnected",
  unknown: "state unknown",
  auth_required: "waiting for login",
  wrong_auth_mode: "wrong login",
  dead: "exited"
};

export interface HeadlessWorker {
  worker_id: string;
  harness: string;
  /** The alias of a keeper the server runs. It belongs to no room: /keeper list shows it, not a room's workers. */
  keeper?: string;
  /** The room it joined, else the room a join from its exact cwd would use: the room's keyed identity. */
  room_path: string;
  /**
   * Where to open that room from: the worker's exact cwd. A keyed room path can
   * name the main checkout, where a worktree-only directory doesn't exist.
   */
  open_path: string;
  /** That room's id when it is open. */
  room_id: string | null;
  /** The member its live process joined as, or null when it hasn't joined. */
  agent_id: string | null;
  model?: ServerWorkerStatus["model"];
  state: string;
  held: HoldReason | null;
  desired?: DesiredState;
  /** Its folder is gone; any hold it had is kept in `held`. */
  folder_missing?: boolean;
  /** Looks abandoned (see hold-remedy.ts); never removed automatically. */
  stale_reason?: StaleReason | null;
  hold_boot_count?: number;
  /** The operator has to act: held, signed out, or its server isn't running. */
  blocked: boolean;
  /** An operator restart the server has not finished: the old generation is stopping, or the next has not started. */
  restart_pending?: true;
  /** The latest generation's start and end, so a caller can tell how long a restart has taken. */
  generation_started_at?: string | null;
  generation_ended_at?: string | null;
  /** When a waiting start may begin (backoff or the start stagger). */
  next_start_at?: string | null;
  /** When the pending restart was accepted. */
  restart_requested_at?: string | null;
  /** The accepted restart the latest generation replaced, if it was started for one. */
  generation_restart_requested_at?: string | null;
  /** The latest generation's process, so a rejoined member can be matched to it. */
  generation_pid?: number | null;
  generation_process_started_at?: string | null;
  /** The command, or step, that unblocks it. */
  remedy: string | null;
  down_room_id?: string;
  can_bring_room_up?: true;
  start_error?: string;
  pin_unavailable?: true;
  unrestricted?: boolean;
  auto_interrupt_stalled?: true;
  busy_since: string | null;
  turn?: WorkerTurnStatus;
  queue_unknown?: boolean;
  queued_inputs: number;
  waiting_steers?: number;
  oldest_queued_at?: string | null;
  long_tool_at?: string;
  long_tool_asleep_ms?: number;
  model_silence_at?: string;
  /** Time asleep since `model_silence_at`, left out of the age shown; the other two likewise. */
  model_silence_asleep_ms?: number;
  overdue_queue_at?: string;
  overdue_queue_asleep_ms?: number;
  /** Idle with an unacknowledged delivery, so newer room work is held back from it. */
  held_delivery?: NonNullable<ServerWorkerStatus["held_delivery"]>;
  denied_requests: number;
  uncertain_inputs: number;
  received_unfinished_inputs?: number;
  last_turn_outcome?: TurnOutcome;
  last_turn_error?: SanitizedTurnError;
}

export interface HeadlessView {
  workers: HeadlessWorker[];
  /** A server-wide condition that hides worker state. */
  notice: string | null;
}

export interface HeadlessSessionMember {
  room_id: string;
  agent_id: string;
  canonical_path: string;
  harness_pid: number | null;
  harness_process_started_at: string | null;
}

export interface HeadlessLookups {
  membersForSession(harness: string, harnessSessionId: string): ReadonlyArray<HeadlessSessionMember>;
  /** Optional batched membership lookup for one routing pass, avoiding one query per worker. */
  allSessionMembers?(): ReadonlyArray<HeadlessSessionMember & { harness_name: string; harness_session_id: string }>;
  /** Whether that member's process is still present in its room. */
  memberAlive(roomId: string, agentId: string): boolean;
  /** Optional per-room alive-member lookup so one routing pass inspects each room at most once. */
  aliveMembersInRoom?(roomId: string): ReadonlySet<string>;
  /** The room a join from this exact directory would use; throws when it can't be resolved. */
  roomForPath(cwd: string, options?: { stopped?: boolean }): { room_path: string; room_id: string | null };
  /** Unacknowledged server deliveries with unread work behind them. */
  heldDeliveries?(): HeldDelivery[];
}

export const EMPTY_HEADLESS_VIEW: HeadlessView = { workers: [], notice: null };

function pathBoundaryStamp(cwd: string): string {
  const stamp = (target: string): string => {
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : "-";
  };
  let current = path.resolve(cwd);
  const parts: string[] = [stamp(current)];
  while (true) {
    const gitMarker = path.join(current, ".git");
    const gitStat = fs.statSync(gitMarker, { throwIfNoEntry: false });
    if (gitStat) {
      parts.push(`g:${current}:${gitStat.ino}:${gitStat.size}:${gitStat.mtimeMs}`);
      if (gitStat.isDirectory()) {
        parts.push(`h:${stamp(path.join(gitMarker, "HEAD"))}`);
        parts.push(`c:${stamp(path.join(gitMarker, "config"))}`);
      }
    }
    const decl = path.join(current, ".talking-stick", "room.toml");
    const declStat = fs.statSync(decl, { throwIfNoEntry: false });
    if (declStat) {
      parts.push(`d:${current}:${declStat.ino}:${declStat.size}:${declStat.mtimeMs}`);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return parts.join("|");
}

/**
 * Lookups against the room database, all read-only. Authoritative git path
 * resolution is cached per directory with boundary-marker invalidation and a
 * bounded lifetime (staggered to at most one aged revalidation per second so
 * fleets never stall typing together), while the SQLite open-room check
 * refreshes on `routeTtlMs` (longer for stopped workers) without re-spawning git.
 */
export function createHeadlessLookups(
  commands: TalkingStickCommands,
  routeTtlMs: number,
  now = () => Date.now(),
  options: { stoppedRouteTtlMs?: number; resolveTtlMs?: number; resolvePath?: (cwd: string) => ResolvedContextPath } = {}
): HeadlessLookups {
  const routes = new Map<string, { at: number; ttl: number; room: { room_path: string; room_id: string | null } }>();
  const resolvedPaths = new Map<string, { at: number; seenAt: number; stamp: string; resolved: ResolvedContextPath }>();
  const resolvePath = options.resolvePath ?? resolveContextPath;
  const stoppedRouteTtlMs = options.stoppedRouteTtlMs ?? (routeTtlMs > 0 ? Math.max(routeTtlMs, 60_000) : 0);
  const resolveTtlMs = options.resolveTtlMs ?? (routeTtlMs > 0 ? Math.max(routeTtlMs, 60_000) : 0);
  const activeSeenWindowMs = Math.max(resolveTtlMs, stoppedRouteTtlMs);
  const agedRevalidateSpacingMs = Math.min(routeTtlMs, 1_000);
  let lastAgedRevalidateAt = -Infinity;
  const hasOlderDueEntry = (cwd: string, entryAt: number, currentNow: number): boolean => {
    for (const [otherCwd, other] of resolvedPaths) {
      if (otherCwd === cwd) continue;
      if (currentNow - other.seenAt > activeSeenWindowMs) {
        resolvedPaths.delete(otherCwd);
        routes.delete(otherCwd);
        continue;
      }
      if (other.at >= entryAt) continue;
      const otherRoute = routes.get(otherCwd);
      if (!otherRoute || currentNow - otherRoute.at >= otherRoute.ttl) return true;
    }
    return false;
  };
  const aliveInRoom = (room: string): Set<string> => new Set(
    commands.getRoomState({ room_id: room, read_only: true }).members
      .filter((member) => member.process_liveness === "alive")
      .map((member) => member.agent_id)
  );
  return {
    allSessionMembers: () => commands.findAllSessionMembers(),
    membersForSession: (harness, session) => commands.findMembersForSession({ harness_name: harness, harness_session_id: session }),
    heldDeliveries: () => commands.heldDeliveries(),
    // Only a process the room has seen alive counts; unknown liveness never labels a member headless.
    aliveMembersInRoom: aliveInRoom,
    memberAlive: (room, agent) => aliveInRoom(room).has(agent),
    roomForPath: (cwd, routeOptions) => {
      const currentNow = now();
      const ttl = routeOptions?.stopped ? stoppedRouteTtlMs : routeTtlMs;
      let resolvedEntry = routeTtlMs > 0 ? resolvedPaths.get(cwd) : undefined;
      if (resolvedEntry) resolvedEntry.seenAt = currentNow;
      const cached = routes.get(cwd);
      if (cached && currentNow - cached.at < ttl) return cached.room;
      const stamp = routeTtlMs > 0 ? pathBoundaryStamp(cwd) : "";
      const boundaryChanged = !resolvedEntry || resolvedEntry.stamp !== stamp;
      const isAged = Boolean(resolvedEntry) && currentNow - resolvedEntry!.at >= resolveTtlMs;
      const aged = isAged && currentNow - lastAgedRevalidateAt >= agedRevalidateSpacingMs
        && !hasOlderDueEntry(cwd, resolvedEntry!.at, currentNow);
      const deferredAged = isAged && !aged;
      if (boundaryChanged || aged) {
        resolvedEntry = { at: currentNow, seenAt: currentNow, stamp, resolved: resolvePath(cwd) };
        if (routeTtlMs > 0) {
          resolvedPaths.set(cwd, resolvedEntry);
          if (!boundaryChanged && aged) lastAgedRevalidateAt = currentNow;
        }
      }
      const peek = commands.peekResolvedRoom(resolvedEntry!.resolved);
      const room = { room_path: peek.room_path, room_id: peek.room?.room_id ?? null };
      // A staggered entry retries on the next routeTtlMs tick so it never starves behind earlier workers.
      routes.set(cwd, { at: deferredAged ? currentNow - ttl + routeTtlMs : currentNow, ttl, room });
      return room;
    }
  };
}

/**
 * /rooms rows for headless workers whose room isn't open. Each opens from a
 * worker directory that still exists and resolves to that room.
 */
export function unopenedHeadlessRooms(openPaths: ReadonlySet<string>, view: HeadlessView): NavigatorRoom[] {
  const waiting = new Map<string, HeadlessWorker[]>();
  for (const worker of view.workers) {
    if (worker.keeper || worker.room_id || openPaths.has(worker.room_path)) continue;
    waiting.set(worker.room_path, [...(waiting.get(worker.room_path) ?? []), worker]);
  }
  return [...waiting].map(([roomPath, workers]) => ({
    id: "", path: roomPath, name: path.basename(roomPath) || roomPath, agents: 0, consoles: 0, active: true,
    last_activity_at: "", unread: 0, open: false,
    open_path: workers.map((worker) => worker.open_path).find((dir) => fs.existsSync(dir)) ?? roomPath,
    ...headlessCounts(workers)
  }));
}

export function workerState(worker: ServerWorkerStatus, daemon: ServerDaemonStatus):
  Pick<HeadlessWorker, "state" | "held" | "blocked" | "remedy"> {
  // A stale worker offers its hold's fix and removal as the alternative, except marked
  // ACP pin-unavailable holds which preserve safe resume + separate-worker guidance.
  const stale = worker.stale_reason && !worker.pin_unavailable
    ? staleRemedy(worker.worker_id, worker.stale_reason, worker.hold_reason, worker.desired, worker.start_remedy, worker.harness) : null;
  if (worker.hold_reason) {
    return { state: `held: ${worker.hold_reason}`, held: worker.hold_reason, blocked: true,
      remedy: (worker.pin_unavailable || (worker.keeper && worker.harness === "codex")) && worker.start_remedy
        ? worker.start_remedy
        : stale ?? holdRemedy(worker.worker_id, worker.hold_reason, worker.harness) };
  }
  if (worker.folder_missing && worker.desired !== "stopped") {
    return { state: worker.desired === "paused" ? "paused" : "folder missing", held: null, blocked: worker.desired === "running", remedy: stale };
  }
  if (worker.desired === "paused") return { state: "paused", held: null, blocked: false, remedy: null };
  if (worker.pane_handoff) {
    return worker.pane_handoff.state === "pane_opened"
      ? { state: `moved to pane ${worker.pane_handoff.pane_id ?? "unknown"}`, held: null, blocked: false, remedy: "rooms up --panes" }
      : { state: "moving to a pane", held: null, blocked: false, remedy: null };
  }
  if (worker.desired === "stopped") return { state: worker.stop_reason ? `stopped: ${worker.stop_reason.replace(/_/g, " ")}` : "stopped", held: null, blocked: false, remedy: null };
  if (daemon === "stopped") return { state: "server not running", held: null, blocked: true, remedy: "tt server run" };
  if (daemon === "unknown") return { state: "server state unknown", held: null, blocked: false, remedy: "tt server status" };
  const generation = worker.generation;
  if (!generation) return { state: "starting", held: null, blocked: false, remedy: null };
  if (worker.restart_pending) return { state: "restarting", held: null, blocked: false, remedy: null };
  if (generation.ended_at !== null) {
    return { state: worker.next_start_at ? "restarting" : "exited", held: null, blocked: false, remedy: null };
  }
  const state = GENERATION_LABELS[generation.state] ?? "state unknown";
  // A Codex worker waits for its login and rechecks it; it isn't held.
  if (generation.state === "auth_required") return { state, held: null, blocked: true, remedy: `sign in to ${worker.harness}; it rechecks` };
  if (generation.state === "wrong_auth_mode") return { state, held: null, blocked: true, remedy: `sign in to ${worker.harness} with a subscription` };
  return { state, held: null, blocked: false, remedy: null };
}

interface PassLookupCache {
  membersForSession(harness: string, harnessSessionId: string): ReadonlyArray<HeadlessSessionMember>;
  memberAlive(roomId: string, agentId: string): boolean;
  roomForPath(cwd: string, stopped: boolean): { room: { room_path: string; room_id: string | null }; roomOpen: boolean | null };
}

function normalizeHarnessName(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function createPassLookupCache(lookups: HeadlessLookups): PassLookupCache {
  let allSessions: Map<string, HeadlessSessionMember[]> | null = null;
  let allSessionsFailed = false;
  const perSession = new Map<string, ReadonlyArray<HeadlessSessionMember>>();
  const aliveByRoom = new Map<string, ReadonlySet<string>>();
  const aliveByMember = new Map<string, boolean>();
  const routes = new Map<string, { room: { room_path: string; room_id: string | null }; roomOpen: boolean | null }>();

  return {
    membersForSession(harness, harnessSessionId) {
      const normalized = normalizeHarnessName(harness);
      const key = `${normalized}\0${harnessSessionId}`;
      if (lookups.allSessionMembers) {
        if (allSessionsFailed) throw new Error("session membership lookup failed");
        if (!allSessions) {
          try {
            const grouped = new Map<string, HeadlessSessionMember[]>();
            for (const row of lookups.allSessionMembers()) {
              const rowKey = `${normalizeHarnessName(row.harness_name)}\0${row.harness_session_id}`;
              const bucket = grouped.get(rowKey);
              if (bucket) bucket.push(row);
              else grouped.set(rowKey, [row]);
            }
            allSessions = grouped;
          } catch (error) {
            allSessionsFailed = true;
            throw error;
          }
        }
        return allSessions.get(key) ?? [];
      }
      const cached = perSession.get(key);
      if (cached !== undefined) return cached;
      const rows = lookups.membersForSession(normalized, harnessSessionId);
      perSession.set(key, rows);
      return rows;
    },
    memberAlive(roomId, agentId) {
      if (lookups.aliveMembersInRoom) {
        let alive = aliveByRoom.get(roomId);
        if (!alive) {
          alive = lookups.aliveMembersInRoom(roomId);
          aliveByRoom.set(roomId, alive);
        }
        return alive.has(agentId);
      }
      const key = `${roomId}\0${agentId}`;
      const cached = aliveByMember.get(key);
      if (cached !== undefined) return cached;
      const value = lookups.memberAlive(roomId, agentId);
      aliveByMember.set(key, value);
      return value;
    },
    roomForPath(cwd, stopped) {
      const cached = routes.get(cwd);
      if (cached) return cached;
      let resolved: { room: { room_path: string; room_id: string | null }; roomOpen: boolean | null };
      try {
        const room = lookups.roomForPath(cwd, stopped ? { stopped: true } : undefined);
        resolved = { room, roomOpen: room.room_id !== null };
      } catch {
        resolved = { room: { room_path: cwd, room_id: null }, roomOpen: null };
      }
      routes.set(cwd, resolved);
      return resolved;
    }
  };
}

/**
 * Live room memberships matching this worker's exact active process and session.
 * A terminal peer reusing a session id is never taken for a headless worker.
 */
function matchingJoinedMembers(worker: ServerWorkerStatus, cache: PassLookupCache): HeadlessSessionMember[] {
  const generation = worker.generation;
  const startedAt = worker.generation_process_started_at?.trim();
  if (!generation || generation.ended_at !== null || !generation.session_id || generation.pid === null || !startedAt) return [];
  return cache.membersForSession(worker.harness, `harness:${generation.session_id}`).filter((member) =>
    member.harness_pid === generation.pid && member.harness_process_started_at?.trim() === startedAt &&
    cache.memberAlive(member.room_id, member.agent_id));
}

export function routeHeadlessWorkers(snapshot: ServerSnapshot, lookups: HeadlessLookups): HeadlessView {
  if (snapshot.kind === "none") return EMPTY_HEADLESS_VIEW;
  if (snapshot.kind !== "ready") return { workers: [], notice: snapshotProblem(snapshot) };
  let held: HeldDelivery[] = [];
  try { held = lookups.heldDeliveries?.() ?? []; } catch { /* shown without that detail */ }
  const cache = createPassLookupCache(lookups);
  const workersWithHeld = withHeldDeliveries(snapshot.workers, held);
  const activeCwds = new Set<string>();
  for (const worker of workersWithHeld) {
    if (!worker.keeper && worker.desired !== "stopped") activeCwds.add(worker.cwd);
  }
  const workers = workersWithHeld.map((read): HeadlessWorker => {
    let member: HeadlessSessionMember | null = null;
    let room: { room_path: string; room_id: string | null };
    // Whether an open room matches its folder; unknown when the lookup failed.
    let roomOpen: boolean | null = true;
    if (read.keeper) {
      // Keepers belong to no room, so skip room membership and path resolution.
      room = { room_path: read.cwd, room_id: null };
      roomOpen = null;
    } else {
      let matches: HeadlessSessionMember[] = [];
      try { matches = matchingJoinedMembers(read, cache); } catch { /* treated as not joined */ }
      if (matches.length === 1) {
        member = matches[0]!;
        room = { room_path: member.canonical_path, room_id: member.room_id };
      } else {
        const routed = cache.roomForPath(read.cwd, !activeCwds.has(read.cwd));
        room = routed.room;
        roomOpen = routed.roomOpen;
        if (matches.length > 1) {
          // When the same process joined multiple rooms (e.g. its owner room plus a foreign room),
          // resolve the worker's owning room from cwd first and require a unique match there.
          const inOwner = matches.filter((entry) =>
            (routed.room.room_id !== null && entry.room_id === routed.room.room_id) ||
            entry.canonical_path === routed.room.room_path);
          if (inOwner.length === 1) {
            member = inOwner[0]!;
            room = { room_path: member.canonical_path, room_id: member.room_id };
            roomOpen = true;
          }
        }
      }
    }
    const [worker] = withRoomStaleness([read], () => roomOpen);
    const stateInfo = workerState(worker, snapshot.daemon);
    const busy = stateInfo.state === "working" || stateInfo.state === "denying a prompt";
    return {
      worker_id: worker.worker_id,
      harness: worker.harness,
      ...(worker.keeper ? { keeper: worker.keeper } : {}),
      ...room,
      open_path: worker.cwd,
      agent_id: member?.agent_id ?? null,
      ...(worker.model ? { model: worker.model } : {}),
      ...stateInfo,
      desired: worker.desired,
      ...(worker.restart_pending ? { restart_pending: true as const } : {}),
      generation_started_at: worker.generation?.started_at ?? null,
      generation_ended_at: worker.generation ? worker.generation.ended_at : null,
      next_start_at: worker.next_start_at ?? null,
      restart_requested_at: worker.restart_requested_at ?? null,
      generation_restart_requested_at: worker.generation?.restart_requested_at ?? null,
      generation_pid: worker.generation?.pid ?? null,
      generation_process_started_at: worker.generation_process_started_at ?? null,
      folder_missing: worker.folder_missing,
      stale_reason: worker.stale_reason,
      hold_boot_count: worker.hold_boot_count,
      start_error: worker.start_error,
      ...(worker.pin_unavailable ? { pin_unavailable: true as const } : {}),
      ...(worker.down_room_id && worker.down_room_id === room.room_id ? { down_room_id: worker.down_room_id,
        can_bring_room_up: worker.can_bring_room_up,
        remedy: worker.can_bring_room_up ? `${DOWN_ROOM_WORKER_REASON} Bring room up: ${downRoomRecoveryCommand(worker.worker_id)}` :
          DOWN_ROOM_WORKER_REASON } :
        worker.start_remedy && (!worker.stale_reason || worker.pin_unavailable) ? { remedy: worker.start_remedy } : {}),
      unrestricted: worker.unrestricted,
      ...(worker.auto_interrupt_stalled ? { auto_interrupt_stalled: true as const } : {}),
      busy_since: busy && worker.generation?.ended_at === null
        ? worker.generation.turn?.started_at ?? worker.generation.last_model_activity_at : null,
      ...(busy && worker.generation?.turn ? { turn: worker.generation.turn } : {}),
      queued_inputs: worker.outstanding_inputs ?? worker.queued_inputs,
      queue_unknown: worker.queue_unknown,
      waiting_steers: worker.waiting_steers,
      oldest_queued_at: worker.outstanding_inputs === undefined ? worker.oldest_queued_at ?? null : worker.oldest_outstanding_at ?? null,
      ...(busy && worker.long_tool_at ? { long_tool_at: worker.long_tool_at } : {}),
      ...(busy && worker.long_tool_asleep_ms ? { long_tool_asleep_ms: worker.long_tool_asleep_ms } : {}),
      ...(busy && worker.model_silence_at ? { model_silence_at: worker.model_silence_at } : {}),
      ...(busy && worker.model_silence_asleep_ms ? { model_silence_asleep_ms: worker.model_silence_asleep_ms } : {}),
      ...(busy && worker.overdue_queue_at ? { overdue_queue_at: worker.overdue_queue_at } : {}),
      ...(busy && worker.overdue_queue_asleep_ms ? { overdue_queue_asleep_ms: worker.overdue_queue_asleep_ms } : {}),
      ...(worker.held_delivery ? { held_delivery: worker.held_delivery } : {}),
      denied_requests: worker.denied_requests,
      uncertain_inputs: worker.uncertain_inputs,
      received_unfinished_inputs: worker.received_unfinished_inputs,
      ...(worker.last_turn_outcome ? { last_turn_outcome: worker.last_turn_outcome } : {}),
      ...(worker.last_turn_error ? { last_turn_error: worker.last_turn_error } : {})
    };
  });
  return { workers, notice: null };
}

/** Workers in a room: by its id when the room is open, else by its path. */
export function workersInRoom(view: HeadlessView, room: { room_id: string | null; room_path: string }): HeadlessWorker[] {
  return view.workers.filter((worker) => !worker.keeper && (room.room_id && worker.room_id
    ? worker.room_id === room.room_id
    : worker.room_path === room.room_path));
}

export interface HeadlessCounts {
  /** Workers that should run and can: never held, paused, stopped or missing their folder. */
  headless: number;
  blocked: number;
  held: number;
  stale: number;
  missing: number;
}

export function headlessCounts(workers: readonly HeadlessWorker[]): HeadlessCounts {
  return {
    headless: workers.filter((worker) => isRunningWorker({ desired: worker.desired ?? "running", hold_reason: worker.held,
      folder_missing: worker.folder_missing ?? false })).length,
    blocked: workers.filter((worker) => worker.blocked).length,
    held: workers.filter((worker) => worker.held).length,
    stale: workers.filter((worker) => worker.stale_reason).length,
    missing: workers.filter((worker) => worker.folder_missing).length
  };
}

/** The held, stale and missing counts a room row shows after its running count; empty when none. */
export function headlessCountParts(counts: Pick<HeadlessCounts, "held" | "stale" | "missing">): string[] {
  return [
    ...(counts.held ? [`${counts.held} held`] : []),
    ...(counts.stale ? [`${counts.stale} stale`] : []),
    ...(counts.missing ? [`${counts.missing} folder missing`] : [])
  ];
}

/**
 * Joined headless workers currently mid-turn or holding queued envelopes, keyed
 * by their room agent id so chat replaces "standby" with "working 4m (1 queued)".
 */
export function headlessBusyMembers(workers: readonly HeadlessWorker[]): Map<string, BusyMemberInfo> {
  const result = new Map<string, BusyMemberInfo>();
  for (const worker of workers) {
    if (!worker.agent_id) continue;
    const toolSince = worker.turn?.phase === "tool" ? worker.turn.tool_started_at : undefined;
    const label = toolSince ? "tool" : worker.state === "working" || worker.state === "denying a prompt" ? worker.state : null;
    if (!label && worker.queued_inputs === 0) continue;
    const existing = result.get(worker.agent_id);
    if (!existing) {
      result.set(worker.agent_id, { label, since: label ? toolSince ?? worker.busy_since : null, queued: worker.queued_inputs, oldest_at: worker.oldest_queued_at });
      continue;
    }
    const nextLabel = existing.label === "denying a prompt" || label === "denying a prompt"
      ? "denying a prompt"
      : (existing.label ?? label);
    const candidateSince = label ? toolSince ?? worker.busy_since : null;
    const nextSince = existing.since && candidateSince
      ? (existing.since < candidateSince ? existing.since : candidateSince)
      : (existing.since ?? candidateSince);
    result.set(worker.agent_id, {
      label: nextLabel,
      since: nextLabel ? nextSince : null,
      queued: existing.queued + worker.queued_inputs,
      oldest_at: existing.oldest_at && worker.oldest_queued_at
        ? (existing.oldest_at < worker.oldest_queued_at ? existing.oldest_at : worker.oldest_queued_at)
        : existing.oldest_at ?? worker.oldest_queued_at
    });
  }
  return result;
}

/** One /who line per worker, already plain text; the caller sanitizes and paints. */
export function headlessWhoLines(
  workers: readonly HeadlessWorker[],
  nameOf: (agentId: string) => string,
  now?: Date
): string[] {
  return workers.map((worker) => {
    const stateLabel = !worker.turn && now && worker.busy_since && (worker.state === "working" || worker.state === "denying a prompt")
      ? `${worker.state} ${formatDuration(now, worker.busy_since)}`
      : worker.state;
    const where = worker.agent_id ? `joined as ${nameOf(worker.agent_id)}` : "not joined";
    const extras = [
      worker.turn ? (now ? formatWorkerTurn(now, worker.turn) : worker.turn.phase) : "",
      worker.model_silence_at ? `model silent${now ? ` ${durationLabel(ageMs(worker.model_silence_at, now.getTime() - (worker.model_silence_asleep_ms ?? 0)))}` : ""}` : "",
      worker.auto_interrupt_stalled ? "auto-interrupt" : "",
      worker.folder_missing && worker.held ? "folder missing" : "",
      worker.stale_reason ? `stale: ${staleLabel(worker.stale_reason, worker.hold_boot_count)}` : "",
      worker.unrestricted ? "unrestricted" : "",
      worker.start_error ?? "",
      waitingLabel(worker.queued_inputs, worker.oldest_queued_at, now),
      worker.queued_inputs && worker.queue_unknown ? "receipt state unknown" : null,
      worker.queued_inputs && ["antigravity", "grok"].includes(worker.harness) ? "delivery on idle" : null,
      worker.waiting_steers ? `${worker.waiting_steers} steer waiting` : "",
      worker.held_delivery ? `${heldDeliveryLabel(worker.held_delivery)} (${heldDeliveryRemedy(worker.worker_id, worker.held_delivery.token)})` : "",
      worker.denied_requests ? `${worker.denied_requests} denied (tt server approvals)` : "",
      worker.uncertain_inputs ? `${worker.uncertain_inputs} uncertain` : "",
      worker.received_unfinished_inputs ? `${worker.received_unfinished_inputs} received, turn cut short` : "",
      !worker.held && worker.last_turn_outcome === "error" && worker.last_turn_error
        ? `last turn failed: ${formatTurnErrorLabel(worker.last_turn_error)}`
        : ""
    ].filter(Boolean);
    return [`${worker.worker_id} (${worker.harness})`, stateLabel, where, ...extras].join(" · ") +
      (worker.remedy ? ` → ${worker.remedy}` : "");
  });
}

/** A short header marker, longest form first; empty when nothing needs the operator. */
export function headlessMarker(here: number, elsewhere: number): string[] {
  if (!here && !elsewhere) return [];
  if (here && elsewhere) return [`${here} headless blocked · /who · ${elsewhere} in other rooms`, `${here + elsewhere} blocked`];
  if (here) return [`${here} headless blocked · /who`, `${here} blocked`];
  return [`${elsewhere} headless blocked in other rooms · /rooms`, `${elsewhere} blocked`];
}

/** Lines to print when workers in this room become blocked or stop being blocked. */
export function headlessTransitions(previous: ReadonlyMap<string, HeadlessWorker> | null, current: readonly HeadlessWorker[]): string[] {
  if (!previous) return [];
  const lines: string[] = [];
  for (const worker of current) {
    const before = previous.get(worker.worker_id);
    if (worker.blocked && (!before?.blocked || before.state !== worker.state)) {
      lines.push(`Headless ${worker.worker_id} is blocked: ${worker.state}. /who shows the fix.`);
    } else if (!worker.blocked && before?.blocked) {
      lines.push(`Headless ${worker.worker_id} is no longer blocked: ${worker.state}.`);
    }
  }
  return lines;
}
