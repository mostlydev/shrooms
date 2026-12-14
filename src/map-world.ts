import { createHash, randomBytes } from "node:crypto";
import type { SqliteDatabase } from "./sqlite.js";

export const MAP_LAYOUT_VERSION = 1 as const;
export const UNASSIGNED_PATCH_KEY = "unassigned" as const;

/** World-unit geometry constants for persistent keeper patches and room slots. */
export const ROOM_FOOTPRINT_R = 46;
export const ROOM_CLEARANCE = 112;
export const ANCHOR_CLEARANCE = 76;
export const PATCH_BASE_R = 136;
export const PATCH_CLEARANCE = 360;
export const PATCH_ROOM_CLEARANCE = 186;

export interface PortalWorldPatch {
  key: string;
  kind: "keeper" | "unassigned";
  alias: string | null;
  x: number;
  y: number;
  radius: number;
  version: number;
}

export interface PortalWorldRoomSlot {
  patch_key: string;
  slot_index: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
}

export interface PortalWorldSnapshot {
  world_id: string;
  layout_version: number;
  terrain_seed: string;
  topology_revision: number;
  patches: PortalWorldPatch[];
  rooms: Record<string, PortalWorldRoomSlot>;
}

interface MapWorldRow {
  id: number;
  world_id: string;
  layout_version: number;
  terrain_seed: string;
  topology_revision: number;
  updated_at: string;
}

interface MapPatchRow {
  patch_key: string;
  x: number;
  y: number;
  radius: number;
  version: number;
  updated_at: string;
}

interface MapRoomSlotRow {
  room_id: string;
  patch_key: string;
  slot_index: number;
  dx: number;
  dy: number;
  updated_at: string;
}

/** DB-only internal patch key for a keeper inbox. Never emit raw inbox_id to clients. */
export function keeperPatchKey(inboxId: string): string {
  return `keeper:${inboxId}`;
}

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function stableUnit(seed: string): number {
  const digest = createHash("sha256").update(seed).digest();
  return digest.readUInt32BE(0) / 0xffffffff;
}

function pointToSegmentDist(
  px: number, py: number,
  ax: number, ay: number,
  bx: number, by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Deterministic relative slot offset (dx, dy) around a patch anchor.
 * Uses varied angular spacing and radial lengths derived strictly from the
 * stable patch key and slot index (independent of room count, alias, session,
 * or render order) so 2–5 room groups form distinctive organic silhouettes
 * rather than identical rosettes while keeping stored offsets immutable.
 */
export function slotOffset(slotIndex: number, patchKey = ""): { dx: number; dy: number } {
  let remaining = Math.max(0, Math.floor(slotIndex));
  let ring = 0;
  // Spread early slots across opposite sectors so 2-room patches form a balanced
  // wing, 3-room patches an asymmetric tripod, and 4–6 rooms grow one lobe at a time.
  const ring0Order = [0, 3, 1, 4, 2, 5];
  const baseRotDeg = patchKey ? stableUnit(`patch-rot:${patchKey}`) * 360 : 0;
  for (;;) {
    const count = 6 * (ring + 1);
    if (remaining < count) {
      const sector = ring === 0 ? ring0Order[remaining]! : remaining;
      const sectorSpan = 360 / count;
      const jitterUnit = stableUnit(`slot-ang:${patchKey}:${ring}:${sector}`) - 0.5;
      const radialUnit = stableUnit(`slot-rad:${patchKey}:${ring}:${sector}`) - 0.5;
      const maxAngJitter = ring === 0 ? 11 : Math.min(8, sectorSpan * 0.16);
      const baseRadius = 132 + ring * 116;
      const radius = baseRadius + radialUnit * (ring === 0 ? 34 : 24);
      const startDeg = baseRotDeg + (ring % 2 === 1 ? sectorSpan * 0.5 : 0);
      const deg = startDeg + sector * sectorSpan + jitterUnit * 2 * maxAngJitter;
      const rad = (deg * Math.PI) / 180;
      return {
        dx: round2(Math.cos(rad) * radius),
        dy: round2(Math.sin(rad) * radius)
      };
    }
    remaining -= count;
    ring += 1;
  }
}

/**
 * Deterministic candidate patch anchor coordinates spiralling outward from (0, 0).
 * Slightly asymmetric spacing produces natural cartographic patch geography.
 */
export function patchCandidate(index: number): { x: number; y: number } {
  const n = Math.max(0, Math.floor(index));
  if (n === 0) return { x: 0, y: 0 };
  let remaining = n - 1;
  let ring = 1;
  for (;;) {
    const count = 6 * ring;
    if (remaining < count) {
      const jitterA = (stableUnit(`cand-a:${n}`) - 0.5) * 14;
      const jitterR = (stableUnit(`cand-r:${n}`) - 0.5) * 56;
      const radius = 440 * ring + jitterR;
      const startDeg = ring % 2 === 1 ? -18 : 8;
      const rad = ((startDeg + (360 * remaining) / count + jitterA) * Math.PI) / 180;
      return {
        x: round2(Math.cos(rad) * radius),
        y: round2(Math.sin(rad) * radius)
      };
    }
    remaining -= count;
    ring += 1;
  }
}

export function hasMapWorldTables(db: SqliteDatabase): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'map_world'").get()
  );
}

