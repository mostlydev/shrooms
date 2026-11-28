import fs from "node:fs";
import path from "node:path";
import { resolveContextPath } from "./path-resolution.js";
import { isLiveMember } from "./launch-identity.js";
import type { SupervisorWorkerStatus } from "./supervisor/snapshot.js";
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

/** True when a supervisor worker's cwd resolves to the same room. */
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

/** True when a supervisor worker is actively running, starting, or has a live generation. */
export function isActiveSupervisorWorker(worker: SupervisorWorkerStatus): boolean {
  if (worker.desired === "running" && !worker.hold_reason) return true;
  if (worker.generation && worker.generation.ended_at === null) {
    return true;
  }
  return false;
}

/**
 * Shared one-seat-per-harness census for a room (#304, #317).
 * Checks both live room members (pane or headless) and live/starting
 * supervisor workers targeting the same room before any new launch starts.
 */
export function findOccupiedSeat(input: {
  harness: LaunchAgent;
  roomCanonicalPath: string;
  members: readonly RoomMember[];
  workers: readonly SupervisorWorkerStatus[];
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
    isActiveSupervisorWorker(worker)
  );
  if (activeWorker) {
    const state = activeWorker.generation?.state ?? "starting";
    return {
      source: "worker",
      harness: input.harness,
      id: activeWorker.worker_id,
      state,
      cwd: activeWorker.cwd,
      detail: `${label} already has a headless worker ${activeWorker.worker_id} (${state}) for this room (${activeWorker.cwd}).`
    };
  }
  return null;
}
