import type { RoomBlocker, RoomGoal } from "../types.js";
import { formatChatTime, sanitizeChatText, type ChatFormatContext } from "./chat-format.js";
import { textWidth, truncateStyled, wrapStyledLine } from "./chat-view.js";
import { agentStyle, paintStyle, themeStyle } from "./theme.js";

// The /goals panel: a transient menu above the composer, like /blockers. It
// never prints into the transcript; Esc removes it. Every change it makes goes
// through the goal service, so other consoles see the same room events.

export const CLOSED_GROUP = "closed";
export type GoalStatus = RoomGoal["status"];

export interface GoalsPanel {
  goals: RoomGoal[];
  blockers: RoomBlocker[];
  /** Whether closed goals are listed under their group row. */
  expanded: boolean;
  /** A goal id, or CLOSED_GROUP for the group row. Kept across refreshes. */
  selected: string;
  reading: boolean;
  offset: number;
  /** Waiting for d / f / w to close the selected goal. */
  choosing: boolean;
  /** The result of the last add or edit, shown until the next key. */
  notice?: string;
}

export type GoalsPanelRow =
  | { kind: "goal"; goal: RoomGoal }
  | { kind: "group"; count: number; expanded: boolean };

const STATUS_GLYPH: Record<GoalStatus, string> = { open: "○", done: "✓", failed: "✗", withdrawn: "–" };
export const GOALS_LEGEND = "○ open · ✓ done · ✗ failed · – withdrawn";
const GOALS_LEGEND_COMPACT = "○open ✓done ✗failed –withdrawn";
const DRAWER_MIN_ROWS = 8;
const DRAWER_MAX_ROWS = 16;

/**
 * The drawer's height while it is open. It depends only on the space the chat
 * gives panels, never on which goal is selected or how long its text is, so
 * moving, opening a goal and live edits never move the drawer's edge. It takes
 * half that space, between 8 and 16 rows, leaving the rest to the transcript;
 * a terminal with less than 8 rows of panel space gives the drawer all of it.
 */
export function goalsDrawerHeight(budget: number): number {
  const space = Math.max(1, Math.floor(budget));
  return space <= DRAWER_MIN_ROWS ? space : Math.min(DRAWER_MAX_ROWS, Math.max(DRAWER_MIN_ROWS, Math.floor(space / 2)));
}

export function goalStatusGlyph(status: GoalStatus): string {
  return STATUS_GLYPH[status];
}

function statusStyle(status: GoalStatus, context: ChatFormatContext): string {
  const mode = context.color_mode;
  if (status === "done") return `2;${themeStyle("ok", mode)}`;
  if (status === "failed") return themeStyle("error", mode);
  if (status === "withdrawn") return `2;${themeStyle("muted", mode)}`;
  return themeStyle("accent", mode);
}

export function createGoalsPanel(goals: RoomGoal[], blockers: RoomBlocker[], expanded = false): GoalsPanel {
  const panel: GoalsPanel = { goals, blockers, expanded, selected: "", reading: false, offset: 0, choosing: false };
  const first = goalsPanelRows(panel)[0];
  panel.selected = first ? rowKey(first) : "";
  return panel;
}

export function goalsPanelRows(panel: Pick<GoalsPanel, "goals" | "expanded">): GoalsPanelRow[] {
  const open = panel.goals.filter(goal => goal.status === "open");
  const closed = panel.goals.filter(goal => goal.status !== "open");
  const rows: GoalsPanelRow[] = open.map(goal => ({ kind: "goal", goal }));
  if (closed.length) {
    rows.push({ kind: "group", count: closed.length, expanded: panel.expanded });
    if (panel.expanded) rows.push(...closed.map(goal => ({ kind: "goal" as const, goal })));
  }
  return rows;
}

function rowKey(row: GoalsPanelRow): string {
  return row.kind === "group" ? CLOSED_GROUP : row.goal.goal_id;
}

function selectedIndex(panel: GoalsPanel, rows = goalsPanelRows(panel)): number {
  return Math.max(0, rows.findIndex(row => rowKey(row) === panel.selected));
}

export function selectedGoal(panel: GoalsPanel): RoomGoal | undefined {
  return panel.goals.find(goal => goal.goal_id === panel.selected);
}

export function moveGoalsSelection(panel: GoalsPanel, delta: number): void {
  const rows = goalsPanelRows(panel);
  if (!rows.length) return;
  const index = Math.max(0, Math.min(rows.length - 1, selectedIndex(panel, rows) + delta));
  panel.selected = rowKey(rows[index]);
  panel.offset = 0;
}

