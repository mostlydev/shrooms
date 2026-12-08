import stringWidth from "string-width";
import { describe, expect, test } from "vitest";
import {
  CLOSED_GROUP, GOALS_LEGEND, createGoalsPanel, goalReaderPage, goalsDrawerHeight, goalEditorChanges, goalEditorTemplate, goalReaderLines, goalReferences, goalsPanelRows,
  moveGoalsSelection, parseGoalEditorText, refreshGoalsPanel, renderGoalsPanel, selectGoal, selectedGoal, setClosedExpanded
} from "../src/cli/goals-panel.js";
import type { ChatFormatContext } from "../src/cli/chat-format.js";
import type { RoomBlocker, RoomGoal } from "../src/types.js";

// Story G37: an operator browses, reads, adds, edits and closes room goals
// from tt chat, at any terminal width and without color.

const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
const context = (color: boolean): ChatFormatContext => ({ self_agent_id: "human:op", name_of: id => id.split(":")[0],
  color, show_turn_events: false, now: new Date("2026-12-08T12:00:00Z") });

function goal(id: number, status: RoomGoal["status"], brief: string, extra: Partial<RoomGoal> = {}): RoomGoal {
  return {
    goal_id: `G${id}`, room_id: "room", set_goal_id: null, brief, completion_criterion: `Criterion for G${id}`,
    created_by: "codex:manager", created_at: "2026-12-08T10:00:00Z", status,
    evidence: status === "open" ? null : `Evidence for G${id}`, closed_by: status === "open" ? null : "human:op",
    closed_at: status === "open" ? null : "2026-12-08T11:00:00Z", closure_event_seq: status === "open" ? null : id, ...extra
  };
}

const goals = [
  goal(1, "done", "Ship the footer fix"),
  goal(2, "open", "Make roles survive restarts and new joins across every harness that joins the room"),
  goal(3, "failed", "Try the old launcher"),
  goal(4, "open", "Add the goals panel"),
  goal(5, "withdrawn", "Rename the portal")
];
const blockers: RoomBlocker[] = [{ blocker_id: "B1", goal_id: "G4", room_id: "room", author_agent_id: "claude:a",
  body: "May we change the /goals command?", created_at: "2026-12-08T10:00:00Z", closed_at: null,
  closed_by_agent_id: null, withdrawal_reason: null, resolution_event_seq: null }];

