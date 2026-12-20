import { describe, expect, test } from "vitest";
import type { ChatFormatContext } from "../src/cli/chat-format.js";
import { textWidth } from "../src/cli/chat-view.js";
import { createKeeperPicker, keeperListHint, keeperListLines, keeperPickerKey, refreshKeeperPicker, renderKeeperPicker } from "../src/cli/keeper-picker.js";
import type { KeeperListEntry } from "../src/types.js";

const plain: ChatFormatContext = { self_agent_id: "human:op", name_of: (id) => id, color: false, show_turn_events: false,
  now: new Date("2026-01-02T03:10:05.000Z") };
const strip = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "");

function keeper(alias: string, overrides: Partial<KeeperListEntry> = {}): KeeperListEntry {
  return { alias, incarnation: `inc-${alias}`, agent_id: `codex:${alias}`, harness: "codex", transport: "codex_queue", reachable: true,
    last_acknowledged_at: null, rooms: [], sets: [], ...overrides };
}

const keepers = () => [
  keeper("alpha", { last_acknowledged_at: "2026-01-02T03:04:05.000Z",
    rooms: [{ room_id: "r1", path: "/w/api", name: "api" }], sets: ["flux"] }),
  keeper("gamma"),
  keeper("beta", { reachable: false, rooms: [{ room_id: "r2", path: "/w/web", name: "web" }] })
];

