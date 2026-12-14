import { BUNDLED_ROLE_DEFAULTS, ROLE_PALETTE, canonicalRoleDefaults, canonicalRoleSubject, effectiveRoles, harnessOf, roleLabel, type RoleSubject, type RoomRoleAssignment } from "../roles.js";
import type { RoleDefinition } from "../role-definitions.js";
import type { RoleDraft } from "./role-draft.js";
import type { ChatModalKey } from "./chat-input.js";
import { sanitizeChatText, type ChatFormatContext } from "./chat-format.js";
import { textWidth, truncateStyled, wrapStyledLine } from "./chat-view.js";
import { highlightChatBody } from "./chat-highlight.js";
import { roleStyle, themeStyle } from "./theme.js";

export interface RolesEditorRow {
  subject: RoleSubject;
  label: string;
  agent_id: string;
  original: string[];
  roles: string[];
  source: string;
  edited: boolean;
  reset: boolean;
  optionalSession?: boolean;
  stale?: boolean;
}
export interface RolesEditorState {
  rows: RolesEditorRow[];
  defaultRows: RolesEditorRow[];
  columns: string[];
  definitions: RoleDefinition[];
  globalDefinitions: RoleDefinition[];
  originalDefinitions: RoleDefinition[];
  assignments: RoomRoleAssignment[];
  userDefaults: Record<string, string[]>;
  row: number;
  col: number;
  version: number;
  tab: "room" | "defaults";
  showSessions: boolean;
  view: "grid" | "preview" | "help" | "notifications";
  scroll: number;
  confirmDiscard: boolean;
  notice: string | null;
  draft: RoleDraft;
  notifications: string[];
  preview: string;
  rejectedText?: { key: string; text: string };
}
export type RolesEditorAction =
  | { kind: "none" }
  | { kind: "apply"; changes: NonNullable<RoleDraft["changes"]> }
  | { kind: "cancel" }
  | { kind: "edit_role"; name: string }
  | { kind: "new_role" }
  | { kind: "edit_instructions" }
  | { kind: "preview"; agent: string }
  | { kind: "undo" };

const same = (a: string[], b: string[]) => [...a].sort().join(",") === [...b].sort().join(",");
const clean = (text: string) => sanitizeChatText(text).replace(/\n/g, " ");

export function createRolesEditor(input: {
  agents: readonly string[];
  assignments: readonly RoomRoleAssignment[];
  userDefaults: Record<string, string[]>;
  version: number;
  definitions?: RoleDefinition[];
  globalDefinitions?: RoleDefinition[];
  nameOf?: (id: string) => string;
}): RolesEditorState {
  const definitions = input.definitions ?? Object.entries(ROLE_PALETTE).map(([name, text]) => ({ name, text, source: "bundled" as const }));
  const userDefaults = canonicalRoleDefaults(input.userDefaults);
  const live = new Set(input.agents);
  const counts = new Map<string, number>();
  for (const agent of live) {
    const harness = harnessOf(agent);
    counts.set(harness, (counts.get(harness) ?? 0) + 1);
  }
  const subjects = new Set(input.assignments.map(row => canonicalRoleSubject(row.subject)));
  const roomHarnesses = new Set([...counts.keys()]);
  const sessions = new Set(live);
  for (const subject of subjects) {
    if (subject.startsWith("harness:")) roomHarnesses.add(subject.slice(8));
    else sessions.add(subject.slice(6));
  }
  const makeRow = (subject: RoleSubject, agent: string, label: string): RolesEditorRow => {
    const { roles, source } = effectiveRoles(agent, input.assignments, userDefaults);
    return { subject, label, agent_id: agent, original: [...roles], roles: [...roles], source, edited: false, reset: false };
  };
  const rows = [
    ...[...roomHarnesses].map(harness => makeRow(`harness:${harness}`, `${harness}:`, harness)),
    ...[...sessions].map(agent => {
      const subject = `agent:${agent}` as const;
      const name = input.nameOf?.(agent) ?? agent;
      return { ...makeRow(subject, agent, name === agent ? agent : `${name} · ${agent}`),
        stale: !live.has(agent), optionalSession: !subjects.has(subject) && counts.get(harnessOf(agent)) === 1 };
    })
  ];
  const harnesses = [...new Set(["claude", "codex", "grok", "antigravity", "opencode", ...Object.keys(userDefaults)])];
  const defaultRows = harnesses.map((harness): RolesEditorRow => {
    const roles = userDefaults[harness] ?? BUNDLED_ROLE_DEFAULTS[harness] ?? [];
    return { subject: `harness:${harness}`, label: harness, agent_id: `${harness}:`, original: [...roles], roles: [...roles],
      source: userDefaults[harness] ? "user" : "bundled", edited: false, reset: false };
  });
  const state: RolesEditorState = { rows, defaultRows, definitions, originalDefinitions: definitions,
    globalDefinitions: input.globalDefinitions ?? definitions.filter(d => d.source !== "project"),
    assignments: [...input.assignments], userDefaults,
    columns: [], row: 0, col: 0, version: input.version, tab: "room", view: "grid", scroll: 0,
    showSessions: false, confirmDiscard: false, notice: null, draft: {}, notifications: [], preview: "" };
  return refreshRolesEditor(state);
}