export function selectGoal(panel: GoalsPanel, goalId: string): void {
  const goal = panel.goals.find(item => item.goal_id === goalId);
  if (!goal) return;
  if (goal.status !== "open") panel.expanded = true;
  panel.selected = goalId;
  panel.offset = 0;
}

/** Collapsing the group while a closed goal is selected moves to the group row. */
export function setClosedExpanded(panel: GoalsPanel, expanded: boolean): void {
  panel.expanded = expanded;
  if (!expanded && selectedGoal(panel)?.status !== "open" && panel.selected !== CLOSED_GROUP &&
    panel.goals.some(goal => goal.status !== "open")) panel.selected = CLOSED_GROUP;
}

/**
 * Take fresh goals from the room. The selection follows its goal id; if that
 * goal is gone or now hidden, the nearest row at the same position is chosen.
 */
export function refreshGoalsPanel(panel: GoalsPanel, goals: RoomGoal[], blockers: RoomBlocker[]): void {
  const before = selectedIndex(panel);
  panel.goals = goals;
  panel.blockers = blockers;
  const rows = goalsPanelRows(panel);
  if (rows.some(row => rowKey(row) === panel.selected)) return;
  panel.reading = false;
  panel.choosing = false;
  panel.offset = 0;
  panel.selected = rows.length ? rowKey(rows[Math.min(before, rows.length - 1)]) : "";
}

