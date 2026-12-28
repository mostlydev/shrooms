import { isFromEarlierBoot } from "../process-utils.js";
import { compareStartOrder, type StartRank } from "./start-order.js";

/**
 * What stands between a worker that should run and a live conversation. It is
 * read from the server's own records, never from a client's request: after a
 * reboot nobody clicked anything, and there is still progress to show.
 */
export interface WorkerRecovery {
  phase: "queued" | "starting" | "retrying" | "blocked";
  /** When it entered this phase, where that was recorded. */
  since: string | null;
  /** The earliest next start; null when it is due now, already starting or blocked. */
  next_at: string | null;
  /** Workers the server starts before this one. */
  ahead: number;
  /** The conversation the next start opens: the saved one, a new one, or none while blocked without one. */
  conversation: "same" | "new" | "none";
  /** A hold, a retry's failure, or how the last run ended. Null for a first start. */
  cause: string | null;
  /** The safe way out of a hold; null when the server carries on by itself. */
  action: string | null;
}

export interface RecoveryInput {
  worker_id: string;
  desired: string;
  hold_reason: string | null;
  folder_missing: boolean;
  next_start_at: string | null;
  fresh_next: number;
  configured_session: string | null;
  created_at: string;
  generation: { state: string; session_id: string | null; started_at: string; ended_at: string | null;
    host_boot_id: string | null; exit_reason: string | null } | null;
  held_at: string | null;
  retry_cause: string | null;
  remedy: string | null;
  /** Its place among workers due at the same time, as the server ranks them. */
  rank: StartRank;
}

/** Recovery for every worker at once, since each one's place depends on the others. */
export function workerRecoveries(workers: readonly RecoveryInput[], hostBootId: string | null, now: number): Map<string, WorkerRecovery> {
  const found = new Map<string, WorkerRecovery>();
  for (const worker of workers) {
    if (worker.desired !== "running") continue;
    const generation = worker.generation;
    // Until the server runs again its last record still reads as live, but no process survived the reboot.
    const rebooted = generation?.ended_at === null && isFromEarlierBoot(generation.host_boot_id, hostBootId);
    const open = generation !== null && generation.ended_at === null && !rebooted;
    const blocked = worker.hold_reason ?? (worker.folder_missing && !open ? "folder_missing" : null);
    const starting = open && (generation.state === "starting" || generation.state === "retrying");
    if (!blocked && open && !starting) continue;
    const saved = !worker.fresh_next && Boolean(generation ? generation.session_id : worker.configured_session);
    const phase = blocked ? "blocked" : !starting ? "queued" : generation.state === "retrying" ? "retrying" : "starting";
    const due = worker.next_start_at && Date.parse(worker.next_start_at) > now ? worker.next_start_at : null;
    found.set(worker.worker_id, {
      phase,
      since: blocked ? worker.held_at
        : open ? generation.started_at : rebooted ? null : generation?.ended_at ?? worker.created_at,
      next_at: phase === "queued" || phase === "retrying" ? due : null,
      ahead: 0,
      conversation: saved ? "same" : blocked && !worker.fresh_next ? "none" : "new",
      cause: blocked ?? (phase === "retrying" ? worker.retry_cause : rebooted ? "host_rebooted" : generation?.exit_reason ?? null),
      action: blocked ? worker.remedy : null
    });
  }
  // The server starts one worker at a time: first the one already starting, then by due time, then in start order.
  const order = workers.filter((worker) => {
    const phase = found.get(worker.worker_id)?.phase;
    return phase !== undefined && phase !== "blocked";
  }).map((worker) => {
    const recovery = found.get(worker.worker_id)!;
    return { recovery, worker_id: worker.worker_id, rank: worker.rank,
      at: recovery.phase === "starting" ? -1 : recovery.next_at ? Date.parse(recovery.next_at) : 0 };
  }).sort((a, b) => a.at - b.at || compareStartOrder(a, b));
  order.forEach((entry, index) => { entry.recovery.ahead = entry.recovery.phase === "starting" ? 0 : index; });
  return found;
}

/** Status text for a worker on its way back. A hold is already named beside it. */
export function recoveryLabel(recovery: WorkerRecovery): string {
  if (recovery.phase === "queued") {
    return ` · waiting to start${recovery.ahead ? `, ${recovery.ahead} ahead` : ""}${recovery.cause === "host_rebooted" ? " after a reboot" : ""}`;
  }
  return recovery.phase === "retrying" ? ` · start failed${recovery.cause ? ` (${recovery.cause})` : ""}, trying again` : "";
}
