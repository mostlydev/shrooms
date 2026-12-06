import fs from "node:fs";
import type { WorkerSpec } from "./adapter.js";
import type { TalkingStickCommands } from "../commands.js";
import { ProtocolError } from "../errors.js";
import { acquireLaunchLock } from "../launch-record.js";
import type { SqliteDatabase } from "../sqlite.js";
import type { ProcessMetadata } from "../types.js";
import { resolveLiveServerSocket } from "./daemon.js";
import { sendIntakePoke } from "./intake.js";
import { serverPaths, systemProcessLiveness } from "./run.js";
import { inspectServerState } from "./root.js";
import { ServerStore, serverDatabasePath, type DesiredState, type HoldReason } from "./state.js";

export const DOWN_ROOM_WORKER_REASON = "The room is down, so this worker cannot start.";

export function isDownRoomRecovery(hold: HoldReason | null, desired: DesiredState, folderMissing: boolean): boolean {
  return hold === "bootstrap_failed" && desired === "running" && !folderMissing;
}

/** The latest bootstrap of the saved session completed without enrolling.
 * A failed, rejected or uncertain write cannot be replaced by claimBootstrap. */
export function completedBootstrapHoldAt(db: SqliteDatabase, workerId: string, sessionId: string | null): string | null {
  if (!sessionId) return null;
  const row = db.prepare<[string, string], { at: string | null }>(`
    SELECT (SELECT at FROM audit WHERE worker_id = b.worker_id AND action = 'hold'
      AND json_extract(detail, '$.reason') = 'bootstrap_failed' ORDER BY id DESC LIMIT 1) AS at
    FROM bootstrap_sessions b JOIN inputs i ON i.input_id = b.input_id
    WHERE b.worker_id = ? AND b.session_id = ? AND i.state = 'completed' AND i.turn_outcome = 'success'`)
    .get(workerId, sessionId);
  return row?.at ?? null;
}

export function heldSinceRoomDown(heldAt: string | null | undefined, downAt: string | null | undefined): boolean {
  return Boolean(heldAt && downAt && Date.parse(heldAt) >= Date.parse(downAt));
}

export function downRoomRecoveryCommand(workerId: string): string {
  return `tt room up ${workerId}`;
}

/** Reopen the worker's exact down room, then queue a same-session retry of its
 * bootstrap. No worker creation, service installation, or fresh fallback. */
export async function bringWorkerRoomUp(commands: TalkingStickCommands, dataDir: string, input: {
  worker_id: string;
  expected_room_id?: string;
  actor: string;
  process_metadata?: ProcessMetadata;
  at?: string;
}) {
  const state = inspectServerState(dataDir);
  if (state.kind !== "ready") throw new ProtocolError("invalid_input", "Worker state is unavailable. Check tt server status.");
  const store = new ServerStore(serverDatabasePath(state.root.dir));
  try {
    const initial = store.worker(input.worker_id);
    if (!initial) throw new ProtocolError("unknown_target", `No worker named ${input.worker_id}.`);
    const selected = commands.peekRoomForPath({ context_path: (JSON.parse(initial.spec_json) as WorkerSpec).cwd }).room;
    if (!selected || (input.expected_room_id && selected.room_id !== input.expected_room_id)) {
      throw new ProtocolError("stale_down_attempt", "This worker no longer belongs to that room.");
    }
    const release = acquireLaunchLock(dataDir, selected.canonical_path);
    let result;
    try {
      result = store.transaction(() => {
        const worker = store.worker(input.worker_id);
        if (!worker || worker.desired_version !== initial.desired_version || worker.spec_json !== initial.spec_json ||
            worker.restart_next) {
          throw new ProtocolError("stale_down_attempt", "The worker changed. Check its status before retrying.");
        }
        const cwd = (JSON.parse(worker.spec_json) as WorkerSpec).cwd;
        const room = commands.peekRoomForPath({ context_path: cwd }).room;
        if (!room || room.room_id !== selected.room_id || room.lifecycle !== "down" || room.move) {
          throw new ProtocolError("stale_down_attempt", "This worker's room is no longer down or is moving.");
        }
        if (!isDownRoomRecovery(worker.hold_reason, worker.desired, !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())) {
          throw new ProtocolError("stale_down_attempt", "The worker is stopped, paused, no longer held after a failed bootstrap, or its folder is missing.");
        }
        const progress = commands.getRoomDown(room.room_id);
        const session = store.latestGeneration(worker.worker_id)?.session_id ?? null;
        if (!progress || progress.phase !== "down" ||
            !heldSinceRoomDown(completedBootstrapHoldAt(store.db, worker.worker_id, session), progress.started_at)) {
          throw new ProtocolError("stale_down_attempt", "A completed bootstrap while the room was down could not be verified. This worker was not restarted.");
        }
        // The store transaction prevents a simultaneous stop/pause from being overwritten.
        // The existing restart guard runs before reopening, so a session that requires an
        // explicit fresh restart cannot implicitly reopen the room or discard its state.
        store.requestRestart(worker.worker_id, false, input.actor, input.at ?? new Date().toISOString());
        commands.activateRoom(room.room_id, input.actor, input.process_metadata, progress.attempt_id);
        return { room_id: room.room_id, worker_id: worker.worker_id, restart_pending: true as const };
      });
    } finally { release(); }
    // The request is already durable. Wake the existing daemon if it can be
    // verified, but a missing socket never installs or starts a service.
    try {
      const socket = resolveLiveServerSocket(serverPaths(state.root.dir), systemProcessLiveness());
      if (socket) await sendIntakePoke(socket);
    } catch { /* the daemon will reconcile the durable request on its next tick */ }
    return result;
  } finally { store.close(); }
}
