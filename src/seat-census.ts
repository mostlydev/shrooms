import fs from "node:fs";
import path from "node:path";
import { resolveContextPath } from "./path-resolution.js";
import { isLiveMember } from "./launch-identity.js";
import type { ProcessLivenessReader } from "./server/daemon.js";
import { holdRemedy } from "./server/hold-remedy.js";
import { readServerSnapshot, snapshotProblem, type ServerSnapshot, type ServerWorkerStatus } from "./server/snapshot.js";
import type { RoomMember } from "./types.js";
import type { LaunchAgent } from "./workspace-launch.js";

export interface SeatOccupant {
  source: "member" | "worker";
  harness: LaunchAgent;
  id: string;
  state?: string;
  cwd?: string;
  detail: string;
}

export function seatHarnessLabel(harness: LaunchAgent): string {
  return harness === "antigravity" ? "agy" : harness;
}

export function realDirectoryPath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** The canonical path of the room a folder belongs to, or null when unknown. */
export type RoomResolver = (cwd: string) => string | null;

/**
 * A cached resolver over the room database's own lookup (the deepest
 * existing room on the path, as join and chat use). A failed lookup is null.
 */
export function roomResolver(peek: (cwd: string) => { room_path: string }): RoomResolver {
  const cache = new Map<string, string | null>();
  return (cwd) => {
    if (!cache.has(cwd)) {
      let room: string | null = null;
      try { room = peek(cwd).room_path; } catch { room = null; }
      cache.set(cwd, room);
    }
    return cache.get(cwd) ?? null;
  };
}

/**
 * True when a server worker's cwd resolves to the same room. With a resolver
 * the room database decides, so a nested room keeps its own workers; without
 * one (or when it knows nothing) the folder's intrinsic room path is used.
 */
export function workerBelongsToRoom(workerCwd: string, roomCanonicalPath: string, resolveRoom?: RoomResolver): boolean {
  const realRoom = realDirectoryPath(roomCanonicalPath);
  if (realDirectoryPath(workerCwd) === realRoom) return true;
  const resolved = resolveRoom?.(workerCwd);
  if (resolved) return realDirectoryPath(resolved) === realRoom;
  if (!fs.statSync(workerCwd, { throwIfNoEntry: false })?.isDirectory()) return false;
  try {
    return realDirectoryPath(resolveContextPath(workerCwd).room_path) === realRoom;
  } catch {
    return false;
  }
}

/**
 * True when a server worker holds its harness seat: running (even held),
 * paused, stopped with a generation that has not ended yet, or stopped for a
 * move into a pane that has not finished (`rooms up --panes`).
 */
export function isActiveServerWorker(worker: Pick<ServerWorkerStatus, "desired"> & { pane_handoff?: unknown; generation?: { ended_at: string | null } | null }): boolean {
  if (worker.desired === "running" || worker.desired === "paused" || worker.pane_handoff) return true;
  return Boolean(worker.generation && worker.generation.ended_at === null);
}

/** The workers the census counts, or why they could not be read. Only a server that was never set up has none. */
export type SeatRoster =
  | { kind: "known"; workers: ServerWorkerStatus[] }
  | { kind: "unknown"; detail: string; remedy: string };

export function seatRoster(snapshot: ServerSnapshot): SeatRoster {
  if (snapshot.kind === "ready") return { kind: "known", workers: snapshot.workers };
  const problem = snapshotProblem(snapshot);
  if (problem === null) return { kind: "known", workers: [] };
  return { kind: "unknown", detail: `Cannot tell which headless workers hold seats here. ${problem}`,
    remedy: snapshot.kind === "needs_migration" ? "tt server migrate" : "tt server status" };
}

const ROSTER_READ_ATTEMPTS = 4;
const ROSTER_RETRY_MS = 60;

export function readSeatSnapshot(
  dataDir: string,
  options: { env?: NodeJS.ProcessEnv; liveness?: ProcessLivenessReader; attempts?: number; retryMs?: number } = {}
): ServerSnapshot {
  const attempts = Math.max(1, options.attempts ?? ROSTER_READ_ATTEMPTS);
  const retryMs = Math.max(0, options.retryMs ?? ROSTER_RETRY_MS);
  // The snapshot gives a busy database 25 ms. A launch should not be refused for one busy moment.
  let snapshot = readServerSnapshot(dataDir, { env: options.env, liveness: options.liveness });
  for (let attempt = 1; snapshot.kind === "unavailable" && snapshot.reason !== "state" && attempt < attempts; attempt++) {
    if (retryMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryMs);
    snapshot = readServerSnapshot(dataDir, { env: options.env, liveness: options.liveness });
  }
  return snapshot;
}

export function readSeatRoster(dataDir: string, env?: NodeJS.ProcessEnv): SeatRoster {
  return seatRoster(readSeatSnapshot(dataDir, { env }));
}

function workerSeatState(worker: ServerWorkerStatus): { state: string; next?: string } {
  if (worker.desired === "running" && worker.hold_reason) {
    return { state: `held: ${worker.hold_reason}`, next: holdRemedy(worker.worker_id, worker.hold_reason, worker.harness) };
  }
  if (worker.desired === "paused") return { state: "paused", next: `tt server resume ${worker.worker_id}` };
  if (worker.pane_handoff) {
    return { state: worker.pane_handoff.state === "pane_opened" ? `moved to pane ${worker.pane_handoff.pane_id ?? "unknown"}, not joined yet`
      : "moving to a pane", next: "rooms up --panes finishes or reports the move" };
  }
  if (worker.desired === "stopped") return { state: "stopping", next: "wait for it to exit, then try again" };
  return { state: worker.generation?.state ?? "starting" };
}

/**
 * Shared one-seat-per-harness census for a room (#304, #317).
 * Checks both live room members (pane or headless) and live/starting
 * server workers targeting the same room before any new launch starts.
 */
export function findOccupiedSeat(input: {
  harness: LaunchAgent;
  roomCanonicalPath: string;
  members: readonly RoomMember[];
  workers: readonly ServerWorkerStatus[];
  resolveRoom?: RoomResolver;
}): SeatOccupant | null {
  const label = seatHarnessLabel(input.harness);
  const liveMember = input.members.find((member) =>
    member.process_liveness !== "gone" && isLiveMember(member, input.harness)
  );
  if (liveMember) {
    return {
      source: "member",
      harness: input.harness,
      id: liveMember.agent_id,
      state: liveMember.status,
      detail: `${label} is already live in this room as ${liveMember.agent_id}.`
    };
  }
  const activeWorker = input.workers.find((worker) =>
    worker.harness === input.harness &&
    workerBelongsToRoom(worker.cwd, input.roomCanonicalPath, input.resolveRoom) &&
    isActiveServerWorker(worker)
  );
  if (activeWorker) {
    const { state, next } = workerSeatState(activeWorker);
    return {
      source: "worker",
      harness: input.harness,
      id: activeWorker.worker_id,
      state,
      cwd: activeWorker.cwd,
      detail: `${label} already has a headless worker ${activeWorker.worker_id} (${state}) for this room (${activeWorker.cwd}).` +
        (next ? ` Next: ${next}.` : "")
    };
  }
  return null;
}
