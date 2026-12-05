import { reconfirmLabel } from "./open-summary.js";
import type { ChatModalKey } from "./chat-input.js";
import { sanitizeChatText, type ChatFormatContext } from "./chat-format.js";
import { formatRelativeTime } from "./output.js";
import { staleLabel } from "../server/hold-remedy.js";
import { roomStateLabel, setGoalRollupLabel, setKeeperLabel, setStatusSummaryLine, stickLabel, type SetStatusRoom, type SetStatusView } from "./set-status.js";
import { agentStyle, paintStyle, themeStyle } from "./theme.js";

// Chat's `/set` panel: a saved-set picker, then one selectable row per room
// of the set's live view. Pure: chat.ts feeds keys in and draws the lines.

export type SetPanel =
  | { mode: "pick"; sets: Array<{ name: string; rooms: number }>; selected: number; notice: string | null }
  | { mode: "view"; view: SetStatusView; selected: number; notice: string | null; picked: boolean; goalsView?: boolean; goalSelected?: number };

export type SetPanelAction =
  | { kind: "none" }
  | { kind: "close" }
  | { kind: "back" }
  | { kind: "show"; name: string }
  /** Switch by id; `path` reopens it when the room has closed since. */
  | { kind: "room"; id: string; path: string }
  | { kind: "go"; path: string };

/** Where Enter on a room row goes: a known room by id, an unopened folder by its path, a missing folder nowhere. */
export function setRoomTarget(room: SetStatusRoom): SetPanelAction {
  if (room.state === "open" && room.room_id) return { kind: "room", id: room.room_id, path: room.canonical_path };
  if (!room.folder_exists) return { kind: "none" };
  if (room.state === "down" && room.room_id) return { kind: "room", id: room.room_id, path: room.canonical_path };
  return { kind: "go", path: room.canonical_path };
}

/** Swap in a fresh view, keeping the selection on a row that still exists. */
export function refreshSetPanelView(panel: Extract<SetPanel, { mode: "view" }>, view: SetStatusView | null): void {
  if (!view) {
    panel.notice = `Saved set ${panel.view.set} no longer exists.`;
    return;
  }
  panel.view = view;
  panel.selected = Math.max(0, Math.min(panel.selected, view.rooms.length - 1));
  if (panel.goalsView) {
    if (view.set_goals.length === 0) {
      panel.goalsView = false;
      panel.goalSelected = 0;
    } else {
      panel.goalSelected = Math.max(0, Math.min(panel.goalSelected ?? 0, view.set_goals.length - 1));
    }
  }
}

/** Toggle the scrollable set-goals view inside `/set` with `g` when open set goals exist. */
export function setPanelText(panel: SetPanel, text: string): boolean {
  if (panel.mode !== "view") return false;
  if (text !== "g" && text !== "G") return false;
  if (!panel.goalsView && panel.view.set_goals.length === 0) return false;
  panel.notice = null;
  panel.goalsView = !panel.goalsView;
  panel.goalSelected = Math.max(0, Math.min(panel.goalSelected ?? 0, panel.view.set_goals.length - 1));
  return true;
}

