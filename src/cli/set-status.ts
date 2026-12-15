import { reconfirmLabel } from "./open-summary.js";
import fs from "node:fs";
import path from "node:path";
import type { TalkingStickCommands } from "../commands.js";
import type { RoomSet } from "../room-sets.js";
import { roomResolver, workerBelongsToRoom } from "../seat-census.js";
import { holdKind, holdRemedy, staleLabel, staleRemedy, type HoldKind, type StaleReason } from "../server/hold-remedy.js";
import { isRunningWorker, snapshotProblem, withRoomStaleness, type ServerSnapshot, type ServerWorkerStatus } from "../server/snapshot.js";
import type { DesiredState, GenerationState, HoldReason } from "../server/state.js";
import { HUMAN_CHAT_SESSION_KIND, type PathRoom, type RoomBlocker, type RoomGoal, type RoomMember, type SetGoalRollup, type SetGoalWithRollup, type SetKeeperState } from "../types.js";
import { workerState } from "./chat-server.js";
import { roomShortName } from "./room-selector.js";

// A live, read-only view of every room in a saved set (`rooms status <set>`,
// chat `/set`). Gathering never joins, opens or touches a room, and the same
// state always renders to the same bytes.

export type SetRoomState = "open" | "down" | "not_open" | "missing";

export interface SetStatusMember {
  agent_id: string;
  kind: "agent" | "console";
  harness: string | null;
  live: boolean;
  status: RoomMember["status"];
  process_liveness: RoomMember["process_liveness"];
}

export interface SetStatusWorker {
  worker_id: string;
  harness: string;
  cwd: string;
  desired: DesiredState;
  generation: number | null;
  generation_state: GenerationState | null;
  generation_ended: boolean;
  /** What chat's /who shows for it, e.g. `held: crash_loop`, `stopped`, `exited`. */
  state: string;
  hold_reason: HoldReason | null;
  hold_kind?: HoldKind;
  /** Its folder is gone; a hold it already had stays in hold_reason. */
  folder_missing: boolean;
  stale: boolean;
  stale_reason: StaleReason | null;
  hold_boot_count: number;
  /** The one command (or step) that clears its hold, else null. */
  remedy: string | null;
  start_error?: string;
  start_remedy?: string;
}

export interface SetStatusRoom {
  position: number;
  name: string;
  canonical_path: string;
  folder_exists: boolean;
  room_id: string | null;
  state: SetRoomState;
  lifecycle: string | null;
  stick: { owner: string | null; reserved_for: string | null; room_state: string | null };
  members: SetStatusMember[];
  goals: RoomGoal[];
  blockers: RoomBlocker[];
  /** Null when the worker roster could not be read. */
  workers: SetStatusWorker[] | null;
}

export interface SetStatusView {
  kind: "set_status";
  set: string;
  set_goals: SetGoalWithRollup[];
  /** The set-wide keeper approval; absent when the reader cannot tell. */
  keeper?: SetKeeperState | null;
  rooms: SetStatusRoom[];
  /** Why workers could not be read, with the command to look at; null when they were read. */
  workers_problem: string | null;
  summary: {
    rooms_total: number;
    rooms_open: number;
    agents_live: number;
    workers: number | null;
    /** Should run and can: never held, paused, stopped or missing its folder. */
    workers_running: number | null;
    workers_held: number | null;
    workers_stale: number | null;
    workers_folder_missing: number | null;
    open_set_goals: number;
    open_goals: number;
    open_blockers: number;
  };
}

/** The room reads the view needs, all side-effect free. */
export interface SetStatusReader {
  listRooms(): PathRoom[];
  roomState(roomId: string): { room: PathRoom; members: RoomMember[] };
  goals(roomId: string): RoomGoal[];
  setGoals?(setName: string): SetGoalWithRollup[];
  setKeeper?(setName: string): SetKeeperState | null;
  blockers(roomId: string): RoomBlocker[];
  /** `room` is the open room there, null when none is open, absent when the reader can't tell. */
  peekRoomPath(cwd: string): { room_path: string; room?: unknown };
}