/** Explicit pull request links, and bare #N references that may or may not be PRs. */
export function goalReferences(texts: Array<string | null | undefined>): { links: string[]; mentions: string[] } {
  const links = new Set<string>();
  const mentions = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g)) links.add(match[0]);
    const withoutUrls = text.replace(/https?:\/\/\S+/g, " ");
    for (const match of withoutUrls.matchAll(/(?:^|[^\w&/#])#(\d{1,6})\b/g)) mentions.add(`#${match[1]}`);
  }
  return { links: [...links], mentions: [...mentions] };
}

function oneLine(text: string): string {
  return sanitizeChatText(text).replace(/\s+/g, " ").trim();
}

function hintLine(panel: GoalsPanel, width: number): string {
  const goal = selectedGoal(panel);
  if (panel.choosing && goal) return `Close ${goal.goal_id} as: d done · f failed · w withdrawn · Esc cancel`;
  const actions = goal?.status === "open" ? ["e edit", "c close"] : [];
  if (panel.reading) {
    const full = ["↑↓ scroll", ...actions, "Esc back"].join(" · ");
    return textWidth(full) <= width ? full : [...actions, "Esc back"].join(" · ");
  }
  const enter = panel.selected === CLOSED_GROUP ? (panel.expanded ? "Enter hide closed" : "Enter show closed") : "Enter read";
  const forms = [
    ["↑↓ move", enter, "a add", ...actions, "Esc close"],
    [enter, "a add", ...actions, "Esc"],
    ["a add", ...actions, "Esc"]
  ].map(parts => parts.join(" · "));
  return forms.find(form => textWidth(form) <= width) ?? forms.at(-1)!;
}

function dim(context: ChatFormatContext, text: string): string {
  return context.color ? `\u001b[2m${text}\u001b[0m` : text;
}

function goalRowLabel(goal: RoomGoal, width: number, context: ChatFormatContext, selected: boolean): string {
  const marker = selected ? "›" : " ";
  const glyph = STATUS_GLYPH[goal.status];
  const prefix = `${marker} ${goal.goal_id} ${glyph} `;
  const brief = (goal.dependency_id ? goal.dependency_id + " · " : "") + oneLine(goal.brief);
  const room = Math.max(1, width - textWidth(prefix));
  const shown = textWidth(brief) > room ? `${truncateStyled(brief, Math.max(0, room - 1))}…` : brief;
  if (selected) {
    return paintStyle(context.color,
      `1;${themeStyle("selection", context.color_mode, true)};${themeStyle("selectionText", context.color_mode)}`,
      `${prefix}${shown}`);
  }
  const status = paintStyle(context.color, statusStyle(goal.status, context), glyph);
  const body = goal.status === "open" ? shown : dim(context, shown);
  return `${marker} ${goal.goal_id} ${status} ${body}`;
}

/** The reader's full text for the selected goal, wrapped to width. */
export function goalReaderLines(panel: GoalsPanel, width: number, context: ChatFormatContext): string[] {
  const goal = selectedGoal(panel);
  if (!goal) return [];
  const name = (id: string) => paintStyle(context.color, agentStyle(id, context.color_mode), sanitizeChatText(context.name_of(id)));
  const status = paintStyle(context.color, statusStyle(goal.status, context), `${STATUS_GLYPH[goal.status]} ${goal.status}`);
  const lines = [`${goal.goal_id} ${status} · set by ${name(goal.created_by)} · ${formatChatTime(goal.created_at, context.now)}`
    + (goal.set_goal_id ? ` · → ${goal.set_goal_id}` : "")];
  const section = (label: string, text: string) => {
    lines.push(dim(context, label));
    for (const line of sanitizeChatText(text).split("\n")) lines.push(...wrapStyledLine(line, width));
  };
  section("Brief", goal.brief);
  section("Done when", goal.completion_criterion);
  if (goal.status !== "open") {
    section(`Closed ${goal.status}${goal.closed_by ? ` by ${sanitizeChatText(context.name_of(goal.closed_by))}` : ""}` +
      (goal.closed_at ? ` · ${formatChatTime(goal.closed_at, context.now)}` : ""), goal.evidence ?? "");
  }
  const linked = panel.blockers.filter(blocker => blocker.goal_id === goal.goal_id);
  if (linked.length) {
    lines.push(dim(context, "Blockers"));
    for (const blocker of linked) {
      const state = blocker.resolution_event_seq !== null ? "resolved" : blocker.closed_at ? "withdrawn" : "open";
      lines.push(truncateStyled(`${blocker.blocker_id} (${state}) · ${oneLine(blocker.body)}`, width));
    }
  }
  const { links, mentions } = goalReferences([goal.brief, goal.completion_criterion, goal.evidence]);
  if (links.length) {
    // Links wrap rather than truncate, so every character stays readable.
    lines.push(dim(context, "Pull requests"));
    for (const link of links) lines.push(...wrapStyledLine(link, width));
  }
  if (mentions.length) {
    lines.push(...wrapStyledLine(`${dim(context, "Mentions (not verified as PRs):")} ${mentions.join(" ")}`, width));
  }
  return lines;
}

/**
 * The drawer's top edge: a faint labelled rule, like the composer's room rule.
 * Both views draw it in the same row, so switching between the list and a
 * goal reads as the drawer changing view rather than closing.
 */
export function goalsPanelRule(title: string, width: number, context: ChatFormatContext, ...details: string[]): string {
  const label = [...details.map(detail => `${title}${detail}`), title].find(text => textWidth(`─ ${text} ─`) <= width) ?? title;
  const shown = textWidth(`─ ${label} ─`) <= width ? label : `${truncateStyled(label, Math.max(0, width - 5))}…`;
  return truncateStyled(dim(context, `─ ${shown} ${"─".repeat(Math.max(0, width - textWidth(shown) - 3))}`), width);
}

function readerTitle(panel: GoalsPanel): string {
  const goal = selectedGoal(panel);
  return goal ? `${goal.goal_id} · ${STATUS_GLYPH[goal.status]} ${goal.status} · details` : "Goal details";
}

/** The reader's page within the drawer, for the chat's panel budget. */
export function goalReaderPage(panel: GoalsPanel, budget: number, width: number, context: ChatFormatContext) {
  const body = goalReaderLines(panel, width, context);
  // One row is the drawer's top rule and one is the key hint.
  const pageSize = Math.max(1, goalsDrawerHeight(budget) - 2);
  const start = Math.max(0, Math.min(panel.offset, body.length - pageSize));
  const end = Math.min(body.length, start + pageSize);
  return { start, end, pageSize, total: body.length, lines: body.slice(start, end) };
}

function renderGoalsReader(panel: GoalsPanel, budget: number, width: number, context: ChatFormatContext): string[] {
  const page = goalReaderPage(panel, budget, width, context);
  const range = page.total > page.pageSize ? ` · ${page.start + 1}–${page.end}/${page.total}` : "";
  return [goalsPanelRule(readerTitle(panel), width, context), ...page.lines.map(line => truncateStyled(line, width)),
    dim(context, truncateStyled(hintLine(panel, width) + range, width))];
}

function renderGoalsList(panel: GoalsPanel, height: number, width: number, context: ChatFormatContext): string[] {
  const rows = goalsPanelRows(panel);
  const open = panel.goals.filter(goal => goal.status === "open").length;
  const menu = [goalsPanelRule(`Goals · ${open} open`, width, context, ` · ${GOALS_LEGEND}`, ` · ${GOALS_LEGEND_COMPACT}`)];
  if (!rows.length) {
    menu.push("  No goals in this room yet.");
  } else {
    const capacity = Math.max(1, height - 2 - (panel.notice ? 1 : 0));
    const index = selectedIndex(panel, rows);
    const start = Math.max(0, Math.min(index - capacity + 1, rows.length - capacity));
    rows.slice(start, start + capacity).forEach(row => {
      const selected = rowKey(row) === panel.selected;
      if (row.kind === "group") {
        const label = `${selected ? "›" : " "} ${row.expanded ? "▾" : "▸"} ${row.count} closed`;
        menu.push(selected ? paintStyle(context.color,
          `1;${themeStyle("selection", context.color_mode, true)};${themeStyle("selectionText", context.color_mode)}`, label)
          : dim(context, label));
      } else {
        menu.push(goalRowLabel(row.goal, width, context, selected));
      }
    });
  }
  if (panel.notice) menu.push(panel.notice.startsWith("!") ? paintStyle(context.color, themeStyle("error", context.color_mode), panel.notice) : panel.notice);
  menu.push(dim(context, hintLine(panel, width)));
  return menu.map(line => truncateStyled(line, width));
}

/**
 * Both views fill the same fixed drawer height (see goalsDrawerHeight), padded
 * above the hint row, so the top rule stays in one row while the drawer is open.
 */
export function renderGoalsPanel(panel: GoalsPanel, budget: number, width: number, context: ChatFormatContext): string[] {
  const height = goalsDrawerHeight(budget);
  const view = panel.reading ? renderGoalsReader(panel, budget, width, context) : renderGoalsList(panel, height, width, context);
  if (view.length >= height) return view.slice(0, height - 1).concat(view[view.length - 1]);
  return [...view.slice(0, -1), ...Array.from({ length: height - view.length }, () => ""), view[view.length - 1]];
}

// The editor text keeps each field between two marker lines that carry a
// random tag, so any text a goal already holds (Markdown headings, lines that
// look like markers) comes back unchanged. Text above the first marker is help.
export interface GoalEditorDocument { text: string; tag: string }

function goalMarkers(tag: string) {
  return { brief: `=== brief ${tag} ===`, criterion: `=== done when ${tag} ===`, end: `=== end ${tag} ===` };
}

export function goalEditorTemplate(goal?: Pick<RoomGoal, "goal_id" | "brief" | "completion_criterion">,
  tag = Math.random().toString(36).slice(2, 8)): GoalEditorDocument {
  const marker = goalMarkers(tag);
  const text = [
    goal ? `Editing ${goal.goal_id}. Save and quit to apply; quit without saving to keep it.`
      : "New room goal. Save and quit to add it; leave the brief empty to cancel.",
    "Write the brief and the completion criterion between the marker lines; keep the marker lines.",
    "",
    marker.brief,
    goal?.brief ?? "",
    marker.criterion,
    goal?.completion_criterion ?? "",
    marker.end,
    ""
  ].join("\n");
  return { text, tag };
}

/** Reads the fields back; throws if a marker line was removed or repeated. */
export function parseGoalEditorText(document: GoalEditorDocument, edited: string): { brief: string; completion_criterion: string } {
  const marker = goalMarkers(document.tag);
  // Split on \n only: a field written with CRLF keeps its \r bytes.
  const lines = edited.split("\n");
  const at = (line: string) => {
    const found = lines.flatMap((text, index) => text.trim() === line ? [index] : []);
    if (found.length !== 1) throw new Error("Keep each marker line exactly once; nothing was changed");
    return found[0];
  };
  const brief = at(marker.brief), criterion = at(marker.criterion), end = at(marker.end);
  if (!(brief < criterion && criterion < end)) throw new Error("Keep the marker lines in their order; nothing was changed");
  return {
    brief: lines.slice(brief + 1, criterion).join("\n").trim(),
    completion_criterion: lines.slice(criterion + 1, end).join("\n").trim()
  };
}

/**
 * The fields an editor session changed, compared with the text it opened.
 * An untouched field is left out, so the goal keeps its stored bytes.
 */
export function goalEditorChanges(document: GoalEditorDocument, edited: string): { brief?: string; completion_criterion?: string } {
  const before = parseGoalEditorText(document, document.text);
  const after = parseGoalEditorText(document, edited);
  // An editor may rewrite line endings; that alone is not an edit.
  const same = (a: string, b: string) => a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");
  return {
    ...(same(after.brief, before.brief) ? {} : { brief: after.brief }),
    ...(same(after.completion_criterion, before.completion_criterion) ? {} : { completion_criterion: after.completion_criterion })
  };
}
