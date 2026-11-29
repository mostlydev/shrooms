import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProtocolError } from "./errors.js";
import type { SqliteDatabase } from "./sqlite.js";
import type { PathRoom } from "./types.js";
import type { LaunchAgent } from "./workspace-launch.js";

export const ROOM_SET_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const SET_GOAL_ID_PATTERN = /^SG([1-9]\d*)$/i;
export const MAX_SET_ROOMS = 16;
export const LITERAL_GLOB_PATTERN = /[*?[]/;

export function isSetGoalId(value: string): boolean {
  return SET_GOAL_ID_PATTERN.test(value.trim());
}

export function parseSetGoalId(value: string): number {
  const match = SET_GOAL_ID_PATTERN.exec(value.trim());
  if (!match) {
    throw new ProtocolError("invalid_input", `Invalid set goal id ${JSON.stringify(value)}. Expected SG<number>, e.g. SG1.`);
  }
  return Number(match[1]);
}

export interface RoomSetMember {
  position: number;
  canonical_path: string;
  room_id: string | null;
}

export interface RoomSet {
  name: string;
  default_agents: LaunchAgent[] | null;
  restricted: boolean;
  created_at: string;
  updated_at: string;
  members: RoomSetMember[];
}

export interface SaveRoomSetInput {
  name: string;
  default_agents?: LaunchAgent[] | null;
  restricted?: boolean;
  members: Array<{ canonical_path: string; room_id?: string | null }>;
  at: string;
}

interface RoomSetRow {
  name: string;
  default_agents_json: string | null;
  restricted: number;
  created_at: string;
  updated_at: string;
}

interface RoomSetMemberRow {
  set_name: string;
  position: number;
  canonical_path: string;
  room_id: string | null;
}

export function validateRoomSetName(name: string): string {
  if (!ROOM_SET_NAME_PATTERN.test(name)) {
    throw new ProtocolError(
      "invalid_input",
      `Invalid set name ${JSON.stringify(name)}. Use lowercase letters, digits, '_' or '-', starting with a letter or digit, up to 48 characters (no '/', '\\', '.', or spaces).`
    );
  }
  return name;
}

export function isPathOnlyArg(arg: string): boolean {
  return arg.includes("/") || arg.includes("\\") || arg.startsWith(".") || arg.startsWith("~");
}

export function expandHomePath(arg: string, homeDir = os.homedir()): string {
  if (arg === "~") return homeDir;
  if (arg.startsWith("~/") || arg.startsWith("~\\")) return path.join(homeDir, arg.slice(2));
  return arg;
}

export type ResolvedTarget =
  | { kind: "set"; set: RoomSet }
  | { kind: "path"; path: string; raw: string }
  | { kind: "room"; room: PathRoom };

export interface ResolveTargetOrSetInput {
  arg: string;
  cwd?: string;
  homeDir?: string;
  forceSet?: boolean;
  lookupSet: (name: string) => RoomSet | null;
  /** Optional room selector fallback (room ID, declared name, suffix, `root`) for commands like `down` and `invite --in`. */
  lookupRoomSelector?: (selector: string) => PathRoom | null;
}

/**
 * Shared target resolver across `rooms up`, `rooms down`, and `rooms invite --in`.
 * Never guesses when an argument could mean both a saved set and a directory or open room.
 */
export function resolveTargetOrSet(input: ResolveTargetOrSetInput): ResolvedTarget {
  const { arg, lookupSet, lookupRoomSelector } = input;
  const cwd = input.cwd ?? process.cwd();
  const homeDir = input.homeDir ?? os.homedir();

  if (input.forceSet) {
    validateRoomSetName(arg);
    const set = lookupSet(arg);
    if (!set) {
      throw new ProtocolError("set_not_found", `No saved set named "${arg}". Run \`rooms set list\` to see saved sets.`);
    }
    return { kind: "set", set };
  }

  if (isPathOnlyArg(arg)) {
    const candidate = path.resolve(cwd, expandHomePath(arg, homeDir));
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
      return { kind: "path", path: fs.realpathSync(candidate), raw: arg };
    }
    if (lookupRoomSelector) {
      const room = lookupRoomSelector(arg);
      if (room) return { kind: "room", room };
    }
    throw new ProtocolError("room_not_found", `${arg} is not an existing directory.`);
  }

  const set = ROOM_SET_NAME_PATTERN.test(arg) ? lookupSet(arg) : null;
  const dirCandidate = path.resolve(cwd, arg);
  const dirExists = Boolean(fs.statSync(dirCandidate, { throwIfNoEntry: false })?.isDirectory());
  const dirRealPath = dirExists ? fs.realpathSync(dirCandidate) : null;
  const roomMatch = lookupRoomSelector ? lookupRoomSelector(arg) : null;

  if (set && dirRealPath) {
    throw new ProtocolError(
      "ambiguous_target",
      `"${arg}" matches both saved set "${set.name}" and directory ${dirRealPath}. Use ./${arg} for the folder or --set ${arg} for the set.`
    );
  }
  if (set && roomMatch) {
    throw new ProtocolError(
      "ambiguous_target",
      `"${arg}" matches both saved set "${set.name}" and open room ${roomMatch.canonical_path} (${roomMatch.room_id}). Use --in ${roomMatch.room_id} for the room or --set ${arg} for the set.`
    );
  }
  if (set) return { kind: "set", set };
  if (dirRealPath) return { kind: "path", path: dirRealPath, raw: arg };
  if (roomMatch) return { kind: "room", room: roomMatch };

  throw new ProtocolError("room_not_found", `No directory or saved set named "${arg}".`);
}

