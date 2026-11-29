import type { LaunchAgent } from "./workspace-launch.js";

export interface PreTrustResult {
  status: "trusted" | "not_available";
  detail: string;
}

/**
 * Marks a folder as trusted for a harness before a pane starts it there, so
 * the agent does not stop at a first-run trust prompt. Not available yet: the
 * per-harness marks land with #330, and this is the one call site to wire.
 */
export function preTrustFolder(_harness: LaunchAgent, _cwd: string): PreTrustResult {
  return { status: "not_available", detail: "Pre-trust is not available yet; answer a folder trust prompt in the pane yourself." };
}