export function rolesEditorRows(state: RolesEditorState): RolesEditorRow[] {
  return state.tab === "room"
    ? state.rows.filter(row => state.showSessions || !row.optionalSession || row.edited)
    : state.defaultRows;
}

/** Refresh inherited rows without turning a defaults change into a session override. */
export function refreshRolesEditor(state: RolesEditorState): RolesEditorState {
  const defaults = { ...state.userDefaults };
  for (const row of state.defaultRows) {
    if (!row.edited) continue;
    if (row.reset) delete defaults[harnessOf(row.agent_id)];
    else defaults[harnessOf(row.agent_id)] = row.roles;
  }
  const staged = new Map<RoleSubject, string[]>();
  for (const row of state.assignments) {
    const subject = canonicalRoleSubject(row.subject);
    if (row.subject === subject || !staged.has(subject)) staged.set(subject, row.roles);
  }
  for (const row of state.rows) if (row.edited) {
    if (row.reset) staged.delete(row.subject);
    else staged.set(row.subject, row.roles);
  }
  const assignments = [...staged].map(([subject, roles]) => ({ subject, roles }));
  const rows = state.rows.map(row => {
    if (row.edited && !row.reset) return row;
    if (row.stale && row.reset) return { ...row, roles: [], source: "none" };
    const effective = effectiveRoles(row.agent_id, assignments, defaults);
    return { ...row, roles: [...effective.roles], source: effective.source };
  });
  const definitions = state.tab === "room" ? state.definitions : state.globalDefinitions;
  const visibleRows = rolesEditorRows({ ...state, rows });
  const names = definitions.map(d => d.name);
  const extra = [...new Set(visibleRows.flatMap(row => row.roles))].filter(name => !names.includes(name)).sort();
  const columns = [...names, ...extra];
  return { ...state, rows, columns, row: Math.min(state.row, Math.max(0, visibleRows.length - 1)),
    col: Math.min(state.col, Math.max(0, columns.length - 1)) };
}

export function rolesEditorChanges(state: RolesEditorState): NonNullable<RoleDraft["changes"]> {
  return state.rows.filter(row => row.edited && (!row.reset || state.assignments.some(a => canonicalRoleSubject(a.subject) === row.subject)))
    .map(row => ({ subject: row.subject, roles: row.reset ? null : [...row.roles] }));
}
export function rolesEditorDraft(state: RolesEditorState): RoleDraft {
  const defaults: NonNullable<RoleDraft["defaults"]> = {};
  for (const row of state.defaultRows) if (row.edited && ((row.reset ? state.userDefaults[harnessOf(row.agent_id)] !== undefined : !same(row.roles, row.original)))) {
    defaults[harnessOf(row.agent_id)] = row.reset ? null : [...row.roles];
  }
  const draft = { ...state.draft };
  if (!Object.keys(draft.definitions ?? {}).length) delete draft.definitions;
  return { ...draft, changes: rolesEditorChanges(state), ...(Object.keys(defaults).length ? { defaults } : {}) };
}
export function rolesEditorDirty(state: RolesEditorState): boolean {
  const draft = rolesEditorDraft(state);
  return Boolean(state.rejectedText || draft.changes?.length || Object.keys(draft.defaults ?? {}).length ||
    Object.keys(draft.definitions ?? {}).length || draft.sharedInstructions !== undefined);
}

