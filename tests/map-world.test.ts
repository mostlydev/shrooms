import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, test } from "vitest";
import { TalkingStickService } from "../src/service.js";
import {
  MAP_LAYOUT_VERSION,
  ROOM_CLEARANCE,
  UNASSIGNED_PATCH_KEY,
  keeperPatchKey,
  seedMapWorld,
  slotOffset
} from "../src/map-world.js";
import { readPortalSnapshot } from "../src/portal-model.js";
import { filterPortalSnapshot } from "../src/portal/stream.js";
import { PORTAL_DATA_SECTIONS, resolveBuiltinThemeByName, type PortalDataSection } from "../src/portal/theme.js";

const HOST = "test-host-map-world";
const OP = "human:op";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-map-world-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const service = new TalkingStickService({
    dataDir,
    hostId: HOST,
    processLivenessChecker: () => "alive",
    receiverLivenessChecker: () => "gone"
  });
  cleanup.push(() => service.close());

  let dirCounter = 0;
  const makeRoom = (name: string) => {
    const dir = path.join(root, `room-${++dirCounter}-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    return service.joinPath({
      agent_id: OP,
      context_path: dir,
      process_metadata: { host_id: HOST, pid: 10, process_started_at: "t0", session_kind: "human_chat", display_name: "op" }
    });
  };

  let keeperCounter = 0;
  const registerKeeper = (alias: string, sessionId?: string, address?: string) => {
    const idx = ++keeperCounter;
    const thread = address ?? `thread-${idx}`;
    const sess = sessionId ?? `harness:${thread}`;
    const summary = service.registerKeeper({
      alias,
      agent_id: `codex:k${idx}`,
      endpoint: {
        transport: "codex_queue",
        address: thread,
        secret: null,
        harness_session_id: sess,
        host_id: HOST,
        pid: 100 + idx,
        process_started_at: "t0"
      }
    });
    const row = service.db.prepare("SELECT inbox_id FROM keeper_inboxes WHERE alias = ?").get(alias) as { inbox_id: string };
    return { ...summary, inbox_id: row.inbox_id, sessionId: sess };
  };

  return { root, dataDir, service, makeRoom, registerKeeper };
}

describe("G51 Slice 1: persistent map world storage and automatic placement", () => {
  test("seeding is deterministic, idempotent, and read-only snapshots never write", () => {
    const { dataDir, service, makeRoom, registerKeeper } = makeEnv();
    const k1 = registerKeeper("alpha-keeper");
    const k2 = registerKeeper("beta-keeper");
    const r1 = makeRoom("one");
    const r2 = makeRoom("two");
    service.setRoomKeeper({ room_id: r1.room_id, agent_id: OP, alias: k1.alias });

    const before = service.readMapWorld(new Set([r1.room_id, r2.room_id]), new Set([k1.alias, k2.alias]));
    expect(before).toBeDefined();
    expect(before!.layout_version).toBe(MAP_LAYOUT_VERSION);
    expect(before!.patches.some(p => p.kind === "unassigned")).toBe(true);
    expect(before!.patches.filter(p => p.kind === "keeper")).toHaveLength(2);
    expect(Object.keys(before!.rooms)).toHaveLength(2);

    // Re-running seedMapWorld is a strict no-op (identical world_id, layout_version, coordinates).
    const rowsBefore = service.db.prepare("SELECT * FROM map_patches ORDER BY patch_key").all();
    const slotsBefore = service.db.prepare("SELECT * FROM map_room_slots ORDER BY room_id").all();
    seedMapWorld(service.db, "2026-12-13T16:00:00.000Z");
    expect(service.db.prepare("SELECT * FROM map_patches ORDER BY patch_key").all()).toEqual(rowsBefore);
    expect(service.db.prepare("SELECT * FROM map_room_slots ORDER BY room_id").all()).toEqual(slotsBefore);

    // Reopening the same DB preserves the exact persisted opaque world_id.
    const reopened = new TalkingStickService({
      dataDir,
      hostId: HOST,
      processLivenessChecker: () => "alive",
      receiverLivenessChecker: () => "gone"
    });
    cleanup.push(() => reopened.close());
    expect(reopened.readMapWorld(new Set([r1.room_id, r2.room_id]), new Set([k1.alias, k2.alias]))?.world_id)
      .toBe(before!.world_id);

    // Two independent fresh DBs (even empty at initial migration) receive distinct opaque world_ids.
    const envB = makeEnv();
    const snapB = readPortalSnapshot(envB.dataDir);
    expect(snapB.world?.world_id).toBeTruthy();
    expect(snapB.world?.world_id).not.toBe(before!.world_id);

    // Delete a synthetic slot row directly to prove read-only snapshots never repair or write.
    service.db.prepare("DELETE FROM map_room_slots WHERE room_id = ?").run(r2.room_id);
    const snap = readPortalSnapshot(dataDir);
    expect(snap.world?.world_id).toBe(before!.world_id);
    expect(snap.world?.rooms[r2.room_id]).toBeUndefined();
    // Still absent in DB — readPortalSnapshot did not repair or mutate map tables.
    expect(service.db.prepare("SELECT room_id FROM map_room_slots WHERE room_id = ?").get(r2.room_id)).toBeUndefined();
  });

  test("world snapshots expose only opaque conversation_inbox and gate on world + rooms + keepers", () => {
    const { dataDir, service, makeRoom, registerKeeper } = makeEnv();
    const k = registerKeeper("garden-keeper");
    const r = makeRoom("meadow");
    service.setRoomKeeper({ room_id: r.room_id, agent_id: OP, alias: k.alias });

    const snap = readPortalSnapshot(dataDir);
    expect(snap.world).toBeDefined();
    const serialized = JSON.stringify(snap.world);
    // Raw internal inbox_id must never leave the DB layer.
    expect(serialized).not.toContain(k.inbox_id);
    expect(serialized).not.toContain("inbox_id");
    expect(serialized).not.toContain(HOST);
    expect(serialized).not.toContain("keeper-sess-");

    // Keeper patch and room slot both use opaque conversation_inbox matching the keeper entry.
    const keeperEntry = snap.keepers.find(entry => entry.alias === k.alias)!;
    const keeperPatch = snap.world!.patches.find(p => p.kind === "keeper")!;
    expect(keeperPatch.key).toBe(keeperEntry.inbox);
    expect(keeperPatch.alias).toBe(k.alias);
    const roomSlot = snap.world!.rooms[r.room_id]!;
    expect(roomSlot.patch_key).toBe(keeperEntry.inbox);

    // Gating: world requires world + rooms + keepers.
    const allAllowed = new Set<PortalDataSection>(PORTAL_DATA_SECTIONS);
    expect(filterPortalSnapshot(snap, allAllowed, "launch-1", 1).world).toBeDefined();

    for (const missing of ["world", "rooms", "keepers"] as const) {
      const partial = new Set<PortalDataSection>(PORTAL_DATA_SECTIONS);
      partial.delete(missing);
      expect(filterPortalSnapshot(snap, partial, "launch-1", 1).world, `missing ${missing}`).toBeUndefined();
    }
  });

  test("automatic placement covers creation, assign/clear, rename, reattach, unregister, archive, delete, and invariants", () => {
    const { service, makeRoom, registerKeeper } = makeEnv();
    const k1 = registerKeeper("moss-keeper", "harness:thread-moss", "thread-moss");
    const k2 = registerKeeper("fern-keeper", "harness:thread-fern", "thread-fern");

    const r1 = makeRoom("one");
    const r2 = makeRoom("two");
    const r3 = makeRoom("three");

    // Duplicate joinPath on existing room does not allocate a second slot.
    const r1Dup = service.joinPath({
      agent_id: "claude:helper",
      context_path: r1.canonical_path,
      process_metadata: { host_id: HOST, pid: 22, process_started_at: "t2", session_kind: "harness_cli", display_name: "claude" }
    });
    expect(r1Dup.room_id).toBe(r1.room_id);
    const slotCount = service.db.prepare("SELECT COUNT(*) AS c FROM map_room_slots WHERE room_id = ?").get(r1.room_id) as { c: number };
    expect(slotCount.c).toBe(1);

    // Assign r1 and r2 to moss-keeper: lowest free slots 0, 1; r3 stays unassigned untouched.
    const r3Before = service.db.prepare("SELECT patch_key, slot_index, dx, dy FROM map_room_slots WHERE room_id = ?").get(r3.room_id);
    service.setRoomKeeper({ room_id: r1.room_id, agent_id: OP, alias: k1.alias });
    service.setRoomKeeper({ room_id: r2.room_id, agent_id: OP, alias: k1.alias });
    const r1Slot = service.db.prepare("SELECT patch_key, slot_index, dx, dy FROM map_room_slots WHERE room_id = ?").get(r1.room_id) as { patch_key: string; slot_index: number; dx: number; dy: number };
    const r2Slot = service.db.prepare("SELECT patch_key, slot_index, dx, dy FROM map_room_slots WHERE room_id = ?").get(r2.room_id) as { patch_key: string; slot_index: number; dx: number; dy: number };
    expect(r1Slot.patch_key).toBe(keeperPatchKey(k1.inbox_id));
    expect(r2Slot.patch_key).toBe(keeperPatchKey(k1.inbox_id));
    expect(r1Slot.slot_index).toBeGreaterThanOrEqual(0);
    expect(r2Slot.slot_index).toBeGreaterThan(r1Slot.slot_index);
    expect(service.db.prepare("SELECT patch_key, slot_index, dx, dy FROM map_room_slots WHERE room_id = ?").get(r3.room_id)).toEqual(r3Before);

    // Failed setRoomKeeper leaves room on old patch untouched.
    expect(() => service.setRoomKeeper({ room_id: r1.room_id, agent_id: OP, alias: "nonexistent-keeper" })).toThrow();
    expect(service.db.prepare("SELECT patch_key, slot_index, dx, dy FROM map_room_slots WHERE room_id = ?").get(r1.room_id)).toEqual(r1Slot);

    // Member leave leaves slot_index, dx, dy unchanged.
    service.leaveRoom({ room_id: r1.room_id, agent_id: "claude:helper" });
    expect(service.db.prepare("SELECT patch_key, slot_index, dx, dy FROM map_room_slots WHERE room_id = ?").get(r1.room_id)).toEqual(r1Slot);

    // Alias rename keeps exact patch coordinates.
    const k1PatchBefore = service.db.prepare("SELECT x, y FROM map_patches WHERE patch_key = ?").get(keeperPatchKey(k1.inbox_id)) as { x: number; y: number };
    service.renameKeeper({ alias: k1.alias, new_alias: "moss-renamed", agent_id: OP });
    expect(service.db.prepare("SELECT x, y FROM map_patches WHERE patch_key = ?").get(keeperPatchKey(k1.inbox_id))).toEqual(k1PatchBefore);

    // In-place reattach of same inbox_id keeps exact patch coordinates.
    service.registerKeeper({
      alias: "moss-renamed",
      agent_id: k1.agent_id,
      endpoint: {
        transport: "codex_queue",
        address: "thread-moss",
        secret: null,
        harness_session_id: "harness:thread-moss",
        host_id: HOST,
        pid: 101,
        process_started_at: "t0"
      }
    });
    expect(service.db.prepare("SELECT x, y FROM map_patches WHERE patch_key = ?").get(keeperPatchKey(k1.inbox_id))).toEqual(k1PatchBefore);

    // Archive reserves slot footprint; next room assigned to that patch skips the archived slot!
    service.setRoomArchived({ room_id: r1.room_id, archived: true, agent_id: OP });
    expect(service.db.prepare("SELECT slot_index FROM map_room_slots WHERE room_id = ?").get(r1.room_id)).toEqual({ slot_index: r1Slot.slot_index });
    service.setRoomKeeper({ room_id: r3.room_id, agent_id: OP, alias: "moss-renamed" });
    const r3OnK1 = service.db.prepare("SELECT slot_index FROM map_room_slots WHERE room_id = ?").get(r3.room_id) as { slot_index: number };
    expect(r3OnK1.slot_index).not.toBe(r1Slot.slot_index);
    expect(r3OnK1.slot_index).not.toBe(r2Slot.slot_index);

    // Delete frees ONLY that slot_index; next room takes the lowest free non-colliding hole (reusing r2's freed slot).
    service.leaveRoom({ room_id: r2.room_id, agent_id: OP });
    expect(service.db.prepare("SELECT room_id FROM map_room_slots WHERE room_id = ?").get(r2.room_id)).toBeUndefined();
    const r4 = makeRoom("four");
    service.setRoomKeeper({ room_id: r4.room_id, agent_id: OP, alias: "moss-renamed" });
    const r4OnK1 = service.db.prepare("SELECT slot_index FROM map_room_slots WHERE room_id = ?").get(r4.room_id) as { slot_index: number };
    expect(r4OnK1.slot_index).toBeLessThanOrEqual(r2Slot.slot_index);
    expect(r4OnK1.slot_index).not.toBe(r1Slot.slot_index);
    expect(r4OnK1.slot_index).not.toBe(r3OnK1.slot_index);

    // Unregister relocates ONLY affected rooms to unassigned in deterministic order and frees the patch.
    service.unregisterKeeper({ alias: "moss-renamed", agent_id: OP });
    expect(service.db.prepare("SELECT patch_key FROM map_patches WHERE patch_key = ?").get(keeperPatchKey(k1.inbox_id))).toBeUndefined();
    expect((service.db.prepare("SELECT patch_key FROM map_room_slots WHERE room_id = ?").get(r3.room_id) as { patch_key: string }).patch_key).toBe(UNASSIGNED_PATCH_KEY);
    expect((service.db.prepare("SELECT patch_key FROM map_room_slots WHERE room_id = ?").get(r4.room_id) as { patch_key: string }).patch_key).toBe(UNASSIGNED_PATCH_KEY);
    // Unrelated k2 patch stayed untouched.
    expect(service.db.prepare("SELECT patch_key FROM map_patches WHERE patch_key = ?").get(keeperPatchKey(k2.inbox_id))).toBeDefined();
  });

  test("boxed-in patch searches outward past blocked rings without moving neighbors, and rollback writes nothing", () => {
    const { service, makeRoom, registerKeeper } = makeEnv();
    const k = registerKeeper("boxed-keeper");
    const anchor = service.db.prepare("SELECT x, y FROM map_patches WHERE patch_key = ?").get(keeperPatchKey(k.inbox_id)) as { x: number; y: number };

    // Fill ring 0 of boxed-keeper (including archived rooms whose footprints still reserve space).
    const blockers: Array<{ id: string; x: number; y: number }> = [];
    for (let i = 0; i < 8; i++) {
      const rm = makeRoom(`blocker-${i}`);
      service.setRoomKeeper({ room_id: rm.room_id, agent_id: OP, alias: k.alias });
      if (i % 2 === 0) service.setRoomArchived({ room_id: rm.room_id, archived: true, agent_id: OP });
      const slot = service.db.prepare("SELECT dx, dy FROM map_room_slots WHERE room_id = ?").get(rm.room_id) as { dx: number; dy: number };
      blockers.push({ id: rm.room_id, x: anchor.x + slot.dx, y: anchor.y + slot.dy });
    }
    const snapshotBefore = service.db.prepare("SELECT room_id, patch_key, slot_index, dx, dy FROM map_room_slots ORDER BY room_id").all();

    // Assign a 9th room to the boxed-in patch: succeeds on outer ring, never moves neighbors, clears all footprints!
    const overflow = makeRoom("overflow-room");
    service.setRoomKeeper({ room_id: overflow.room_id, agent_id: OP, alias: k.alias });
    const overflowSlot = service.db.prepare("SELECT slot_index, dx, dy FROM map_room_slots WHERE room_id = ?").get(overflow.room_id) as { slot_index: number; dx: number; dy: number };
    expect(overflowSlot.slot_index).toBeGreaterThanOrEqual(8);
    const ox = anchor.x + overflowSlot.dx;
    const oy = anchor.y + overflowSlot.dy;
    for (const b of blockers) {
      expect(Math.hypot(ox - b.x, oy - b.y)).toBeGreaterThanOrEqual(ROOM_CLEARANCE - 0.01);
    }
    // Every previous room stayed at its exact original coordinates.
    const existingAfter = service.db.prepare("SELECT room_id, patch_key, slot_index, dx, dy FROM map_room_slots WHERE room_id != ? ORDER BY room_id").all(overflow.room_id);
    expect(existingAfter).toEqual(snapshotBefore);

    // Failed write transaction rolls back all map world mutations cleanly.
    const patchesBefore = service.db.prepare("SELECT * FROM map_patches ORDER BY patch_key").all();
    const slotsBefore = service.db.prepare("SELECT * FROM map_room_slots ORDER BY room_id").all();
    expect(() => {
      service.db.transaction(() => {
        service.db.prepare("UPDATE map_patches SET x = x + 999 WHERE patch_key = ?").run(keeperPatchKey(k.inbox_id));
        throw new Error("simulated failure");
      })();
    }).toThrow("simulated failure");
    expect(service.db.prepare("SELECT * FROM map_patches ORDER BY patch_key").all()).toEqual(patchesBefore);
    expect(service.db.prepare("SELECT * FROM map_room_slots ORDER BY room_id").all()).toEqual(slotsBefore);
  });
});

interface RegionsApi {
  computeRegionsGeometry: (groups: unknown[], cache?: Map<string, unknown>) => Array<{
    key: string;
    cacheKey: string;
    segments: number[][];
    chains: number[][][];
    spokes: number[][];
    cacheHit: boolean;
  }>;
  traceTerrainTile: (tileX: number, tileY: number, seed: string) => number[][];
  worldToScreen: (wx: number, wy: number, cam: { x: number; y: number; scale: number }, vw: number, vh: number) => { x: number; y: number };
  screenToWorld: (sx: number, sy: number, cam: { x: number; y: number; scale: number }, vw: number, vh: number) => { x: number; y: number };
  zoomCameraAt: (cam: { x: number; y: number; scale: number }, nextScale: number, sx: number, sy: number, vw: number, vh: number) => { x: number; y: number; scale: number };
  worldCameraStorageKey: (worldId: string) => string;
  regionColorForKey: (key: string, isKeeper: boolean) => string;
}

function loadOrreryRegionsApi(): RegionsApi {
  const code = fs.readFileSync(path.resolve("themes/orrery/theme.js"), "utf8");
  const noop = () => {};
  const sandbox: Record<string, unknown> = {
    document: {
      documentElement: { classList: { add: noop }, style: {} },
      body: { classList: { add: noop, remove: noop, toggle: noop }, appendChild: noop },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: noop
    },
    navigator: {},
    console,
    Math, Set, Map, Array, Object, Number, String, Boolean, JSON, Float64Array, Uint8Array, Date, RegExp,
    parseInt, parseFloat, isFinite, isNaN,
    setTimeout, clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop })
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.RoomsOrrery as RegionsApi;
}

function segmentsIntersect(a: number[], b: number[]): boolean {
  const [x1, y1, x2, y2] = a as [number, number, number, number];
  const [x3, y3, x4, y4] = b as [number, number, number, number];
  const d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(d) < 1e-9) return false;
  const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / d;
  const u = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / d;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

describe("G51 Regions geometry, caching, camera invertibility, and theme isolation", () => {
  test("smooth-min region contours are order-invariant, deterministic, and produce distinct non-rosette silhouettes", () => {
    const api = loadOrreryRegionsApi();
    const rooms = [
      { id: "r1", x: -135, y: -63 },
      { id: "r2", x: 28, y: -147 },
      { id: "r3", x: 158, y: -33 },
      { id: "r4", x: -78, y: 117 }
    ];
    const gForward = api.computeRegionsGeometry([{ key: "k1", isKeeper: true, x: 0, y: 0, rooms }]);
    const gReversed = api.computeRegionsGeometry([{ key: "k1", isKeeper: true, x: 0, y: 0, rooms: [...rooms].reverse() }]);
    expect(gForward[0]!.segments.length).toBeGreaterThan(20);
    expect(gForward[0]!.cacheKey).toBe(gReversed[0]!.cacheKey);
    expect(gForward[0]!.segments).toEqual(gReversed[0]!.segments);
    expect(gForward[0]!.spokes).toEqual(gReversed[0]!.spokes);

    // Distinctive organic silhouettes: two different keeper keys get varied radii/angles (not identical rosettes).
    const sA = [0, 1, 2, 3].map(i => slotOffset(i, "keeper:alpha"));
    const sB = [0, 1, 2, 3].map(i => slotOffset(i, "keeper:beta"));
    expect(sA).not.toEqual(sB);
    // Slot offsets are strictly immutable per (patchKey, slotIndex).
    expect([0, 1, 2, 3].map(i => slotOffset(i, "keeper:alpha"))).toEqual(sA);
  });

  test("neighbor repulsion prevents crossing between unequal-density and unassigned neighbors, and cache hits distant regions", () => {
    const api = loadOrreryRegionsApi();
    const cache = new Map<string, unknown>();
    const south = { key: "south", isKeeper: true, x: 165, y: 120, rooms: [{ x: 42, y: 174 }, { x: 218, y: 8 }, { x: 336, y: 172 }] };
    const unassigned = { key: "unassigned", isKeeper: false, x: -75, y: 235, rooms: [{ x: -130, y: 235 }, { x: -12, y: 252 }] };
    const distant = { key: "distant", isKeeper: true, x: 1400, y: -900, rooms: [{ x: 1280, y: -940 }, { x: 1520, y: -860 }] };

    const first = api.computeRegionsGeometry([south, unassigned, distant], cache);
    expect(first.every(g => g.cacheHit === false)).toBe(true);
    // Zero segment crossings between south-keeper and near-touching No keeper.
    let crossings = 0;
    for (const s1 of first[0]!.segments) {
      for (const s2 of first[1]!.segments) {
        if (segmentsIntersect(s1, s2)) crossings++;
      }
    }
    expect(crossings).toBe(0);
    // Unassigned has NO spokes; keeper has spokes.
    expect(first[0]!.spokes).toHaveLength(3);
    expect(first[1]!.spokes).toHaveLength(0);

    // Adding a room to south invalidates south + near neighbor unassigned, while distant hits cache bit-identically.
    const southPlus = { ...south, rooms: [...south.rooms, { x: 175, y: 255 }] };
    const second = api.computeRegionsGeometry([southPlus, unassigned, distant], cache);
    expect(second[0]!.cacheHit).toBe(false);
    expect(second[1]!.cacheHit).toBe(false);
    expect(second[2]!.cacheHit).toBe(true);
    expect(second[2]!.segments).toEqual(first[2]!.segments);
  });

  test("edge topologies: empty keeper compact contour, 1-room & collinear rooms, and foreign-node arm avoidance", () => {
    const api = loadOrreryRegionsApi();
    // Empty registered keeper keeps compact closed boundary and 0 spokes.
    const empty = api.computeRegionsGeometry([{ key: "empty", isKeeper: true, x: -300, y: 200, rooms: [] }]);
    expect(empty[0]!.segments.length).toBeGreaterThan(20);
    expect(empty[0]!.spokes).toHaveLength(0);

    // Single room & collinear rooms produce clean non-empty contours.
    const oneRoom = api.computeRegionsGeometry([{ key: "one", isKeeper: true, x: 0, y: 0, rooms: [{ x: 130, y: 0 }] }]);
    expect(oneRoom[0]!.segments.length).toBeGreaterThan(20);
    const collinear = api.computeRegionsGeometry([
      { key: "line", isKeeper: true, x: 0, y: 0, rooms: [{ x: -140, y: 0 }, { x: 140, y: 0 }] }
    ]);
    expect(collinear[0]!.segments.length).toBeGreaterThan(20);

    // Foreign node sitting directly between keeper A and its room suppresses crossing arm/spoke without moving nodes,
    // AND neighbor repulsion uses the actual suppressed field so the foreign cap stays strictly inside its own contour!
    const pointInsideSegments = (px: number, py: number, segs: number[][]): boolean => {
      let crossings = 0;
      for (const s of segs) {
        const [x1, y1, x2, y2] = s as [number, number, number, number];
        if ((y1 > py) !== (y2 > py)) {
          const xInt = x1 + ((py - y1) * (x2 - x1)) / (y2 - y1);
          if (xInt > px) crossings += 1;
        }
      }
      return crossings % 2 === 1;
    };
    const keeperBridge = { key: "keeper-bridge", isKeeper: true, x: 0, y: 0, rooms: [{ x: 300, y: 0 }] };
    const midUnassigned = { key: "unassigned", isKeeper: false, x: 0, y: 500, rooms: [{ x: 150, y: 5 }] };
    const warmCache = new Map<string, unknown>();
    // Warm the cache with keeperBridge alone first (unblocked arm), then introduce midUnassigned in BOTH orders.
    api.computeRegionsGeometry([keeperBridge], warmCache);
    for (const pair of [[keeperBridge, midUnassigned], [midUnassigned, keeperBridge]] as const) {
      const res = api.computeRegionsGeometry([...pair], warmCache);
      const kGeom = res.find(g => g.key === "keeper-bridge")!;
      const uGeom = res.find(g => g.key === "unassigned")!;
      expect(kGeom.spokes).toHaveLength(0);
      expect(kGeom.segments.length).toBeGreaterThan(20);
      expect(uGeom.segments.length).toBeGreaterThan(20);
      // Unassigned contour must strictly contain its own cap center (150, 5) — no phantom arm repulsion.
      expect(pointInsideSegments(150, 5, uGeom.segments)).toBe(true);
      // Keeper contour must contain its anchor (0, 0) and separated room lobe (300, 0), with zero crossings against unassigned.
      expect(pointInsideSegments(0, 0, kGeom.segments)).toBe(true);
      expect(pointInsideSegments(300, 0, kGeom.segments)).toBe(true);
      let crossCount = 0;
      for (const s1 of kGeom.segments) {
        for (const s2 of uGeom.segments) {
          if (segmentsIntersect(s1, s2)) crossCount += 1;
        }
      }
      expect(crossCount).toBe(0);
    }
  });

  test("terrain tiles are camera-independent, camera transforms are strictly invertible, and Lens/Basic remain untouched", () => {
    const api = loadOrreryRegionsApi();
    const tile1 = api.traceTerrainTile(0, 0, "seed-alpha");
    const tile2 = api.traceTerrainTile(0, 0, "seed-alpha");
    expect(tile1.length).toBeGreaterThan(10);
    expect(tile1).toEqual(tile2);

    const cam = { x: -85.5, y: 142.25, scale: 0.78 };
    const screen = api.worldToScreen(214.3, -98.7, cam, 1360, 850);
    const roundTrip = api.screenToWorld(screen.x, screen.y, cam, 1360, 850);
    expect(roundTrip.x).toBeCloseTo(214.3, 6);
    expect(roundTrip.y).toBeCloseTo(-98.7, 6);

    // Zooming at a pointer anchor keeps the exact world point under that screen pixel.
    const anchorBefore = api.screenToWorld(410, 290, cam, 1360, 850);
    const zoomed = api.zoomCameraAt(cam, 1.45, 410, 290, 1360, 850);
    const anchorAfter = api.screenToWorld(410, 290, zoomed, 1360, 850);
    expect(anchorAfter.x).toBeCloseTo(anchorBefore.x, 6);
    expect(anchorAfter.y).toBeCloseTo(anchorBefore.y, 6);

    // Camera preference key matches Portal.preference naming rule, stays scoped per world_id,
    // and avoids prefix truncation collisions for long world IDs.
    const keyA = api.worldCameraStorageKey("a1b2c3d4e5f60708");
    const keyB = api.worldCameraStorageKey("9988776655443322");
    const keyLongA = api.worldCameraStorageKey("shared-long-prefix-0123456789abcdef-alpha");
    const keyLongB = api.worldCameraStorageKey("shared-long-prefix-0123456789abcdef-beta");
    for (const k of [keyA, keyB, keyLongA, keyLongB]) {
      expect(k).toMatch(/^[a-z][a-z0-9.-]{0,40}$/);
    }
    expect(keyA).not.toBe(keyB);
    expect(keyLongA).not.toBe(keyLongB);

    // Lens and Basic manifests remain completely untouched (do not request world).
    expect(resolveBuiltinThemeByName("lens").allowedData.has("world")).toBe(false);
    expect(resolveBuiltinThemeByName("basic").allowedData.has("world")).toBe(false);
  });

  test("deletion bumps topology_revision via trigger, and PortalStream gates world SSE frames on world + rooms + keepers", async () => {
    const { dataDir, service, makeRoom, registerKeeper } = makeEnv();
    const { PortalStream } = await import("../src/portal/stream.js");
    const k = registerKeeper("stream-keeper");
    const r = makeRoom("stream-room");

    const revBeforeDelete = (service.db.prepare("SELECT topology_revision FROM map_world WHERE id = 1").get() as { topology_revision: number }).topology_revision;
    const stream = new PortalStream({ dataDir, readSnapshot: () => readPortalSnapshot(dataDir) });
    cleanup.push(() => stream.close());

    const fullEvents: string[] = [];
    const partialEvents: string[] = [];
    const allSections = new Set<PortalDataSection>(PORTAL_DATA_SECTIONS);
    const noKeepers = new Set<PortalDataSection>(PORTAL_DATA_SECTIONS);
    noKeepers.delete("keepers");
    const unsubFull = stream.subscribe({ allowedData: allSections, onEvent: ev => fullEvents.push(ev.kind) });
    const unsubPartial = stream.subscribe({ allowedData: noKeepers, onEvent: ev => partialEvents.push(ev.kind) });
    cleanup.push(() => { unsubFull(); unsubPartial(); });

    service.setRoomKeeper({ room_id: r.room_id, agent_id: OP, alias: k.alias });
    stream.syncNow();
    expect(fullEvents).toContain("world");
    expect(partialEvents).not.toContain("world");

    // Deleting the room fires ON DELETE CASCADE + AFTER DELETE trigger, bumping topology_revision.
    service.leaveRoom({ room_id: r.room_id, agent_id: OP });
    const revAfterDelete = (service.db.prepare("SELECT topology_revision FROM map_world WHERE id = 1").get() as { topology_revision: number }).topology_revision;
    expect(revAfterDelete).toBeGreaterThan(revBeforeDelete);
  });
});
