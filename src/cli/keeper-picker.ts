import { antigravityRecovery, codexRecovery } from "./keeper-guidance.js";
import type { ChatModalKey } from "./chat-input.js";
import { sanitizeChatText, type ChatFormatContext } from "./chat-format.js";
import { textWidth, truncateStyled } from "./chat-view.js";
import { formatRelativeTime } from "./output.js";
import { agentStyle, paintStyle, themeStyle } from "./theme.js";
import type { KeeperListEntry, RoomKeeperMoveState } from "../types.js";

// The registered keeper inboxes, as `rooms keeper list` and `/keeper list`
// print them, and chat's `/keeper set` picker over the same list. Pure:
// chat.ts feeds keys in and draws the lines.

const UNREACHABLE = "UNREACHABLE";
const CANNOT_VERIFY = "cannot verify from here";
const PROCESS_MISMATCH = "process mismatch — needs attention";

function keeperStatusText(keeper: KeeperListEntry): string {
  if (keeper.reachable) return "live";
  if (keeper.delivery_state === "not_enabled") return "not enabled";
  if (keeper.delivery_state === "catch_up_only") return "catch-up only";
  if (keeper.liveness_status === "unverified") return CANNOT_VERIFY;
  if (keeper.liveness_status === "process_mismatch") return PROCESS_MISMATCH;
  return UNREACHABLE;
}

function deliveryIssuesSummary(keeper: KeeperListEntry): string | null {
  const issues = keeper.delivery_issues;
  if (!issues) return null;
  const parts: string[] = [];
  const totalFailed = issues.recoverable_failed + issues.manual_failed;
  if (totalFailed > 0) {
    const breakdown = [
      ...(issues.recoverable_failed > 0 ? [`${issues.recoverable_failed} recoverable`] : []),
      ...(issues.manual_failed > 0 ? [`${issues.manual_failed} manual`] : [])
    ];
    parts.push(`${totalFailed} failed${breakdown.length ? ` (${breakdown.join(", ")})` : ""}`);
  }
  if (issues.in_flight_unknown > 0) parts.push(`${issues.in_flight_unknown} in-flight`);
  if (issues.pending > 0) parts.push(`${issues.pending} pending`);
  return parts.length ? parts.join(", ") : null;
}

function lastAck(keeper: KeeperListEntry, now: Date): string {
  return keeper.last_acknowledged_at ? `last ack ${formatRelativeTime(keeper.last_acknowledged_at, now)}` : "no ack yet";
}

function keeps(keeper: KeeperListEntry): string {
  const rooms = keeper.rooms.map((room) => sanitizeChatText(room.name));
  const sets = keeper.sets.map(sanitizeChatText);
  if (!rooms.length && !sets.length) return "keeps nothing";
  return [...(rooms.length ? [`keeps ${rooms.join(", ")}`] : []),
    ...(sets.length ? [`${sets.length === 1 ? "set" : "sets"} ${sets.join(", ")}`] : [])].join(" · ");
}

/** The stale-inbox hint, or null when every inbox is reachable. */
export function keeperListHint(keepers: readonly KeeperListEntry[]): string | null {
  const hints: string[] = [];
  const stale = keepers.filter((keeper) => !keeper.reachable && !keeper.liveness_status);
  const mismatched = keepers.filter((keeper) => !keeper.reachable && keeper.liveness_status === "process_mismatch");
  const unverified = keepers.filter((keeper) => !keeper.reachable && keeper.liveness_status === "unverified");

  if (stale.length) {
    const server = stale.filter(k => k.transport === "server_codex");
    const nonServer = stale.filter(k => k.transport !== "server_codex");
    if (server.length) {
      hints.push(...server.map(k => `Unreachable: ${k.alias}. Check rooms keeper list and resume with rooms keeper restart ${k.alias}.`));
    }
    if (nonServer.length) {
      const aliases = nonServer.map((keeper) => keeper.alias).join(", ");
      const codex = nonServer.some(keeper => keeper.transport === "codex_queue") ? ` ${codexRecovery("<alias>")}` : "";
      if (nonServer.some((keeper) => keeper.transport === "claude_inbox")) {
        hints.push(`Unreachable: ${aliases}.${codex} Resume a claude_inbox session and run rooms keeper register <alias> to reattach in place, or remove a stale inbox with rooms keeper unregister <alias> from the operator shell.`);
      } else {
        hints.push(`Unreachable: ${aliases}.${codex} To remove a stale inbox, run rooms keeper unregister <alias> from the operator shell.`);
      }
    }
  }

  if (mismatched.length) {
    const aliases = mismatched.map((keeper) => keeper.alias).join(", ");
    hints.push(`Process mismatch (needs attention): ${aliases}. The recorded PID is live with a different start time; verify the session before re-registering with operator approval or unregistering.`);
  }

  if (unverified.length) {
    const aliases = unverified.map((keeper) => keeper.alias).join(", ");
    hints.push(`Cannot verify from here: ${aliases}. Run rooms keeper list from an unsandboxed shell on that host to check liveness.`);
  }

  return hints.length ? hints.join(" ") : null;
}

