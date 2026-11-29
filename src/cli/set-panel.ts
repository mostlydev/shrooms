import type { ChatModalKey } from "./chat-input.js";
import { sanitizeChatText, type ChatFormatContext } from "./chat-format.js";
import { roomStateLabel, setGoalRollupLabel, setStatusSummaryLine, stickLabel, type SetStatusRoom, type SetStatusView } from "./set-status.js";
import { agentStyle, paintStyle, themeStyle } from "./theme.js";

// Chat's `/set` panel: a saved-set picker, then one selectable row per room
// of the set's live view. Pure: chat.ts feeds keys in and draws the lines.

export type SetPanel =
  | { mode: "pick"; sets: Array<{ name: string; rooms: number }>; selected: number; notice: string | null }
  | { mode: "view"; view: SetStatusView; selected: number; notice: string | null; picked: boolean };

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
}

export function setPanelKey(panel: SetPanel, key: ChatModalKey): SetPanelAction {
  const count = panel.mode === "pick" ? panel.sets.length : panel.view.rooms.length;
  panel.notice = null;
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
  // What needs the operator comes first, so a narrow row keeps it.
  const parts = [
    roomStateLabel(room),
    ...(held ? [`${held} held`] : []),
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
      lines.push(`     ${goal.goal_id}${goal.set_goal_id ? ` → ${goal.set_goal_id}` : ""} · ${sanitizeChatText(goal.brief).replace(/\s+/g, " ")}`);
    }
    for (const blocker of room.blockers) lines.push(warn(`     ${blocker.blocker_id} · ${sanitizeChatText(blocker.body).replace(/\s+/g, " ")}`));
  }
  for (const worker of room.workers ?? []) {
    if (!worker.hold_reason) {
      if (selected) lines.push(`     ${sanitizeChatText(worker.worker_id)} (${worker.harness}) · ${sanitizeChatText(worker.state)}`);
      continue;
    }
    const heldLine = `     ! ${sanitizeChatText(worker.worker_id)} (${worker.harness}) held: ${worker.hold_reason}`;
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
  const footer = panel.notice ? warn(sanitizeChatText(panel.notice))
    : panel.mode === "pick" ? muted("↑↓ select · Enter show · Esc close")
    : muted(`↑↓ select · Enter open room · Esc ${panel.picked ? "back" : "close"}`);
  if (panel.mode === "pick") {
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
  const header = accent(`Set ${sanitizeChatText(view.set)} · ${setStatusSummaryLine(view, width < NARROW_COLUMNS)}`);
  const problem = view.workers_problem ? [warn(sanitizeChatText(view.workers_problem))] : [];
  const maxGoalLines = Math.max(0, height - 3 - problem.length);
  const goalLines = view.set_goals.slice(0, maxGoalLines).map((goal) => {
    const rollup = setGoalRollupLabel(goal.rollup, width < NARROW_COLUMNS);
    const brief = sanitizeChatText(goal.brief).replace(/\s+/g, " ").trim();
    return `  ${accent(goal.goal_id)} · ${rollup} · ${brief}`;
  });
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
