import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { RoomTree, type TreeRoom, type TreeAction } from "./room-tree.js";
import { sanitizeChatText } from "./chat-format.js";
import { paintStyle, themeStyle } from "./theme.js";
import { formatRelativeTime } from "./output.js";
import type { ChatModalKey } from "./chat-input.js";
import { roomHierarchyRows, type RoomHierarchyRow } from "./room-hierarchy.js";

export interface NavigatorRoom extends TreeRoom {
  id: string;
  name: string;
  consoles: number;
  recovery_workers?: string[];
  active: boolean;
  last_activity_at: string;
  /** Server workers in this room that should run and can, and how many are blocked. */
  headless?: number;
  blocked?: number;
  /** Held, stale and folder-missing workers here, counted apart from `headless`. */
  held?: number;
  stale?: number;
  missing?: number;
  open_blockers?: number;
  lifecycle?: "closing" | "stopping" | "down";
  move?: "moving" | "moved" | "destination";
  archived?: boolean;
  /** False for a headless worker's room that isn't open yet; Enter opens it from `open_path`. */
  open?: boolean;
  /** An existing directory that resolves to this room, when `path` itself may not exist. */
  open_path?: string;
}

export interface NavigatorSet {
  name: string;
  paths: string[];
}

export type NavigatorAction = TreeAction | { kind: "room"; id: string } | { kind: "manage"; id: string };
const SORTS = ["name", "path", "activity", "members"] as const;

type NavigatorViewRow =
  | {
      kind: "set";
      key: string;
      name: string;
      expanded: boolean;
      memberCount: number;
      children: string[];
      agents: number;
      consoles: number;
      unread: number;
      headless: number;
      blocked: number;
      open_blockers: number;
    }
  | {
      kind: "set_member";
      key: string;
      setName: string;
      parentKey: string;
      path: string;
      room: NavigatorRoom;
    }
  | { kind: "archive_header"; key: string; count: number }
  | { kind: "archived"; key: string; room: NavigatorRoom }
  | {
      kind: "hierarchy";
      key: string;
      row: RoomHierarchyRow;
      inSet?: string;
    };

export class RoomNavigator {
  tree: RoomTree;
  view: "rooms" | "folders" = "folders";
  query = "";
  searching = false;
  allOpen = false;
  sort: typeof SORTS[number] = "name";
  /** A server-wide condition, shown as one muted line. */
  serverNotice: string | null = null;
  private selectedKey: string;
  private archiveOpen = true;
  private entries: NavigatorRoom[];
  private setEntries: NavigatorSet[];
  private readonly expandedRooms = new Set<string>();
  private readonly collapsedRooms = new Set<string>();
  private readonly collapsedSets = new Set<string>();

