import type { ChatModalKey } from "./chat-input.js";
import { sanitizeChatText } from "./chat-format.js";
import { paintStyle, themeStyle, type ChatColorMode } from "./theme.js";
import { PORTAL_ACTIONS } from "../portal/actions.js";

export interface ChatManagementItem {
  action: string;
  args: Record<string, string | number>;
  label: string;
  enabled: boolean;
  reason: string | null;
  effect?: string;
}

export interface ChatManagementMenu {
  title: string;
  items: ChatManagementItem[];
  selected: number;
  confirm: ChatManagementItem | null;
  notice?: string;
}

const catalog = new Map<string, boolean>(PORTAL_ACTIONS.map(action => [action.name, action.confirm]));

export function chatManagementKey(menu: ChatManagementMenu, key: ChatModalKey):
  { kind: "none" | "close" } | { kind: "submit"; item: ChatManagementItem; confirmed: boolean } {
  if (key === "escape" || key === "no") return { kind: "close" };
  if (menu.confirm) {
    if (key === "enter" || key === "yes") return { kind: "submit", item: menu.confirm, confirmed: true };
    return { kind: "none" };
  }
  if (key === "up" || key === "down") {
    const count = menu.items.length;
    if (count) menu.selected = (menu.selected + (key === "up" ? -1 : 1) + count) % count;
    return { kind: "none" };
  }
  if (key !== "enter") return { kind: "none" };
  const item = menu.items[menu.selected];
  if (!item?.enabled || !catalog.has(item.action)) return { kind: "none" };
  if (!catalog.get(item.action)) return { kind: "submit", item, confirmed: false };
  menu.confirm = item;
  return { kind: "none" };
}

export function renderChatManagement(menu: ChatManagementMenu, height: number,
  options: { color?: boolean; color_mode?: ChatColorMode }): string[] {
  const style = (name: Parameters<typeof themeStyle>[0], text: string, selected = false) => {
    const style = themeStyle(name, options.color_mode);
    const bg = selected ? themeStyle("selection", options.color_mode, true) : "";
    return paintStyle(Boolean(options.color), bg ? style + ";" + bg : style, sanitizeChatText(text));
  };
  if (menu.confirm) {
    const item = menu.confirm;
    const extra = item.action === "room.delete" ? ["Room history is removed. Folder files stay."] : [];
    return [style("warn", item.effect ?? item.label), ...extra, style("muted", "Enter confirm · Esc cancel")].slice(0, height);
  }
  const limit = Math.max(1, height - 2);
  const start = Math.max(0, menu.selected - limit + 1);
  const rows = menu.items.slice(start, start + limit).map((item, i) => {
    const selected = i + start === menu.selected;
    return style(item.enabled ? "command" : "muted",
      `${selected ? "›" : " "} ${item.label}${item.reason ? " · " + item.reason : ""}`, selected);
  });
  return [style("accent", menu.title), ...rows, style("muted", menu.notice ?? "↑↓ choose · Enter select · Esc cancel")];
}
