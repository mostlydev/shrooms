import fs from "node:fs";
import path from "node:path";
import { resolveContextPath } from "./path-resolution.js";
import { isLiveMember } from "./launch-identity.js";
import { holdRemedy } from "./cli/chat-server.js";
import { readServerSnapshot, type ServerWorkerStatus } from "./server/snapshot.js";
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

/** True when a server worker's cwd resolves to the same room. */
export function workerBelongsToRoom(workerCwd: string, roomCanonicalPath: string): boolean {
  const realRoom = realDirectoryPath(roomCanonicalPath);
  if (realDirectoryPath(workerCwd) === realRoom) return true;
  if (!fs.statSync(workerCwd, { throwIfNoEntry: false })?.isDirectory()) return false;
  try {
    return realDirectoryPath(resolveContextPath(workerCwd).room_path) === realRoom;
  } catch {
    return false;
  }
}

/**
 * True when a server worker holds its harness seat: running (even held),
 * paused, or stopped with a generation that has not ended yet.
 */
export function isActiveServerWorker(worker: ServerWorkerStatus): boolean {
  if (worker.desired === "running" || worker.desired === "paused") return true;
  return Boolean(worker.generation && worker.generation.ended_at === null);
}

/** Server workers for the seat census; an absent or unreadable server has none. */
export function readSeatWorkers(dataDir: string, env?: NodeJS.ProcessEnv): ServerWorkerStatus[] {
  const snapshot = readServerSnapshot(dataDir, { env });
  return snapshot.kind === "ready" ? snapshot.workers : [];
}

function workerSeatState(worker: ServerWorkerStatus): { state: string; next?: string } {
  if (worker.desired === "running" && worker.hold_reason) {
    return { state: `held: ${worker.hold_reason}`, next: holdRemedy(worker.worker_id, worker.hold_reason) };
  }
  if (worker.desired === "paused") return { state: "paused", next: `tt server resume ${worker.worker_id}` };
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
    workerBelongsToRoom(worker.cwd, input.roomCanonicalPath) &&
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
