import type { TurnErrorInfo } from "./adapter.js";
import type { HoldReason } from "./state.js";

export type HoldKind = "transient" | "operator";

/** Transient startup holds that exhausted bounded retries; cleared with resume using the same session. */
const TRANSIENT_HOLDS: ReadonlySet<HoldReason> = new Set(["auth_check_failed", "start_timeout"]);
/** Holds the operator clears with resume, per docs/server.md. */
const RESUME_HOLDS: ReadonlySet<HoldReason> = new Set([
  "auth_required", "wrong_auth_mode", "provider_exhausted", "auth_check_failed", "start_timeout",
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

/** Authentication must be repaired before taking another worker action. */
export function isAuthHold(reason: HoldReason | null | undefined): reason is "auth_required" | "wrong_auth_mode" {
  return reason === "auth_required" || reason === "wrong_auth_mode";
}

/** Repair steps in order. A sign-in changes the credentials, not the worker's hold. */
export function holdRemedy(workerId: string, reason: HoldReason, harness?: string): string {
  if (isAuthHold(reason)) {
    const resumeAfterSignIn = `; after signing in, run tt server resume ${workerId}`;
    let signIn: string;
    if (reason === "auth_required") {
      signIn = harness === "claude" ? "sign in to claude with your subscription (claude, then /login)"
        : harness === "antigravity" ? "sign in to antigravity with a Google account"
        : `sign in to ${harness ?? "the harness"} in the worker's profile`;
    } else {
      signIn = harness === "claude" ? "sign in to claude with a subscription (not an API key or another provider)"
        : harness === "opencode" ? "sign in to opencode with a supported subscription OAuth model"
        : harness ? `sign in to ${harness} with a supported subscription` : "sign in with a supported subscription auth mode";
    }
    return signIn + resumeAfterSignIn;
  }
  if (reason === "provider_exhausted") {
    return `restore ${harness ?? "provider"} usage/quota availability, then run tt server resume ${workerId} (does not replay uncertain inputs)`;
  }
  if (reason === "keeper_superseded") {
    return `This keeper alias is now kept by another session. Nothing to do, or run tt server stop ${workerId} to remove this worker.`;
  }
  if (reason === "folder_missing") return "restore the folder; the server starts it again";
  if (RESUME_HOLDS.has(reason)) return `tt server resume ${workerId}`;
  if (FRESH_HOLDS.has(reason)) return `tt server restart ${workerId} --fresh`;
  return "tt server status";
}

/** Concise sanitized display label for a failed ACP session/prompt turn, separate from liveness. */
export function formatTurnErrorLabel(error: Pick<TurnErrorInfo, "kind" | "code">): string {
  const kind = error.kind === "provider_exhausted" ? "provider exhausted"
    : error.kind === "rate_limited" ? "rate limited"
      : error.kind === "auth_required" ? "authentication required"
        : "request rejected";
  return error.code !== null ? `${kind} (code ${error.code})` : kind;
}

/** A held worker counts as stale once it has stayed held across this many server startups. */
export const STALE_HOLD_BOOT_COUNT = 2;

/**
 * Why a worker looks abandoned, most concrete first: its folder is gone, then
 * it is held with no open room for its folder, then it has stayed held across
 * STALE_HOLD_BOOT_COUNT startups. Nothing here removes a worker.
 */
export type StaleReason = "folder_missing" | "room_missing" | "held_across_restarts";

/**
 * The one stale reason that applies, in that precedence. `roomOpen` is null
 * when the room database was not consulted, so room_missing is never guessed.
 */
export function staleReason(worker: { hold_reason: HoldReason | null; folder_missing: boolean; hold_boot_count: number },
  roomOpen: boolean | null = null): StaleReason | null {
  if (worker.folder_missing) return "folder_missing";
  if (!worker.hold_reason) return null;
  if (roomOpen === false) return "room_missing";
  return worker.hold_boot_count >= STALE_HOLD_BOOT_COUNT ? "held_across_restarts" : null;
}

/** A short label for a stale reason, as status lines show it. */
export function staleLabel(reason: StaleReason, holdBootCount = STALE_HOLD_BOOT_COUNT): string {
  if (reason === "folder_missing") return "folder missing";
  if (reason === "room_missing") return "no open room";
  return `held across ${holdBootCount} restarts`;
}

/** Removing a worker is never the only choice offered, and a running one is stopped first. */
export function removeRemedy(workerId: string, desired: "running" | "paused" | "stopped"): string {
  return desired === "stopped" ? `tt server remove ${workerId}`
    : `tt server stop ${workerId}, then tt server remove ${workerId}`;
}

/**
 * What clears a stale worker, with removal as the alternative. `next`, when
 * given, is a more specific fix for its hold (for example a start remedy).
 */
export function staleRemedy(workerId: string, reason: StaleReason, hold: HoldReason | null,
  desired: "running" | "paused" | "stopped", next?: string, harness?: string): string {
  const remove = `or remove it: ${removeRemedy(workerId, desired)}`;
  const fix = isAuthHold(hold) ? holdRemedy(workerId, hold, harness)
    : next ?? (hold && hold !== "folder_missing" ? holdRemedy(workerId, hold, harness) : `tt server resume ${workerId}`);
  return reason === "folder_missing" ? `restore the folder, then ${fix}; ${remove}` : `${fix}; ${remove}`;
}