/** One line per inbox, then one hint when any is unreachable or unverified. */
export function keeperListLines(keepers: readonly KeeperListEntry[], now = new Date()): string[] {
  if (!keepers.length) return ["No keeper inboxes are registered. From a harness session run rooms keeper register <alias>."];
  const hint = keeperListHint(keepers);
  return [
    ...keepers.map((keeper) => {
      const issues = deliveryIssuesSummary(keeper);
      return [
        keeper.alias,
        sanitizeChatText(keeper.agent_id),
        `${sanitizeChatText(keeper.harness)}/${keeper.transport}`,
        keeperStatusText(keeper),
        lastAck(keeper, now),
        keeps(keeper),
        ...(issues ? [issues] : [])
      ].join(" · ");
    }),
    ...(hint ? [hint] : [])
  ];
}

export interface KeeperPicker {
  keepers: KeeperListEntry[];
  /** Alias of the current room's keeper. */
  current: string | null;
  selected: number;
  /** Room keeper fence and delivery impact captured when the picker opened or refreshed. */
  moveState: RoomKeeperMoveState | null;
  /** The exact registration waiting for the unregister confirmation key. */
  confirm: { alias: string; incarnation: string } | null;
  /** The bound destination and snapshotted impact waiting for move confirmation. */
  confirmDesignate: {
    alias: string | null;
    inbox: string | null;
    reachable: boolean;
    moveState: RoomKeeperMoveState;
    roomId?: string;
    expectedAlias?: string | null;
    closeOnCancel?: boolean;
  } | null;
  /** True only after the full confirmation prompt has been rendered without clipping at the current size. */
  confirmDesignateVisible: boolean;
  notice: string | null;
}

export interface KeeperPickerViewport {
  height: number;
  width: number;
}

export type KeeperPickerAction =
  | { kind: "none" }
  | { kind: "close" }
  | {
      kind: "designate";
      alias: string | null;
      inbox?: string | null;
      moveState?: RoomKeeperMoveState | null;
      roomId?: string;
      expectedAlias?: string | null;
      standalone?: boolean;
    }
  | { kind: "unregister"; alias: string; incarnation: string };

export function createKeeperPicker(keepers: KeeperListEntry[], current: string | null, moveState: RoomKeeperMoveState | null = null): KeeperPicker {
  return {
    keepers,
    current,
    selected: Math.max(0, keepers.findIndex((keeper) => keeper.alias === current)),
    moveState,
    confirm: null,
    confirmDesignate: null,
    confirmDesignateVisible: false,
    notice: null
  };
}

/** Opens the picker directly in its visible confirmation step for typed /keeper set|clear and /keeper actions Unassign. */
export function createKeeperMoveConfirm(input: {
  keepers: KeeperListEntry[];
  moveState: RoomKeeperMoveState;
  alias: string | null;
  inbox: string | null;
  reachable: boolean;
  roomId?: string;
  expectedAlias?: string | null;
}): KeeperPicker {
  const picker = createKeeperPicker(input.keepers, input.moveState.keeper_alias, input.moveState);
  picker.confirmDesignate = {
    alias: input.alias,
    inbox: input.inbox,
    reachable: input.reachable,
    moveState: input.moveState,
    ...(input.roomId ? { roomId: input.roomId } : {}),
    ...(input.expectedAlias !== undefined ? { expectedAlias: input.expectedAlias } : {}),
    closeOnCancel: true
  };
  return picker;
}

