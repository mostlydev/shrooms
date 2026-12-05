import type { HoldReason } from "./state.js";

export type HoldKind = "transient" | "operator";

/** Transient startup holds that exhausted bounded retries; cleared with resume using the same session. */
const TRANSIENT_HOLDS: ReadonlySet<HoldReason> = new Set(["auth_check_failed", "start_timeout"]);
/** Holds the operator clears with resume, per docs/server.md. */
const RESUME_HOLDS: ReadonlySet<HoldReason> = new Set([
  "auth_required", "wrong_auth_mode", "auth_check_failed", "start_timeout",
  "deny_undelivered", "crash_loop", "executable_ready"
]);
/** Holds that need a new conversation. */
const FRESH_HOLDS: ReadonlySet<HoldReason> = new Set(["resume_failed", "bootstrap_failed"]);

/** Whether a hold came from exhausted transient startup retries or requires operator action. */
export function holdKind(reason: HoldReason): HoldKind {
  return TRANSIENT_HOLDS.has(reason) ? "transient" : "operator";
}

/** Action catalogue entry when a hold has a direct worker command. */
export function holdAction(reason: HoldReason): "worker.resume" | "worker.restart" | null {
  if (RESUME_HOLDS.has(reason)) return "worker.resume";
  if (FRESH_HOLDS.has(reason)) return "worker.restart";
  return null;
}

/** The command (or step) that clears a worker's hold. */
export function holdRemedy(workerId: string, reason: HoldReason): string {
  if (reason === "folder_missing") return "restore the folder; the server starts it again";
  if (RESUME_HOLDS.has(reason)) return `tt server resume ${workerId}`;
  if (FRESH_HOLDS.has(reason)) return `tt server restart ${workerId} --fresh`;
  return "tt server status";
}
