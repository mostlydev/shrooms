import type { ServerStore, WorkerRow } from "./state.js";

export type WorkerControlAction = "resume" | "restart" | "pause" | "stop";

/** The CLI and operator portal submit the exact same durable worker requests. */
export function requestWorkerControl(store: ServerStore, action: WorkerControlAction, worker: string,
  actor: string, at: string, fresh = false): WorkerRow & { cancelled_restart?: true } {
  if (action === "restart") return store.requestRestart(worker, fresh, actor, at);
  return store.setDesired(worker, action === "resume" ? "running" : action === "pause" ? "paused" : "stopped",
    actor, at, action === "resume");
}
