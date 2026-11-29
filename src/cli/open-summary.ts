import { claimOpenSummary, resolveCliSessionPath } from "../session-store.js";
import type { Runtime } from "./runtime.js";

const itemsPerGroup = 4;

export function compactOpenItems(items: string[]): string {
  const shown = items.slice(0, itemsPerGroup);
  const remaining = items.length - shown.length;
  return remaining > 0 ? `${shown.join(", ")}, +${remaining}` : shown.join(", ");
}

export function openSummaryForCli(runtime: Runtime, agentId: string, roomId: string): string | undefined {
  const goals = runtime.commands.listGoals({ room_id: roomId }).map(goal => goal.goal_id);
  const blockers = runtime.commands.listBlockers({ room_id: roomId }).map(blocker =>
    blocker.author_agent_id === agentId ? `${blocker.blocker_id} (yours)` : blocker.blocker_id);
  const groups = [compactOpenItems(goals), compactOpenItems(blockers)].filter(Boolean);
  const summary = groups.length ? `Open: ${groups.join(" · ")}` : undefined;
  return claimOpenSummary(resolveCliSessionPath(), agentId, roomId, summary);
}