describe("goals panel list", () => {
  test("lists open goals first and collapses closed goals under one row", () => {
    const panel = createGoalsPanel(goals, blockers);
    expect(goalsPanelRows(panel).map(row => row.kind === "group" ? `group:${row.count}` : row.goal.goal_id))
      .toEqual(["G2", "G4", "group:3"]);
    expect(panel.selected).toBe("G2");
    setClosedExpanded(panel, true);
    expect(goalsPanelRows(panel).map(row => row.kind === "group" ? "group" : row.goal.goal_id))
      .toEqual(["G2", "G4", "group", "G1", "G3", "G5"]);
  });

  test.each([60, 80, 120])("fits %i columns with glyphs, legend and a visible selection", (columns) => {
    const width = columns - 1;
    const panel = createGoalsPanel(goals, blockers, true);
    const lines = renderGoalsPanel(panel, 20, width, context(true));
    for (const line of lines) expect(stringWidth(plain(line))).toBeLessThanOrEqual(width);
    const text = lines.map(plain);
    expect(text[0]).toMatch(/^─ Goals · 2 open .*─$/);
    expect(stringWidth(text[0])).toBe(width);
    expect(text.some(line => line.startsWith("› G2 ○ Make roles"))).toBe(true);
    expect(text.some(line => line.includes("G1 ✓ Ship the footer fix"))).toBe(true);
    expect(text.some(line => line.includes("G3 ✗ Try the old launcher"))).toBe(true);
    expect(text.some(line => line.includes("G5 – Rename the portal"))).toBe(true);
    expect(text.some(line => line.includes("▾ 3 closed"))).toBe(true);
    // The selected row uses the shared selection colors.
    expect(lines.find(line => plain(line).startsWith("› G2"))).toContain("\u001b[1;48;");
    // The full legend sits in the rule where it fits; 60 columns keep a compact one.
    expect(text[0]).toContain(columns >= 80 ? GOALS_LEGEND : "○open ✓done ✗failed –withdrawn");
    expect(text.at(-1)).toContain("a add");
  });

  test("without color, status reads from glyphs and the legend alone", () => {
    const lines = renderGoalsPanel(createGoalsPanel(goals, blockers, true), 20, 99, context(false));
    expect(lines.join("\n")).not.toContain("\u001b[");
    expect(lines[0]).toBe(`─ Goals · 2 open · ${GOALS_LEGEND} ${"─".repeat(99 - stringWidth(`─ Goals · 2 open · ${GOALS_LEGEND} `))}`);
    expect(lines).toContain("  G3 ✗ Try the old launcher");
  });

  test("selection follows its goal across refreshes and closing", () => {
    const panel = createGoalsPanel(goals, blockers);
    moveGoalsSelection(panel, 1);
    expect(panel.selected).toBe("G4");
    refreshGoalsPanel(panel, [goal(6, "open", "A new goal"), ...goals], blockers);
    expect(panel.selected).toBe("G4");
    // G4 closes elsewhere while collapsed: the row at the same place is chosen.
    refreshGoalsPanel(panel, goals.map(item => item.goal_id === "G4" ? goal(4, "done", "Add the goals panel") : item), blockers);
    expect(panel.selected).toBe(CLOSED_GROUP);
    moveGoalsSelection(panel, 5);
    expect(panel.selected).toBe(CLOSED_GROUP);
  });

  test("collapsing the closed group moves a hidden selection onto the group", () => {
    const panel = createGoalsPanel(goals, blockers, true);
    moveGoalsSelection(panel, 3);
    expect(selectedGoal(panel)?.goal_id).toBe("G1");
    setClosedExpanded(panel, false);
    expect(panel.selected).toBe(CLOSED_GROUP);
  });
});

