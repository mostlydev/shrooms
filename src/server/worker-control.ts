import { ProtocolError } from "../errors.js";
import { removeWorkerTurnLog } from "./turn-log.js";
import type { WorkerSpec } from "./adapter.js";
import type { ServerStore, WorkerRow } from "./state.js";

export type WorkerControlAction = "resume" | "restart" | "pause" | "stop";

/** Whether the room a worker's folder joins is archived. */
export type ArchivedRoomLookup = (cwd: string) => boolean;

export const ARCHIVED_ROOM_WORKER_REASON = "The room is archived. Restore it first.";

/**
 * The CLI and operator portal submit the exact same durable worker requests.
 * A closed room keeps its workers, and every start goes through here: with `roomArchived`
 * a resume or restart is refused while the worker's room is archived, checked in the same
 * server write as the request. A keeper belongs to no room and is never refused.
 */
export function requestWorkerControl(store: ServerStore, action: WorkerControlAction, worker: string,
  actor: string, at: string, fresh = false, roomArchived?: ArchivedRoomLookup): WorkerRow & { cancelled_restart?: true } {
  const request = () => action === "restart" ? store.requestRestart(worker, fresh, actor, at)
    : store.setDesired(worker, action === "resume" ? "running" : action === "pause" ? "paused" : "stopped",
      actor, at, action === "resume");
  if (!roomArchived || (action !== "resume" && action !== "restart")) return request();
  return store.transaction(() => {
    const row = store.worker(worker);
    if (row) {
      const spec = JSON.parse(row.spec_json) as WorkerSpec;
      if (!spec.keeper && roomArchived(spec.cwd)) throw new ProtocolError("target_active", ARCHIVED_ROOM_WORKER_REASON);
    }
    return request();
  });
}

/** Remove a stopped worker only, checking its last generation inside the same write. */
export function removeStoppedWorker(store: ServerStore, stateDir: string, workerId: string,
  actor: string, at: string, check?: (worker: WorkerRow) => void): void {
  store.transaction(() => {
    const worker = store.worker(workerId);
    if (!worker) throw new ProtocolError("unknown_target", `No worker named ${workerId}.`);
    check?.(worker);
    if (worker.desired !== "stopped" || store.liveGenerations().some(row => row.worker_id === workerId)) {
      throw new ProtocolError("target_active", `Stop ${workerId} first; a worker is removed only when nothing of it runs.`);
    }
    store.removeWorker(workerId);
    if (/^[a-z0-9][a-z0-9._-]{0,47}$/.test(workerId)) removeWorkerTurnLog(stateDir, workerId);
    store.audit(at, actor, "remove", null, { worker_id: workerId });
  });
}