export function setStatusReader(commands: TalkingStickCommands): SetStatusReader {
  return {
    listRooms: () => commands.listRooms({ read_only: true }).rooms,
    roomState: (roomId) => commands.getRoomState({ room_id: roomId, read_only: true }),
    goals: (roomId) => commands.listGoals({ room_id: roomId }),
    setGoals: (setName) => commands.listSetGoals({ set_name: setName }),
    setKeeper: (setName) => commands.getSetKeeper(setName),
    blockers: (roomId) => commands.listBlockers({ room_id: roomId }),
    peekRoomPath: (cwd) => commands.peekRoomForPath({ context_path: cwd })
  };
}

function isDirectory(dir: string): boolean {
  return Boolean(fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());
}

/** A member's room by its saved id, else by its path (a set can predate the room). Open rooms win. */
function memberRoom(rooms: readonly PathRoom[], member: RoomSet["members"][number]): PathRoom | null {
  const byId = member.room_id ? rooms.find((room) => room.room_id === member.room_id) : undefined;
  const byPath = rooms.filter((room) => room.canonical_path === member.canonical_path);
  const candidates = [...(byId ? [byId] : []), ...byPath];
  return candidates.find((room) => room.state !== "closed") ?? candidates[0] ?? null;
}

function memberView(member: RoomMember): SetStatusMember {
  const kind = member.session_kind === HUMAN_CHAT_SESSION_KIND ? "console" : "agent";
  return {
    agent_id: member.agent_id,
    kind,
    // Agent ids lead with their harness (`claude:…`) when the join recorded none.
    harness: member.harness_name ?? (kind === "agent" ? /^([a-z]+):/.exec(member.agent_id)?.[1] ?? null : null),
    // The same test room brief and `room list --all` use.
    live: member.process_liveness !== "gone" && (member.status === "active" || member.process_liveness === "alive"),
    status: member.status,
    process_liveness: member.process_liveness
  };
}

function workerView(worker: ServerWorkerStatus, daemon: Extract<ServerSnapshot, { kind: "ready" }>["daemon"]): SetStatusWorker {
  const shown = workerState(worker, daemon);
  return {
    worker_id: worker.worker_id,
    harness: worker.harness,
    cwd: worker.cwd,
    desired: worker.desired,
    generation: worker.generation?.generation ?? null,
    generation_state: worker.generation?.state ?? null,
    generation_ended: Boolean(worker.generation && worker.generation.ended_at !== null),
    state: shown.state,
    hold_reason: worker.hold_reason,
    ...(worker.hold_reason ? { hold_kind: holdKind(worker.hold_reason) } : {}),
    folder_missing: worker.folder_missing,
    stale: worker.stale,
    stale_reason: worker.stale_reason,
    hold_boot_count: worker.hold_boot_count,
    remedy: worker.pin_unavailable && worker.start_remedy ? worker.start_remedy
      : worker.stale_reason ? staleRemedy(worker.worker_id, worker.stale_reason, worker.hold_reason, worker.desired, undefined, worker.harness)
      : worker.hold_reason ? holdRemedy(worker.worker_id, worker.hold_reason, worker.harness) : shown.remedy,
    ...(worker.start_error ? { start_error: worker.start_error } : {}),
    ...(worker.start_remedy ? { start_remedy: worker.start_remedy } : {})
  };
}

