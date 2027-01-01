import { shutdownStatus } from "./portal/room-shutdown.js";
import { MAX_MESSAGE_BODY_BYTES, MESSAGE_BODY_BYTE_WARNING } from "./message-limits.js";
import { workerRemovalFingerprint, workerStartFingerprint } from "./portal/worker-removal.js";
import { DOWN_ROOM_WORKER_REASON, downRoomRecoveryCommand } from "./server/down-room-recovery.js";
import { heldDeliveryLabel, heldDeliveryRemedy } from "./held-delivery.js";
import { closeNote, isActiveRoomCloseWorker, roomCloseFingerprint, roomCloseWorkerScope } from "./portal/room-management.js";
import { getWorkerHistory, retiredSeats, type Seat, type SeatRetirement } from "./portal/retired-seats.js";
import { getForeignHostedWorkers, resolveForeignHostedMembers } from "./portal/foreign-hosted.js";
import { buildPortalRoomRoles } from "./portal/room-roles.js";
import { shortMemberLabel } from "./service.js";
import fs from "node:fs";
import path from "node:path";
import { ROOM_DECLARATION_FILE, readDeclaration, resolveContextPath, resolveGitRootsFromFilesystem } from "./path-resolution.js";
import { createBatchProcessInspector, type ProcessInspector } from "./process-utils.js";
import { readUserRoleDefaults } from "./roles.js";
import { resolveDataDir } from "./config.js";
import { resolveDatabasePath } from "./db.js";
import { deriveHumanCliIdentity } from "./identity.js";
import { TalkingStickService } from "./service.js";
import { openSqlite } from "./sqlite.js";
import { formatTurnErrorLabel, holdAction, isAuthHold, type StaleReason } from "./server/hold-remedy.js";
import { folderMissing, readServerSnapshot, snapshotProblem, type ServerSnapshot, type ServerWorkerStatus } from "./server/snapshot.js";
import { externalModelSnapshot } from "./server/worker-model.js";
import { routeHeadlessWorkers } from "./cli/chat-server.js";
import { roomShortName } from "./cli/room-selector.js";
import { HUMAN_CHAT_SESSION_KIND, type AgentId, type GetRoomStateResult, type LostMember, type RoomBlocker, type RoomGoal, type RoomMember } from "./types.js";
import { findOccupiedSeat, roomResolver, workerBelongsToRoom } from "./seat-census.js";
import { inspectServerState } from "./server/root.js";
import { agentLabel, checkHeadlessAgentAvailability, matchingServiceSearchPath, mergeSearchPaths, workerSearchPath } from "./cli/up-headless.js";
import { LAUNCH_AGENTS, type LaunchAgent } from "./workspace-launch.js";
import { ageMs, durationLabel } from "./server/worker-attention.js";
import { keeperOpenChoices } from "./keeper-open.js";
import { listServerKeepers, normalizeKeeperStartModel, type ServerKeeper } from "./keeper-server.js";
import { catalogLabel } from "./server/adapters/catalog.js";

export const PORTAL_API = 1 as const;

export type PortalAgentState = "working" | "idle" | "stick" | "held" | "lost" | "restarting" | "recovering";

export interface PortalSeatRecovery {
  phase: "queued" | "starting" | "retrying" | "rejoining" | "blocked";
  since: string | null;
  next_at: string | null;
  ahead: number;
  conversation: "same" | "new" | "none";
  cause: string | null;
  action: string | null;
  overdue?: boolean;
}

export interface PortalRoomRecoverySummary {
  total: number;
  queued: number;
  starting: number;
  retrying: number;
  rejoining: number;
  overdue: number;
  next_at: string | null;
}

export type PortalUnlinkedReason =
  | "orphan"
  | "stopped"
  | "paused"
  | "blocked"
  | "ambiguous"
  | "server_unavailable"
  | "liveness_unknown";

export type PortalManagementWorkerCategory =
  | "recovering"
  | "blocked"
  | "stopped"
  | "paused"
  | "unknown"
  | "unlinked";

/**
 * How long a restart may take, from the old generation's exit to the new one starting, or from
 * that start to its member rejoining, before it stops reading as a normal transition.
 */
export const RESTART_RECOVERY_MS = 180_000;

/** A worker restart in progress, shown once in place of the old generation's lost or held alerts. */
export interface PortalRestart {
  /** stopping: the old generation is exiting. starting: waiting for its next start. rejoining: started, not yet back in the room. */
  phase: "stopping" | "starting" | "rejoining";
  since: string | null;
  /** Past RESTART_RECOVERY_MS: no longer a normal transition, so the member's own state shows again. */
  overdue: boolean;
}

/** Why a worker cannot run, and whether its usual remedy may no longer be enough. */
export interface PortalHold {
  reason: string | null;
  folder_missing: boolean;
  stale: StaleReason | null;
  boots_held: number;
}

interface PortalMenuItem {
  action: string;
  args: Record<string, string | number>;
  label: string;
  enabled: boolean;
  reason: string | null;
  effect?: string;
  /** What the action leaves behind, in a sentence or two, shown while it waits for its confirmation. */
  note?: string;
  /** An argument the operator types before the action runs, such as a new name. */
  input?: string;
}

function menuItem(action: string, args: Record<string, string | number>, label: string,
  reason: string | null = null, effect?: string, note?: string): PortalMenuItem {
  return { action, args, label, enabled: reason === null, reason, ...(effect ? { effect } : {}), ...(note ? { note } : {}) };
}

/** The member a worker runs as, by its short name; a worker with no member is named by its record. */
function workerLabel(worker: ServerWorkerStatus, agents: readonly PortalAgent[]): string {
  const agent = agents.find(entry => entry.worker_id === worker.worker_id);
  return agent ? agent.display_name || shortMemberLabel(agent.id) : worker.worker_id;
}

/** Why a stopped worker cannot be started from its menu now, or null when it can. */
function workerStartRefusal(worker: ServerWorkerStatus, room: { lifecycle?: string; move?: string }, daemonRunning: boolean): string | null {
  return room.move === "moving" || room.move === "moved" ? "Room moving" :
    room.lifecycle === "down" ? "Room down · Reopen room first" :
    room.lifecycle ? "Room closing" :
    worker.generation?.ended_at === null ? "Still stopping" :
    worker.folder_missing ? "Folder missing" :
    !daemonRunning ? "Rooms server stopped" : null;
}

function workerManagementMenu(roomId: string, worker: ServerWorkerStatus,
  room: { lifecycle?: string; move?: string } = {}, daemonRunning = true): PortalMenuItem[] {
  if (worker.desired !== "stopped") {
    return [menuItem("worker.stop", { worker_id: worker.worker_id, room_id: roomId, desired_version: worker.desired_version },
      "Stop", null, `Stop ${worker.worker_id}`)];
  }
  const unverifiedPriorStart = Boolean(
    worker.hold_reason === "prior_generation_unknown" &&
    worker.generation?.ended_at === null &&
    worker.generation.state === "starting" &&
    worker.generation.pid === null
  );
  const reason = worker.generation?.ended_at === null && !unverifiedPriorStart ? "Still stopping" : null;
  // The request names this record and its last run, so it cannot start a worker added later under the same id.
  const exact = { worker_id: worker.worker_id, room_id: roomId, desired_version: worker.desired_version,
    record: workerStartFingerprint(worker, worker.generation) };
  return [
    // A worker that is stopped and not held is started again. One the operator stopped keeps its saved
    // conversation, as `tt server resume` does. One that stopped because its room membership ended, as in a
    // room shutdown, had that conversation retired, so it starts a new one, as `tt server restart --fresh` does.
    // A held one is cleared from the needs list, where its hold names what to fix first.
    ...(worker.hold_reason ? [] : [worker.stop_reason
      ? menuItem("worker.restart", { ...exact, fresh: 1 },
        "Start fresh", workerStartRefusal(worker, room, daemonRunning), `Start ${worker.worker_id} in a new conversation`,
        "Its earlier conversation ended when it left the room, so it starts a new one and joins again.")
      : menuItem("worker.resume", exact,
        "Start", workerStartRefusal(worker, room, daemonRunning), `Start ${worker.worker_id}`)]),
    menuItem("worker.remove", { room_id: roomId, worker_id: worker.worker_id }, "Remove", reason,
      `Remove ${worker.worker_id}`)];
}

export interface PortalAvailableSession {
  id: string;
  label: string;
  harness: string;
  host: string;
  state: string;
  cwd?: string | null;
  room_id: string | null;
  worker_id: string | null;
  attach_reason: string;
}

interface PortalAgent {
  id: string;
  harness: string;
  display_name?: string | null;
  state: PortalAgentState;
  /** Null unless its worker is held or its folder is gone. */
  hold: PortalHold | null;
  worker_id: string | null;
  pairing?: "paired" | "recovering" | "foreign" | "external" | "unlinked";
  unlinked_reason?: PortalUnlinkedReason;
  recovery?: PortalSeatRecovery | null;
  auto_interrupt_stalled?: true;
  doing: string | null;
  since: string | null;
  queued?: { unknown?: boolean; idle_only?: boolean; count: number; oldest_at: string | null };
  restart?: PortalRestart;
  /** Lost, but known to be finished with: shown in the room, not reported or counted as lost. */
  retired?: SeatRetirement;
}

interface PortalNeed {
  id: string;
  kind: "blocker" | "held_worker" | "reconfirm" | "lost_agent" | "long_tool" | "model_silence" | "queued_input" | "held_delivery";
  room_id: string | null;
  subject_id: string;
  summary: string;
  actions: string[];
  informational: boolean;
  /** Held-worker entries only. */
  hold?: PortalHold;
  pin_unavailable?: true;
  room_down?: true;
  remedy?: "room.delete";
  /** Held-delivery entries only: the unacknowledged room, token and CLI remedy that clears it. */
  held_delivery?: { room_id: string; token: string; command: string };
  /** Overdue blocker attention metadata (age and delivery/wait state; never carries private wait reasons). */
  overdue_blocker?: {
    age_ms: number;
    age_label: string;
    state: string;
    state_label: string;
    review_at?: string | null;
    check_status: string;
  };
}