function generateFreshWorldSeeds(): { worldId: string; terrainSeed: string } {
  const worldId = randomBytes(8).toString("hex");
  const terrainSeed = createHash("sha256")
    .update(JSON.stringify(["shrooms-terrain-v1", worldId]))
    .digest("hex")
    .slice(0, 16);
  return { worldId, terrainSeed };
}

function occupiedRoomWorldPositions(db: SqliteDatabase, excludeRoomId?: string): Array<{ x: number; y: number }> {
  const rows = db.prepare<[], { room_id: string; x: number; y: number; dx: number; dy: number }>(`
    SELECT s.room_id, p.x, p.y, s.dx, s.dy
    FROM map_room_slots s
    JOIN map_patches p ON p.patch_key = s.patch_key
  `).all();
  return rows
    .filter(row => row.room_id !== excludeRoomId)
    .map(row => ({ x: row.x + row.dx, y: row.y + row.dy }));
}

function allPatches(db: SqliteDatabase): MapPatchRow[] {
  return db.prepare<[], MapPatchRow>("SELECT * FROM map_patches ORDER BY patch_key ASC").all();
}

function allocatePatchAnchor(db: SqliteDatabase): { x: number; y: number } {
  const patches = allPatches(db);
  const rooms = occupiedRoomWorldPositions(db);
  for (let index = 0; index < 10_000; index += 1) {
    const candidate = patchCandidate(index);
    const hitsPatch = patches.some(
      patch => Math.hypot(candidate.x - patch.x, candidate.y - patch.y) < PATCH_CLEARANCE
    );
    if (hitsPatch) continue;
    const hitsRoom = rooms.some(
      room => Math.hypot(candidate.x - room.x, candidate.y - room.y) < PATCH_ROOM_CLEARANCE
    );
    if (hitsRoom) continue;
    return candidate;
  }
  // Unreachable in practice; deterministic fallback far outside any existing patch.
  const maxX = patches.reduce((acc, p) => Math.max(acc, p.x), 0);
  return { x: round2(maxX + PATCH_CLEARANCE), y: 0 };
}

function ensurePatchRow(db: SqliteDatabase, patchKey: string, nowIso: string): { patch: MapPatchRow; created: boolean } {
  const existing = db.prepare<[string], MapPatchRow>(
    "SELECT * FROM map_patches WHERE patch_key = ?"
  ).get(patchKey);
  if (existing) return { patch: existing, created: false };
  const anchor = allocatePatchAnchor(db);
  db.prepare(`INSERT INTO map_patches (patch_key, x, y, radius, version, updated_at)
    VALUES (?, ?, ?, ?, 1, ?)`).run(patchKey, anchor.x, anchor.y, PATCH_BASE_R, nowIso);
  const inserted = db.prepare<[string], MapPatchRow>(
    "SELECT * FROM map_patches WHERE patch_key = ?"
  ).get(patchKey)!;
  return { patch: inserted, created: true };
}