export function readSetStatus(reader: SetStatusReader, set: RoomSet, snapshot: ServerSnapshot): SetStatusView {
  const rooms = reader.listRooms();
  const resolveRoom = roomResolver(reader.peekRoomPath);
  // Room presence comes from the same room lookup; a reader that can't tell leaves it unknown.
  const roomOpen = (cwd: string): boolean | null => {
    const peek = reader.peekRoomPath(cwd);
    return "room" in peek && peek.room !== undefined ? peek.room !== null : null;
  };
  const workers = snapshot.kind === "ready" ? withRoomStaleness(snapshot.workers, roomOpen)
    : snapshot.kind === "none" ? [] : null;
  const daemon = snapshot.kind === "ready" ? snapshot.daemon : "stopped";
  const views = [...set.members].sort((a, b) => a.position - b.position).map((member): SetStatusRoom => {
    const folderExists = isDirectory(member.canonical_path);
    const room = memberRoom(rooms, member);
    const down = room !== null && (room.state === "closed" || room.lifecycle === "down");
    const state: SetRoomState = room && !down ? "open" : room ? "down" : folderExists ? "not_open" : "missing";
    const read = room ? reader.roomState(room.room_id) : null;
    const roomWorkers = workers === null ? null : workers
      .filter((worker) => workerBelongsToRoom(worker.cwd, member.canonical_path, resolveRoom))
      .sort((a, b) => a.worker_id.localeCompare(b.worker_id))
      .map((worker) => workerView(worker, daemon));
    return {
      position: member.position,
      name: room ? roomShortName(room) : path.basename(member.canonical_path) || member.canonical_path,
      canonical_path: member.canonical_path,
      folder_exists: folderExists,
      room_id: room?.room_id ?? member.room_id ?? null,
      state,
      lifecycle: room?.lifecycle ?? room?.move ?? null,
      stick: {
        owner: read?.room.owner ?? null,
        reserved_for: read?.room.reserved_for ?? null,
        room_state: read?.room.state ?? null
      },
      members: (read?.members ?? []).map(memberView).sort((a, b) => a.agent_id.localeCompare(b.agent_id)),
      goals: room ? reader.goals(room.room_id) : [],
      blockers: room ? reader.blockers(room.room_id) : [],
      workers: roomWorkers
    };
  });
  const setGoals = reader.setGoals ? reader.setGoals(set.name) : [];
  const sum = (count: (room: SetStatusRoom) => number) => views.reduce((total, room) => total + count(room), 0);
  return {
    kind: "set_status",
    set: set.name,
    set_goals: setGoals,
    ...(reader.setKeeper ? { keeper: reader.setKeeper(set.name) } : {}),
    rooms: views,
    workers_problem: workers === null ? `Headless workers could not be read. ${snapshotProblem(snapshot)}` : null,
    summary: {
      rooms_total: views.length,
      rooms_open: views.filter((room) => room.state === "open").length,
      agents_live: sum((room) => room.members.filter((member) => member.live && member.kind === "agent").length),
      workers: workers === null ? null : sum((room) => room.workers!.length),
      workers_running: workers === null ? null : sum((room) => room.workers!.filter(isRunningWorker).length),
      workers_held: workers === null ? null : sum((room) => room.workers!.filter((worker) => worker.hold_reason).length),
      workers_stale: workers === null ? null : sum((room) => room.workers!.filter((worker) => worker.stale).length),
      workers_folder_missing: workers === null ? null : sum((room) => room.workers!.filter((worker) => worker.folder_missing).length),
      open_set_goals: setGoals.length,
      open_goals: sum((room) => room.goals.length),
      open_blockers: sum((room) => room.blockers.length)
    }
  };
}

const plural = (count: number, singular: string, many = `${singular}s`) => `${count} ${count === 1 ? singular : many}`;

function oneLine(text: string, max = 72): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function setGoalRollupLabel(rollup: SetGoalRollup, compact = false): string {
  if (rollup.total === 0) return compact ? "0 linked" : "no room goals yet";
  const parts = [`${rollup.done}/${rollup.total} done`];
  if (!compact) {
    if (rollup.open > 0) parts.push(`${rollup.open} open`);
    if (rollup.failed > 0) parts.push(`${rollup.failed} failed`);
    if (rollup.withdrawn > 0) parts.push(`${rollup.withdrawn} withdrawn`);
  } else if (rollup.failed > 0) {
    parts.push(`${rollup.failed} failed`);
  }
  if (rollup.needs_reconfirm) parts.push(`${rollup.needs_reconfirm} to reconfirm`);
  if (rollup.outside_set > 0) parts.push(`${rollup.outside_set} outside set`);
  return parts.join(", ");
}