/** Explicitly read-only: no schema migration, profile setup, presence or wake dispatch. */
export function readPortalProfile<T>(
  dataDir: string,
  read: (service: TalkingStickService | null) => T,
  options: { inspector?: ProcessInspector; batchProcessLiveness?: boolean } = {}
): T {
  const dbPath = resolveDatabasePath({ dataDir });
  if (!fs.statSync(dbPath, { throwIfNoEntry: false })) return read(null);
  const db = openSqlite(dbPath, { readonly: true, timeout: 500 });
  try {
    db.exec("BEGIN");
    let inspector = options.inspector;
    if (!inspector && options.batchProcessLiveness && process.platform !== "win32") {
      try {
        const pidRows = db.prepare<[], { pid: number | null; harness_pid: number | null }>(
          "SELECT pid, harness_pid FROM room_members WHERE pid IS NOT NULL OR harness_pid IS NOT NULL"
        ).all();
        const pids: number[] = [];
        for (const row of pidRows) {
          if (typeof row.pid === "number") pids.push(row.pid);
          if (typeof row.harness_pid === "number") pids.push(row.harness_pid);
        }
        if (pids.length > 0) inspector = createBatchProcessInspector(pids);
      } catch {
        // Older or partial schemas fall back to the default per-service inspector.
      }
    }
    const service = inspector
      ? new TalkingStickService({ db, dataDir, processInspector: inspector })
      : new TalkingStickService({ db, dataDir });
    return read(service);
  } finally {
    db.close();
  }
}

function firstLine(text: string): string {
  return text.match(/[^\r\n]*/)?.[0].trim().slice(0, 240) ?? "";
}

function goalView(goal: RoomGoal) {
  return {
    id: goal.goal_id, title: goal.brief, done_when: goal.completion_criterion, status: goal.status,
    needs_reconfirm: goal.needs_reconfirm === true, shared_goal_id: goal.set_goal_id
  };
}

function blockerView(blocker: RoomBlocker) {
  return {
    id: blocker.blocker_id, title: firstLine(blocker.body), body: blocker.body,
    author_id: blocker.author_agent_id, created_at: blocker.created_at, goal_id: blocker.goal_id ?? null,
    needs_reconfirm: blocker.needs_reconfirm === true,
    ...(blocker.overdue ? {
      overdue: {
        age_ms: blocker.overdue.age_ms,
        age_label: blocker.overdue.age_label,
        state: blocker.overdue.state,
        state_label: blocker.overdue.state_label,
        review_at: blocker.overdue.explicit_wait?.review_at ?? null,
        check_status: blocker.overdue.check_status
      }
    } : {})
  };
}

function human(member: RoomMember): boolean {
  return member.agent_id.startsWith("human:") || member.session_kind === HUMAN_CHAT_SESSION_KIND;
}

function live(member: RoomMember): boolean {
  return member.process_liveness !== "gone" && (member.status === "active" || member.process_liveness === "alive");
}

type RoutedWorker = ReturnType<typeof routeHeadlessWorkers>["workers"][number];

/** A worker's hold as the server reports it; the portal adds no rule of its own. */
function holdView(worker: Pick<RoutedWorker, "held" | "folder_missing" | "stale_reason" | "hold_boot_count"> | undefined): PortalHold | null {
  if (!worker || (!worker.held && !worker.folder_missing)) return null;
  return {
    reason: worker.held, folder_missing: worker.folder_missing === true,
    stale: worker.stale_reason ?? null, boots_held: worker.hold_boot_count ?? 0
  };
}

/** Held, or meant to run with its folder gone: either way it cannot run until the operator acts. */
function cannotRun(worker: RoutedWorker | undefined): boolean {
  return Boolean(worker && (worker.held || (worker.folder_missing && (worker.desired ?? "running") === "running")));
}

const RESTART_PHASE_LABELS: Record<PortalRestart["phase"], string> = {
  stopping: "stopping the old session",
  starting: "starting",
  rejoining: "rejoining the room"
};

/**
 * A restart in progress for this member's worker, shown only on the server's evidence that it
 * accepted one: a pending restart's request time, or the request time its replacement generation
 * carries. A hold is a definitive failure and is shown as held, never hidden behind a restart.
 * Rejoining ends when the member is seen with the replacement's own process, so a later
 * disconnect reads as lost. Each phase is marked overdue past RESTART_RECOVERY_MS.
 */
function restartView(member: RoomMember | null, worker: RoutedWorker | undefined, now: Date): PortalRestart | null {
  if (!worker || worker.held || worker.desired !== "running") return null;
  const past = (iso: string | null) => Boolean(iso) && now.getTime() - Date.parse(iso!) > RESTART_RECOVERY_MS;
  const generationLive = Boolean(worker.generation_started_at) && worker.generation_ended_at === null;
  if (worker.restart_pending) {
    const requested = worker.restart_requested_at ?? null;
    if (!requested) return null;
    if (generationLive) return { phase: "stopping", since: requested, overdue: past(requested) };
    const since = worker.generation_ended_at ?? requested;
    // A start the stagger or backoff has scheduled is still on time.
    const scheduled = Boolean(worker.next_start_at && Date.parse(worker.next_start_at) > now.getTime());
    return { phase: "starting", since, overdue: !scheduled && past(since) };
  }
  if (!member || live(member) || !generationLive || !worker.generation_restart_requested_at) return null;
  const startedAt = worker.generation_process_started_at?.trim();
  const rejoined = worker.generation_pid != null && member.harness_pid === worker.generation_pid &&
    Boolean(startedAt) && member.harness_process_started_at?.trim() === startedAt;
  if (rejoined) return null;
  const since = worker.generation_started_at ?? null;
  return { phase: "rejoining", since, overdue: past(since) };
}

function restartDoing(restart: PortalRestart): string {
  return (restart.overdue ? "Restart stalled while " : "Restarting · ") + RESTART_PHASE_LABELS[restart.phase];
}

function agentView(member: RoomMember, owner: string | null, worker: RoutedWorker | undefined, now: Date): PortalAgent {
  const phase = worker?.turn?.phase;
  const activity = phase === "tool" ? "Using a tool" : phase === "model" ? "Generating" :
    phase === "permission" ? "Checking permission" : null;
  const work = worker?.state === "working" || worker?.state === "denying a prompt";
  const restart = restartView(member, worker, now);
  const state: PortalAgentState = restart && !restart.overdue ? "restarting" :
    !live(member) ? "lost" : cannotRun(worker) ? "held" :
    owner === member.agent_id ? "stick" : work ? "working" : "idle";
  return {
    id: member.agent_id,
    harness: member.harness_name ?? member.agent_id.split(":", 1)[0],
    ...(member.display_name ? { display_name: member.display_name } : {}),
    state,
    hold: holdView(worker),
    worker_id: worker?.worker_id ?? null,
    // A stalled restart names its stalled phase, whatever state the member is back to showing.
    doing: restart && (state === "restarting" || state === "lost" || restart.overdue) ? restartDoing(restart) :
      state === "held" ? worker?.state ?? null :
      state === "working" || state === "stick" ? activity ?? (work ? worker?.state ?? null : null) : null,
    since: state === "working" ? worker?.busy_since ?? null : state === "restarting" ? restart?.since ?? null : null,
    ...(restart ? { restart } : {}),
    ...(worker ? { queued: { ...(worker.queue_unknown ? { unknown: true } : {}),
      ...(["antigravity", "grok"].includes(worker.harness) ? { idle_only: true } : {}), count: worker.queued_inputs, oldest_at: worker.oldest_queued_at ?? null } } : {})
  };
}

function unlinkedWorkerStatus(worker: ServerWorkerStatus, daemonRunning: boolean): {
  actual_state: string;
  running: boolean;
  hold_reason: string | null;
  status_label: string;
} {
  const running = Boolean(worker.generation && worker.generation.ended_at === null);
  const actual_state = worker.generation ? (running ? worker.generation.state : "ended") : "never_started";
  const hold_reason = worker.hold_reason ?? null;
  const status_label = hold_reason ? `Held: ${hold_reason}`
    : worker.desired === "stopped" ? (running ? "Stopping" : "Stopped")
    : worker.desired === "paused" ? (running ? "Pausing" : "Paused")
    : !daemonRunning ? "Server stopped (configured to run)"
    : running ? "Waiting to join"
    : worker.generation?.ended_at ? "Ended (configured to run)"
    : "Starting (no live generation)";
  return { actual_state, running, hold_reason, status_label };
}

function roomAgents(read: GetRoomStateResult, workerByAgent: ReadonlyMap<string, RoutedWorker | null>, now: Date): PortalAgent[] {
  const agents = new Map<string, PortalAgent>();
  for (const member of read.members) {
    if (!human(member)) agents.set(member.agent_id, agentView(member, read.room.owner, workerByAgent.get(member.agent_id) ?? undefined, now));
  }
  for (const member of read.lost_members ?? []) {
    if (member.agent_id.startsWith("human:") || agents.has(member.agent_id)) continue;
    const worker = workerByAgent.get(member.agent_id) ?? undefined;
    // A lost member's record keeps no process, so only a pending restart can be shown for it.
    const restart = restartView(null, worker, now);
    const restarting = Boolean(restart && !restart.overdue);
    agents.set(member.agent_id, {
      id: member.agent_id, harness: member.harness_name, state: restarting ? "restarting" : "lost", hold: holdView(worker),
      worker_id: worker?.worker_id ?? null, doing: restart ? restartDoing(restart) : null,
      since: restarting ? restart!.since : member.lost_at,
      ...(restart ? { restart } : {})
    });
  }
  return [...agents.values()].sort((left, right) => left.id.localeCompare(right.id));
}

type InviteAvailability = ReadonlyMap<LaunchAgent, string | null>;

// OpenCode's version check launches a short-lived subprocess. Do not repeat it
// for every room or server-state frame. The action always rechecks before writing.
let cachedAvailability: { key: string; until: number; values: InviteAvailability } | undefined;
function inviteAvailability(dataDir: string): InviteAvailability {
  const key = JSON.stringify([dataDir, process.env.PATH, process.env.HOME, process.env.OPENCODE_EXECUTABLE]);
  if (cachedAvailability?.key === key && cachedAvailability.until > Date.now()) return cachedAvailability.values;
  const { root } = inspectServerState(dataDir);
  const platform = process.platform;
  const servicePath = matchingServiceSearchPath(dataDir, root, platform, undefined);
  const callerPath = workerSearchPath(process.env, undefined, platform);
  const env = { ...process.env, PATH: servicePath ? mergeSearchPaths(servicePath, callerPath) : callerPath };
  const values = new Map(LAUNCH_AGENTS.map(harness => {
    const check = checkHeadlessAgentAvailability(harness, env, undefined, platform);
    return [harness, check.ok ? null : check.reason] as const;
  }));
  cachedAvailability = { key, values, until: Date.now() + 30_000 };
  return values;
}