describe("goals drawer edge", () => {
  test.each([60, 80, 120])("keeps a labelled top rule in the same row for the list and the reader at %i columns", (columns) => {
    const width = columns - 1;
    for (const color of [true, false]) {
      const panel = createGoalsPanel(goals, blockers);
      const list = renderGoalsPanel(panel, 12, width, context(color));
      panel.reading = true;
      const reader = renderGoalsPanel(panel, 12, width, context(color));
      expect(plain(list[0])).toMatch(/^─ Goals · 2 open\b.* ─+$/);
      expect(plain(reader[0])).toMatch(/^─ G2 · ○ open · details ─+$/);
      for (const rule of [list[0], reader[0]]) expect(stringWidth(plain(rule))).toBe(width);
      // The rule is faint, like the composer's room rule; without color it is plain text.
      if (color) expect(reader[0].startsWith("\u001b[2m")).toBe(true);
      else expect(reader[0]).not.toContain("\u001b[");
      // Both views share one height, so the rule does not move between them.
      expect(reader.length).toBe(list.length);
      expect(reader.length).toBeLessThanOrEqual(12);
      panel.reading = false;
      expect(renderGoalsPanel(panel, 12, width, context(color))[0]).toBe(list[0]);
    }
  });

  test("the drawer height depends only on the space chat gives it", () => {
    expect([3, 8, 12, 25, 40, 60].map(goalsDrawerHeight)).toEqual([3, 8, 8, 12, 16, 16]);
    for (const budget of [3, 8, 25, 40]) {
      expect(goalsDrawerHeight(budget)).toBeLessThanOrEqual(budget);
      // At least half of a roomy panel budget stays with the transcript.
      if (budget > 16) expect(goalsDrawerHeight(budget)).toBeLessThanOrEqual(budget / 2);
    }
  });

  test("selecting, opening and live-editing goals of any length never moves the drawer edge", () => {
    const long = goal(2, "open", Array.from({ length: 60 }, (_, i) => `Sentence ${i + 1} of a very long brief.`).join(" "));
    const panel = createGoalsPanel([goal(1, "open", "Short"), long], []);
    const height = (budget = 25) => renderGoalsPanel(panel, budget, 79, context(false)).length;
    const drawer = goalsDrawerHeight(25);
    expect(height()).toBe(drawer);
    moveGoalsSelection(panel, 1);
    expect(panel.selected).toBe("G2");
    expect(height()).toBe(drawer);
    panel.reading = true;
    expect(height()).toBe(drawer);
    // The reader pages within that same height.
    expect(goalReaderPage(panel, 25, 79, context(false)).pageSize).toBe(drawer - 2);
    refreshGoalsPanel(panel, [goal(1, "open", "Short"), goal(2, "open", "Now short too")], []);
    expect(panel.reading).toBe(true);
    expect(height()).toBe(drawer);
    panel.reading = false;
    moveGoalsSelection(panel, -1);
    expect(height()).toBe(drawer);
    // Only the terminal's size changes it.
    expect(height(40)).toBe(goalsDrawerHeight(40));
  });

  test("without color the 60-column rule keeps the compact legend", () => {
    expect(renderGoalsPanel(createGoalsPanel(goals, blockers), 25, 59, context(false))[0])
      .toBe(`─ Goals · 2 open · ○open ✓done ✗failed –withdrawn ${"─".repeat(59 - stringWidth("─ Goals · 2 open · ○open ✓done ✗failed –withdrawn "))}`);
  });

  test("a very narrow drawer still shows a rule that names the view", () => {
    const panel = createGoalsPanel(goals, blockers);
    expect(plain(renderGoalsPanel(panel, 12, 20, context(false))[0])).toBe("─ Goals · 2 open ───");
    panel.reading = true;
    const rule = plain(renderGoalsPanel(panel, 12, 20, context(false))[0]);
    expect(rule.startsWith("─ G2 · ○ open")).toBe(true);
    expect(stringWidth(rule)).toBeLessThanOrEqual(20);
  });
});

describe("goal reader", () => {
  test("shows the full goal, its closure, linked blockers, PR links and unverified mentions", () => {
    const linked = goal(4, "done", "Add the goals panel (see #512)", {
      evidence: "Merged https://github.com/mostlydev/shrooms/pull/514 and fixed #37's notes; color #fff stays.",
      set_goal_id: "SG2"
    });
    const panel = createGoalsPanel([linked], blockers);
    expect(panel.selected).toBe(CLOSED_GROUP);
    selectGoal(panel, "G4");
    expect(panel.expanded).toBe(true);
    const text = goalReaderLines(panel, 59, context(false));
    expect(text[0]).toMatch(/^G4 ✓ done · set by codex · .* · → SG2$/);
    expect(text).toEqual(expect.arrayContaining(["Brief", "Add the goals panel (see #512)", "Done when", "Criterion for G4",
      "Blockers", "B1 (open) · May we change the /goals command?", "Pull requests", "https://github.com/mostlydev/shrooms/pull/514"]));
    expect(text.some(line => line.startsWith("Closed done by human"))).toBe(true);
    expect(text.at(-1)).toBe("Mentions (not verified as PRs): #512 #37");
    for (const line of text) expect(stringWidth(line)).toBeLessThanOrEqual(59);
  });

  test.each([60, 80, 120])("a long pull request URL stays complete at %i columns", (columns) => {
    const url = "https://github.com/a-rather-long-organisation-name/an-even-longer-repository-name-for-tests/pull/513";
    const panel = createGoalsPanel([goal(1, "done", "Ship it", { evidence: `Merged ${url}` })], []);
    selectGoal(panel, "G1");
    const text = goalReaderLines(panel, columns - 1, context(false));
    const start = text.indexOf("Pull requests") + 1;
    const rows = text.slice(start, start + Math.ceil(url.length / (columns - 1)));
    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(columns - 1);
    expect(rows.join("")).toBe(url);
  });

  test("bare #N text is only a mention; URLs and anchors are not", () => {
    expect(goalReferences(["See #12 and https://example.com/a#34", "issue#56 #78", null])).toEqual({ links: [], mentions: ["#12", "#78"] });
  });
});

