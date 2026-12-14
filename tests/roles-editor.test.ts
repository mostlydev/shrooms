import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import { ChatInputController, type ChatModalKey } from "../src/cli/chat-input.js";
import { createRolesEditor, renderRolesEditor, rolesEditorKey, rolesEditorDraft, rolesEditorDirty, rolesEditorRows, type RolesEditorState } from "../src/cli/roles-editor.js";
import { textWidth } from "../src/cli/chat-view.js";

function editor(): RolesEditorState {
  return createRolesEditor({ agents: ["claude:a", "codex:b"],
    assignments: [{ subject: "agent:codex:b", roles: ["implementer", "lint-czar"] }], userDefaults: {}, version: 2 });
}
function press(state: RolesEditorState, ...keys: ChatModalKey[]) {
  let current = state;
  let action;
  for (const key of keys) ({ state: current, action } = rolesEditorKey(current, key));
  return { state: current, action };
}

test("room harness and session rows are explicit; all-room defaults have a separate tab", () => {
  const state = editor();
  expect(rolesEditorRows(state).map(r => r.subject)).toEqual(["harness:claude", "harness:codex", "agent:codex:b"]);
  expect(state.columns).toContain("lint-czar");
  expect(rolesEditorRows(state)[2].source).toBe("agent");
  const defaults = press(state, "tab").state;
  expect(defaults.tab).toBe("defaults");
  expect(defaults.defaultRows.map(r => r.label)).toContain("grok");
  expect(renderRolesEditor(defaults, { color: false } as never)[0]).toContain("Harness defaults · all rooms");
});

test("many-to-many toggles stay draft until Enter, and dirty Esc confirms", () => {
  const { state, action } = press(editor(), "down", "down", "right", "right", "space", "enter");
  expect(action).toEqual({ kind: "apply", changes: [{ subject: "agent:codex:b", roles: ["implementer", "lint-czar", "reviewer"] }] });
  expect(rolesEditorDirty(state)).toBe(true);
  const confirm = press(state, "escape");
  expect(confirm.action).toEqual({ kind: "none" });
  expect(confirm.state.confirmDiscard).toBe(true);
  expect(press(confirm.state, "no").state.confirmDiscard).toBe(false);
  expect(press(confirm.state, "yes").action).toEqual({ kind: "cancel" });
  expect(press(editor(), "space", "space", "enter").action).toEqual({ kind: "apply", changes: [] });
});

test("default edits update inherited rows without creating exact-session overrides", () => {
  let state = press(editor(), "tab", "space").state; // Claude default no longer architect
  expect(state.rows[0].roles).toEqual([]);
  expect(rolesEditorDraft(state)).toEqual({ changes: [], defaults: { claude: [] } });
  state = press(state, "tab").state;
  expect(rolesEditorRows(state)[2].roles).toEqual(["implementer", "lint-czar"]);
  expect(state.rows[0].edited).toBe(false);
});

test("reset removes an override instead of saving equivalent explicit roles", () => {
  const state = createRolesEditor({ agents: ["codex:a"], assignments: [{ subject: "agent:codex:a", roles: ["reviewer"] }],
    userDefaults: { codex: ["tester"] }, version: 0 });
  const room = press(state, "down", "reset").state;
  expect(rolesEditorRows(room)[1].roles).toEqual(["tester"]);
  expect(rolesEditorDraft(room).changes).toEqual([{ subject: "agent:codex:a", roles: null }]);
  const defaults = press(state, "tab", "down", "reset").state;
  expect(rolesEditorDraft(defaults).defaults).toEqual({ codex: null });
});

test("preview/help Enter never applies; project editing is explicit and disabled in defaults", () => {
  expect(press(editor(), "edit").action).toEqual({ kind: "edit_role", name: "architect" });
  expect(press(editor(), "no").action).toEqual({ kind: "new_role" });
  expect(press(editor(), "instructions").action).toEqual({ kind: "edit_instructions" });
  expect(press(editor(), "preview", "enter").action).toEqual({ kind: "none" });
  expect(press(editor(), "help", "enter").action).toEqual({ kind: "none" });
  expect(press(editor(), "tab", "edit").state.notice).toContain("project-scoped");
});