export class RoomSetStore {
  constructor(private readonly db: SqliteDatabase) {}

  private hydrate(row: RoomSetRow, members: RoomSetMemberRow[]): RoomSet {
    const parsedAgents = row.default_agents_json ? JSON.parse(row.default_agents_json) as LaunchAgent[] : null;
    return {
      name: row.name,
      default_agents: parsedAgents,
      restricted: Boolean(row.restricted),
      created_at: row.created_at,
      updated_at: row.updated_at,
      members: members.map((member) => ({
        position: member.position,
        canonical_path: member.canonical_path,
        room_id: member.room_id
      }))
    };
  }

  list(): RoomSet[] {
    const rows = this.db.prepare<[], RoomSetRow>(
      "SELECT name, default_agents_json, restricted, created_at, updated_at FROM room_sets ORDER BY name ASC"
    ).all();
    if (rows.length === 0) return [];
    const memberRows = this.db.prepare<[], RoomSetMemberRow>(
      "SELECT set_name, position, canonical_path, room_id FROM room_set_members ORDER BY set_name ASC, position ASC"
    ).all();
    const bySet = new Map<string, RoomSetMemberRow[]>();
    for (const row of memberRows) {
      const bucket = bySet.get(row.set_name);
      if (bucket) bucket.push(row);
      else bySet.set(row.set_name, [row]);
    }
    return rows.map((row) => this.hydrate(row, bySet.get(row.name) ?? []));
  }

  get(name: string): RoomSet | null {
    const row = this.db.prepare<[string], RoomSetRow>(
      "SELECT name, default_agents_json, restricted, created_at, updated_at FROM room_sets WHERE name = ?"
    ).get(name);
    if (!row) return null;
    const members = this.db.prepare<[string], RoomSetMemberRow>(
      "SELECT set_name, position, canonical_path, room_id FROM room_set_members WHERE set_name = ? ORDER BY position ASC"
    ).all(name);
    return this.hydrate(row, members);
  }