export function setStatusSummaryLine(view: SetStatusView, compact = false): string {
  const s = view.summary;
  if (compact) {
    // At narrow widths the SG lines sit directly below the header; omit the set-goal count so nothing clips to a stray digit.
    const stale = s.workers_stale ? ` · ${s.workers_stale} stale` : "";
    return `${s.rooms_open}/${s.rooms_total} open · ${s.agents_live} live · ${s.workers_held ?? "?"} held${stale} · ${plural(s.open_blockers, "blocker")}`;
  }
  const setGoalsSuffix = s.open_set_goals > 0 ? ` · ${plural(s.open_set_goals, "set goal")}` : "";
  // Running never counts held, paused or folder-missing workers; stale and missing are shown on their own.
  const held = s.workers_held === null ? "workers unknown"
    : [`${plural(s.workers_running ?? 0, "worker")} running`, `${s.workers_held} held`,
      ...(s.workers_stale ? [`${s.workers_stale} stale`] : []),
      ...(s.workers_folder_missing ? [`${s.workers_folder_missing} folder missing`] : [])].join(" · ");
  return `${s.rooms_open}/${s.rooms_total} rooms open · ${plural(s.agents_live, "agent")} live · ${held} · ${plural(s.open_blockers, "open blocker")}${setGoalsSuffix}`;
}

export function roomStateLabel(room: SetStatusRoom): string {
  const where = room.state === "open" ? "open"
    : room.state === "down" ? "down"
    : room.state === "not_open" ? "not open yet" : "folder missing on disk";
  const lifecycle = room.lifecycle && room.lifecycle !== "down" ? ` (${room.lifecycle})` : "";
  const missing = room.state !== "missing" && !room.folder_exists ? " · folder missing on disk" : "";
  return `${where}${lifecycle}${missing}`;
}

export function stickLabel(room: SetStatusRoom): string {
  if (room.stick.owner) {
    const note = room.stick.room_state === "stale_owner" ? " (stale)" : room.stick.room_state === "owner_gone" ? " (gone)" : "";
    return `${room.stick.owner}${note}`;
  }
  if (room.stick.reserved_for) return `nobody, reserved for ${room.stick.reserved_for}`;
  return "nobody";
}

export function memberLabel(member: SetStatusMember): string {
  const harness = member.kind === "console" ? "console" : member.harness ?? "unknown harness";
  const liveness = member.live ? "live" : member.process_liveness === "gone" ? "gone" : "inactive";
  return `${member.agent_id} (${harness}, ${liveness})`;
}

export function workerLabel(worker: SetStatusWorker): string {
  const generation = worker.generation === null ? "no generation"
    : `gen ${worker.generation} ${worker.generation_state}${worker.generation_ended ? " (ended)" : ""}`;
  const extras = [...(worker.folder_missing && worker.hold_reason ? ["folder missing"] : []),
    ...(worker.stale_reason ? [`stale: ${staleLabel(worker.stale_reason, worker.hold_boot_count)}`] : [])];
  return [`${worker.worker_id} (${worker.harness}) · desired ${worker.desired} · ${generation} · ${worker.state}`, ...extras].join(" · ");
}

/**
 * The set's keeper approval in one line. `since` renders the approval time:
 * an absolute stamp in CLI text keeps the same state rendering the same bytes.
 */
export function setKeeperLabel(state: SetKeeperState, since: (iso: string) => string = (iso) => `since ${iso}`,
  compact = false): string {
  const kept = state.other_keeper_rooms.length;
  // The compact form puts what needs the operator first and fits a narrow panel.
  const others = !kept ? "" : compact ? ` · ${kept} with other keeper` : ` · ${plural(kept, "room")} kept by another keeper`;
  if (!state.keeper) return `Keeper: no keeper approved${others}`;
  const alias = state.keeper.alias;
  const unreachable = !state.keeper.reachable;
  if (state.status === "needs_renewal") {
    if (unreachable) {
      return compact ? `Keeper: UNREACHABLE · renew, ${state.new_paths.length} new · ${alias}${others}`
        : `Keeper: ${alias} · UNREACHABLE · approval needs renewing: ${plural(state.new_paths.length, "new folder")}${others}`;
    }
    return compact ? `Keeper: renew, ${state.new_paths.length} new · ${alias}${others}`
      : `Keeper: ${alias} · approval needs renewing: ${plural(state.new_paths.length, "new folder")}${others}`;
  }
  if (unreachable) {
    return compact ? `Keeper: UNREACHABLE · ${alias}${others}`
      : `Keeper: ${alias} · UNREACHABLE · approved ${since(state.keeper.approved_at)}${others}`;
  }
  return compact ? `Keeper: ${alias} approved${others}` : `Keeper: ${alias} approved ${since(state.keeper.approved_at)}${others}`;
}