describe("keeper picker", () => {
  test("server Codex recovery never suggests a desktop registration", () => {
    const hint = keeperListHint([keeper("atlas", { reachable: false, transport: "server_codex" })]);
    expect(hint).toContain("rooms keeper restart atlas");
    expect(hint).not.toContain("register");
  });

  test("opens on the current keeper, wraps with the arrows and designates with Enter", () => {
    const picker = createKeeperPicker(keepers(), "gamma");
    expect(picker.selected).toBe(1);
    expect(keeperPickerKey(picker, "down")).toEqual({ kind: "none" });
    expect(keeperPickerKey(picker, "down")).toEqual({ kind: "none" });
    expect(picker.selected).toBe(0);
    expect(keeperPickerKey(picker, "up")).toEqual({ kind: "none" });
    expect(keeperPickerKey(picker, "enter")).toEqual({ kind: "designate", alias: "beta" });
    expect(createKeeperPicker(keepers(), null).selected).toBe(0);
  });

  test("Escape closes without designating", () => {
    const picker = createKeeperPicker(keepers(), null);
    expect(keeperPickerKey(picker, "escape")).toEqual({ kind: "close" });
  });

  test("u on an unreachable inbox asks once; y unregisters and any other key keeps it", () => {
    const picker = createKeeperPicker(keepers(), null);
    keeperPickerKey(picker, "up");
    expect(keeperPickerKey(picker, "undo")).toEqual({ kind: "none" });
    expect(picker.confirm).toEqual({ alias: "beta", incarnation: "inc-beta" });
    expect(renderKeeperPicker(picker, 12, 100, plain).slice(-2)).toEqual(["Unregister beta?", "y unregisters · any other key keeps it"]);
    expect(keeperPickerKey(picker, "escape")).toEqual({ kind: "none" });
    expect(picker.confirm).toBeNull();
    expect(renderKeeperPicker(picker, 12, 100, plain).at(-1)).toBe("Kept beta.");
    keeperPickerKey(picker, "undo");
    expect(keeperPickerKey(picker, "enter")).toEqual({ kind: "none" });
    keeperPickerKey(picker, "undo");
    expect(keeperPickerKey(picker, "yes")).toEqual({ kind: "unregister", alias: "beta", incarnation: "inc-beta" });
    expect(picker.confirm).toBeNull();
  });

  test("u on a live inbox removes nothing and says why", () => {
    const picker = createKeeperPicker(keepers(), null);
    expect(keeperPickerKey(picker, "undo")).toEqual({ kind: "none" });
    expect(picker.confirm).toBeNull();
    expect(renderKeeperPicker(picker, 12, 100, plain).at(-1)).toBe("alpha is live; only an unreachable inbox can be removed here.");
  });

  test("a refresh keeps the selection on the same alias and clamps when it is gone", () => {
    const picker = createKeeperPicker(keepers(), null);
    keeperPickerKey(picker, "down");
    refreshKeeperPicker(picker, [keeper("gamma"), keeper("alpha")], "alpha");
    expect(picker.keepers[picker.selected].alias).toBe("gamma");
    expect(picker.current).toBe("alpha");
    picker.selected = 1;
    refreshKeeperPicker(picker, [keeper("gamma")], null);
    expect(picker.selected).toBe(0);
  });

  test("marks the current keeper and labels unreachable inboxes in text at a standard width", () => {
    const picker = createKeeperPicker(keepers(), "alpha");
    expect(renderKeeperPicker(picker, 12, 100, plain)).toEqual([
      "Keeper inboxes · 3 registered",
      "› alpha · current keeper · live · codex",
      "    codex:alpha · codex_queue · last ack 6m ago",
      "    keeps api · set flux",
      "  gamma · live · codex",
      "  beta · UNREACHABLE · codex",
      "↑↓ choose · Enter set for this room · u remove unreachable · Esc cancel"
    ]);
    keeperPickerKey(picker, "up");
    expect(renderKeeperPicker(picker, 12, 100, plain).slice(3)).toEqual([
      "› beta · UNREACHABLE · codex",
      "    codex:beta · codex_queue · no ack yet",
      "    keeps web",
      "    Resume the same Codex thread and run rooms keeper register beta with operator approval. Then",
      "    check rooms keeper inbox --json for items and delivery gaps.",
      "↑↓ choose · Enter set for this room · u remove unreachable · Esc cancel"
    ]);
  });

  test("a narrow panel drops the harness, shortens the footer and every line fits", () => {
    const picker = createKeeperPicker([...keepers(), keeper("a-very-long-keeper-alias-for-the-narrow-panel", { reachable: false })], "alpha");
    const lines = renderKeeperPicker(picker, 12, 40, plain);
    expect(lines[0]).toBe("Keepers · 4");
    expect(lines[1]).toBe("› alpha · current keeper · live");
    expect(lines).toContain("  beta · UNREACHABLE");
    expect(lines.at(-1)).toBe("↑↓ · Enter set · u remove · Esc");
    for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(40);
    const colored = renderKeeperPicker(picker, 12, 40, { ...plain, color: true, color_mode: "256" });
    for (const line of colored) expect(textWidth(line)).toBeLessThanOrEqual(40);
    keeperPickerKey(picker, "up");
    keeperPickerKey(picker, "undo");
    expect(renderKeeperPicker(picker, 12, 40, plain).at(-1)).toBe("y unregisters · other key keeps");
  });

  test("at 40 columns a 48-character alias gives way to the state cues and is spelled out in full", () => {
    const long = "a".repeat(40) + "-keeper1";
    const twin = "a".repeat(40) + "-keeper2";
    const picker = createKeeperPicker([keeper("alpha"), keeper(long, { reachable: false }), keeper(twin, { reachable: false })], long);
    const lines = renderKeeperPicker(picker, 14, 40, plain);
    for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(40);
    const row = lines.find((line) => line.startsWith("›"))!;
    expect(row).toContain("current keeper");
    expect(row).toContain("UNREACHABLE");
    expect(row).toContain("…");
    // The unselected twin still shows its state, and the selected row names itself in full below.
    expect(lines.filter((line) => line.includes("UNREACHABLE"))).toHaveLength(2);
    expect(lines.map((line) => line.trim()).join("")).toContain(long);
    expect(lines).toContain("    Same Codex thread, operator approval");
    expect(lines).toContain("    rooms keeper register <alias>");
    expect(lines).toContain("    Check rooms keeper inbox --json");
    keeperPickerKey(picker, "undo");
    const asking = renderKeeperPicker(picker, 14, 40, plain);
    for (const line of asking) expect(textWidth(line)).toBeLessThanOrEqual(40);
    const question = asking.slice(asking.findIndex((line) => line.startsWith("Unregister")), -1).join("");
    expect(question).toBe(`Unregister ${long}?`.replace(" ", ""));
    expect(asking.at(-1)).toBe("y unregisters · other key keeps");
  });

  test("at 40 columns the selected inbox's details wrap and none of them is cut off", () => {
    const picker = createKeeperPicker([keeper("alpha", { agent_id: "claude:b8cae4d2", transport: "claude_inbox",
      rooms: [{ room_id: "r1", path: "/w/api", name: "api" }, { room_id: "r2", path: "/w/storefront", name: "storefront" },
        { room_id: "r3", path: "/w/billing", name: "billing-service" }], sets: ["flux"] })], "alpha");
    const lines = renderKeeperPicker(picker, 14, 40, plain);
    for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(40);
    const details = lines.slice(2, -1).map((line) => line.trim()).join(" ");
    expect(details).toBe("claude:b8cae4d2 · claude_inbox · no ack yet keeps api, storefront, billing-service · set flux");
  });

  test("a short panel keeps the selected row in view", () => {
    const picker = createKeeperPicker(keepers(), null);
    keeperPickerKey(picker, "up");
    expect(renderKeeperPicker(picker, 4, 100, plain)).toEqual([
      "Keeper inboxes · 3 registered",
      "› beta · UNREACHABLE · codex",
      "    codex:beta · codex_queue · no ack yet",
      "↑↓ choose · Enter set for this room · u remove unreachable · Esc cancel"
    ]);
  });

  test("colors reinforce the text: agent color, ok for live, muted for unreachable, a selection background", () => {
    const picker = createKeeperPicker(keepers(), "alpha");
    const colored = renderKeeperPicker(picker, 12, 100, { ...plain, color: true, color_mode: "256" });
    expect(colored.map(strip)).toEqual(renderKeeperPicker(picker, 12, 100, plain));
    expect(colored[1]).toContain("48;5;237");
    expect(colored[1]).toContain("38;5;78");
    expect(colored[1]).toContain("38;5;114");
    expect(colored[5]).toContain("38;5;244");
    expect(colored[5]).not.toContain("38;5;78");
  });

  test("short panels and shrink resizes block blind move confirmation until the full prompt is visible", () => {
    const moveState = {
      keeper_alias: "alpha",
      keeper_inbox: "inbox-alpha",
      revision: 4,
      pending_deliveries: 2,
      dispatching_deliveries: 1,
      pending_digest: "digest-2"
    };
    const list = [
      keeper("alpha", { conversation_inbox: "inbox-alpha" }),
      keeper("gamma", { conversation_inbox: "inbox-gamma" }),
      keeper("beta", { reachable: false, conversation_inbox: "inbox-beta" })
    ];

    // 1. 39x3 with alpha -> unreachable beta (2 pending, 1 dispatching): shows resize hint, hides y confirms, refuses y.
    const pShort = createKeeperPicker(list, "alpha", moveState);
    keeperPickerKey(pShort, "up");
    expect(keeperPickerKey(pShort, "enter")).toEqual({ kind: "none" });
    const short39 = renderKeeperPicker(pShort, 3, 39, plain);
    expect(short39.length).toBeLessThanOrEqual(3);
    expect(short39.join(" ")).toContain("taller panel");
    expect(short39.join(" ")).not.toContain("y confirms");
    expect(keeperPickerKey(pShort, "yes", { height: 3, width: 39 })).toEqual({ kind: "none" });
    expect(pShort.confirmDesignate).not.toBeNull();

    // Even before redrawing at 100x12, y is still refused until the complete confirmation has actually rendered.
    expect(keeperPickerKey(pShort, "yes", { height: 12, width: 100 })).toEqual({ kind: "none" });

    // Once rendered at 100x12, all lines (route, pending, dispatching, unreachable, prompt) are visible and y succeeds.
    const normal = renderKeeperPicker(pShort, 12, 100, plain);
    expect(normal).toContain("Move keeper: alpha -> beta?");
    expect(normal).toContain("2 pending keeper deliveries will fail.");
    expect(normal).toContain("1 in-flight delivery continues on alpha.");
    expect(normal).toContain("beta is currently unreachable.");
    expect(normal).toContain("y confirms move · any other key cancels");
    // Shrinking back to 39x3 after render immediately blocks y even before the next redraw.
    expect(keeperPickerKey(pShort, "yes", { height: 3, width: 39 })).toEqual({ kind: "none" });
    // Re-rendering at 100x12 restores visibility and confirms cleanly.
    renderKeeperPicker(pShort, 12, 100, plain);
    expect(keeperPickerKey(pShort, "yes", { height: 12, width: 100 })).toEqual({
      kind: "designate",
      alias: "beta",
      inbox: "inbox-beta",
      moveState
    });

    // 2. 79x3 with reachable gamma (2 pending, 1 dispatching -> needs 4 rows): also refuses blind confirmation.
    const p79 = createKeeperPicker(list, "alpha", moveState);
    keeperPickerKey(p79, "down");
    keeperPickerKey(p79, "enter");
    const short79 = renderKeeperPicker(p79, 3, 79, plain);
    expect(short79.join(" ")).toContain("taller panel");
    expect(short79.join(" ")).not.toContain("y confirms");
    expect(keeperPickerKey(p79, "yes", { height: 3, width: 79 })).toEqual({ kind: "none" });
    expect(keeperPickerKey(p79, "escape", { height: 3, width: 79 })).toEqual({ kind: "none" });
    expect(p79.confirmDesignate).toBeNull();
    expect(p79.notice).toBe("Cancelled move to gamma.");
  });
});