  save(input: SaveRoomSetInput): RoomSet {
    const name = validateRoomSetName(input.name);
    const deduped: Array<{ canonical_path: string; room_id: string | null }> = [];
    const seen = new Set<string>();
    for (const member of input.members) {
      if (seen.has(member.canonical_path)) continue;
      seen.add(member.canonical_path);
      deduped.push({ canonical_path: member.canonical_path, room_id: member.room_id ?? null });
    }
    if (deduped.length === 0) {
      throw new ProtocolError("invalid_input", "A saved set must include at least one directory.");
    }
    if (deduped.length > MAX_SET_ROOMS) {
      throw new ProtocolError("invalid_input", `A saved set can include at most ${MAX_SET_ROOMS} rooms (got ${deduped.length}).`);
    }

    // Fence against active room moves whose source and destination would collide inside this set.
    const activeMoves = this.db.prepare<[], { source_path: string; destination_path: string }>(`
      SELECT p.canonical_path AS source_path, m.destination_path AS destination_path
      FROM room_moves m
      JOIN path_rooms p ON p.room_id = m.source_room_id
      WHERE m.completed_at IS NULL
    `).all();
    for (const move of activeMoves) {
      if (seen.has(move.source_path) && seen.has(move.destination_path)) {
        throw new ProtocolError(
          "target_active",
          `Cannot save set "${name}" with both ${move.source_path} and ${move.destination_path} while a room move between them is in progress.`
        );
      }
    }

    const existing = this.db.prepare<[string], { created_at: string }>(
      "SELECT created_at FROM room_sets WHERE name = ?"
    ).get(name);
    const createdAt = existing?.created_at ?? input.at;
    const defaultAgentsJson = input.default_agents && input.default_agents.length > 0
      ? JSON.stringify(input.default_agents)
      : null;

    this.db.prepare(`
      INSERT INTO room_sets (name, default_agents_json, restricted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET
        default_agents_json = excluded.default_agents_json,
        restricted = excluded.restricted,
        updated_at = excluded.updated_at
    `).run(name, defaultAgentsJson, input.restricted ? 1 : 0, createdAt, input.at);

    this.db.prepare("DELETE FROM room_set_members WHERE set_name = ?").run(name);
    const insertMember = this.db.prepare(
      "INSERT INTO room_set_members (set_name, position, canonical_path, room_id) VALUES (?, ?, ?, ?)"
    );
    deduped.forEach((member, position) => {
      insertMember.run(name, position, member.canonical_path, member.room_id);
    });
    return this.get(name)!;
  }

  remove(name: string): boolean {
    return this.db.prepare("DELETE FROM room_sets WHERE name = ?").run(name).changes === 1;
  }

  setsContainingPath(canonicalPath: string): string[] {
    return this.db.prepare<[string], { set_name: string }>(
      "SELECT set_name FROM room_set_members WHERE canonical_path = ? ORDER BY set_name ASC"
    ).all(canonicalPath).map((row) => row.set_name);
  }

  checkMoveCollision(sourcePath: string, destinationPath: string): string[] {
    return this.db.prepare<[string, string], { set_name: string }>(`
      SELECT a.set_name
      FROM room_set_members a
      JOIN room_set_members b ON b.set_name = a.set_name
      WHERE a.canonical_path = ? AND b.canonical_path = ?
      ORDER BY a.set_name ASC
    `).all(sourcePath, destinationPath).map((row) => row.set_name);
  }

  /**
   * Atomically updates every saved set referencing `sourcePath` to point at
   * `destinationPath` and `destinationRoomId`. Called inside `finishRoomMove`.
   */
  relocateMember(sourcePath: string, destinationPath: string, destinationRoomId: string): void {
    // Defensive against any pre-existing collision so finishRoomMove never fails on PK conflict.
    this.db.prepare(`
      DELETE FROM room_set_members
      WHERE canonical_path = ?
        AND set_name IN (SELECT set_name FROM room_set_members WHERE canonical_path = ?)
    `).run(sourcePath, destinationPath);
    this.db.prepare(`
      UPDATE room_set_members
      SET canonical_path = ?, room_id = ?
      WHERE canonical_path = ?
    `).run(destinationPath, destinationRoomId, sourcePath);
  }

  syncMemberRoomId(canonicalPath: string, roomId: string): void {
    this.db.prepare(`
      UPDATE room_set_members
      SET room_id = ?
      WHERE canonical_path = ? AND (room_id IS NULL OR room_id != ?)
    `).run(roomId, canonicalPath, roomId);
  }
}