test("fixed panel dimensions and definition/footer anchors survive navigation and changes", () => {
  const initial = editor();
  for (const [height, width] of [[18, 79], [22, 100], [13, 48]]) {
    const a = renderRolesEditor(initial, { color: true } as never, height, width);
    const changed = press(initial, "down", "right", "space").state;
    changed.notifications = ["codex:b +architect", "another room: grok:a -reviewer", "third agent"];
    const b = renderRolesEditor(changed, { color: true } as never, height, width);
    expect(a).toHaveLength(height); expect(b).toHaveLength(height);
    expect(a[height-1]).toContain("Space"); expect(b[height-1]).toContain("Space");
    expect(b[height-10]).toContain("implementer");
    expect([...a,...b].every(line => textWidth(line) <= width)).toBe(true);
  }
});

test("selection scrolls in both axes and wide/untrusted names stay inside the frame", () => {
  const state = createRolesEditor({ agents: Array.from({ length: 20 }, (_, i) => `codex:${i}`), assignments: [], userDefaults: {}, version: 0,
    nameOf: () => "界界界\n\u001b[2Jdisplay", definitions: [{ name: "security-auditor", text: "Verify.", source: "project" }] });
  const last = press(state, "up").state;
  const lines = renderRolesEditor(last, { color: false } as never, 18, 80);
  expect(lines.some(line => line.startsWith("›"))).toBe(true);
  expect(lines.every(line => textWidth(line) <= 80 && !line.includes("\n") && !line.includes("\u001b"))).toBe(true);
  expect(renderRolesEditor(last, { color: false } as never, 8, 30)).toHaveLength(8);
});

test("a modal swallows keys: nothing is submitted and the draft survives", async () => {
  const input = new PassThrough();
  const submitted: string[] = [];
  const keys: ChatModalKey[] = [];
  const controller = new ChatInputController({
    input, columns: 80, onChange: () => {}, onSubmit: (line) => submitted.push(line), onScroll: () => {},
    onBottom: () => {}, onQuit: () => {}, onClear: () => {}, complete: () => null
  });
  try {
    input.write("half typed");
    controller.setModal((key) => keys.push(key));
    input.write(" \r\u001b[B\u001b[C dq\r");
    input.write("\u001b");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(keys).toEqual(["space", "enter", "down", "right", "space", "default", "quit", "enter", "escape"]);
    controller.setModal(null);
    expect(controller.draft.line).toBe("half typed");
    expect(submitted).toEqual([]);
  } finally {
    controller.close();
  }
});

test("modal keys survive split escape sequences and pasted text is never a command", async () => {
  const input = new PassThrough();
  const keys: ChatModalKey[] = [];
  const controller = new ChatInputController({
    input, columns: 80, onChange: () => {}, onSubmit: () => {}, onScroll: () => {},
    onBottom: () => {}, onQuit: () => {}, onClear: () => {}, complete: () => null
  });
  try {
    controller.setModal((key) => keys.push(key));
    input.write("\u001b");
    input.write("[A");
    input.write("\u001b[200~d \rsecret");
    input.write(" more\r\u001b[2");
    input.write("01~");
    input.write("\u001b");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(keys).toEqual(["up", "escape"]);
  } finally {
    controller.close();
  }
});

test("the global next-unread key never changes or discards a roles draft", () => {
  const dirty = press(editor(), "down", "right", "space").state;
  expect(rolesEditorDirty(dirty)).toBe(true);
  const after = rolesEditorKey(dirty, "next_unread");
  expect(after.action).toEqual({ kind: "none" });
  expect(rolesEditorDraft(after.state)).toEqual(rolesEditorDraft(dirty));
});

test("Antigravity role defaults use one canonical editor row and reach short member IDs", () => {
  const state = createRolesEditor({ agents: ["agy:one", "agy:two"], version: 1,
    assignments: [{ subject: "agent:agy:one", roles: [] }], userDefaults: { agy: ["architect"] } });
  expect(state.defaultRows.filter(row => row.label === "agy" || row.label === "antigravity"))
    .toMatchObject([{ subject: "harness:antigravity", roles: ["architect"] }]);
  expect(rolesEditorRows(state).map(row => row.roles)).toEqual([["architect"], [], ["architect"]]);
});