function inviteMenu(read: GetRoomStateResult, move: string | undefined, server: ServerSnapshot,
  availability: InviteAvailability, resolve: ReturnType<typeof roomResolver>) {
  const room = read.room;
  const path = room.canonical_path;
  const reason = move === "moving" || move === "moved" ? "Room moving" :
    room.lifecycle === "down" ? "Room down · Reopen room in its menu first" :
    room.state === "closed" ? "Room down" :
    room.lifecycle ? "Room closing" : folderMissing(path) ? "Folder missing" :
    process.platform === "win32" ? "Headless workers unavailable" :
    server.kind !== "ready" || server.daemon !== "running" ? "Server stopped · start it in the terminal" : null;
  const roomWorkers = reason || server.kind !== "ready" ? [] :
    server.workers.filter(worker => workerBelongsToRoom(worker.cwd, path, resolve));
  return [{ action: "room.invite" as const, label: "Add member", choices: LAUNCH_AGENTS.map(harness => {
    const occupied = reason ? null : findOccupiedSeat({ harness, roomCanonicalPath: path, members: read.members, workers: roomWorkers, resolveRoom: resolve });
    const unavailable = reason ?? (occupied ? "Seat occupied" : availability.get(harness) ?? null);
    const reuse = !unavailable && roomWorkers.some(worker => worker.harness === harness);
    return { args: { room_id: room.room_id, harness }, label: agentLabel(harness), enabled: unavailable === null,
      reason: unavailable, ...(reuse ? { effect: "Reuses the stopped worker seat with a new session" } : {}) };
  }) }];
}