export function setPanelKey(panel: SetPanel, key: ChatModalKey): SetPanelAction {
  panel.notice = null;
  if (panel.mode === "view" && panel.goalsView) {
    const goalCount = panel.view.set_goals.length;
    if (key === "escape") {
      panel.goalsView = false;
      return { kind: "none" };
    }
    if (key === "up" || key === "down" || key === "page_up" || key === "page_down") {
      const delta = key === "up" ? -1 : key === "down" ? 1 : key === "page_up" ? -10 : 10;
      panel.goalSelected = Math.max(0, Math.min(goalCount - 1, (panel.goalSelected ?? 0) + delta));
    }
    return { kind: "none" };
  }
  const count = panel.mode === "pick" ? panel.sets.length : panel.view.rooms.length;
  if (key === "escape") return panel.mode === "view" && panel.picked ? { kind: "back" } : { kind: "close" };
  if (key === "up" || key === "down" || key === "page_up" || key === "page_down") {
    const delta = key === "up" ? -1 : key === "down" ? 1 : key === "page_up" ? -10 : 10;
    panel.selected = Math.max(0, Math.min(count - 1, panel.selected + delta));
    return { kind: "none" };
  }
  if (key !== "enter" || count === 0) return { kind: "none" };
  if (panel.mode === "pick") return { kind: "show", name: panel.sets[panel.selected].name };
  const room = panel.view.rooms[panel.selected];
  if (!room) return { kind: "none" };
  const target = setRoomTarget(room);
  if (target.kind === "none") panel.notice = `${room.canonical_path} is missing on disk.`;
  return target;
}

const count = (n: number, singular: string, many = `${singular}s`) => `${n} ${n === 1 ? singular : many}`;

function selectedRow(context: ChatFormatContext, label: string): string {
  return paintStyle(context.color,
    `1;${themeStyle("selection", context.color_mode, true)};${themeStyle("selectionText", context.color_mode)}`, label);
}

/** Below this width a held worker's fix moves to its own line and counts lead each row. */
const NARROW_COLUMNS = 80;

function roomLines(room: SetStatusRoom, selected: boolean, width: number, context: ChatFormatContext): string[] {
  const warn = (text: string) => paintStyle(context.color, themeStyle("warn", context.color_mode), text);
  const muted = (text: string) => paintStyle(context.color, themeStyle("muted", context.color_mode), text);
  const agent = (id: string) => paintStyle(context.color, agentStyle(id, context.color_mode), sanitizeChatText(id));
  // Agents only, as in the summary line; an operator's own console is not an agent.
  const live = room.members.filter((member) => member.live && member.kind === "agent").length;
  const held = room.workers?.filter((worker) => worker.hold_reason).length ?? 0;
  const stale = room.workers?.filter((worker) => worker.stale).length ?? 0;
  const missing = room.workers?.filter((worker) => worker.folder_missing).length ?? 0;
  // What needs the operator comes first, so a narrow row keeps it.
  const parts = [
    roomStateLabel(room),
    ...(held ? [`${held} held`] : []),
    ...(stale ? [`${stale} stale`] : []),
    ...(missing ? [`${missing} folder missing`] : []),
    ...(room.blockers.length ? [count(room.blockers.length, "blocker")] : []),
    ...(room.goals.length ? [count(room.goals.length, "goal")] : []),
    ...(room.state === "open" ? [`stick ${sanitizeChatText(stickLabel(room))}`, `${live} live`] : []),
    ...(room.workers?.length ? [count(room.workers.length, "worker")] : [])
  ];
  const label = `${selected ? "›" : " "} ${room.position + 1}. ${sanitizeChatText(room.name)} · ${parts.join(" · ")}`;
  const lines = [selected ? selectedRow(context, label) : held || room.blockers.length ? warn(label) : label];
  if (selected) {
    if (room.members.length) {
      lines.push(`     members: ${room.members.map((member) =>
        `${agent(member.agent_id)} (${member.kind === "console" ? "console" : sanitizeChatText(member.harness ?? "?")}, ${member.live ? "live" : member.process_liveness === "gone" ? "gone" : "inactive"})`).join(", ")}`);
    }
    for (const goal of room.goals) {
      lines.push(`     ${reconfirmLabel(goal.goal_id, goal.needs_reconfirm)}${goal.set_goal_id ? ` → ${goal.set_goal_id}` : ""} · ${sanitizeChatText(goal.brief).replace(/\s+/g, " ")}`);
    }
    for (const blocker of room.blockers) lines.push(warn(`     ${reconfirmLabel(blocker.blocker_id, blocker.needs_reconfirm)} · ${sanitizeChatText(blocker.body).replace(/\s+/g, " ")}`));
  }
  for (const worker of room.workers ?? []) {
    if (!worker.hold_reason && !worker.stale) {
      if (selected) lines.push(`     ${sanitizeChatText(worker.worker_id)} (${worker.harness}) · ${sanitizeChatText(worker.state)}`);
      continue;
    }
    // The original hold stays visible beside a missing folder or a stale state.
    const extras = [...(worker.folder_missing ? ["folder missing"] : []),
      ...(worker.stale_reason && worker.stale_reason !== "folder_missing" ? [`stale: ${staleLabel(worker.stale_reason, worker.hold_boot_count)}`] : [])];
    const heldLine = `     ! ${sanitizeChatText(worker.worker_id)} (${worker.harness}) ${worker.hold_reason ? `held: ${worker.hold_reason}` : sanitizeChatText(worker.state)}` +
      extras.map((extra) => ` · ${extra}`).join("");
    const fix = `→ ${sanitizeChatText(worker.remedy ?? "tt server status")}`;
    if (width < NARROW_COLUMNS) lines.push(warn(heldLine), warn(`       ${fix}`));
    else lines.push(warn(`${heldLine} ${fix}`));
  }
  if (selected) lines.push(muted(`     ${sanitizeChatText(room.canonical_path)}`));
  return lines;
}

