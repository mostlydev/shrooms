import { ProtocolError } from "../errors.js";
import { removeWorkerTurnLog } from "./turn-log.js";
import type { ServerStore, WorkerRow } from "./state.js";

export type WorkerControlAction = "resume" | "restart" | "pause" | "stop";

/** The CLI and operator portal submit the exact same durable worker requests. */
export function requestWorkerControl(store: ServerStore, action: WorkerControlAction, worker: string,
  actor: string, at: string, fresh = false): WorkerRow & { cancelled_restart?: true } {
  if (action === "restart") return store.requestRestart(worker, fresh, actor, at);
  return store.setDesired(worker, action === "resume" ? "running" : action === "pause" ? "paused" : "stopped",
    actor, at, action === "resume");
}

/** Remove a stopped worker only, checking its last generation inside the same write. */
export function removeStoppedWorker(store: ServerStore, stateDir: string, workerId: string,
  actor: string, at: string, check?: (worker: WorkerRow) => void): void {
  store.transaction(() => {
    removeStoppedWorkerRecord(store, workerId, actor, at, check);
    removeStoppedWorkerLog(stateDir, workerId);
  });
}

/** The database half of removing a stopped worker, for a caller that removes its log only once everything has committed. */
export function removeStoppedWorkerRecord(store: ServerStore, workerId: string,
  actor: string, at: string, check?: (worker: WorkerRow) => void): void {
  store.transaction(() => {
    const worker = store.worker(workerId);
    if (!worker) throw new ProtocolError("unknown_target", `No worker named ${workerId}.`);
    check?.(worker);
    if (worker.desired !== "stopped" || store.liveGenerations().some(row => row.worker_id === workerId)) {
      throw new ProtocolError("target_active", `Stop ${workerId} first; a worker is removed only when nothing of it runs.`);
    }
    store.removeWorker(workerId);
    store.audit(at, actor, "remove", null, { worker_id: workerId });
  });
}

export function removeStoppedWorkerLog(stateDir: string, workerId: string): void {
  if (/^[a-z0-9][a-z0-9._-]{0,47}$/.test(workerId)) removeWorkerTurnLog(stateDir, workerId);
}