function allocateFreeRoomSlot(
  db: SqliteDatabase,
  patch: MapPatchRow,
  excludeRoomId?: string
): { slotIndex: number; dx: number; dy: number } {
  const taken = new Set(
    (db.prepare<[string], { slot_index: number }>(
      "SELECT slot_index FROM map_room_slots WHERE patch_key = ?"
    ).all(patch.patch_key)).map(row => row.slot_index)
  );
  const allOccupied = db.prepare<[], { room_id: string; patch_key: string; x: number; y: number; dx: number; dy: number }>(`
    SELECT s.room_id, s.patch_key, p.x, p.y, s.dx, s.dy
    FROM map_room_slots s
    JOIN map_patches p ON p.patch_key = s.patch_key
  `).all().filter(row => row.room_id !== excludeRoomId);
  const occupiedRooms = allOccupied.map(row => ({ x: row.x + row.dx, y: row.y + row.dy, foreign: row.patch_key !== patch.patch_key }));
  const foreignRooms = occupiedRooms.filter(r => r.foreign);
  const otherPatches = allPatches(db).filter(entry => entry.patch_key !== patch.patch_key);
  let fallback: { slotIndex: number; dx: number; dy: number } | null = null;
  const isKeeperPatch = patch.patch_key !== UNASSIGNED_PATCH_KEY;
  for (let slotIndex = 0; slotIndex < 50_000; slotIndex += 1) {
    if (taken.has(slotIndex)) continue;
    const offset = slotOffset(slotIndex, patch.patch_key);
    const wx = patch.x + offset.dx;
    const wy = patch.y + offset.dy;
    const hitsRoom = occupiedRooms.some(
      room => Math.hypot(wx - room.x, wy - room.y) < ROOM_CLEARANCE
    );
    if (hitsRoom) continue;
    const hitsOtherAnchor = otherPatches.some(
      other => Math.hypot(wx - other.x, wy - other.y) < ANCHOR_CLEARANCE
    );
    if (hitsOtherAnchor) continue;
    // Prefer a slot whose ownership spoke does not cut across a foreign anchor or foreign room.
    if (isKeeperPatch) {
      const spokeCrossesForeign =
        otherPatches.some(other => pointToSegmentDist(other.x, other.y, patch.x, patch.y, wx, wy) < 58) ||
        foreignRooms.some(room => pointToSegmentDist(room.x, room.y, patch.x, patch.y, wx, wy) < 58);
      if (spokeCrossesForeign) {
        if (!fallback) fallback = { slotIndex, dx: offset.dx, dy: offset.dy };
        if (slotIndex < 96) continue;
      }
    }
    return { slotIndex, dx: offset.dx, dy: offset.dy };
  }
  if (fallback) return fallback;
  throw new Error("Could not allocate a non-colliding room slot.");
}

export function ensureWorldRow(db: SqliteDatabase, nowIso: string): MapWorldRow {
  const existing = db.prepare<[], MapWorldRow>("SELECT * FROM map_world WHERE id = 1").get();
  if (existing) return existing;
  const { worldId, terrainSeed } = generateFreshWorldSeeds();
  db.prepare(`INSERT OR IGNORE INTO map_world (id, world_id, layout_version, terrain_seed, topology_revision, updated_at)
    VALUES (1, ?, ?, ?, 1, ?)`).run(worldId, MAP_LAYOUT_VERSION, terrainSeed, nowIso);
  return db.prepare<[], MapWorldRow>("SELECT * FROM map_world WHERE id = 1").get()!;
}

/**
 * Deterministic, idempotent first-boot seeding of the persistent world.
 * Runs inside a write transaction (e.g. migration after hook):
 * 1. "unassigned" patch
 * 2. existing keeper_inboxes ordered by inbox_id ASC
 * 3. existing path_rooms ordered by room_id ASC
 */