export function rolesEditorKey(state: RolesEditorState, key: ChatModalKey): { state: RolesEditorState; action: RolesEditorAction } {
  const none = (next: RolesEditorState = state) => ({ state: next, action: { kind: "none" } as RolesEditorAction });
  if (state.confirmDiscard) {
    if (key === "yes") return { state, action: { kind: "cancel" } };
    return none({ ...state, confirmDiscard: false, notice: null });
  }
  if (state.view !== "grid") {
    if (["escape", "preview", "help", "quit", "notifications"].includes(key)) return none({ ...state, view: "grid", scroll: 0 });
    if (key === "up" || key === "page_up") return none({ ...state, scroll: Math.max(0, state.scroll - (key === "up" ? 1 : 5)) });
    if (key === "down" || key === "page_down") return none({ ...state, scroll: state.scroll + (key === "down" ? 1 : 5) });
    return none();
  }
  let next = { ...state, notice: null } as RolesEditorState;
  const rows = rolesEditorRows(state);
  switch (key) {
    case "up": case "down":
      return none({ ...next, row: rows.length ? (state.row + (key === "up" ? -1 : 1) + rows.length) % rows.length : 0 });
    case "left": case "right":
      return none({ ...next, col: state.columns.length ? (state.col + (key === "left" ? -1 : 1) + state.columns.length) % state.columns.length : 0 });
    case "tab": case "default":
      return none(refreshRolesEditor({ ...next, tab: state.tab === "room" ? "defaults" : "room", row: 0, col: 0 }));
    case "sort": {
      if (state.tab !== "room") return none();
      const visible = rolesEditorRows({ ...next, showSessions: !state.showSessions });
      const row = visible.findIndex(item => item.subject === rows[state.row]?.subject);
      return none(refreshRolesEditor({ ...next, showSessions: !state.showSessions, row: Math.max(0, row) }));
    }
    case "space": case "reset": {
      const target = rows[state.row];
      const role = state.columns[state.col];
      if (!target || (key === "space" && !role)) return none();
      if (state.tab === "room" && key === "reset" && !target.edited &&
          !state.assignments.some(row => canonicalRoleSubject(row.subject) === target.subject)) return none();
      if (target.stale && key === "space") return none({ ...next, notice: "Session is gone. Press r to remove its override." });
      // An inherited project-specific role may be displayed in defaults only
      // because it was previously configured. Don't silently remove it.
      const updated = { ...target, edited: true, reset: key === "reset",
        roles: key === "reset" ? [...(BUNDLED_ROLE_DEFAULTS[harnessOf(target.agent_id)] ?? [])]
          : target.roles.includes(role) ? target.roles.filter(r => r !== role) : [...target.roles, role] };
      if (state.tab === "room") {
        if (key === "space") {
          const baseline = refreshRolesEditor({ ...state, rows: state.rows.map(row =>
            row.subject === target.subject ? { ...row, edited: false, reset: false } : row) })
            .rows.find(row => row.subject === target.subject);
          if (baseline && same(updated.roles, baseline.roles)) updated.edited = false;
        }
        next = { ...next, rows: state.rows.map(row => row.subject === target.subject ? updated : row) };
      } else {
        if (key === "space" && same(updated.roles, target.original)) updated.edited = false;
        next = { ...next, defaultRows: state.defaultRows.map(row => row.subject === target.subject ? updated : row) };
      }
      return none(refreshRolesEditor(next));
    }
    case "enter": return state.rejectedText ? none({ ...next, notice: "Correct the rejected editor text first, or u discards the draft." }) : { state: next, action: { kind: "apply", changes: rolesEditorChanges(state) } };
    case "escape": case "quit":
      return rolesEditorDirty(state) ? none({ ...next, confirmDiscard: true }) : { state: next, action: { kind: "cancel" } };
    case "undo": return { state: next, action: { kind: "undo" } };
    case "notifications": return none({ ...next, view: "notifications", scroll: 0 });
    case "help": return none({ ...next, view: "help", scroll: 0 });
    case "preview": {
      const agent = rows[state.row];
      if (agent?.stale) return none({ ...next, notice: "Session is gone. Press r to remove its override." });
      return agent ? { state: { ...next, view: "preview", scroll: 0 }, action: { kind: "preview", agent: agent.agent_id } } : none();
    }
    case "edit": case "instructions": case "no":
      if (state.tab === "defaults") return none({ ...next, notice: "Definitions are project-scoped. Tab returns to this room; user definitions: tt instructions edit --user." });
      if (key === "instructions") return { state: next, action: { kind: "edit_instructions" } };
      if (key === "no") return { state: next, action: { kind: "new_role" } };
      return state.columns[state.col] ? { state: next, action: { kind: "edit_role", name: state.columns[state.col] } } : none();
    default: return none();
  }
}