test("room edits survive relaunch without altering an explicit session override", () => {
  let state = createRolesEditor({ agents: ["agy:one", "agy:two"], version: 1,
    assignments: [{ subject: "agent:agy:one", roles: ["reviewer"] }], userDefaults: { agy: ["architect"] } });
  state = press(state, "right", "space").state;
  const changes = rolesEditorDraft(state).changes!;
  expect(changes).toEqual([{ subject: "harness:antigravity", roles: ["architect", "implementer"] }]);
  expect(rolesEditorRows(state).map(row => row.roles)).toEqual([
    ["architect", "implementer"], ["reviewer"], ["architect", "implementer"]
  ]);
  state = createRolesEditor({ agents: ["agy:one", "agy:new"], version: 2, userDefaults: { agy: ["architect"] },
    assignments: [...changes.map(change => ({ ...change, roles: change.roles! })), { subject: "agent:agy:one", roles: ["reviewer"] }] });
  expect(rolesEditorRows(state).at(-1)).toMatchObject({ subject: "agent:agy:new", roles: ["architect", "implementer"], source: "room" });
  expect(rolesEditorDraft(press(state, "reset").state).changes).toEqual([{ subject: "harness:antigravity", roles: null }]);
  const resetSession = press(state, "down", "reset").state;
  expect(rolesEditorRows(resetSession)[1].roles).toEqual(["architect", "implementer"]);
  expect(rolesEditorDraft(resetSession).changes).toEqual([{ subject: "agent:agy:one", roles: null }]);
});

test("s reveals optional sessions and gone overrides remain until explicitly cleared", () => {
  const state = createRolesEditor({ agents: ["codex:live"], userDefaults: {}, version: 2,
    assignments: [{ subject: "agent:codex:gone", roles: ["reviewer"] }] });
  expect(rolesEditorRows(state).map(row => row.subject)).toEqual(["harness:codex", "agent:codex:gone"]);
  expect(rolesEditorRows(press(state, "sort").state).map(row => row.subject)).toEqual([
    "harness:codex", "agent:codex:live", "agent:codex:gone"
  ]);
  const gone = press(state, "down", "space").state;
  expect(gone.notice).toContain("Session is gone");
  expect(rolesEditorDraft(gone).changes).toEqual([]);
  expect(press(gone, "reset", "enter").action).toEqual({ kind: "apply", changes: [{ subject: "agent:codex:gone", roles: null }] });
});

test("an explicitly edited session stays reachable when optional sessions are hidden", () => {
  const state = createRolesEditor({ agents: ["claude:live"], userDefaults: {}, version: 0, assignments: [] });
  const staged = press(state, "sort", "down", "space", "sort").state;
  expect(rolesEditorRows(staged)[staged.row].subject).toBe("agent:claude:live");
  expect(rolesEditorDraft(staged).changes).toEqual([{ subject: "agent:claude:live", roles: [] }]);
  const reset = press(staged, "reset").state;
  expect(rolesEditorDraft(reset).changes).toEqual([]);
});

test("Visual Designer toggles by slug alongside custom roles on one session", () => {
  const state = editor();
  const col = state.columns.indexOf("visual-designer");
  expect(col).toBeGreaterThanOrEqual(0);
  const selected = { ...state, row: 2, col };
  const lines = renderRolesEditor(selected, { color: false } as never, 23, 80);
  expect(lines[1]).toContain("Visual Designer");
  expect(lines.join("\n")).toContain("visual hierarchy");
  expect(press(selected, "space", "enter").action).toEqual({ kind: "apply", changes: [
    { subject: "agent:codex:b", roles: ["implementer", "lint-czar", "visual-designer"] }
  ] });
  expect(press(selected, "space", "space", "enter").action).toEqual({ kind: "apply", changes: [] });
});
