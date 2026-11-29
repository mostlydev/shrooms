import type { ChatModalKey } from "./chat-input.js";
import { sanitizeChatText, type ChatFormatContext } from "./chat-format.js";
import { textWidth, truncateStyled } from "./chat-view.js";
import { formatRelativeTime } from "./output.js";
import { agentStyle, paintStyle, themeStyle } from "./theme.js";
import type { KeeperListEntry } from "../types.js";

// The registered keeper inboxes, as `rooms keeper list` and `/keeper list`
// print them, and chat's `/keeper set` picker over the same list. Pure:
// chat.ts feeds keys in and draws the lines.

const UNREACHABLE = "UNREACHABLE";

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
  const stale = keepers.filter((keeper) => !keeper.reachable).map((keeper) => keeper.alias);
  return stale.length ? `Unreachable: ${stale.join(", ")}. To remove a stale inbox, run rooms keeper unregister <alias> from the operator shell.` : null;
}

/** One line per inbox, then one hint when any is unreachable. */
export function keeperListLines(keepers: readonly KeeperListEntry[], now = new Date()): string[] {
  if (!keepers.length) return ["No keeper inboxes are registered. From a harness session run rooms keeper register <alias>."];
  const hint = keeperListHint(keepers);
  return [
    ...keepers.map((keeper) => [keeper.alias, sanitizeChatText(keeper.agent_id), `${sanitizeChatText(keeper.harness)}/${keeper.transport}`,
      keeper.reachable ? "live" : UNREACHABLE, lastAck(keeper, now), keeps(keeper)].join(" · ")),
    ...(hint ? [hint] : [])
  ];
}

export interface KeeperPicker {
  keepers: KeeperListEntry[];
  /** Alias of the current room's keeper. */
  current: string | null;
  selected: number;
  /** Alias waiting for the unregister confirmation key. */
  confirm: string | null;
  notice: string | null;
}

export type KeeperPickerAction =
  | { kind: "none" }
  | { kind: "close" }
  | { kind: "designate"; alias: string }
  | { kind: "unregister"; alias: string };

export function createKeeperPicker(keepers: KeeperListEntry[], current: string | null): KeeperPicker {
  return { keepers, current, selected: Math.max(0, keepers.findIndex((keeper) => keeper.alias === current)), confirm: null, notice: null };
}

/** Swap in a fresh list, keeping the selection on the same alias when it is still there. */
export function refreshKeeperPicker(picker: KeeperPicker, keepers: KeeperListEntry[], current: string | null): void {
  const alias = picker.keepers[picker.selected]?.alias;
  const index = keepers.findIndex((keeper) => keeper.alias === alias);
  picker.keepers = keepers;
  picker.current = current;
  picker.selected = Math.max(0, Math.min(index >= 0 ? index : picker.selected, keepers.length - 1));
}

export function keeperPickerKey(picker: KeeperPicker, key: ChatModalKey): KeeperPickerAction {
  if (picker.confirm) {
    const alias = picker.confirm;
    picker.confirm = null;
    // Only the confirmation key removes; anything else, Esc included, keeps the inbox.
    if (key === "yes") return { kind: "unregister", alias };
    picker.notice = `Kept ${alias}.`;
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
  if (key === "enter") return { kind: "designate", alias: keeper.alias };
  if (key === "undo") {
    if (keeper.reachable) picker.notice = `${keeper.alias} is live; only an unreachable inbox can be removed here.`;
    else picker.confirm = keeper.alias;
  }
  return { kind: "none" };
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
    const parts = keeper.reachable
      ? [paint(agentStyle(keeper.agent_id, context.color_mode), keeper.alias),
        ...(current ? [accent("current keeper")] : []),
        paint(themeStyle("ok", context.color_mode), "live"),
        ...(narrow ? [] : [sanitizeChatText(keeper.harness)])]
      : [muted([keeper.alias, ...(current ? ["current keeper"] : []), UNREACHABLE,
        ...(narrow ? [] : [sanitizeChatText(keeper.harness)])].join(" · "))];
    let row = `${paint(`1;${themeStyle("accent", context.color_mode)}`, selected ? "›" : " ")} ${parts.join(" · ")}`;
    if (selected && context.color) {
      const bg = `\u001b[${themeStyle("selection", context.color_mode, true)}m`;
      row = bg + row.replace(/\u001b\[0m/g, `\u001b[0m${bg}`) + "\u001b[0m";
    }
    if (!selected) return [row];
    return [row,
      muted(`    ${sanitizeChatText(keeper.agent_id)} · ${keeper.transport} · ${lastAck(keeper, now)}`),
      muted(`    ${keeps(keeper)}`)];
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
  const footer = picker.confirm
    ? warn(narrow ? `y unregisters ${picker.confirm} · other key keeps it` : `Unregister ${picker.confirm}? y unregisters · any other key keeps it`)
    : picker.notice ? warn(sanitizeChatText(picker.notice))
      : muted(narrow ? "↑↓ · Enter set · u remove · Esc" : "↑↓ choose · Enter set for this room · u remove unreachable · Esc cancel");
  const title = accent(narrow ? `Keepers · ${picker.keepers.length}` : `Keeper inboxes · ${picker.keepers.length} registered`);
  const capacity = Math.max(1, height - 2);
  const start = Math.min(selectedStart, Math.max(0, selectedEnd - capacity + 1));
  const lines = [title, ...body.slice(start, start + capacity), footer].slice(-height);
  return lines.map((line) => textWidth(line) > width ? truncateStyled(line, width) : line);
}