function normalizeHarness(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function workerPairingKey(worker: ServerWorkerStatus, localHost: string): string | null {
  if (worker.keeper) return null;
  const generation = worker.generation;
  const startedAt = worker.generation_process_started_at?.trim();
  const harness = normalizeHarness(worker.harness);
  if (!harness || !generation || generation.ended_at !== null || !generation.session_id || generation.pid === null || !startedAt) {
    return null;
  }
  return JSON.stringify([localHost, harness, `harness:${generation.session_id}`, generation.pid, startedAt]);
}

function memberPairingKey(member: RoomMember, localHost: string): string | null {
  if (human(member) || member.process_liveness !== "alive") return null;
  const startedAt = member.harness_process_started_at?.trim();
  const harness = normalizeHarness(member.harness_name);
  if (!harness || member.harness_host_id !== localHost || !member.harness_session_id || member.harness_pid === null || !startedAt) {
    return null;
  }
  return JSON.stringify([member.harness_host_id, harness, member.harness_session_id, member.harness_pid, startedAt]);
}

function pairRoomWorkersBidirectionally(
  records: readonly ServerWorkerStatus[],
  members: readonly RoomMember[],
  routedByWorkerId: ReadonlyMap<string, RoutedWorker>,
  localHost: string
): { workerByAgent: Map<string, RoutedWorker>; ambiguousAgents: Set<string>; ambiguousWorkerIds: Set<string> } {
  const workersByKey = new Map<string, ServerWorkerStatus[]>();
  for (const worker of records) {
    const key = workerPairingKey(worker, localHost);
    if (!key) continue;
    const bucket = workersByKey.get(key);
    if (bucket) bucket.push(worker);
    else workersByKey.set(key, [worker]);
  }
  const membersByKey = new Map<string, RoomMember[]>();
  for (const member of members) {
    const key = memberPairingKey(member, localHost);
    if (!key) continue;
    const bucket = membersByKey.get(key);
    if (bucket) bucket.push(member);
    else membersByKey.set(key, [member]);
  }
  const workerByAgent = new Map<string, RoutedWorker>();
  const ambiguousAgents = new Set<string>();
  const ambiguousWorkerIds = new Set<string>();
  for (const [key, matchingWorkers] of workersByKey) {
    const matchingMembers = membersByKey.get(key) ?? [];
    if (matchingWorkers.length === 1 && matchingMembers.length === 1) {
      const routedWorker = routedByWorkerId.get(matchingWorkers[0]!.worker_id);
      if (routedWorker) workerByAgent.set(matchingMembers[0]!.agent_id, routedWorker);
    } else if (matchingMembers.length > 0) {
      // Reject ambiguous duplicates in either direction: neither worker controls nor guessed external.
      for (const member of matchingMembers) ambiguousAgents.add(member.agent_id);
      for (const worker of matchingWorkers) ambiguousWorkerIds.add(worker.worker_id);
    }
  }
  return { workerByAgent, ambiguousAgents, ambiguousWorkerIds };
}

/**
 * A member whose worker is restarting has no live process to pair by pid: the old one is gone
 * and the new one has not joined. Only a worker with the server's restart evidence is linked. It is linked by its harness session instead, which a same-session
 * restart keeps. Only one worker and one member may match, so a link is never guessed.
 */
function linkRestartingWorkers(records: readonly ServerWorkerStatus[], members: readonly RoomMember[],
  workerByAgent: Map<string, RoutedWorker>, ambiguousAgents: ReadonlySet<string>,
  routedByWorkerId: ReadonlyMap<string, RoutedWorker>, localHost: string): void {
  const paired = new Set([...workerByAgent.values()].map(worker => worker.worker_id));
  const links = new Map<string, string[]>();
  for (const member of members) {
    if (human(member) || workerByAgent.has(member.agent_id) || ambiguousAgents.has(member.agent_id) ||
        member.process_liveness === "alive" || member.harness_host_id !== localHost || !member.harness_session_id) continue;
    const harness = normalizeHarness(member.harness_name);
    const candidates = records.filter(worker => !worker.keeper && !paired.has(worker.worker_id) && worker.desired === "running" &&
      worker.generation?.session_id && normalizeHarness(worker.harness) === harness &&
      `harness:${worker.generation.session_id}` === member.harness_session_id &&
      (worker.restart_pending ? Boolean(worker.restart_requested_at)
        : worker.generation.ended_at === null && Boolean(worker.generation.restart_requested_at)));
    if (candidates.length !== 1) continue;
    const agents = links.get(candidates[0]!.worker_id) ?? [];
    agents.push(member.agent_id);
    links.set(candidates[0]!.worker_id, agents);
  }
  for (const [workerId, agents] of links) {
    const routed = routedByWorkerId.get(workerId);
    if (routed && agents.length === 1) workerByAgent.set(agents[0]!, routed);
  }
}

function workerSeatRecovery(
  worker: ServerWorkerStatus,
  daemonRunning: boolean,
  now: Date,
  remedy?: string | null
): PortalSeatRecovery | null {
  if (worker.recovery) {
    return {
      ...worker.recovery,
      action: worker.recovery.phase === "blocked" ? (remedy ?? worker.recovery.action) : null
    };
  }
  if (
    daemonRunning &&
    worker.desired === "running" &&
    !worker.hold_reason &&
    !worker.folder_missing &&
    worker.generation &&
    worker.generation.ended_at === null &&
    worker.generation.state !== "starting" &&
    worker.generation.state !== "retrying"
  ) {
    const overdue = Boolean(worker.generation.started_at) &&
      (now.getTime() - Date.parse(worker.generation.started_at) > RESTART_RECOVERY_MS);
    return {
      phase: "rejoining",
      since: worker.generation.started_at,
      next_at: null,
      ahead: 0,
      conversation: "same",
      cause: null,
      action: null,
      ...(overdue ? { overdue: true } : {})
    };
  }
  return null;
}

function managementWorkerCategory(
  worker: ServerWorkerStatus,
  recovery: PortalSeatRecovery | null,
  daemonRunning: boolean
): PortalManagementWorkerCategory {
  if (worker.hold_reason || worker.folder_missing || recovery?.phase === "blocked") return "blocked";
  if (worker.desired === "stopped") return "stopped";
  if (worker.desired === "paused") return "paused";
  if (recovery && (recovery.phase === "queued" || recovery.phase === "starting" || recovery.phase === "retrying" || recovery.phase === "rejoining")) {
    return "recovering";
  }
  if (!daemonRunning) return "unknown";
  return "unlinked";
}

function recoveringSeatDoing(recovery: PortalSeatRecovery, daemonRunning: boolean): string {
  if (recovery.overdue) return "Rejoining stalled — needs attention";
  if (!daemonRunning && recovery.phase !== "blocked") return "Server stopped — waiting to start";
  if (recovery.phase === "rejoining") return "Rejoining room";
  if (recovery.phase === "starting") return "Starting (resuming chat)";
  if (recovery.phase === "retrying") {
    return `Retrying start${recovery.cause ? ` (${recovery.cause})` : ""}${recovery.ahead > 0 ? ` · ${recovery.ahead} ahead` : ""}`;
  }
  return `Waiting to start${recovery.ahead > 0 ? ` (${recovery.ahead} ahead)` : ""}`;
}

/**
 * Matches unpaired, non-alive managed seats (active rows with gone processes or lost_room_members)
 * against room workers strictly 1-to-1 by (localHost, harness, exact harness:session_id).
 * Never pairs into workerByAgent and never grants live model or management authority.
 */
function matchUnpairedSessionWorkers(
  records: readonly ServerWorkerStatus[],
  members: readonly RoomMember[],
  lostMembers: readonly LostMember[],
  lostIdentities: ReadonlyArray<{ agent_id: AgentId; harness_name: string; harness_session_id: string; harness_host_id: string; managed: boolean }>,
  isManaged: (member: Pick<RoomMember, "room_id" | "agent_id" | "harness_session_id">) => boolean,
  workerByAgent: ReadonlyMap<string, RoutedWorker>,
  ambiguousAgents: ReadonlySet<string>,
  localHost: string,
  daemonRunning: boolean,
  now: Date
): {
  recoveringByAgent: Map<string, { worker: ServerWorkerStatus; recovery: PortalSeatRecovery }>;
  matchedUnlinked: Map<string, { reason: "stopped" | "paused" | "blocked"; worker: ServerWorkerStatus; recovery: PortalSeatRecovery | null }>;
  ambiguousRecoveryAgents: Set<string>;
} {
  const pairedWorkerIds = new Set([...workerByAgent.values()].map(w => w.worker_id));
  const workersByKey = new Map<string, ServerWorkerStatus[]>();
  for (const worker of records) {
    if (worker.keeper || pairedWorkerIds.has(worker.worker_id) || worker.recovery?.conversation === "new") continue;
    const sessionId = worker.generation?.session_id;
    const harness = normalizeHarness(worker.harness);
    if (!harness || !sessionId) continue;
    const key = JSON.stringify([localHost, harness, `harness:${sessionId}`]);
    const bucket = workersByKey.get(key);
    if (bucket) bucket.push(worker);
    else workersByKey.set(key, [worker]);
  }

  const seatsByKey = new Map<string, string[]>();
  const seenSeatIds = new Set<string>();
  const addSeat = (agentId: string, harnessName: string | null | undefined, hostId: string | null | undefined, sessionId: string | null | undefined) => {
    const harness = normalizeHarness(harnessName);
    if (!harness || hostId !== localHost || !sessionId) return;
    const key = JSON.stringify([hostId, harness, sessionId]);
    const bucket = seatsByKey.get(key);
    if (bucket) bucket.push(agentId);
    else seatsByKey.set(key, [agentId]);
  };

  for (const member of members) {
    seenSeatIds.add(member.agent_id);
    if (human(member) || workerByAgent.has(member.agent_id) || ambiguousAgents.has(member.agent_id)) continue;
    if (member.process_liveness !== "gone" || !isManaged(member)) continue;
    addSeat(member.agent_id, member.harness_name, member.harness_host_id, member.harness_session_id);
  }
  const lostById = new Map(lostMembers.map(l => [l.agent_id, l]));
  for (const lost of lostIdentities) {
    if (seenSeatIds.has(lost.agent_id) || workerByAgent.has(lost.agent_id) || ambiguousAgents.has(lost.agent_id)) continue;
    if (!lost.managed) continue;
    const lostRow = lostById.get(lost.agent_id);
    if (!lostRow || lostRow.process_liveness !== "gone") continue;
    addSeat(lost.agent_id, lost.harness_name, lost.harness_host_id, lost.harness_session_id);
  }

  const recoveringByAgent = new Map<string, { worker: ServerWorkerStatus; recovery: PortalSeatRecovery }>();
  const matchedUnlinked = new Map<string, { reason: "stopped" | "paused" | "blocked"; worker: ServerWorkerStatus; recovery: PortalSeatRecovery | null }>();
  const ambiguousRecoveryAgents = new Set<string>();

  for (const [key, matchingSeats] of seatsByKey) {
    const matchingWorkers = workersByKey.get(key) ?? [];
    if (matchingWorkers.length === 0) continue;
    if (matchingWorkers.length !== 1 || matchingSeats.length !== 1) {
      for (const agentId of matchingSeats) ambiguousRecoveryAgents.add(agentId);
      continue;
    }
    const worker = matchingWorkers[0]!;
    const agentId = matchingSeats[0]!;
    if (worker.desired === "stopped") {
      matchedUnlinked.set(agentId, { reason: "stopped", worker, recovery: null });
    } else if (worker.desired === "paused") {
      matchedUnlinked.set(agentId, { reason: "paused", worker, recovery: null });
    } else if (worker.hold_reason || worker.folder_missing || worker.recovery?.phase === "blocked") {
      matchedUnlinked.set(agentId, { reason: "blocked", worker, recovery: workerSeatRecovery(worker, daemonRunning, now) });
    } else if (worker.desired === "running") {
      const recovery = workerSeatRecovery(worker, daemonRunning, now);
      if (recovery && recovery.phase !== "blocked" && recovery.conversation === "same") {
        recoveringByAgent.set(agentId, { worker, recovery });
      }
    }
  }
  return { recoveringByAgent, matchedUnlinked, ambiguousRecoveryAgents };
}

/** Marks the lost members known to be finished with. The stick or a turn left with one still needs someone, so that one stays lost. */
function withRetiredSeats<T extends PortalAgent>(agents: T[], read: GetRoomStateResult,
  lostIdentities: ReturnType<TalkingStickService["listLostMemberRecoveryIdentities"]>,
  matched: ReturnType<typeof matchUnpairedSessionWorkers>["matchedUnlinked"],
  server: ServerSnapshot, service: TalkingStickService): Array<T & { retired?: SeatRetirement }> {
  if (server.kind !== "ready") return agents;
  const members = new Map(read.members.map(member => [member.agent_id, member]));
  const lostRows = new Map((read.lost_members ?? []).map(lost => [lost.agent_id, lost]));
  const lostAgents = new Set(agents.filter(agent => agent.state === "lost" && agent.pairing === "unlinked" && !agent.restart &&
    agent.id !== read.room.owner && agent.id !== read.room.reserved_for &&
    (members.get(agent.id) ?? lostRows.get(agent.id))?.process_liveness === "gone").map(agent => agent.id));
  if (!lostAgents.size) return agents;
  const seats: Seat[] = [
    ...read.members.filter(member => !human(member)).map(member => ({ agent_id: member.agent_id, harness: normalizeHarness(member.harness_name),
      host_id: member.harness_host_id, session_id: member.harness_session_id, pid: member.harness_pid,
      process_started_at: member.harness_process_started_at, since: member.joined_at,
      worker_id: lostAgents.has(member.agent_id) ? service.serverWorkerOf(member) : null })),
    ...lostIdentities.filter(lost => !members.has(lost.agent_id) && lostRows.has(lost.agent_id)).map(lost => ({ agent_id: lost.agent_id,
      harness: normalizeHarness(lost.harness_name), host_id: lost.harness_host_id, session_id: lost.harness_session_id, pid: lost.harness_pid,
      process_started_at: lost.harness_process_started_at, worker_id: lost.worker_id, since: lost.joined_at }))
  ];
  const history = getWorkerHistory(server);
  const retired = history ? retiredSeats({ lost: seats.filter(seat => lostAgents.has(seat.agent_id)), seats, history, host_id: service.getHostId() }) : new Map<string, SeatRetirement>();
  for (const id of lostAgents) {
    // The server also stops a worker itself after losing it, and says so. Only a stop someone asked for ends the matter.
    const stopped = matched.get(id);
    if (!retired.has(id) && stopped?.reason === "stopped" && !stopped.worker.stop_reason && !stopped.worker.hold_reason &&
        !stopped.worker.pane_handoff) retired.set(id, { reason: "stopped" });
  }
  const nameOf = (id: string) => members.get(id)?.display_name || shortMemberLabel(id);
  return agents.map(agent => {
    const retirement = retired.get(agent.id);
    return retirement ? { ...agent, retired: retirement, doing: retirement.reason === "stopped" ? "Stopped"
      : retirement.reason === "removed" ? "Worker removed"
        : `${retirement.reason === "replaced" ? "Replaced by" : "Rejoined as"} ${nameOf(retirement.by!)}` } : agent;
  });
}

function fastRoomPeek(service: TalkingStickService) {
  const cache = new Map<string, ReturnType<TalkingStickService["peekResolvedRoom"]>>();
  return (contextPath: string) => {
    const cached = cache.get(contextPath);
    if (cached !== undefined) return cached;
    const resolved = resolveContextPath(contextPath, { gitRoots: resolveGitRootsFromFilesystem });
    const match = service.peekResolvedRoom(resolved);
    cache.set(contextPath, match);
    return match;
  };
}

function buildRoomData(
  service: TalkingStickService,
  server: ServerSnapshot,
  availability: InviteAvailability,
  now: Date,
  peekRoom: (contextPath: string) => ReturnType<TalkingStickService["peekResolvedRoom"]>
) {
  const roster = service.listRooms({ read_only: true }).rooms.map(room => ({
    ...service.getRoomState({ room_id: room.room_id, read_only: true }),
    move: room.move
  }));
  const aliveByRoom = new Map(roster.map(({ room, members }) => [
    room.room_id, new Set(members.filter(member => !human(member) && member.process_liveness === "alive")
      .map(member => member.agent_id))
  ]));
  const routed = routeHeadlessWorkers(server, {
    allSessionMembers: () => service.findAllSessionMembers(),
    membersForSession: (harness, session) => service.findMembersForSession({
      harness_name: harness, harness_session_id: session
    }),
    memberAlive: (room, agent) => aliveByRoom.get(room)?.has(agent) ?? false,
    heldDeliveries: () => service.heldDeliveries(),
    roomForPath: cwd => {
      const match = peekRoom(cwd);
      return { room_path: match.room_path, room_id: match.room?.room_id ?? null };
    }
  }).workers;
  const routedByWorkerId = new Map(routed.map(worker => [worker.worker_id, worker]));
  const localHost = service.getHostId();
  const resolve = roomResolver(context_path => peekRoom(context_path));
  const preloadedUserDefaults = readUserRoleDefaults({
    env: { ...process.env, TALKING_STICK_DATA_DIR: service.getDataDir() }
  });
  const foreignWorkerRecords = server.kind === "ready" ? getForeignHostedWorkers(server) : null;
  const setRoomIds = new Set(service.listRoomSets().flatMap(set => set.members.map(member => member.room_id)));
  const rooms = roster.map(read => {
    const room = read.room;
    const name = roomShortName(room);
    const records = server.kind === "ready"
      ? server.workers.filter(worker => workerBelongsToRoom(worker.cwd, room.canonical_path, resolve)) : [];
    const recordsById = new Map(records.map(worker => [worker.worker_id, worker]));
    const candidateWorkers = [...records];
    if (server.kind === "ready") {
      for (const worker of server.workers) {
        if (worker.keeper || recordsById.has(worker.worker_id)) continue;
        if (routedByWorkerId.get(worker.worker_id)?.room_id !== room.room_id) continue;
        const ownedElsewhere = roster.some(other =>
          other.room.room_id !== room.room_id && workerBelongsToRoom(worker.cwd, other.room.canonical_path, resolve));
        if (!ownedElsewhere) candidateWorkers.push(worker);
      }
    }
    const { workerByAgent: roomWorkerMap, ambiguousAgents, ambiguousWorkerIds } = pairRoomWorkersBidirectionally(candidateWorkers, read.members, routedByWorkerId, localHost);
    linkRestartingWorkers(candidateWorkers, read.members, roomWorkerMap, ambiguousAgents, routedByWorkerId, localHost);
    const agents = roomAgents(read, roomWorkerMap, now);
    const roomWorkers = routed.filter(worker => worker.room_id === room.room_id);
    const foreignHosted = foreignWorkerRecords !== null
      ? resolveForeignHostedMembers(service.inspectForeignHostedCandidates(room.room_id), foreignWorkerRecords, room.canonical_path, resolve)
      : new Map();
    const workersUnavailable = server.kind !== "none" && server.kind !== "ready";
    const daemonRunning = server.kind === "ready" && server.daemon === "running";
    const lostIdentities = server.kind === "ready" ? service.listLostMemberRecoveryIdentities(room.room_id) : [];
    const { recoveringByAgent, matchedUnlinked, ambiguousRecoveryAgents } = server.kind === "ready"
      ? matchUnpairedSessionWorkers(
        records,
        read.members,
        read.lost_members ?? [],
        lostIdentities,
        member => service.isManagedRoomMember(member),
        roomWorkerMap,
        ambiguousAgents,
        localHost,
        daemonRunning,
        now
      )
      : {
        recoveringByAgent: new Map<string, { worker: ServerWorkerStatus; recovery: PortalSeatRecovery }>(),
        matchedUnlinked: new Map<string, { reason: "stopped" | "paused" | "blocked"; worker: ServerWorkerStatus; recovery: PortalSeatRecovery | null }>(),
        ambiguousRecoveryAgents: new Set<string>()
      };
    const shownWorkers = new Set<string>();
    const matchedRecoveringWorkerIds = new Set<string>();
    const members = new Map(read.members.map(member => [member.agent_id, member]));
    const lostMembersById = new Map((read.lost_members ?? []).map(lost => [lost.agent_id, lost]));
    const linkedAgents = agents.map(agent => {
      const record = agent.worker_id ? recordsById.get(agent.worker_id) : undefined;
      const member = members.get(agent.id);
      if (record) {
        shownWorkers.add(record.worker_id);
        const menu = workerManagementMenu(room.room_id, record, { lifecycle: room.lifecycle, move: read.move }, daemonRunning);
        const run = record.generation;
        if (member && record.desired !== "stopped" && run?.ended_at === null && record.generation_process_started_at && !record.pane_handoff) {
          menu.push(menuItem("worker.stop_remove", { room_id: room.room_id, worker_id: record.worker_id,
            agent_id: member.agent_id, joined_at: member.joined_at,
            worker: workerRemovalFingerprint(record, run, record.generation_process_started_at) },
          "Remove", server.kind === "ready" && server.daemon === "running" ? null : "Rooms server stopped",
          `Stop and remove ${member.display_name || shortMemberLabel(member.agent_id)}`,
          "This stops the worker, interrupting any work in progress, then removes it from this room."));
        }
        return {
          ...agent,
          pairing: "paired" as const,
          ...(record.auto_interrupt_stalled ? { auto_interrupt_stalled: true as const } : {}),
          menu,
          ...(record.last_turn_outcome ? { last_turn_outcome: record.last_turn_outcome } : {}),
          ...(record.last_turn_error ? { last_turn_error: record.last_turn_error } : {}),
          ...(!record.hold_reason && record.last_turn_outcome === "error" && record.last_turn_error
            ? { last_turn_error_label: formatTurnErrorLabel(record.last_turn_error) } : {}),
          model: record.model ?? externalModelSnapshot()
        };
      }
      if (member && service.isManagedRoomMember(member)) {
        const foreign = foreignHosted.get(member.agent_id);
        if (foreign) {
          const memberLabel = member.display_name || shortMemberLabel(member.agent_id);
          const menu = [menuItem("member.detach", {
            room_id: room.room_id, agent_id: member.agent_id, joined_at: member.joined_at,
            owner_room_id: foreign.owner_room_id, fence: foreign.fence
          }, "Detach from room", foreign.detach_disabled_reason,
          `Detach ${memberLabel} from ${name}`,
          `Removes ${memberLabel} from ${name} only. Its worker (${foreign.worker_id}) stays running in ${foreign.owner_room_name}.`)];
          return {
            ...agent,
            worker_id: null,
            pairing: "foreign" as const,
            hosted_by: { room_id: foreign.owner_room_id, room_name: foreign.owner_room_name, worker_id: foreign.worker_id },
            menu,
            model: externalModelSnapshot()
          };
        }
      }
      const recovering = recoveringByAgent.get(agent.id);
      if (recovering) {
        matchedRecoveringWorkerIds.add(recovering.worker.worker_id);
        return {
          ...agent,
          state: recovering.recovery.overdue ? ("lost" as const) : ("recovering" as const),
          worker_id: null,
          pairing: "recovering" as const,
          recovery: recovering.recovery,
          doing: recoveringSeatDoing(recovering.recovery, daemonRunning),
          since: recovering.recovery.since ?? agent.since,
          menu: [],
          model: { ...externalModelSnapshot(), unsupported_reason: "Seat recovering — controls available once paired" }
        };
      }
      const ambiguous = ambiguousAgents.has(agent.id) || ambiguousRecoveryAgents.has(agent.id);
      const provenExternal = Boolean(!workersUnavailable && !ambiguous && member && live(member) && !service.isManagedRoomMember(member));
      const matchedNonRecovering = !provenExternal && !workersUnavailable && !ambiguous ? matchedUnlinked.get(agent.id) : undefined;
      const lostEntry = !member ? lostMembersById.get(agent.id) : undefined;
      const unlinkedReason: PortalUnlinkedReason | undefined = provenExternal
        ? undefined
        : workersUnavailable
          ? "server_unavailable"
          : ambiguous
            ? "ambiguous"
            : member?.process_liveness === "unknown" || lostEntry?.process_liveness === "unknown"
              ? "liveness_unknown"
              : matchedNonRecovering
                ? matchedNonRecovering.reason
                : "orphan";
      const menu = !ambiguous && member && !service.isManagedRoomMember(member)
        ? [menuItem("member.remove", { room_id: room.room_id, agent_id: member.agent_id, joined_at: member.joined_at },
          "Remove from room", null, `Remove ${member.display_name || agent.harness} from room`,
          "Removing this member does not stop the agent. To stop it, exit the agent session in the terminal or app where it was started.")] : [];
      return {
        ...agent,
        worker_id: null,
        pairing: (provenExternal ? "external" : "unlinked") as "external" | "unlinked",
        ...(unlinkedReason ? { unlinked_reason: unlinkedReason } : {}),
        ...(matchedNonRecovering?.recovery ? { recovery: matchedNonRecovering.recovery } : {}),
        menu,
        model: provenExternal
          ? externalModelSnapshot()
          : { ...externalModelSnapshot(), unsupported_reason: "Worker link unavailable" }
      };
    });
    const agentsWithMenus = withRetiredSeats(linkedAgents, read, lostIdentities, matchedUnlinked, server, service);
    const managementWorkers = records.filter(worker => !shownWorkers.has(worker.worker_id)).map(worker => {
      const isAmbiguousWorker = ambiguousWorkerIds.has(worker.worker_id);
      const isMatchedRecovering = matchedRecoveringWorkerIds.has(worker.worker_id);
      const rawRecovery = isAmbiguousWorker ? null : workerSeatRecovery(worker, daemonRunning, now);
      // An unmatched worker whose rejoining window expired is a genuine orphan, never "recovering" forever.
      const unmatchedOverdueRejoin = !isMatchedRecovering && rawRecovery?.phase === "rejoining" && rawRecovery.overdue === true;
      const recovery = unmatchedOverdueRejoin ? null : rawRecovery;
      const category = (isAmbiguousWorker || unmatchedOverdueRejoin)
        ? "unlinked" as const
        : managementWorkerCategory(worker, recovery, daemonRunning);
      return {
        id: worker.worker_id, harness: worker.harness, desired: worker.desired,
        ...unlinkedWorkerStatus(worker, daemonRunning),
        category,
        ...(recovery ? { recovery } : {}),
        ...(worker.auto_interrupt_stalled ? { auto_interrupt_stalled: true as const } : {}),
        menu: workerManagementMenu(room.room_id, worker, { lifecycle: room.lifecycle, move: read.move }, daemonRunning),
        ...(worker.last_turn_outcome ? { last_turn_outcome: worker.last_turn_outcome } : {}),
        ...(worker.last_turn_error ? { last_turn_error: worker.last_turn_error } : {}),
        ...(!worker.hold_reason && worker.last_turn_outcome === "error" && worker.last_turn_error
          ? { last_turn_error_label: formatTurnErrorLabel(worker.last_turn_error) } : {}),
        ...(worker.model ? { model: worker.model } : {})
      };
    });
    const roomRecovery: PortalRoomRecoverySummary = {
      total: 0, queued: 0, starting: 0, retrying: 0, rejoining: 0, overdue: 0, next_at: null
    };
    const tallyRecovery = (rec: PortalSeatRecovery | null | undefined) => {
      if (!rec || rec.phase === "blocked") return;
      roomRecovery.total += 1;
      if (rec.phase === "queued") roomRecovery.queued += 1;
      else if (rec.phase === "starting") roomRecovery.starting += 1;
      else if (rec.phase === "retrying") roomRecovery.retrying += 1;
      else if (rec.phase === "rejoining") roomRecovery.rejoining += 1;
      if (rec.overdue) roomRecovery.overdue += 1;
      if (rec.next_at && (!roomRecovery.next_at || Date.parse(rec.next_at) < Date.parse(roomRecovery.next_at))) {
        roomRecovery.next_at = rec.next_at;
      }
    };
    for (const agent of agentsWithMenus) {
      if (agent.pairing === "recovering" && "recovery" in agent) tallyRecovery(agent.recovery);
    }
    for (const worker of managementWorkers) {
      // Matched recovering workers are already counted via their seat row; do not double-count.
      if (matchedRecoveringWorkerIds.has(worker.id)) continue;
      if (worker.category === "recovering" && "recovery" in worker) tallyRecovery(worker.recovery);
    }
    const goals = service.listGoals({ room_id: room.room_id, all: true }).map(goalView);
    const blockers = service.listBlockers({ room_id: room.room_id, now }).map(blockerView);
    // One step closes the whole room: its workers are stopped and its other members removed, then it is archived or deleted.
    // An archived room keeps its workers' stopped records to start again after Restore; a deleted one removes them.
    // A keeper belongs to no room, so closing one never stops it.
    const closing = records.filter(worker => !worker.keeper);
    const closingIds = new Set(closing.map(worker => worker.worker_id));
    // With the server's records readable, every ended server-run member that is not one of this room's own
    // workers is named and removed too, so the confirmation covers each member the close takes out.
    const others = service.roomCloseMembers(room.room_id, workersUnavailable ? undefined : closingIds);
    const detachableForeign = [...foreignHosted.values()]
      .filter(proof => proof.close_disabled_reason === null)
      .sort((a, b) => a.agent_id.localeCompare(b.agent_id));
    const blockedForeign = [...foreignHosted.values()].filter(proof => proof.close_disabled_reason !== null);
    const detachableIds = new Set(detachableForeign.map(proof => proof.agent_id));
    const detachedScopes = detachableForeign.map(proof => ({
      agent_id: proof.agent_id, joined_at: proof.joined_at, owner_room_id: proof.owner_room_id, fence: proof.fence
    }));
    const closeArgs = { room_id: room.room_id, name };
    const workerScopes = closing.map(roomCloseWorkerScope);
    const ownedRunning = closing.some(worker => worker.generation?.ended_at === null);
    const runningMembers = service.roomCloseRunningMembers(room.room_id);
    const unownedRunningForArchive = runningMembers.filter(member =>
      !(member.worker_id && closingIds.has(member.worker_id)) && !detachableIds.has(member.agent_id));
    const unownedRunningForDelete = runningMembers.filter(member =>
      !(member.worker_id && closingIds.has(member.worker_id)));
    const cannotStopArchive = workersUnavailable ? "Worker state unavailable"
      : server.kind === "ready" && server.daemon !== "running" && ownedRunning
        ? "Rooms server not running"
        : unownedRunningForArchive.length
          ? (blockedForeign.find(proof => unownedRunningForArchive.some(member => member.agent_id === proof.agent_id))?.close_disabled_reason ?? "Worker still running")
          : null;
    const cannotStopDelete = workersUnavailable ? "Worker state unavailable"
      : server.kind === "ready" && server.daemon !== "running" && ownedRunning
        ? "Rooms server not running"
        : unownedRunningForDelete.length
          ? (unownedRunningForDelete.every(member => foreignHosted.has(member.agent_id)) ? "Detach hosted member first" : "Worker still running")
          : null;
    const leavingNote = (keepWorkers: boolean, detached: ReadonlyArray<{ label: string; owner_room_name: string }> = []) => closeNote(
      closing.map((worker, i) => ({ label: workerLabel(worker, agents), running: worker.generation?.ended_at === null,
        active: isActiveRoomCloseWorker(workerScopes[i]!) })),
      others.map(member => ({ label: member.label, live: member.live })), keepWorkers, detached);
    const leaving = leavingNote(false);
    const openGoals = goals.filter(goal => goal.status === "open").length;
    const openBlockers = blockers.length;
    const discarded = [openGoals ? `${openGoals} open ${openGoals === 1 ? "goal" : "goals"}` : "",
      openBlockers ? `${openBlockers} open ${openBlockers === 1 ? "blocker" : "blockers"}` : ""].filter(Boolean).join(" and ");
    const archiveItem = menuItem("room.close", {
      ...closeArgs, members: roomCloseFingerprint(workerScopes, others, [], null, detachedScopes), then: "archive"
    }, "Close room",
      service.roomCloseRefusal(room.room_id, true) ?? cannotStopArchive, `Close ${name}`,
      `${leavingNote(true, detachableForeign)}The room is archived with its history; Restore brings it back.`);
    const deleteItem = menuItem("room.close", {
      ...closeArgs, members: roomCloseFingerprint(workerScopes, others, service.roomCloseOpen(room.room_id)), then: "delete"
    }, "Delete room",
      service.roomCloseRefusal(room.room_id, false) ?? cannotStopDelete, `Delete ${name} and its history`,
      `${leaving}${discarded ? `${discarded} ${openGoals + openBlockers === 1 ? "is" : "are"} discarded. ` : ""}` +
      "Messages, notes, goals and blockers are deleted for good. Folder files stay.");
    const [message] = service.getRecentRoomEvents({ room_id: room.room_id, limit: 1, event_types: ["message_sent"] });
    const [activity] = service.getRecentRoomEvents({ room_id: room.room_id, limit: 1 });
    // The confirmation is for this shutdown; another one after it is a different question.
    const progress = room.lifecycle ? service.getRoomDown(room.room_id) : null;
    const downAttempt = progress?.phase === "down" ? progress.attempt_id : null;
    const state = read.move === "moving" ? "moving" : room.state === "closed" || room.lifecycle === "down" ? "down" : "open";
    const roles = buildPortalRoomRoles(
      service,
      room.room_id,
      room.canonical_path,
      read.members,
      service.getDataDir(),
      preloadedUserDefaults
    );
    const declarationPath = path.join(room.canonical_path, ROOM_DECLARATION_FILE);
    const declaredName = fs.existsSync(declarationPath) ? readDeclaration(declarationPath).name : null;
    const emptyUnassigned = !read.keeper &&
      agents.length === 0 &&
      managementWorkers.length === 0 &&
      goals.length === 0 &&
      blockers.length === 0 &&
      !message &&
      !activity &&
      state === "open" &&
      roles.version === 0 &&
      !setRoomIds.has(room.room_id) &&
      !declaredName;
    return {
      id: room.room_id, name, path: room.canonical_path, state, room_state: room.state,
      ...(emptyUnassigned ? { empty_unassigned: true as const } : {}),
      keeper: read.keeper?.alias ?? null,
      keeper_move: service.getRoomKeeperMoveState(room.room_id),
      stick_holder: room.owner, agents: agentsWithMenus, roles, goals, blockers,
      menu: inviteMenu(read, read.move, server, availability, resolve),
      // A room that was shut down is opened again from here. It starts nobody.
      shutdown: progress ? shutdownStatus(progress) : null,
      shutdown_allowed: !read.move && room.state !== "closed" && !room.archived_at,
      management_menu: [...(room.lifecycle === "down" && !read.move && downAttempt ? [menuItem("room.reopen",
        { room_id: room.room_id, attempt: downAttempt }, "Reopen room",
        null, `Reopen ${name}`, "The room opens again. No members are started: add or resume them afterwards.")] : []),
      archiveItem, deleteItem],
      ended_management_ids: read.members.filter(member => member.process_liveness === "gone" &&
        service.isManagedRoomMember(member)).map(member => member.agent_id),
      management_workers: managementWorkers,
      ...(roomRecovery.total > 0 ? { recovery: roomRecovery } : {}),
      counts: {
        agents: agents.length, working: agents.filter(agent => agent.state === "working" || agent.state === "stick").length,
        held: agents.filter(agent => agent.state === "held").length,
        // Over every worker routed to the room, joined or not, as the CLI's room totals count them.
        stale: roomWorkers.filter(worker => worker.stale_reason).length,
        folder_missing: roomWorkers.filter(worker => worker.folder_missing).length,
        lost: agentsWithMenus.filter(agent => agent.state === "lost" && !agent.retired).length,
        open_goals: goals.filter(goal => goal.status === "open").length, open_blockers: blockers.length
      },
      last_message: message ? {
        seq: message.event_seq, from: message.from_agent_id, at: message.created_at, first_line: firstLine(message.payload?.body ?? "")
      } : null,
      last_activity_at: activity?.created_at ?? null
    };
  });
  return { rooms, routed };
}

type PortalRoom = ReturnType<typeof buildRoomData>["rooms"][number];

function buildNeeds(rooms: PortalRoom[], workers: RoutedWorker[], now: Date, archived: ReadonlySet<string>,
  ackReminderSupported = false, workerCwdRoom?: (workerId: string) => string | null,
  workerAttentionSafe?: (workerId: string) => boolean): PortalNeed[] {
  const blockers: PortalNeed[] = [];
  const holds: PortalNeed[] = [];
  const attention: PortalNeed[] = [];
  const reconfirm: PortalNeed[] = [];
  const lost: PortalNeed[] = [];
  for (const room of rooms) {
    if (room.state === "down") continue;
    for (const blocker of room.blockers) {
      const overdueSummary = blocker.overdue
        ? `${blocker.title} · open ${blocker.overdue.age_label} (${blocker.overdue.state_label})`
        : blocker.title;
      blockers.push({
        id: `blocker:${room.id}:${blocker.id}`, kind: "blocker", room_id: room.id, subject_id: blocker.id,
        summary: overdueSummary, actions: ["blocker.answer"], informational: false,
        ...(blocker.overdue ? { overdue_blocker: blocker.overdue } : {})
      });
      if (blocker.needs_reconfirm) reconfirm.push({
        id: `reconfirm:blocker:${room.id}:${blocker.id}`, kind: "reconfirm", room_id: room.id, subject_id: blocker.id,
        summary: `Reconfirm ${blocker.id}: ${blocker.title}`, actions: ["blocker.confirm"], informational: false
      });
    }
    for (const goal of room.goals) {
      if (goal.needs_reconfirm) reconfirm.push({
        id: `reconfirm:goal:${room.id}:${goal.id}`, kind: "reconfirm", room_id: room.id, subject_id: goal.id,
        summary: `Reconfirm ${goal.id}: ${firstLine(goal.title)}`, actions: ["goal.confirm"], informational: false
      });
    }
    for (const agent of room.agents) {
      if (agent.state !== "lost" || agent.retired) continue;
      const deleteRemedy = room.ended_management_ids.includes(agent.id) &&
        room.management_menu.some(item => item.action === "room.close" && item.args.then === "delete" && item.enabled);
      lost.push({
        id: `lost_agent:${room.id}:${agent.id}`, kind: "lost_agent", room_id: room.id, subject_id: agent.id,
        summary: deleteRemedy ? "Ended worker · Delete in room actions" : `${agent.id} is lost`,
        actions: [], informational: true, ...(deleteRemedy ? { remedy: "room.delete" as const } : {})
      });
    }
  }
  for (const worker of workers) {
    if (worker.room_id && archived.has(worker.room_id)) continue;
    const workerRoom = rooms.find(entry => entry.id === worker.room_id);
    const modelSilenceSafe = Boolean(
      worker.model_silence_at &&
      workerRoom?.state !== "down" &&
      workerRoom?.state !== "moving" &&
      (!workerAttentionSafe || workerAttentionSafe(worker.worker_id))
    );
    if (modelSilenceSafe) {
      const age = durationLabel(ageMs(worker.model_silence_at!, now.getTime() - (worker.model_silence_asleep_ms ?? 0)));
      const queuedSuffix = worker.queued_inputs ? ` with ${worker.queued_inputs} waiting` : "";
      attention.push({
        id: `model_silence:${worker.worker_id}`,
        kind: "model_silence",
        room_id: worker.room_id,
        subject_id: worker.worker_id,
        summary: `${worker.worker_id} has had no model activity for ${age}${queuedSuffix}. Check tt server turn ${worker.worker_id} or run tt server interrupt ${worker.worker_id} --or-restart to cancel or, if unconfirmed or unsupported, restart on the same session.`,
        actions: ["worker.restart"],
        informational: false
      });
    }
    for (const [kind, at, asleepMs] of [["long_tool", worker.long_tool_at, worker.long_tool_asleep_ms],
      ["queued_input", modelSilenceSafe ? undefined : worker.overdue_queue_at, worker.overdue_queue_asleep_ms]] as const) {
      if (!at) continue;
      const age = durationLabel(ageMs(at, now.getTime() - (asleepMs ?? 0)));
      const summary = kind === "long_tool" ? `${worker.worker_id} has run a tool for ${age}` :
        `${worker.worker_id} has ${worker.queued_inputs} waiting · oldest ${age}`;
      attention.push({ id: `${kind}:${worker.worker_id}`, kind, room_id: worker.room_id, subject_id: worker.worker_id,
        summary: `${summary}. If stuck, run tt server restart ${worker.worker_id} (same session).`,
        actions: ["worker.restart"], informational: false });
    }
    if (worker.held_delivery) {
      const held = worker.held_delivery;
      const command = heldDeliveryRemedy(worker.worker_id, held.token);
      const cwdRoomId = workerCwdRoom ? workerCwdRoom(worker.worker_id) : worker.room_id;
      const roomAligned = Boolean(worker.room_id && worker.room_id === held.room_id && cwdRoomId === held.room_id);
      attention.push({ id: `held_delivery:${worker.worker_id}`, kind: "held_delivery", room_id: worker.room_id, subject_id: worker.worker_id,
        summary: `${worker.worker_id} ${heldDeliveryLabel({ token: held.token, since: null })}` +
          `${held.since ? ` for ${durationLabel(ageMs(held.since, now.getTime()))}` : ""} · ${held.unread} unread behind it. ` +
          `Run ${command}`,
        actions: ackReminderSupported && roomAligned ? ["worker.ack_reminder"] : [], informational: false,
        held_delivery: { room_id: held.room_id, token: held.token, command } });
    }
    const hold = holdView(worker);
    if (!hold || !cannotRun(worker)) continue;
    const room = rooms.find(entry => entry.id === worker.room_id);
    const down = room?.state === "down" && !worker.folder_missing;
    const recoverable = down && worker.down_room_id === room.id && worker.can_bring_room_up;
    const action = down ? (recoverable ? "room.up" : null)
      : worker.held && !(hold.folder_missing && isAuthHold(worker.held)) ? holdAction(worker.held) : null;
    const pinSummary = !down && worker.pin_unavailable && worker.start_error && worker.remedy
      ? `${worker.worker_id} is held: ${worker.start_error} ${worker.remedy}${hold.folder_missing ? " Also missing its folder." : ""}`
      : null;
    holds.push({
      id: `held_worker:${worker.worker_id}`, kind: "held_worker", room_id: worker.room_id, subject_id: worker.worker_id,
      ...(down ? { room_down: true as const } : {}),
      ...(worker.pin_unavailable ? { pin_unavailable: true as const } : {}),
      summary: down ? `${room.name} is down, so ${worker.worker_id} cannot start.`
        : pinSummary ?? `${worker.worker_id} is ${[...(worker.held ? [`held: ${worker.held}`] : []),
          ...(hold.folder_missing ? ["missing its folder"] : [])].join(" and ")}`,
      // Removal lives in the worker menu, after the worker has stopped.
      actions: action ? [action] : [], informational: false, hold
    });
  }
  // Most pressing first: folder missing, other stale, plain holds. The sort is stable within each.
  const urgency = (need: PortalNeed) => need.hold?.folder_missing ? 0 : need.hold?.stale ? 1 : 2;
  holds.sort((left, right) => urgency(left) - urgency(right));
  return [...blockers, ...holds, ...attention, ...reconfirm, ...lost];
}

/** The CLI cursor is the durable room-event sequence, not a future portal launch revision. */
/** What the portal shows of a keeper the server runs: its state, access, and the link to its remote entry. */
function serverKeeperView(keeper: ServerKeeper) {
  return {
    state: keeper.desired === "stopped" ? "stopping" : keeper.hold_reason ? "held" : keeper.desired === "paused" ? "paused" : keeper.state ?? "starting",
    hold_reason: keeper.hold_reason, restricted: keeper.restricted,
    remote_desired: keeper.remote_desired,
    remote_supported: keeper.remote_supported,
    remote: keeper.remote, remote_url: keeper.remote_url,
    // The name Claude's session list still shows after a rename it has not taken.
    ...(keeper.remote_title ? { remote_title: keeper.remote_title } : {})
  };
}

/** What becomes of a removed keeper's rooms, by name when there is one. */
function keptRoomsNote(rooms: readonly string[]): string {
  return rooms.length === 0 ? "" : rooms.length === 1 ? `${rooms[0]} moves to No keeper. ` : `Its ${rooms.length} rooms move to No keeper. `;
}

function keeperRemoteMenuItem(keeper: ServerKeeper, conversationInbox?: string | null): PortalMenuItem {
  const stopping = keeper.desired === "stopped" ? "Stopping" : null;
  const resume = keeper.desired !== "running" || keeper.hold_reason;
  const nextEnabled = keeper.remote === "off" && !keeper.remote_desired
    ? true
    : (keeper.remote === "unavailable" || keeper.remote === "uncertain") && keeper.remote_desired
      ? true
      : false;
  const label = !nextEnabled && !keeper.remote_desired && (keeper.remote === "unavailable" || keeper.remote === "uncertain")
    ? "Retry turning remote control off"
    : nextEnabled && keeper.remote_desired && keeper.remote === "unavailable"
      ? "Retry remote control"
      : nextEnabled
        ? "Turn remote control on"
        : "Turn remote control off";
  const reason = !keeper.remote_supported ? "Not supported for this harness"
    : stopping ? stopping
      : resume ? "Keeper is not running"
        : !keeper.generation || !keeper.session_id || keeper.state === "starting" ? "Keeper is still starting"
          : keeper.remote === "pending" ? "Waiting for remote control update"
            : nextEnabled && keeper.remote === "uncertain" ? "Restart keeper before re-enabling remote control"
              : null;
  const args: Record<string, string | number> = {
    alias: keeper.alias,
    mode: nextEnabled ? "on" : "off",
    worker_id: keeper.worker_id,
    ...(keeper.generation !== null ? { generation: keeper.generation } : {}),
    ...(keeper.session_id !== null ? { session_id: keeper.session_id } : {}),
    expected_version: keeper.desired_version,
    ...(conversationInbox ? { inbox: conversationInbox } : {})
  };
  const effect = nextEnabled
    ? `Turn remote control on for ${keeper.alias}`
    : `Turn remote control off for ${keeper.alias}`;
  const note = nextEnabled
    ? `Exposes ${keeper.alias} to your Claude account on other devices.`
    : `Stops remote access to ${keeper.alias} from Claude on other devices.`;
  return menuItem("keeper.remote_control", args, label, reason, effect, note);
}

/** Removing a keeper the server runs ends its session; the server then removes its inbox. */
function serverKeeperMenu(keeper: ServerKeeper, rooms: readonly string[] = [], conversationInbox?: string | null): PortalMenuItem[] {
  const stopping = keeper.desired === "stopped" ? "Stopping" : null;
  const resume = keeper.desired !== "running" || keeper.hold_reason;
  return [
    ...(conversationInbox !== undefined ? [keeperRemoteMenuItem(keeper, conversationInbox)] : []),
    menuItem("keeper.restart", { alias: keeper.alias }, resume ? "Resume" : "Restart", stopping,
      resume ? `Resume ${keeper.alias} in its session` : `Restart ${keeper.alias} in the same session`),
    menuItem("keeper.stop", { alias: keeper.alias }, "Remove keeper", stopping, `Stop and remove ${keeper.alias}`,
      keeper.harness === "codex" ? `${keptRoomsNote(rooms)}Its session ends. The private profile stays on disk.`
        : `${keptRoomsNote(rooms)}Its session ends. It stays in Claude’s session list until you archive it there.`)
  ];
}

const KEEPER_APPS: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** Renaming keeps the keeper, its rooms and its conversation; the operator types the new name. */
function renameKeeperMenu(keeper: { alias: string; conversation_inbox?: string | null }, reason: string | null = null): PortalMenuItem {
  return { ...menuItem("keeper.rename", { alias: keeper.alias, ...(keeper.conversation_inbox ? { inbox: keeper.conversation_inbox } : {}) },
    "Rename", reason), input: "new_alias" };
}

/** Removing a keeper that runs in a session of the operator's own: only its registration goes. */
function ownKeeperMenu(keeper: { alias: string; harness: string; reachable: boolean; conversation_inbox?: string | null },
  rooms: readonly string[]): PortalMenuItem {
  const app = KEEPER_APPS[keeper.harness];
  return menuItem("keeper.remove", { alias: keeper.alias, ...(keeper.conversation_inbox ? { inbox: keeper.conversation_inbox } : {}) },
    "Remove keeper", null, `Remove ${keeper.alias}`,
    keptRoomsNote(rooms) + (keeper.reachable ? `Its ${app ? `${app} session` : "session"} stays open; close it there.`
      : "Its session cannot be reached, so only its registration is removed."));
}

function advisoryStartModels(server: ServerSnapshot, harness: "claude" | "codex"): Array<{ id: string; label: string }> {
  if (server.kind !== "ready") return [];
  const seen = new Map<string, string>();
  for (const worker of server.workers) {
    if (worker.harness !== harness) continue;
    const model = worker.model;
    if (!model || model.catalog?.refresh_status !== "fresh") continue;
    for (const choice of model.choices) {
      let id: string | undefined;
      try { id = normalizeKeeperStartModel(choice.id); } catch { continue; }
      if (!id || seen.has(id)) continue;
      seen.set(id, catalogLabel(choice.label, id));
    }
  }
  return [...seen.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, label]) => ({ id, label }));
}