/** Swap in a fresh list, keeping the selection on the same alias when it is still there. */
export function refreshKeeperPicker(picker: KeeperPicker, keepers: KeeperListEntry[], current: string | null, moveState?: RoomKeeperMoveState | null): void {
  const alias = picker.keepers[picker.selected]?.alias;
  const index = keepers.findIndex((keeper) => keeper.alias === alias);
  picker.keepers = keepers;
  picker.current = current;
  if (moveState !== undefined) picker.moveState = moveState;
  picker.confirmDesignate = null;
  picker.confirmDesignateVisible = false;
  picker.selected = Math.max(0, Math.min(index >= 0 ? index : picker.selected, keepers.length - 1));
}

function confirmDesignatePlainLines(
  target: NonNullable<KeeperPicker["confirmDesignate"]>,
  width: number
): string[] {
  const safeWidth = Math.max(1, width);
  const narrow = safeWidth < NARROW_COLUMNS;
  const from = target.moveState.keeper_alias ?? "No keeper";
  const to = target.alias ?? "No keeper";
  const pending = target.moveState.pending_deliveries;
  const dispatching = target.moveState.dispatching_deliveries;
  const parts = [
    `Move keeper: ${from} -> ${to}?`,
    pending > 0
      ? `${pending} pending keeper ${pending === 1 ? "delivery" : "deliveries"} will fail.`
      : "No pending keeper deliveries will fail.",
    ...(dispatching > 0
      ? [`${dispatching} in-flight ${dispatching === 1 ? "delivery continues" : "deliveries continue"} on ${from}.`]
      : []),
    ...(target.alias && !target.reachable ? [`${target.alias} is currently unreachable.`] : []),
    narrow ? "y confirms · other key cancels" : "y confirms move · any other key cancels"
  ];
  return parts.flatMap((part) => wrapPlain(part, safeWidth));
}

function confirmDesignateFits(
  target: NonNullable<KeeperPicker["confirmDesignate"]>,
  height: number,
  width: number
): boolean {
  if (height < 1 || width < 1) return false;
  return confirmDesignatePlainLines(target, width).length <= height;
}

export function keeperPickerKey(picker: KeeperPicker, key: ChatModalKey, viewport?: KeeperPickerViewport): KeeperPickerAction {
  if (picker.confirmDesignate) {
    const target = picker.confirmDesignate;
    if (key === "yes") {
      const fits = viewport ? confirmDesignateFits(target, viewport.height, viewport.width) : true;
      if (!picker.confirmDesignateVisible || !fits) {
        picker.confirmDesignateVisible = false;
        return { kind: "none" };
      }
      picker.confirmDesignate = null;
      picker.confirmDesignateVisible = false;
      return {
        kind: "designate",
        alias: target.alias,
        inbox: target.inbox,
        moveState: target.moveState,
        ...(target.roomId ? { roomId: target.roomId } : {}),
        ...(target.expectedAlias !== undefined ? { expectedAlias: target.expectedAlias } : {}),
        ...(target.closeOnCancel ? { standalone: true } : {})
      };
    }
    picker.confirmDesignate = null;
    picker.confirmDesignateVisible = false;
    if (target.closeOnCancel) {
      picker.notice = `Cancelled move to ${target.alias ?? "No keeper"}.`;
      return { kind: "close" };
    }
    picker.notice = `Cancelled move to ${target.alias ?? "No keeper"}.`;
    return { kind: "none" };
  }
  if (picker.confirm) {
    const target = picker.confirm;
    picker.confirm = null;
    // Only the confirmation key removes; anything else, Esc included, keeps the inbox.
    if (key === "yes") return { kind: "unregister", ...target };
    picker.notice = `Kept ${target.alias}.`;
    return { kind: "none" };
  }
  picker.notice = null;
  if (key === "escape") return { kind: "close" };
  const count = picker.keepers.length;
  if (key === "up" || key === "down") {
    picker.selected = count ? (picker.selected + (key === "up" ? -1 : 1) + count) % count : 0;
    return { kind: "none" };
  }
  const keeper = picker.keepers[picker.selected];
  if (!keeper) return { kind: "none" };
  if (key === "enter") {
    if (picker.moveState) {
      const sameAlias = keeper.alias === picker.moveState.keeper_alias;
      const sameInbox = !keeper.conversation_inbox || keeper.conversation_inbox === picker.moveState.keeper_inbox;
      if (sameAlias && sameInbox) {
        picker.notice = `Already kept by ${keeper.alias}.`;
        return { kind: "none" };
      }
      picker.confirmDesignate = {
        alias: keeper.alias,
        inbox: keeper.conversation_inbox ?? null,
        reachable: keeper.reachable,
        moveState: picker.moveState
      };
      picker.confirmDesignateVisible = false;
      return { kind: "none" };
    }
    return {
      kind: "designate",
      alias: keeper.alias,
      ...(keeper.conversation_inbox ? { inbox: keeper.conversation_inbox } : {})
    };
  }
  if (key === "undo") {
    if (keeper.reachable) picker.notice = `${keeper.alias} is live; only an unreachable inbox can be removed here.`;
    else picker.confirm = { alias: keeper.alias, incarnation: keeper.incarnation };
  }
  return { kind: "none" };
}

