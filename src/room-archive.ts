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