/** The keeper line plus what to do about it, for CLI text. */
export function setKeeperLines(state: SetKeeperState): string[] {
  const lines = [setKeeperLabel(state)];
  if (state.keeper && !state.keeper.reachable) {
    lines.push(state.keeper.transport === "server_codex"
      ? `  stale: check rooms keeper list and resume with rooms keeper restart ${state.keeper.alias}`
      : state.keeper.transport === "claude_inbox"
      ? `  reattach: resume the session and run rooms keeper register ${state.keeper.alias} (or remove with rooms keeper unregister ${state.keeper.alias})`
      : `  stale: remove with rooms keeper unregister ${state.keeper.alias}, or run rooms keeper register ${state.keeper.alias} from the new session`);
  }
  if (state.status === "needs_renewal") {
    lines.push(...state.new_paths.map((entry) => `  new: ${entry}`),
      `  renew: start the set from ${state.keeper!.alias}'s session, or rooms keeper set ${state.keeper!.alias} --set ${state.set_name}`);
  }
  for (const room of state.other_keeper_rooms) lines.push(`  kept by ${room.alias}: ${room.canonical_path}`);
  return lines;
}

/** One block per room, in the set's saved order. */
export function renderSetStatusText(view: SetStatusView): string {
  const lines = [`Set ${view.set} · ${setStatusSummaryLine(view)}`];
  if (view.keeper) lines.push(...setKeeperLines(view.keeper));
  if (view.workers_problem) lines.push(view.workers_problem);
  if (view.set_goals.length) {
    lines.push("", `Set goals: ${view.set_goals.length} open`);
    for (const goal of view.set_goals) {
      lines.push(`  ${goal.goal_id} · ${setGoalRollupLabel(goal.rollup)} · ${oneLine(goal.brief)}`);
      for (const child of goal.rollup.children) {
        const outside = child.in_set ? "" : ", room no longer in set";
        lines.push(`    ${child.room_name} ${child.goal_id} (${child.status}${outside}) · ${oneLine(child.brief)}`);
      }
    }
  }
  for (const room of view.rooms) {
    lines.push("", `${room.position + 1}. ${room.name}  ${room.canonical_path}`);
    lines.push(`   room: ${room.room_id ?? "none"} · ${roomStateLabel(room)}`);
    if (room.state === "open" || room.members.length) {
      lines.push(`   stick: ${stickLabel(room)}`);
      lines.push(`   members: ${room.members.map(memberLabel).join(", ") || "none"}`);
    }
    if (room.goals.length) {
      lines.push(
        `   goals: ${room.goals.length} open`,
        ...room.goals.map((goal) => `     ${reconfirmLabel(goal.goal_id, goal.needs_reconfirm)}${goal.set_goal_id ? ` → ${goal.set_goal_id}` : ""} · ${oneLine(goal.brief)}`)
      );
    }
    if (room.blockers.length) {
      lines.push(`   blockers: ${room.blockers.length} open`,
        ...room.blockers.map((blocker) => `     ${reconfirmLabel(blocker.blocker_id, blocker.needs_reconfirm)} · ${oneLine(blocker.body)}`));
    }
    if (room.workers === null) lines.push("   workers: unknown (see above)");
    else if (room.workers.length) {
      lines.push(`   workers: ${room.workers.length}`);
      for (const worker of room.workers) {
        lines.push(`     ${workerLabel(worker)}`);
        if (worker.remedy) lines.push(`       fix: ${worker.remedy}`);
        if (worker.start_remedy && worker.start_remedy !== worker.remedy) lines.push(`       start: ${worker.start_remedy}`);
      }
    }
  }
  return lines.join("\n");
}