describe("keeper list lines", () => {
  test("stale Codex guidance wraps in the picker and coexists with Claude reattachment", () => {
    const stale = keeper("beta", { reachable: false });
    const lines = renderKeeperPicker(createKeeperPicker([stale], null), 24, 42, plain);
    expect(lines.every(line => textWidth(line) <= 42)).toBe(true);
    expect(lines.join(" ").replace(/\s+/g, " ")).toContain("Resume the same Codex thread and run rooms keeper register beta with operator approval");
    const hint = keeperListHint([stale, keeper("other", { reachable: false, transport: "claude_inbox" })]);
    expect(hint).toContain("same Codex thread");
    expect(hint).toContain("reattach in place");
  });

  test("one line per inbox and one hint for the unreachable ones", () => {
    expect(keeperListLines(keepers(), plain.now)).toEqual([
      "alpha · codex:alpha · codex/codex_queue · live · last ack 6m ago · keeps api · set flux",
      "gamma · codex:gamma · codex/codex_queue · live · no ack yet · keeps nothing",
      "beta · codex:beta · codex/codex_queue · UNREACHABLE · no ack yet · keeps web",
      "Unreachable: beta. Resume the same Codex thread and run rooms keeper register <alias> with operator approval. Then check rooms keeper inbox --json for items and delivery gaps. To remove a stale inbox, run rooms keeper unregister <alias> from the operator shell."
    ]);
    expect(keeperListHint([keeper("alpha")])).toBeNull();
    expect(keeperListLines([])).toEqual(["No keeper inboxes are registered. From a harness session run rooms keeper register <alias>."]);
  });

  test("agent ids and room names are sanitized", () => {
    const [line] = keeperListLines([keeper("evil", { agent_id: "codex:\u001b[31mred", rooms: [{ room_id: "r", path: "/x", name: "\u001b[2Jroom" }] })]);
    expect(line).not.toContain("\u001b");
    expect(line).toContain("keeps room");
  });
});
