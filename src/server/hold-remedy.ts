import type { HoldReason } from "./state.js";

/** Holds the operator clears with resume, per docs/server.md. */
const RESUME_HOLDS: ReadonlySet<HoldReason> = new Set(["auth_required", "wrong_auth_mode", "deny_undelivered", "crash_loop", "executable_ready"]);
/** Holds that need a new conversation. */
const FRESH_HOLDS: ReadonlySet<HoldReason> = new Set(["resume_failed", "bootstrap_failed"]);

/** The command (or step) that clears a worker's hold. */
export function holdRemedy(workerId: string, reason: HoldReason): string {
  if (reason === "folder_missing") return "restore the folder; the server starts it again";
  if (RESUME_HOLDS.has(reason)) return `tt server resume ${workerId}`;
  if (FRESH_HOLDS.has(reason)) return `tt server restart ${workerId} --fresh`;
  return "tt server status";
}