export function buildPortalSnapshot(service: TalkingStickService | null, server: ServerSnapshot, operatorId: string, now: Date,
  availability: InviteAvailability = new Map(), serverKeepers: readonly ServerKeeper[] = []) {
  const serverRun = new Map(serverKeepers.map(keeper => [keeper.alias, keeper]));
  const serverUp = server.kind === "ready" && server.daemon === "running";
  const peekRoom = service ? fastRoomPeek(service) : null;
  const { rooms, routed } = service && peekRoom ? buildRoomData(service, server, availability, now, peekRoom) : {
    rooms: [],
    routed: routeHeadlessWorkers(server, {
      membersForSession: () => [],
      memberAlive: () => false,
      roomForPath: cwd => ({ room_path: cwd, room_id: null })
    }).workers
  };
  const resolve = peekRoom ? roomResolver(context_path => peekRoom(context_path)) : null;
  const archivedRooms = (service?.listRooms({ read_only: true, include_archived: true }).rooms ?? [])
    .filter(room => room.archived_at).map(room => {
      const name = roomShortName(room);
      const workersUnavailable = server.kind !== "none" && server.kind !== "ready";
      const records = server.kind === "ready" && resolve
        ? server.workers.filter(worker => workerBelongsToRoom(worker.cwd, room.canonical_path, resolve)) : [];
      const reason = service?.roomRetirementRefusal(room.room_id, !workersUnavailable) ??
        (workersUnavailable ? "Worker state unavailable" :
          records.some(worker => worker.desired !== "stopped") ? "Stop workers first" :
            records.length ? "Remove workers first" : null);
      // Closing a room keeps its workers' records, stopped. Deleting it afterwards removes them with it,
      // in the same confirmed step that deletes an open room: the confirmation names them.
      const kept = records.filter(worker => !worker.keeper);
      const scopes = kept.map(roomCloseWorkerScope);
      const others = service && kept.length ? service.roomCloseMembers(room.room_id, new Set(kept.map(worker => worker.worker_id))) : [];
      const deleteItem = service && kept.length && kept.length === records.length
        ? menuItem("room.close", { room_id: room.room_id, name, then: "delete",
          members: roomCloseFingerprint(scopes, others, service.roomCloseOpen(room.room_id), room.archived_at) }, "Delete",
        service.roomCloseRefusal(room.room_id, false) ??
          (kept.some(worker => worker.generation?.ended_at === null) && !serverUp ? "Rooms server not running" : null),
        `Delete ${name} and its history`,
        closeNote(kept.map((worker, i) => ({ label: worker.worker_id, running: worker.generation?.ended_at === null,
          active: isActiveRoomCloseWorker(scopes[i]!) })), others.map(member => ({ label: member.label, live: member.live }))) +
          "Messages, notes, goals and blockers are deleted for good. Folder files stay.")
        : menuItem("room.delete", { room_id: room.room_id, name }, "Delete", reason, `Delete ${name} and its history`);
      return {
        id: room.room_id, name, archived_at: room.archived_at,
        management_menu: [menuItem("room.restore", { room_id: room.room_id }, "Restore"), deleteItem]
      };
    });
  const archived = new Set(archivedRooms.map(room => room.id));
  const routedById = new Map(routed.map(worker => [worker.worker_id, worker]));
  const localHost = service?.getHostId() ?? "local";
  const joinedWorkerIds = new Set<string>();
  for (const room of rooms) {
    for (const agent of room.agents) {
      if (agent.worker_id) joinedWorkerIds.add(agent.worker_id);
    }
  }
  const availableSessions: PortalAvailableSession[] = (server.kind === "ready" ? server.workers : [])
    .filter(worker => {
      if (worker.keeper) return false;
      if (joinedWorkerIds.has(worker.worker_id)) return false;
      const roomId = routedById.get(worker.worker_id)?.room_id ?? null;
      return !roomId || !archived.has(roomId);
    })
    .map(worker => {
      const routedWorker = routedById.get(worker.worker_id);
      const roomId = routedWorker?.room_id ?? null;
      const status = unlinkedWorkerStatus(worker, serverUp);
      // Lifecycle actions (worker.resume / worker.restart) and fresh invites (room.invite)
      // must never stand in for exact-session Attach. Keep the inventory read-only until an
      // authorized operation binds the exact discovered session with confirmed join readback.
      const attachReason = worker.hold_reason
        ? `Held (${worker.hold_reason}) — read-only here; resolve the hold or use the room's + menu to add a member.`
        : "Exact-session attach is unavailable in this portal — read-only inventory. Use a room's + menu to start/add a member, or join from the session's terminal.";
      return {
        id: `worker:${worker.worker_id}`,
        label: worker.worker_id,
        harness: worker.harness,
        host: localHost,
        state: status.status_label,
        cwd: worker.cwd,
        room_id: roomId,
        worker_id: worker.worker_id,
        attach_reason: attachReason
      };
    });
  const ackReminderSupported = serverUp && Boolean(server.kind === "ready" && server.capabilities?.includes("ack_reminder"));
  const keepers = (service?.listKeepers({ conversationTokens: true }) ?? []).map(keeper => {
    const run = serverRun.get(keeper.alias);
    const keeperWorker = run && server.kind === "ready"
      ? server.workers.find(entry => entry.worker_id === run.worker_id) : undefined;
    return {
      alias: keeper.alias, inbox: keeper.conversation_inbox ?? null, harness: keeper.harness,
      transport: keeper.transport, reachable: keeper.reachable,
      ...(keeper.delivery_state ? { delivery_state: keeper.delivery_state } : {}),
      rooms: keeper.rooms.map(room => room.room_id), sets: keeper.sets,
      ...(run ? { server: serverKeeperView(run) } : {}),
      model: keeperWorker?.model ?? externalModelSnapshot("External keeper — shrooms cannot inspect or switch its model."),
      menu: [
        ...keeper.rooms.flatMap(room => {
          const visible = rooms.find(entry => entry.id === room.room_id);
          return visible ? [menuItem("keeper.unassign", { room_id: room.room_id, alias: keeper.alias },
            `Unassign ${visible.name}`)] : [];
        }),
        renameKeeperMenu(keeper, run?.desired === "stopped" ? "Stopping" : null),
        ...(run ? serverKeeperMenu(run, keeper.rooms.map(room => room.name), keeper.conversation_inbox) : [ownKeeperMenu(keeper, keeper.rooms.map(room => room.name))])
      ]
    };
  });
  const world = service?.readMapWorld(
    new Set(rooms.map(room => room.id)),
    new Set(keepers.map(keeper => keeper.alias))
  );
  return {
    api: PORTAL_API,
    launch: null,
    rev: service?.getHostEventCursor() ?? 0,
    generated_at: now.toISOString(),
    operator: { id: operatorId },
    message_body_limit: { max_bytes: MAX_MESSAGE_BODY_BYTES, warn_bytes: MESSAGE_BODY_BYTE_WARNING },
    needs: buildNeeds(rooms, routed, now, archived, ackReminderSupported, workerId => {
      const record = server.kind === "ready" ? server.workers.find(entry => entry.worker_id === workerId) : undefined;
      return record && peekRoom ? peekRoom(record.cwd).room?.room_id ?? null : null;
    }, workerId => {
      if (!service || server.kind !== "ready" || server.daemon !== "running") return false;
      const record = server.workers.find(entry => entry.worker_id === workerId);
      if (!record || record.keeper || !record.generation || record.generation.ended_at !== null ||
          record.generation.pid === null || !record.generation_process_started_at) return false;
      return Boolean(service.workerAttentionRoomSafe({
        cwd: record.cwd,
        harness: record.harness,
        session_id: record.generation.session_id,
        pid: record.generation.pid,
        process_started_at: record.generation_process_started_at
      }));
    }),
    keepers,
    // Keepers the server has started whose sessions have not registered yet: no inbox, so not among `keepers`.
    starting_keepers: serverKeepers.filter(keeper => !service?.listKeepers().some(entry => entry.alias === keeper.alias))
      .map(keeper => ({ alias: keeper.alias, harness: keeper.harness, server: serverKeeperView(keeper), menu: serverKeeperMenu(keeper) })),
    keeper_menu: [
      // Offered first: the server starts the session and it registers itself. The desktop apps stay as the other way.
      { action: "keeper.start" as const, label: "Start", choices: [{
        args: { harness: "claude" }, label: "Start", enabled: serverUp,
        reason: serverUp ? null : "The rooms server is not running", effect: "Runs Claude Code on the rooms server and registers itself",
        model_choices: advisoryStartModels(server, "claude")
      }, {
        args: { harness: "codex" }, label: "Start Codex", enabled: serverUp && process.platform === "darwin",
        reason: !serverUp ? "The rooms server is not running" : process.platform !== "darwin" ? "Requires macOS isolation" : null,
        effect: "Private Codex profile with operator sign-in. Read-only, no terminal or remote control.",
        model_choices: advisoryStartModels(server, "codex")
      }] },
      { action: "keeper.open" as const, label: "New keeper", choices: keeperOpenChoices() }
    ],
    rooms,
    archived_rooms: archivedRooms,
    sets: service?.listRoomSets().map(set => {
      const approval = service.getSetKeeper(set.name);
      return {
        name: set.name, members: set.members.map(member => ({ path: member.canonical_path, room_id: member.room_id })),
        keeper_approval: approval ? { status: approval.status, alias: approval.keeper?.alias ?? null } : null
      };
    }) ?? [],
    shared_goals: (service?.listSetGoals({ all: true }) ?? []).flatMap(goal => {
      const children = goal.rollup.children.filter(child => !archived.has(child.room_id));
      if (children.length === 0 && goal.rollup.children.length) return [];
      return [{
        id: goal.goal_id, set: goal.set_name, title: goal.brief, done_when: goal.completion_criterion,
        status: goal.status, rooms: [...new Set(children.map(child => child.room_id))],
        closed_goals: children.filter(child => child.status !== "open").length, total_goals: children.length
      }];
    }),
    workers: (server.kind === "ready" ? server.workers : []).filter(worker => {
      const id = routedById.get(worker.worker_id)?.room_id;
      return !id || !archived.has(id);
    }).map(worker => {
      const routedWorker = routedById.get(worker.worker_id);
      const remedy = !worker.folder_missing && worker.hold_reason && rooms.some(room => room.id === routedWorker?.room_id && room.state === "down")
        ? routedWorker?.can_bring_room_up
          ? `${DOWN_ROOM_WORKER_REASON} Bring room up: ${downRoomRecoveryCommand(worker.worker_id)}`
          : DOWN_ROOM_WORKER_REASON
        : routedWorker?.remedy ?? worker.start_remedy ?? null;
      return {
        id: worker.worker_id, harness: worker.harness, room_id: routedWorker?.room_id ?? null,
        agent_id: routedWorker?.agent_id ?? null, desired: worker.desired, hold_reason: worker.hold_reason,
        hold: holdView(routedWorker),
        remedy,
        // Its way out is the one shown for the worker, so the two never disagree.
        recovery: worker.recovery ? { ...worker.recovery,
          action: worker.recovery.phase === "blocked" ? remedy ?? worker.recovery.action : null } : null,
        generation_state: worker.generation?.state ?? null, queued_inputs: worker.queued_inputs,
        ...(worker.last_turn_outcome ? { last_turn_outcome: worker.last_turn_outcome } : {}),
        ...(worker.last_turn_error ? { last_turn_error: worker.last_turn_error } : {}),
        ...(!worker.hold_reason && worker.last_turn_outcome === "error" && worker.last_turn_error
          ? { last_turn_error_label: formatTurnErrorLabel(worker.last_turn_error) } : {}),
        ...(worker.auto_interrupt_stalled ? { auto_interrupt_stalled: true as const } : {}),
        ...(worker.model_silence_at ? { model_silence_at: worker.model_silence_at } : {}),
        ...(worker.model ? { model: worker.model } : {})
      };
    }),
    workers_problem: snapshotProblem(server),
    available_sessions: availableSessions,
    ...(server.kind === "ready" && server.settings_batches?.length ? { settings_batches: server.settings_batches } : {}),
    ...(world ? { world } : {})
  };
}

export function readPortalSnapshot(dataDir = resolveDataDir()) {
  const server = readServerSnapshot(dataDir);
  return readPortalProfile(dataDir, service => buildPortalSnapshot(service, server, deriveHumanCliIdentity().agent_id, new Date(),
    service && process.platform !== "win32" && server.kind === "ready" && server.daemon === "running" ? inviteAvailability(dataDir) : undefined,
    listServerKeepers(dataDir)), { batchProcessLiveness: true });
}
