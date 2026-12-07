import type { TalkingStickCommands } from "./commands.js";
import { ProtocolError } from "./errors.js";
import type { DerivedIdentity } from "./identity.js";
import { acquireLaunchLock } from "./launch-record.js";
import { roomResolver, workerBelongsToRoom } from "./seat-census.js";
import type { WorkerSpec } from "./server/adapter.js";
import { inspectServerState } from "./server/root.js";
import { ServerStore, serverDatabasePath } from "./server/state.js";

/** The portal and terminal share the same launch and database fences. */
export function changeRoomArchive(commands: TalkingStickCommands, dataDir: string, identity: DerivedIdentity,
  input: { room_id: string; archived: boolean }) {
  const { room } = commands.getRoomState({ room_id: input.room_id, read_only: true });
  const unlock = acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const change = () => commands.setRoomArchived(identity, { ...input, expected_path: room.canonical_path });
    if (!input.archived) return change();
    const root = inspectServerState(dataDir);
    if (root.kind === "none") return change();
    if (root.kind !== "ready") {
      throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before archiving.");
    }
    const store = new ServerStore(serverDatabasePath(root.root.dir));
    try {
      return store.transaction(() => {
        const resolve = roomResolver(context_path => commands.peekRoomForPath({ context_path }));
        const live = new Set(store.liveGenerations().map(row => row.worker_id));
        const worker = store.workers().find(row =>
          (row.desired !== "stopped" || row.hold_reason !== null || live.has(row.worker_id)) &&
          workerBelongsToRoom((JSON.parse(row.spec_json) as WorkerSpec).cwd, room.canonical_path, resolve));
        if (worker) throw new ProtocolError("target_active",
          `Stop ${worker.worker_id} first. Remove its stopped record if it is still held.`);
        return change();
      });
    } finally { store.close(); }
  } finally { unlock(); }
}

/**
 * Opens a room that was shut down, as `rooms up` does before it starts anyone:
 * under the folder's launch lock, and only while the room is still down and
 * not moving, and only for the shutdown the caller saw. It starts no workers
 * and restores no archive.
 */
export function reopenDownRoom(commands: TalkingStickCommands, dataDir: string, identity: DerivedIdentity,
  input: { room_id: string; attempt: string }) {
  const { room } = commands.getRoomState({ room_id: input.room_id, read_only: true });
  const unlock = acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const current = commands.getRoomState({ room_id: input.room_id, read_only: true });
    if (current.room.archived_at) throw new ProtocolError("target_active", "The room is archived. Restore it first.");
    if (current.room.move === "moving" || current.room.move === "moved") throw new ProtocolError("room_closing", "The room is moving.");
    if (current.room.lifecycle !== "down") {
      throw new ProtocolError("target_active", current.room.lifecycle
        ? "The room is still shutting down. Wait until it is down." : "The room is not down.");
    }
    // The room's own transaction refuses a shutdown other than the one that was confirmed.
    commands.activateRoom(room.room_id, identity.agent_id, identity.process_metadata, input.attempt);
    return commands.getRoomState({ room_id: input.room_id, read_only: true }).room;
  } finally { unlock(); }
}