  constructor(root: string, rooms: NavigatorRoom[], readonly current: string, sets: NavigatorSet[] = []) {
    this.entries = rooms;
    this.setEntries = sets;
    this.tree = new RoomTree(root, rooms.filter(room => !room.archived), current, true);
    const currentSet = sets.find(set => set.paths.includes(current));
    this.selectedKey = currentSet ? setMemberKey(currentSet.name, current) : current;
    let ancestor = current;
    for (;;) {
      this.expandedRooms.add(ancestor);
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }

  get rooms(): NavigatorRoom[] { return this.entries; }
  set rooms(rooms: NavigatorRoom[]) { this.entries = rooms; this.tree.rooms = rooms.filter(room => !room.archived); }
  get sets(): NavigatorSet[] { return this.setEntries; }
  set sets(sets: NavigatorSet[]) { this.setEntries = sets; }
  get selected(): string {
    if (this.view === "folders") return this.tree.selected;
    const row = this.selection();
    if (!row) return "";
    if (row.kind === "hierarchy") return row.row.path;
    if (row.kind === "set_member") return row.path;
    if (row.kind === "archived") return row.room.path;
    return row.key;
  }
  get confirm(): string | null { return this.tree.confirm; }
  set confirm(value: string | null) { this.tree.confirm = value; }
  get notice(): string | null { return this.tree.notice; }
  set notice(value: string | null) { this.tree.notice = value; }

  list(): NavigatorRoom[] {
    const query = this.query.toLocaleLowerCase();
    return this.entries.filter(room => !room.archived && (this.allOpen || room.active || room.path === this.current) &&
      `${room.name}\n${room.path}`.toLocaleLowerCase().includes(query)).sort((a, b) => {
      const primary = this.sort === "activity" ? b.last_activity_at.localeCompare(a.last_activity_at)
        : this.sort === "members" ? (b.agents + b.consoles) - (a.agents + a.consoles)
        : this.sort === "name" ? a.name.localeCompare(b.name) : a.path.localeCompare(b.path);
      return primary || a.path.localeCompare(b.path);
    });
  }

  private archiveRows(): NavigatorViewRow[] {
    const query = this.query.toLocaleLowerCase();
    const rooms = this.entries.filter(room => room.archived && `${room.name}\n${room.path}`.toLocaleLowerCase().includes(query));
    if (!rooms.length) return [];
    return [{ kind: "archive_header", key: "archived", count: rooms.length },
      ...((this.archiveOpen || query) ? rooms.map(room => ({ kind: "archived" as const, key: `archived:${room.id}`, room })) : [])];
  }

  private viewRows(rooms = this.list()): NavigatorViewRow[] {
    if (this.setEntries.length === 0) {
      return [...roomHierarchyRows(rooms, this.sort, this.expandedRooms, this.collapsedRooms, Boolean(this.query),
        this.entries.filter(room => !room.archived)).map(row => ({ kind: "hierarchy" as const, key: row.path, row })),
        ...this.archiveRows()];
    }

    const query = this.query.toLocaleLowerCase();
    const entryByPath = new Map(this.entries.map(room => [room.path, room]));
    const groupedPaths = new Set<string>();
    const setNamesByPath = new Map<string, string[]>();
    const rows: NavigatorViewRow[] = [];

    for (const set of this.setEntries) {
      const allMembers: NavigatorRoom[] = set.paths.filter(memberPath => !entryByPath.get(memberPath)?.archived).map(memberPath => {
        const known = entryByPath.get(memberPath);
        if (known) return known;
        return {
          id: "",
          path: memberPath,
          name: path.basename(memberPath) || memberPath,
          agents: 0,
          consoles: 0,
          unread: 0,
          active: false,
          last_activity_at: "",
          open: false,
          open_path: memberPath
        };
      });
      const setMatchesQuery = Boolean(query) && set.name.toLocaleLowerCase().includes(query);
      const visibleMembers = !query || setMatchesQuery
        ? allMembers
        : allMembers.filter(room => `${room.name}\n${room.path}`.toLocaleLowerCase().includes(query));
      if (visibleMembers.length === 0) continue;

      const expanded = Boolean(query) || !this.collapsedSets.has(set.name);
      const headerKey = setHeaderKey(set.name);
      const childKeys = visibleMembers.map(member => setMemberKey(set.name, member.path));
      let agents = 0;
      let consoles = 0;
      let unread = 0;
      let headless = 0;
      let blocked = 0;
      let openBlockers = 0;
      for (const member of visibleMembers) {
        groupedPaths.add(member.path);
        const existingNames = setNamesByPath.get(member.path);
        if (existingNames) existingNames.push(set.name);
        else setNamesByPath.set(member.path, [set.name]);
        agents += member.agents;
        consoles += member.consoles;
        unread += member.unread;
        headless += member.headless ?? 0;
        blocked += member.blocked ?? 0;
        openBlockers += member.open_blockers ?? 0;
      }
      rows.push({
        kind: "set",
        key: headerKey,
        name: set.name,
        expanded,
        memberCount: visibleMembers.length,
        children: childKeys,
        agents,
        consoles,
        unread,
        headless,
        blocked,
        open_blockers: openBlockers
      });
      if (expanded) {
        for (const member of visibleMembers) {
          rows.push({
            kind: "set_member",
            key: setMemberKey(set.name, member.path),
            setName: set.name,
            parentKey: headerKey,
            path: member.path,
            room: member
          });
        }
      }
    }

    const ungrouped = rooms.filter(room => !groupedPaths.has(room.path));
    if (ungrouped.length > 0) {
      const hierarchy = roomHierarchyRows(ungrouped, this.sort, this.expandedRooms, this.collapsedRooms, Boolean(this.query), this.entries);
      for (const row of hierarchy) {
        const setsForAncestor = setNamesByPath.get(row.path);
        rows.push({
          kind: "hierarchy",
          key: row.path,
          row,
          ...(setsForAncestor ? { inSet: setsForAncestor.join(", ") } : {})
        });
      }
    }
    return [...rows, ...this.archiveRows()];
  }

  private selection(rows = this.viewRows()): NavigatorViewRow | undefined {
    return rows.find(row => row.key === this.selectedKey)
      ?? rows.find(row => row.kind === "set_member" && row.path === this.selectedKey)
      ?? rows.find(row => row.kind === "set_member" || (row.kind === "hierarchy" && Boolean(row.row.room)))
      ?? rows[0];
  }

  /** A search consumes literal shortcut letters before the modal key mapping. */
  text(char: string): boolean {
    if (!this.searching) return false;
    if (char === "\u007f" || char === "\b") this.query = [...this.query].slice(0, -1).join("");
    else if (char >= " " && char !== "\u007f") this.query += char;
    else return false;
    this.collapsedRooms.clear();
    const rows = this.viewRows();
    const firstRoom = rows.find(row => row.kind === "set_member" || (row.kind === "hierarchy" && Boolean(row.row.room)));
    this.selectedKey = firstRoom?.key ?? rows[0]?.key ?? "";
    return true;
  }

  key(key: ChatModalKey): NavigatorAction {
    if (this.searching) {
      if (key === "escape") { this.searching = false; return { kind: "none" }; }
      if (key === "enter" || key === "tab") this.searching = false;
      else if (!["up", "down", "left", "right", "page_up", "page_down"].includes(key)) return { kind: "none" };
    }
    if (this.confirm) return this.tree.key(key);
    if (key === "tab") {
      if (this.view === "rooms") {
        const selected = this.selection();
        const targetPath = selected?.kind === "hierarchy" ? selected.row.path
          : selected?.kind === "set_member" ? selected.path : undefined;
        if (targetPath) this.tree = treeForSelection(this.tree, targetPath, this.rooms.filter(room => !room.archived), this.current);
      }
      this.view = this.view === "rooms" ? "folders" : "rooms";
      return { kind: "none" };
    }
    if (key === "escape") return { kind: "close" };
    if (this.view === "folders") {
      if (key === "parent") { this.tree.parent(); return { kind: "none" }; }
      return this.tree.key(key);
    }
    if (key === "search") { this.searching = true; return { kind: "none" }; }
    if (key === "sort") this.sort = SORTS[(SORTS.indexOf(this.sort) + 1) % SORTS.length];
    if (key === "all") this.allOpen = !this.allOpen;
    const rows = this.viewRows();
    const selected = this.selection(rows);
    if (key === "up" || key === "down" || key === "page_up" || key === "page_down") {
      const delta = key === "up" ? -1 : key === "down" ? 1 : key === "page_up" ? -10 : 10;
      const index = rows.findIndex(row => row.key === selected?.key);
      this.selectedKey = rows[Math.max(0, Math.min(rows.length - 1, index + delta))]?.key ?? "";
      return { kind: "none" };
    }
    if (!selected) return { kind: "none" };

    if (selected.kind === "archive_header") {
      if (key === "enter" || key === "space") this.archiveOpen = !this.archiveOpen;
      if (key === "left") this.archiveOpen = false;
      if (key === "right") this.archiveOpen = true;
      return { kind: "none" };
    }
    if (selected.kind === "archived") {
      if (key === "left" || key === "parent") this.selectedKey = "archived";
      if (key === "enter" || key === "manage") return { kind: "manage", id: selected.room.id };
      return { kind: "none" };
    }
    if (selected.kind === "set") {
      if (key === "left" && selected.expanded) {
        this.collapsedSets.add(selected.name);
      } else if (key === "right") {
        if (!selected.expanded) this.collapsedSets.delete(selected.name);
        else if (selected.children[0]) this.selectedKey = selected.children[0];
      } else if (key === "enter") {
        if (selected.expanded) this.collapsedSets.add(selected.name);
        else this.collapsedSets.delete(selected.name);
      }
      return { kind: "none" };
    }

    if (selected.kind === "set_member") {
      if (key === "manage" && selected.room.id) return { kind: "manage", id: selected.room.id };
      if (key === "left" || key === "parent") {
        this.selectedKey = selected.parentKey;
        return { kind: "none" };
      }
      if (key === "enter") {
        return selected.room.open === false
          ? { kind: "go", path: selected.room.open_path ?? selected.room.path }
          : { kind: "room", id: selected.room.id };
      }
      return { kind: "none" };
    }

    const row = selected.row;
    const setAncestorRoom = !row.room && selected.inSet ? row.hiddenRoom : undefined;
    if (key === "left" || key === "parent") {
      if (key === "left" && row.children.length && row.expanded) {
        this.expandedRooms.delete(row.path); this.collapsedRooms.add(row.path);
      } else this.selectedKey = row.parent ?? row.path;
    }
    if (key === "right" || (key === "enter" && !row.room && !setAncestorRoom)) {
      if (row.children.length && !row.expanded) {
        this.expandedRooms.add(row.path); this.collapsedRooms.delete(row.path);
      } else if (key === "right") this.selectedKey = row.children[0] ?? row.path;
      else { this.expandedRooms.delete(row.path); this.collapsedRooms.add(row.path); }
    }
    const openable = row.room ?? setAncestorRoom;
    if (key === "manage" && openable?.id) return { kind: "manage", id: openable.id };
    if (key === "enter" && openable) {
      return openable.open === false ? { kind: "go", path: openable.open_path ?? openable.path }
        : { kind: "room", id: openable.id };
    }
    return { kind: "none" };
  }

  render(maxLines: number, resolvedRoom: string, color: boolean): string[] {
    const safe = sanitizeChatText;
    const accent = (text: string) => paintStyle(color, themeStyle("accent"), text);
    const warn = (text: string) => paintStyle(color, themeStyle("warn"), text);
    const muted = (text: string) => paintStyle(color, themeStyle("muted"), text);

    if (this.view === "folders") {
      const lines = this.tree.render(Math.max(1, maxLines - 1), resolvedRoom, color);
      return [`Folders · Tab rooms · Backspace up · ${safe(this.tree.root)}`, ...lines].slice(0, maxLines);
    }

    const list = this.list();
    const rows = this.viewRows(list);
    const selected = this.selection(rows);
    const notice = this.serverNotice ? muted(safe(this.serverNotice)) : null;
    const capacity = Math.max(1, maxLines - 3 - (notice ? 1 : 0));
    const index = Math.max(0, rows.findIndex(row => row.key === selected?.key));
    const start = Math.max(0, index - capacity + 1);
    const home = os.homedir();
    const displayPath = (p: string) => p === home ? "~" : p.startsWith(home + path.sep) ? path.join("~", path.relative(home, p)) : p;

    const countLabel = (n: number, singular: string, plural: string) => `${n} ${n === 1 ? singular : plural}`;
    const formatRoomDetails = (room: NavigatorRoom, roomPath: string): string => {
      // Running workers, then held, stale and folder-missing ones, each counted on its own.
      const held = [room.held ? `${room.held} held` : "", room.stale ? `${room.stale} stale` : "",
        room.missing ? `${room.missing} folder missing` : ""].filter(Boolean).map((part) => warn(` · ${part}`)).join("");
      const headless = `${room.headless ? ` · ${room.headless} headless` : ""}${held}${room.headless || held ? room.blocked ? warn(` · ${room.blocked} blocked`) : "" : ""}`;
      const blockers = room.open_blockers ? warn(` · ${room.open_blockers} blocker${room.open_blockers === 1 ? "" : "s"}`) : "";
      const state = room.move ?? room.lifecycle;
      const lifecycle = state ? warn(` · ${state}`) : "";
      const counts = room.open === false
        ? ` · not open${headless}${fs.existsSync(room.open_path ?? room.path) ? "" : " (unavailable)"}`
        : `${roomPath === this.current ? " *" : ""} · ${countLabel(room.agents, "agent", "agents")} · ${countLabel(room.consoles, "console", "consoles")}${headless}${room.unread ? ` · ${room.unread} for you` : ""}${fs.existsSync(room.path) ? "" : " (unavailable)"}${room.last_activity_at ? ` · ${formatRelativeTime(room.last_activity_at)}` : " · no events"}`;
      const recovery = room.recovery_workers?.map(worker => ` · Bring room up: /up ${safe(worker)}`).join("") ?? "";
      return `${lifecycle}${blockers}${counts}${recovery}`;
    };

    const lines = rows.slice(start, start + capacity).map(entry => {
      const cursor = entry.key === selected?.key ? accent("›") : " ";
      if (entry.kind === "archive_header") return `${cursor} ${this.archiveOpen ? "▾" : "▸"} ${accent(`Archived (${entry.count})`)}`;
      if (entry.kind === "archived") return `${cursor}   · ${accent(safe(entry.room.name))} ${muted(safe(displayPath(entry.room.path)))}`;
      if (entry.kind === "set") {
        const caret = entry.expanded ? "▾" : "▸";
        const heading = accent(`set ${safe(entry.name)}`);
        const roomCount = `${entry.memberCount} ${entry.memberCount === 1 ? "room" : "rooms"}`;
        const blocked = entry.blocked ? warn(` · ${entry.blocked} blocked`) : "";
        const blockers = entry.open_blockers ? warn(` · ${entry.open_blockers} blocker${entry.open_blockers === 1 ? "" : "s"}`) : "";
        const rollup = !entry.expanded
          ? ` · ${countLabel(entry.agents, "agent", "agents")} · ${countLabel(entry.consoles, "console", "consoles")}${entry.headless ? ` · ${entry.headless} headless` : ""}${entry.unread ? ` · ${entry.unread} for you` : ""}${blocked}${blockers}`
          : `${blocked}${blockers}`;
        return `${cursor} ${caret} ${heading} · ${roomCount}${rollup}`;
      }
      if (entry.kind === "set_member") {
        const room = entry.room;
        const short = safe(room.name);
        const pathHint = muted(` ${safe(displayPath(entry.path))}`);
        return `${cursor}   · ${accent(short)}${formatRoomDetails(room, entry.path)}${pathHint}`;
      }
      const row = entry.row;
      const room = row.room;
      const rootLabel = displayPath(row.path);
      const directory = row.parent ? path.relative(row.parent, row.path) : rootLabel;
      const name = safe(directory) + (room && room.name !== path.basename(row.path) ? ` #${safe(room.name)}` : "");
      const hidden = entry.inSet
        ? ` (in set ${safe(entry.inSet)})`
        : row.hiddenRoom ? row.hiddenRoom.active ? " (room outside filter)" : " (inactive room)" : "";
      const label = room ? accent(name) : muted(name + hidden);
      const details = room ? formatRoomDetails(room, row.path) : "";
      const blockedBelow = row.blocked - (room?.blocked ?? 0);
      const agentsBelow = row.agents - (room?.agents ?? 0);
      const consolesBelow = row.consoles - (room?.consoles ?? 0);
      const rollup = !row.expanded && row.children.length
        ? ` · +${countLabel(agentsBelow, "agent", "agents")} · ${countLabel(consolesBelow, "console", "consoles")}${row.unread - (room?.unread ?? 0) ? ` · ${row.unread - (room?.unread ?? 0)} for you` : ""}${blockedBelow ? warn(` · ${blockedBelow} blocked`) : ""} below` : "";
      return `${cursor} ${"  ".repeat(row.depth)}${row.children.length ? row.expanded ? "▾" : "▸" : "·"} ${label}${details}${rollup}`;
    });

    if (!lines.length) lines.push("No matching rooms.");
    const setsNote = this.setEntries.length > 0
      ? ` · ${this.setEntries.length} ${this.setEntries.length === 1 ? "set" : "sets"}`
      : "";
    return [`Rooms${setsNote} · ${this.allOpen ? "All open" : "Active"} · sort: ${this.sort} · ${list.length} rooms`,
      `${this.searching ? "Filter ›" : "Filter:"} ${safe(this.query) || "—"}`,
      ...lines, ...(notice ? [notice] : []), this.notice ?? "↑↓ select · ←→ branches · Enter open · m actions · / filter · s sort · a active/all · Tab folders · Esc close"].slice(0, maxLines);
  }
}

function setHeaderKey(name: string): string {
  return `set:${name}`;
}

function setMemberKey(name: string, memberPath: string): string {
  return `set:${name}:${memberPath}`;
}

function treeForSelection(tree: RoomTree, selected: string, rooms: NavigatorRoom[], current: string): RoomTree {
  if (tree.selected === selected) return tree;
  return new RoomTree(selected, rooms, current, true);
}
