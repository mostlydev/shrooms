import { claimOpenSummary, resolveCliSessionPath } from "../session-store.js";
import type { Runtime } from "./runtime.js";

const itemsPerGroup = 4;

export function compactOpenItems(items: string[]): string {
  const shown = items.slice(0, itemsPerGroup);
  const remaining = items.length - shown.length;
  return remaining > 0 ? `${shown.join(", ")}, +${remaining}` : shown.join(", ");
}

/** Managed workers can rejoin after their server restarts without resuming the room. */
export function detectsIdleResume(env = process.env): boolean {
  return !env.TT_SERVER_ENDPOINT && !env.TT_SERVER_TOKEN && !env.TT_SERVER_PROCESS_FILE;
}

export function reconfirmLabel(id: string, flagged?: boolean): string {
  return flagged ? `${id} (reconfirm)` : id;
}

export function openSummaryForCli(runtime: Runtime, agentId: string, roomId: string):
  { open_summary?: string; reconfirm_hint?: string } {
  const goals = runtime.commands.listGoals({ room_id: roomId }).map(goal =>
    reconfirmLabel(goal.goal_id, goal.needs_reconfirm));
  const blockers = runtime.commands.listBlockers({ room_id: roomId }).map(blocker => {
    const flags = [blocker.author_agent_id === agentId ? "yours" : "", blocker.needs_reconfirm ? "reconfirm" : ""].filter(Boolean);
    return flags.length ? `${blocker.blocker_id} (${flags.join(", ")})` : blocker.blocker_id;
  });
  const groups = [compactOpenItems(goals), compactOpenItems(blockers)].filter(Boolean);
  const open_summary = groups.length ? `Open: ${groups.join(" · ")}` : undefined;
  const pending = runtime.commands.getRoomReconfirmation(roomId);
  const commands = [
    pending.goals.length ? `tt goal confirm ${pending.goals.slice(0, itemsPerGroup).join(" ")}` : "",
    pending.blockers.length ? `tt blocker confirm ${pending.blockers.join(" ")}` : ""
  ].filter(Boolean);
  const reconfirm_hint = commands.length ? `Reconfirm or close: ${commands.join(" | ")}${pending.goals.length > itemsPerGroup ? " · tt goal list for the rest" : ""}` : undefined;
  // A new restart can flag exactly the same items as the previous one.
  const receipt = reconfirm_hint ? `${open_summary}\n${reconfirm_hint}\n${pending.restart_seq}` : open_summary;
  return claimOpenSummary(resolveCliSessionPath(), agentId, roomId, receipt)
    ? { open_summary, reconfirm_hint } : {};
}