export function renderSetPanel(panel: SetPanel, height: number, width: number, context: ChatFormatContext): string[] {
  const muted = (text: string) => paintStyle(context.color, themeStyle("muted", context.color_mode), text);
  const warn = (text: string) => paintStyle(context.color, themeStyle("warn", context.color_mode), text);
  const accent = (text: string) => paintStyle(context.color, themeStyle("accent", context.color_mode), text);
  if (panel.mode === "pick") {
    const footer = panel.notice ? warn(sanitizeChatText(panel.notice)) : muted("↑↓ select · Enter show · Esc close");
    const capacity = Math.max(1, height - 2);
    const start = Math.max(0, Math.min(panel.selected - capacity + 1, panel.sets.length - capacity));
    const rows = panel.sets.slice(start, start + capacity).map((set, index) => {
      const selected = start + index === panel.selected;
      const label = `${selected ? "›" : " "} ${sanitizeChatText(set.name)} · ${count(set.rooms, "room")}`;
      return selected ? selectedRow(context, label) : label;
    });
    return [accent(`Saved sets · ${panel.sets.length}`), ...rows, footer].slice(-height);
  }
  const view = panel.view;
  if (panel.goalsView) {
    const goalHeader = accent(`Set ${sanitizeChatText(view.set)} · Set goals (${view.set_goals.length} open)`);
    const goalFooter = panel.notice ? warn(sanitizeChatText(panel.notice)) : muted("↑↓ select · g/Esc back to rooms");
    const selectedGoal = Math.max(0, Math.min(panel.goalSelected ?? 0, view.set_goals.length - 1));
    const body: string[] = [];
    let selectedStart = 0;
    let selectedEnd = 0;
    view.set_goals.forEach((goal, index) => {
      const isSelected = index === selectedGoal;
      const rollup = setGoalRollupLabel(goal.rollup, width < NARROW_COLUMNS);
      const brief = sanitizeChatText(goal.brief).replace(/\s+/g, " ").trim();
      const rowLabel = `${isSelected ? "›" : " "} ${goal.goal_id} · ${rollup} · ${brief}`;
      const lines = [isSelected ? selectedRow(context, rowLabel) : rowLabel];
      if (isSelected) {
        lines.push(muted(`   done when: ${sanitizeChatText(goal.completion_criterion).replace(/\s+/g, " ").trim()}`));
        for (const child of goal.rollup.children) {
          const outside = child.in_set ? "" : ", room no longer in set";
          const childBrief = sanitizeChatText(child.brief).replace(/\s+/g, " ").trim();
          lines.push(`   ${sanitizeChatText(child.room_name)} ${child.goal_id} (${child.status}${outside}) · ${childBrief}`);
        }
      }
      if (isSelected) { selectedStart = body.length; selectedEnd = body.length + lines.length - 1; }
      body.push(...lines);
    });
    const capacity = Math.max(1, height - 2);
    const start = Math.min(selectedStart, Math.max(0, selectedEnd - capacity + 1));
    return [goalHeader, ...body.slice(start, start + capacity), goalFooter].slice(-height);
  }
  const goalsHint = view.set_goals.length > 0 ? " · g goals" : "";
  const footer = panel.notice ? warn(sanitizeChatText(panel.notice))
    : muted(`↑↓ select · Enter open room${goalsHint} · Esc ${panel.picked ? "back" : "close"}`);
  const header = accent(`Set ${sanitizeChatText(view.set)} · ${setStatusSummaryLine(view, width < NARROW_COLUMNS)}`);
  const keeperNeedsAttention = view.keeper
    ? view.keeper.status === "needs_renewal" || Boolean(view.keeper.keeper && !view.keeper.keeper.reachable)
    : false;
  const keeper = view.keeper ? [(keeperNeedsAttention ? warn : muted)(
    sanitizeChatText(setKeeperLabel(view.keeper, (iso) => formatRelativeTime(iso), width < NARROW_COLUMNS)))] : [];
  const problem = [...keeper, ...(view.workers_problem ? [warn(sanitizeChatText(view.workers_problem))] : [])];
  const available = Math.max(0, height - 2 - problem.length);
  // Reserve at least 60% of the viewport (minimum 3 rows when space allows) for rooms so open set goals never starve them.
  const maxGoalRows = view.set_goals.length === 0 ? 0
    : available <= 2 ? Math.max(0, available - 1)
    : Math.min(3, Math.max(1, available - Math.max(3, Math.ceil(available * 0.6))));
  const goalLines: string[] = [];
  if (maxGoalRows > 0) {
    if (view.set_goals.length <= maxGoalRows) {
      for (const goal of view.set_goals) {
        const rollup = setGoalRollupLabel(goal.rollup, width < NARROW_COLUMNS);
        const brief = sanitizeChatText(goal.brief).replace(/\s+/g, " ").trim();
        goalLines.push(`  ${accent(goal.goal_id)} · ${rollup} · ${brief}`);
      }
    } else if (maxGoalRows === 1) {
      goalLines.push(muted(`  ${view.set_goals.length} open set goals · g view all · rooms goal list --set ${sanitizeChatText(view.set)}`));
    } else {
      const shown = view.set_goals.slice(0, maxGoalRows - 1);
      for (const goal of shown) {
        const rollup = setGoalRollupLabel(goal.rollup, width < NARROW_COLUMNS);
        const brief = sanitizeChatText(goal.brief).replace(/\s+/g, " ").trim();
        goalLines.push(`  ${accent(goal.goal_id)} · ${rollup} · ${brief}`);
      }
      const hidden = view.set_goals.length - shown.length;
      goalLines.push(muted(`  +${hidden} more set ${hidden === 1 ? "goal" : "goals"} · g view all · rooms goal list --set ${sanitizeChatText(view.set)}`));
    }
  }
  const body: string[] = [];
  let selectedStart = 0;
  let selectedEnd = 0;
  view.rooms.forEach((room, index) => {
    const lines = roomLines(room, index === panel.selected, width, context);
    if (index === panel.selected) { selectedStart = body.length; selectedEnd = body.length + lines.length - 1; }
    body.push(...lines);
  });
  const capacity = Math.max(1, height - 2 - problem.length - goalLines.length);
  const start = Math.min(selectedStart, Math.max(0, selectedEnd - capacity + 1));
  return [header, ...problem, ...goalLines, ...body.slice(start, start + capacity), footer].slice(-height);
}