export function seedMapWorld(db: SqliteDatabase, nowIso: string): void {
  if (!hasMapWorldTables(db)) return;
  ensureWorldRow(db, nowIso);
  ensurePatchRow(db, UNASSIGNED_PATCH_KEY, nowIso);
  const inboxes = db.prepare<[], { inbox_id: string }>(
    "SELECT inbox_id FROM keeper_inboxes ORDER BY inbox_id ASC"
  ).all();
  for (const { inbox_id } of inboxes) {
    ensurePatchRow(db, keeperPatchKey(inbox_id), nowIso);
  }
  const rooms = db.prepare<[], { room_id: string; inbox_id: string | null }>(`
    SELECT r.room_id, k.inbox_id
    FROM path_rooms r
    LEFT JOIN room_keepers k ON k.room_id = r.room_id
    ORDER BY r.room_id ASC
  `).all();
  for (const room of rooms) {
    const existingSlot = db.prepare<[string], MapRoomSlotRow>(
      "SELECT * FROM map_room_slots WHERE room_id = ?"
    ).get(room.room_id);
    if (existingSlot) continue;
    const patchKey = room.inbox_id ? keeperPatchKey(room.inbox_id) : UNASSIGNED_PATCH_KEY;
    const { patch } = ensurePatchRow(db, patchKey, nowIso);
    const slot = allocateFreeRoomSlot(db, patch, room.room_id);
    db.prepare(`INSERT INTO map_room_slots (room_id, patch_key, slot_index, dx, dy, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(room.room_id, patchKey, slot.slotIndex, slot.dx, slot.dy, nowIso);
  }
}

export function bumpTopologyRevision(db: SqliteDatabase, nowIso: string): void {
  if (!hasMapWorldTables(db)) return;
  ensureWorldRow(db, nowIso);
  db.prepare("UPDATE map_world SET topology_revision = topology_revision + 1, updated_at = ? WHERE id = 1")
    .run(nowIso);
}

/**
 * Ensures a registered keeper inbox has a persistent patch anchor.
 * New registrations allocate in nearest vacant ground; existing patches keep geometry.
 */
export function ensureKeeperMapPatch(db: SqliteDatabase, inboxId: string, nowIso: string): void {
  if (!hasMapWorldTables(db)) return;
  ensureWorldRow(db, nowIso);
  ensurePatchRow(db, UNASSIGNED_PATCH_KEY, nowIso);
  ensurePatchRow(db, keeperPatchKey(inboxId), nowIso);
  bumpTopologyRevision(db, nowIso);
}

/**
 * Ensures a room has a persistent slot on its current patch (keeper or unassigned).
 * If the room already sits on that patch, its slot is untouched; otherwise only
 * that room moves to the destination patch's lowest free non-colliding slot.
 */
export function ensureRoomMapSlot(
  db: SqliteDatabase,
  roomId: string,
  inboxId: string | null,
  nowIso: string
): void {
  if (!hasMapWorldTables(db)) return;
  ensureWorldRow(db, nowIso);
  ensurePatchRow(db, UNASSIGNED_PATCH_KEY, nowIso);
  const targetPatchKey = inboxId ? keeperPatchKey(inboxId) : UNASSIGNED_PATCH_KEY;
  const { patch } = ensurePatchRow(db, targetPatchKey, nowIso);
  const existing = db.prepare<[string], MapRoomSlotRow>(
    "SELECT * FROM map_room_slots WHERE room_id = ?"
  ).get(roomId);
  if (existing && existing.patch_key === targetPatchKey) return;
  if (existing) {
    db.prepare("DELETE FROM map_room_slots WHERE room_id = ?").run(roomId);
  }
  const slot = allocateFreeRoomSlot(db, patch, roomId);
  db.prepare(`INSERT INTO map_room_slots (room_id, patch_key, slot_index, dx, dy, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(roomId, targetPatchKey, slot.slotIndex, slot.dx, slot.dy, nowIso);
  bumpTopologyRevision(db, nowIso);
}

/**
 * Relocates ONLY the rooms belonging to an unregistered keeper patch into the
 * "unassigned" patch's lowest free slots in deterministic room_id
 * order, then deletes the keeper's patch row and bumps topology_revision.
 */
export function relocateKeeperRoomsAndFreePatch(db: SqliteDatabase, inboxId: string, nowIso: string): void {
  if (!hasMapWorldTables(db)) return;
  ensureWorldRow(db, nowIso);
  const { patch: unassigned } = ensurePatchRow(db, UNASSIGNED_PATCH_KEY, nowIso);
  const patchKey = keeperPatchKey(inboxId);
  const affected = db.prepare<[string], { room_id: string }>(`
    SELECT s.room_id
    FROM map_room_slots s
    JOIN path_rooms r ON r.room_id = s.room_id
    WHERE s.patch_key = ?
    ORDER BY s.room_id ASC
  `).all(patchKey);
  for (const { room_id } of affected) {
    db.prepare("DELETE FROM map_room_slots WHERE room_id = ?").run(room_id);
    const slot = allocateFreeRoomSlot(db, unassigned, room_id);
    db.prepare(`INSERT INTO map_room_slots (room_id, patch_key, slot_index, dx, dy, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(room_id, UNASSIGNED_PATCH_KEY, slot.slotIndex, slot.dx, slot.dy, nowIso);
  }
  db.prepare("DELETE FROM map_patches WHERE patch_key = ?").run(patchKey);
  bumpTopologyRevision(db, nowIso);
}

/**
 * Strictly read-only projection of persistent world coordinates for portal snapshots
 * and streams. Never writes to SQLite, never exposes internal inbox_id, and projects
 * only entities visible in the caller's snapshot.
 */
export function readMapWorldSnapshot(
  db: SqliteDatabase,
  visibleRoomIds: ReadonlySet<string>,
  visibleKeepersByInboxId: ReadonlyMap<string, { conversation_inbox: string; alias: string }>
): PortalWorldSnapshot | undefined {
  if (!hasMapWorldTables(db)) return undefined;
  const world = db.prepare<[], MapWorldRow>("SELECT * FROM map_world WHERE id = 1").get();
  if (!world) return undefined;
  const patchRows = allPatches(db);
  const internalToPublicPatch = new Map<string, { publicKey: string; row: MapPatchRow }>();
  const patches: PortalWorldPatch[] = [];
  for (const row of patchRows) {
    if (row.patch_key === UNASSIGNED_PATCH_KEY) {
      internalToPublicPatch.set(row.patch_key, { publicKey: UNASSIGNED_PATCH_KEY, row });
      patches.push({
        key: UNASSIGNED_PATCH_KEY,
        kind: "unassigned",
        alias: null,
        x: row.x,
        y: row.y,
        radius: row.radius,
        version: row.version
      });
      continue;
    }
    if (!row.patch_key.startsWith("keeper:")) continue;
    const inboxId = row.patch_key.slice("keeper:".length);
    const visible = visibleKeepersByInboxId.get(inboxId);
    if (!visible) continue;
    internalToPublicPatch.set(row.patch_key, { publicKey: visible.conversation_inbox, row });
    patches.push({
      key: visible.conversation_inbox,
      kind: "keeper",
      alias: visible.alias,
      x: row.x,
      y: row.y,
      radius: row.radius,
      version: row.version
    });
  }
  const slotRows = db.prepare<[], MapRoomSlotRow>(
    "SELECT * FROM map_room_slots ORDER BY patch_key ASC, slot_index ASC"
  ).all();
  const rooms: Record<string, PortalWorldRoomSlot> = {};
  for (const slot of slotRows) {
    if (!visibleRoomIds.has(slot.room_id)) continue;
    const mapped = internalToPublicPatch.get(slot.patch_key);
    if (!mapped) continue;
    rooms[slot.room_id] = {
      patch_key: mapped.publicKey,
      slot_index: slot.slot_index,
      x: round2(mapped.row.x + slot.dx),
      y: round2(mapped.row.y + slot.dy),
      dx: slot.dx,
      dy: slot.dy
    };
  }
  return {
    world_id: world.world_id,
    layout_version: world.layout_version,
    terrain_seed: world.terrain_seed,
    topology_revision: world.topology_revision,
    patches,
    rooms
  };
}

export const MAP_COORD_LIMIT = 50_000;

export interface PlaceKeeperPatchInput {
  world_id: string;
  layout_version: number;
  topology_revision: number;
  patch_key: string;
  expected_version: number;
  x: number;
  y: number;
}

export type PlaceKeeperPatchResult =
  | { ok: true; x: number; y: number; version: number }
  | { ok: false; code: "invalid_input" | "stale_world" | "stale_patch" | "map_space_occupied"; message: string };

/**
 * Validates world/topology/version fences and occupied footprints (including
 * archived rooms and other anchors), then atomically moves ONLY the named
 * keeper patch to (x, y) and increments its patch version. Never moves
 * neighbors and never writes on refusal. Must run inside a write transaction.
 */
export function placeKeeperMapPatch(
  db: SqliteDatabase,
  input: PlaceKeeperPatchInput,
  nowIso: string
): PlaceKeeperPatchResult {
  if (!hasMapWorldTables(db)) {
    return { ok: false, code: "stale_world", message: "Map world state is not initialized." };
  }
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y) ||
      Math.abs(input.x) > MAP_COORD_LIMIT || Math.abs(input.y) > MAP_COORD_LIMIT) {
    return { ok: false, code: "invalid_input", message: "Choose finite coordinates within map bounds." };
  }
  if (!Number.isSafeInteger(input.expected_version) || input.expected_version < 1) {
    return { ok: false, code: "invalid_input", message: "expected_version must be a positive integer." };
  }
  if (input.patch_key === UNASSIGNED_PATCH_KEY || !input.patch_key.startsWith("keeper:")) {
    return { ok: false, code: "invalid_input", message: "Only keeper patches can be placed; No keeper stays fixed." };
  }
  const world = db.prepare<[], MapWorldRow>("SELECT * FROM map_world WHERE id = 1").get();
  if (!world || world.world_id !== input.world_id ||
      world.layout_version !== input.layout_version ||
      world.topology_revision !== input.topology_revision) {
    return { ok: false, code: "stale_world", message: "The map changed. Refresh before placing this keeper patch." };
  }
  const current = db.prepare<[string], MapPatchRow>("SELECT * FROM map_patches WHERE patch_key = ?").get(input.patch_key);
  if (!current || current.version !== input.expected_version) {
    return { ok: false, code: "stale_patch", message: "That keeper patch moved or changed. Refresh and try again." };
  }
  const nx = round2(input.x);
  const ny = round2(input.y);
  const otherPatches = allPatches(db).filter(entry => entry.patch_key !== input.patch_key);
  const otherRooms = db.prepare<[string], { x: number; y: number; dx: number; dy: number }>(`
    SELECT p.x, p.y, s.dx, s.dy
    FROM map_room_slots s
    JOIN map_patches p ON p.patch_key = s.patch_key
    WHERE s.patch_key != ?
  `).all(input.patch_key).map(row => ({ x: row.x + row.dx, y: row.y + row.dy }));
  const ownSlots = db.prepare<[string], { dx: number; dy: number }>(
    "SELECT dx, dy FROM map_room_slots WHERE patch_key = ?"
  ).all(input.patch_key);

  if (otherPatches.some(other => Math.hypot(nx - other.x, ny - other.y) < PATCH_CLEARANCE)) {
    return { ok: false, code: "map_space_occupied", message: "That spot is too close to another patch." };
  }
  if (otherRooms.some(room => Math.hypot(nx - room.x, ny - room.y) < PATCH_ROOM_CLEARANCE)) {
    return { ok: false, code: "map_space_occupied", message: "That spot overlaps another patch's rooms." };
  }
  for (const slot of ownSlots) {
    const rx = nx + slot.dx;
    const ry = ny + slot.dy;
    if (otherRooms.some(room => Math.hypot(rx - room.x, ry - room.y) < ROOM_CLEARANCE)) {
      return { ok: false, code: "map_space_occupied", message: "Moving this patch there would overlap another room." };
    }
    if (otherPatches.some(other => Math.hypot(rx - other.x, ry - other.y) < ANCHOR_CLEARANCE)) {
      return { ok: false, code: "map_space_occupied", message: "Moving this patch there would overlap another patch anchor." };
    }
  }
  const updated = db.prepare(`
    UPDATE map_patches
    SET x = ?, y = ?, version = version + 1, updated_at = ?
    WHERE patch_key = ? AND version = ?
  `).run(nx, ny, nowIso, input.patch_key, input.expected_version);
  if (updated.changes !== 1) {
    return { ok: false, code: "stale_patch", message: "That keeper patch moved or changed. Refresh and try again." };
  }
  return { ok: true, x: nx, y: ny, version: current.version + 1 };
}