describe("goal editor text", () => {
  const tricky = goal(2, "open", "Update guide\n# Existing heading\nKeep the body\n# Done when\nExample text\n=== brief old ===",
    { completion_criterion: "# Brief\nThe guide builds\n\n## Checks\n- links work" });

  test("saving unchanged returns every field exactly, headings and marker-like lines included", () => {
    const document = goalEditorTemplate(tricky);
    expect(document.text).toContain("Editing G2.");
    expect(parseGoalEditorText(document, document.text)).toEqual({ brief: tricky.brief, completion_criterion: tricky.completion_criterion });
    const blank = goalEditorTemplate();
    expect(parseGoalEditorText(blank, blank.text)).toEqual({ brief: "", completion_criterion: "" });
  });

  test("editing one field leaves the other field untouched", () => {
    const document = goalEditorTemplate(tricky, "t1");
    const edited = document.text.replace("Keep the body", "Keep the whole body");
    expect(parseGoalEditorText(document, edited)).toEqual({
      brief: tricky.brief.replace("Keep the body", "Keep the whole body"), completion_criterion: tricky.completion_criterion });
    const criterion = document.text.replace("- links work", "- links and images work");
    expect(parseGoalEditorText(document, criterion)).toEqual({
      brief: tricky.brief, completion_criterion: tricky.completion_criterion.replace("links work", "links and images work") });
  });

  test("editing only the brief leaves a CRLF criterion's stored bytes alone", () => {
    const crlf = goal(3, "open", "Old brief", { completion_criterion: "Line one\r\nLine two\r\n\r\nLine four" });
    const document = goalEditorTemplate(crlf, "t3");
    expect(parseGoalEditorText(document, document.text).completion_criterion).toBe(crlf.completion_criterion);
    expect(goalEditorChanges(document, document.text)).toEqual({});
    expect(goalEditorChanges(document, document.text.replace("Old brief", "New brief"))).toEqual({ brief: "New brief" });
    // An editor that rewrites every line ending to CRLF still changes only what was edited.
    const rewritten = document.text.replace("Old brief", "New brief").replace(/\r?\n/g, "\r\n");
    expect(goalEditorChanges(document, rewritten)).toEqual({ brief: "New brief" });
    // So does an editor that rewrites every line ending to LF.
    const lf = document.text.replace(/\r\n/g, "\n");
    expect(goalEditorChanges(document, lf)).toEqual({});
    expect(goalEditorChanges(document, lf.replace("Old brief", "New brief"))).toEqual({ brief: "New brief" });
    // A real change to the criterion is sent with the bytes the editor wrote.
    expect(goalEditorChanges(document, lf.replace("Line four", "Line 4"))).toEqual({ completion_criterion: "Line one\nLine two\n\nLine 4" });
  });

  test("a removed, repeated or reordered marker changes nothing", () => {
    const document = goalEditorTemplate(tricky, "t2");
    expect(() => parseGoalEditorText(document, document.text.replace("=== end t2 ===\n", ""))).toThrow("exactly once");
    expect(() => parseGoalEditorText(document, `${document.text}=== brief t2 ===\n`)).toThrow("exactly once");
    const swapped = document.text.replace("=== brief t2 ===", "@@").replace("=== done when t2 ===", "=== brief t2 ===").replace("@@", "=== done when t2 ===");
    expect(() => parseGoalEditorText(document, swapped)).toThrow("order");
  });
});
