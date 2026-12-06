import type { TalkingStickCommands } from "../commands.js";
import { roomShortName } from "../cli/room-selector.js";
import { ProtocolError } from "../errors.js";
import { acquireLaunchLock } from "../launch-record.js";
import { roomResolver, workerBelongsToRoom } from "../seat-census.js";
import type { WorkerSpec } from "../server/adapter.js";
import { inspectServerState } from "../server/root.js";
import { ServerStore, serverDatabasePath } from "../server/state.js";

export function retirePortalRoom(commands: TalkingStickCommands, dataDir: string,
  input: { room_id: string; name: string }) {
  const { room } = commands.getRoomState({ room_id: input.room_id, read_only: true });
  const unlock = acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const root = inspectServerState(dataDir);
    if (root.kind !== "none" && root.kind !== "ready") {
      throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before deleting this room.");
    }
    const retire = () => {
      const { retired } = commands.retireUnoccupiedRoom({ room_id: input.room_id, allow_gone_managed: true, check: current => {
        if (current.canonical_path !== room.canonical_path || roomShortName(current) !== input.name) {
          throw new ProtocolError("invalid_input", "The room changed. Check its name before deleting it.");
        }
      } });
      if (!retired) throw new ProtocolError("room_not_found", "The room no longer exists.");
      return { room_id: input.room_id, retired };
    };
    if (root.kind === "none") return retire();
    // Server transaction first, then room transaction: the headless invite and
    // down-room recovery use the same lock order. No worker is removed here.
    const store = new ServerStore(serverDatabasePath(root.root.dir));
    try {
      return store.transaction(() => {
        const resolve = roomResolver(context_path => commands.peekRoomForPath({ context_path }));
        const worker = store.workers().find(row => workerBelongsToRoom(
          (JSON.parse(row.spec_json) as WorkerSpec).cwd, room.canonical_path, resolve));
        if (worker) {
          throw new ProtocolError("target_active",
            `Remove worker ${worker.worker_id} first. Deleting a room never removes its workers.`);
        }
        return retire();
      });
    } finally { store.close(); }
  } finally { unlock(); }
}