const HELP = [
  "Arrow keys select an agent/harness and role. Space toggles membership.",
  "Enter applies the entire draft, including changes in both tabs.",
  "Tab switches This room / Harness defaults (all rooms).",
  "Room rows survive relaunch. Session rows apply to one session only.",
  "s shows or hides optional live session rows. Gone rows are stale overrides.",
  "r clears the selected override or restores bundled defaults.",
  "e edits the selected role definition; n creates one; i edits project instructions.",
  "The external editor uses $VISUAL, $EDITOR, or vi. Save and exit to return to the draft.",
  "p previews instructions; v lists all notifications; u undoes the whole draft; Esc/q closes (confirms if dirty).",
  "Project definitions override user definitions, which override bundled definitions.",
  "Room/session assignments override harness defaults. Only affected agents are notified.",
  "Roles describe responsibility; assigning one never grants the stick."
];

/** A fixed-height panel: navigation and draft changes never move its regions. */
export function renderRolesEditor(state: RolesEditorState, context: ChatFormatContext, maxLines = 22, maxColumns = 80): string[] {
  const height = Math.max(1, maxLines), width = Math.max(1, maxColumns);
  const paint = (code: string, text: string) => context.color ? `\u001b[${code}m${text}\u001b[0m` : text;
  const highlight = (line: string) => highlightChatBody(sanitizeChatText(line), {
    paint, color_mode: context.color_mode
  });
  const fit = (text: string, size: number) => truncateStyled(text, size) + " ".repeat(Math.max(0, size - textWidth(text)));
  const lines = Array<string>(height).fill("");
  const set = (row: number, text: string) => { if (row >= 0 && row < height) lines[row] = truncateStyled(text, width); };
  const scope = state.tab === "room" ? "This room" : "Harness defaults · all rooms";
  set(0, paint("1", `Roles v${state.version} · ${scope}`) + paint("2", rolesEditorDirty(state) ? " · unsaved" : " · saved"));
  if (height < 13 || width < 48) {
    set(Math.min(1, height - 1), "Enlarge terminal to edit roles. Esc closes; draft preserved.");
    return lines;
  }
  if (state.view !== "grid") {
    const body = (state.view === "help" ? HELP.join("\n\n") : state.view === "notifications" ? "On apply · affected agents\n\n" + (state.notifications.join("\n") || "No agent notifications.") : state.preview || "No instructions to preview.");
    const wrapped = body.split("\n").flatMap(line => wrapStyledLine(highlight(line), width));
    const capacity = height - 3;
    const start = Math.min(state.scroll, Math.max(0, wrapped.length - capacity));
    wrapped.slice(start, start + capacity).forEach((line, i) => set(i + 1, line));
    set(height - 1, paint("2", "↑↓ / PgUp/PgDn scroll · Esc / p back"));
    return lines;
  }
  const rows = rolesEditorRows(state);
  const nameWidth = 22, colWidth = 18;
  const count = Math.max(1, Math.floor((width - nameWidth - 1) / colWidth));
  const first = Math.max(0, Math.min(state.col - count + 1, state.columns.length - count));
  const columns = state.columns.slice(first, first + count);
  set(1, fit(first ? "‹ Agents / roles" : state.tab === "room" ? "Agents / roles" : "Harness / roles", nameWidth) + columns.map((name, i) =>
    fit(paint(`${roleStyle(first + i, context.color_mode)}${first + i === state.col ? ";1;4" : ""}`, roleLabel(name)), colWidth)).join("") + (first + count < state.columns.length ? "›" : ""));
  const gridRows = height - 12;
  const top = Math.max(0, Math.min(state.row - gridRows + 1, rows.length - gridRows));
  rows.slice(top, top + gridRows).forEach((row, i) => {
    const marks = columns.map((role, j) => {
      const on = row.roles.includes(role), before = row.original.includes(role);
      const mark = on === before ? on ? "●" : "·" : on ? "+●" : "−·";
      const code = state.row === top + i && state.col === first + j
        ? `${themeStyle("selection", context.color_mode, true)};${themeStyle("selectionText", context.color_mode)}`
        : roleStyle(first + j, context.color_mode);
      return fit(paint(code, ` ${mark} `), colWidth);
    }).join("");
    const identity = row.agent_id.slice(row.agent_id.indexOf(":") + 1);
    const display = row.label === row.agent_id ? harnessOf(row.agent_id) : row.label.split(" · ")[0];
    const suffix = state.tab === "defaults" ? "" : row.stale ? ` ${clean(identity).slice(-5)} gone`
      : row.subject.startsWith("harness:") ? " room" : ` ${clean(identity).slice(-6)}`;
    const name = truncateStyled(clean(display), Math.max(1, nameWidth - 3 - textWidth(suffix))) + paint("2", suffix);
    set(2 + i, fit(`${state.row === top + i ? "›" : " "} ${name}`, nameWidth) + marks);
  });
  if (!rows.length) set(2, paint("2", "No room assignments or live agents. Tab edits harness defaults."));
  const selected = rows[state.row];
  const role = state.columns[state.col];
  const defs = state.tab === "room" ? state.definitions : state.globalDefinitions;
  const definition = defs.find(d => d.name === role);
  const defTop = height - 10;
  set(defTop, paint("1", clean(role ? roleLabel(role) : "No roles")) + paint("2", definition ? ` · ${definition.source}` : ""));
  const body = definition?.text || "No definition. In This room, e adds a project definition.";
  body.split("\n").flatMap(line => wrapStyledLine(highlight(line), width)).slice(0, 2)
    .forEach((line, i) => set(defTop + 1 + i, line));
  const notesTop = height - 6;
  const selectedScope = state.tab === "defaults" ? "all rooms" : selected?.stale ? "gone · r removes"
    : selected?.subject.startsWith("harness:") ? "this room" : "session only";
  set(notesTop, paint("2", selected ? `${selectedScope} · ${clean(selected.label)} · ${selected.reset ? "clear (draft)" : selected.edited ? "override (draft)" : selected.source}` : "No changes"));
  const notes = state.notifications;
  notes.slice(0, notes.length > 2 ? 1 : 2).forEach((line, i) => set(notesTop + 1 + i, clean(line)));
  if (notes.length > 2) set(notesTop + 2, paint("2", `… ${notes.length - 1} more · v lists all notifications`));
  if (rolesEditorDirty(state) && !notes.length) set(notesTop + 1, paint("2", "No agent's effective instructions change."));
  set(height - 2, state.confirmDiscard ? paint("33", "Discard this draft? y/N") : clean(state.notice ?? ""));
  set(height - 1, paint("2", "Space toggle · Enter apply · Tab scope · s sessions · ? help"));
  return lines;
}