/** Plain text cut into rows of at most `width` columns, breaking at spaces where it can. */
function wrapPlain(text: string, width: number): string[] {
  const rows: string[] = [];
  let rest = text;
  while (rest.length > width) {
    const space = rest.lastIndexOf(" ", width);
    const at = space > 0 ? space : width;
    rows.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  return rest ? [...rows, rest] : rows;
}

/** Below this width rows drop the harness and the footer shortens. */
const NARROW_COLUMNS = 60;

export function renderKeeperPicker(picker: KeeperPicker, height: number, width: number, context: ChatFormatContext): string[] {
  const paint = (style: string, text: string) => paintStyle(context.color, style, text);
  const muted = (text: string) => paint(themeStyle("muted", context.color_mode), text);
  const warn = (text: string) => paint(themeStyle("warn", context.color_mode), text);
  const accent = (text: string) => paint(themeStyle("accent", context.color_mode), text);
  const narrow = width < NARROW_COLUMNS;
  const now = context.now ?? new Date();
  const rowLines = (keeper: KeeperListEntry, selected: boolean): string[] => {
    const current = keeper.alias === picker.current;
    // Text carries every state; color only reinforces it.
    // The state cues keep their place; a long alias gives way to them and is
    // spelled out in full under the selected row.
    const cues = [...(current ? ["current keeper"] : []), keeperStatusText(keeper),
      ...(narrow ? [] : [sanitizeChatText(keeper.harness)])];
    const room = Math.max(4, width - 2 - cues.reduce((sum, cue) => sum + cue.length + 3, 0));
    const cut = keeper.alias.length > room;
    const alias = cut ? `${keeper.alias.slice(0, room - 1)}…` : keeper.alias;
    const parts = keeper.reachable
      ? [paint(agentStyle(keeper.agent_id, context.color_mode), alias),
        ...(current ? [accent("current keeper")] : []),
        paint(themeStyle("ok", context.color_mode), "live"),
        ...(narrow ? [] : [sanitizeChatText(keeper.harness)])]
      : [muted([alias, ...cues].join(" · "))];
    let row = `${paint(`1;${themeStyle("accent", context.color_mode)}`, selected ? "›" : " ")} ${parts.join(" · ")}`;
    if (selected && context.color) {
      const bg = `\u001b[${themeStyle("selection", context.color_mode, true)}m`;
      row = bg + row.replace(/\u001b\[0m/g, `\u001b[0m${bg}`) + "\u001b[0m";
    }
    if (!selected) return [row];
    const issues = deliveryIssuesSummary(keeper);
    return [row,
      ...(cut ? wrapPlain(keeper.alias, Math.max(1, width - 4)).map((line) => muted(`    ${line}`)) : []),
      // Details wrap when the terminal is narrow; nothing about the selected inbox is cut off.
      ...[
        `${sanitizeChatText(keeper.agent_id)} · ${keeper.transport} · ${lastAck(keeper, now)}`,
        keeps(keeper),
        ...(issues ? [`deliveries: ${issues}`] : []),
        ...(keeper.liveness_status === "unverified"
          ? ["cannot verify liveness from this process; check rooms keeper list from an unsandboxed shell"]
          : keeper.liveness_status === "process_mismatch"
          ? ["process start time mismatch (needs attention); verify session before re-registering"]
          : !keeper.reachable && keeper.transport === "codex_queue"
          ? cut
            ? ["Same Codex thread, operator approval", "rooms keeper register <alias>", "Check rooms keeper inbox --json"]
            : [codexRecovery(keeper.alias)]
          : !keeper.reachable && keeper.transport === "server_codex"
          ? [`server: check rooms keeper list and resume with rooms keeper restart ${keeper.alias}`]
          : !keeper.reachable && keeper.transport === "antigravity_app"
          ? [antigravityRecovery(keeper.alias, keeper.delivery_state)]
          : !keeper.reachable && keeper.transport === "claude_inbox"
          ? [`reattach: resume session and run rooms keeper register ${keeper.alias}`]
          : [])
      ]
        .flatMap((detail) => wrapPlain(detail, Math.max(1, width - 4))).map((line) => muted(`    ${line}`))];
  };
  const body: string[] = [];
  let selectedStart = 0;
  let selectedEnd = 0;
  picker.keepers.forEach((keeper, index) => {
    const lines = rowLines(keeper, index === picker.selected);
    if (index === picker.selected) { selectedStart = body.length; selectedEnd = body.length + lines.length - 1; }
    body.push(...lines);
  });
  // On a narrow row the confirmation key comes first so truncation never cuts it off.
  // The confirmation names its whole target, wrapped when it has to be, so two
  // aliases with a long shared start cannot be confused.
  const title = accent(narrow ? `Keepers · ${picker.keepers.length}` : `Keeper inboxes · ${picker.keepers.length} registered`);
  if (picker.confirmDesignate) {
    const plainConfirm = confirmDesignatePlainLines(picker.confirmDesignate, width);
    if (plainConfirm.length > height) {
      picker.confirmDesignateVisible = false;
      const hintLines = [
        "Move confirmation needs a taller panel.",
        "Resize taller to review and confirm, or press Esc."
      ].flatMap((part) => wrapPlain(part, Math.max(1, width))).slice(0, Math.max(1, height)).map(warn);
      return hintLines.map((line) => textWidth(line) > width ? truncateStyled(line, width) : line);
    }
    picker.confirmDesignateVisible = true;
    const confirmLines = plainConfirm.map(warn);
    const freeRows = height - confirmLines.length;
    const lines = freeRows >= 2
      ? [title, ...body.slice(Math.min(selectedStart, Math.max(0, selectedEnd - (freeRows - 1) + 1)), Math.min(selectedStart, Math.max(0, selectedEnd - (freeRows - 1) + 1)) + (freeRows - 1)), ...confirmLines]
      : freeRows === 1
        ? [title, ...confirmLines]
        : confirmLines;
    return lines.map((line) => textWidth(line) > width ? truncateStyled(line, width) : line);
  }
  picker.confirmDesignateVisible = false;
  const footer = picker.confirm
    ? [...wrapPlain(`Unregister ${picker.confirm.alias}?`, width), narrow ? "y unregisters · other key keeps" : "y unregisters · any other key keeps it"].map(warn)
    : picker.notice ? wrapPlain(sanitizeChatText(picker.notice), width).map(warn)
      : [muted(narrow ? "↑↓ · Enter set · u remove · Esc" : "↑↓ choose · Enter set for this room · u remove unreachable · Esc cancel")];
  const capacity = Math.max(1, height - 1 - footer.length);
  const start = Math.min(selectedStart, Math.max(0, selectedEnd - capacity + 1));
  const lines = [title, ...body.slice(start, start + capacity), ...footer].slice(-height);
  return lines.map((line) => textWidth(line) > width ? truncateStyled(line, width) : line);
}
