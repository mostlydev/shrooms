import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TalkingStickCommands } from "../src/commands.js";
import { openDatabase } from "../src/db.js";
import type { DerivedIdentity } from "../src/identity.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { PORTAL_ACTIONS, PortalActions } from "../src/portal/actions.js";
import { writeUserRoleDefault } from "../src/roles.js";
import { acquireOwnerLock } from "../src/server/daemon.js";
import { prepareServerRoot } from "../src/server/root.js";
import { serverPaths } from "../src/server/run.js";
import { readServerSnapshot } from "../src/server/snapshot.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { getCurrentProcessStartedAt } from "../src/process-utils.js";
import { TalkingStickService } from "../src/service.js";
import type { ProcessMetadata } from "../src/types.js";

const HOST = "test-host";
const OPERATOR: DerivedIdentity = {
  agent_id: "human:operator",
  process_metadata: { host_id: HOST, pid: process.pid, process_started_at: "Mon Jan 01 00:00:00 2026" }
};
const NON_OPERATOR: DerivedIdentity = {
  agent_id: "codex:intruder",
  process_metadata: { host_id: HOST, pid: process.pid, process_started_at: "Mon Jan 01 00:00:00 2026" }
};

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeMeta(pid: number, harness: string, sessionId: string, name: string): ProcessMetadata {
  return {
    host_id: HOST,
    pid,
    process_started_at: `start-${pid}`,
    session_kind: "harness_cli",
    display_name: name,
    harness_name: harness,
    harness_session_id: sessionId
  };
}

function makeDeclared(): ReadonlySet<string> {
  return new Set(PORTAL_ACTIONS.map((a) => a.name));
}

function makeService(dataDir: string): TalkingStickService {
  const db = openDatabase({ dataDir });
  return new TalkingStickService({
    db,
    dataDir,
    hostId: HOST,
    processLivenessChecker: () => "alive"
  });
}

describe("Portal G55 room roles and G54.3 model plan actions", () => {
  it("exposes room roles with Visual Designer + custom roles and applies fenced inline/batch edits without writing user defaults", async () => {
    const dataDir = makeTempDir("shrooms-g55-");
    const roomADir = path.join(dataDir, "room-a");
    const roomBDir = path.join(dataDir, "room-b");
    fs.mkdirSync(roomADir, { recursive: true });
    fs.mkdirSync(roomBDir, { recursive: true });

    const env = { ...process.env, TALKING_STICK_DATA_DIR: dataDir };
    writeUserRoleDefault("codex", ["implementer"], { env });
    const rolesJsonPath = path.join(dataDir, "roles.json");
    const originalRolesJson = fs.readFileSync(rolesJsonPath, "utf8");

    const service = makeService(dataDir);
    const commands = new TalkingStickCommands(service);
    try {
      const roomA = service.openRoom({ context_path: roomADir });
      const roomB = service.openRoom({ context_path: roomBDir });

      // Two agents of the SAME harness in roomA + one of them also in roomB
      service.joinPath({
        agent_id: "codex:seat-1",
        context_path: roomADir,
        process_metadata: makeMeta(4101, "codex", "sess-1", "codex-1")
      });
      service.joinPath({
        agent_id: "codex:seat-2",
        context_path: roomADir,
        process_metadata: makeMeta(4102, "codex", "sess-2", "codex-2")
      });
      service.joinPath({
        agent_id: "codex:seat-1",
        context_path: roomBDir,
        process_metadata: makeMeta(4101, "codex", "sess-1", "codex-1")
      });
      const stateA0 = service.getRoomState({ room_id: roomA.room_id, read_only: true });
      const stateB0 = service.getRoomState({ room_id: roomB.room_id, read_only: true });
      const joinA1 = { member: stateA0.members.find((m) => m.agent_id === "codex:seat-1")! };
      const joinA2 = { member: stateA0.members.find((m) => m.agent_id === "codex:seat-2")! };
      const joinB1 = { member: stateB0.members.find((m) => m.agent_id === "codex:seat-1")! };

      // Seed a custom role on codex:seat-2 so snapshot discovers it
      service.setRoomRoles({
        agent_id: OPERATOR.agent_id,
        room_id: roomA.room_id,
        changes: [{ subject: "agent:codex:seat-2", roles: ["custom-qa"] }],
        notify: () => ({ to_agent_ids: [], body: "" })
      });

      const snap0 = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR.agent_id, new Date());
      const viewA = snap0.rooms.find((r) => r.id === roomA.room_id)!;
      expect(viewA.roles.version).toBe(1);
      expect(viewA.roles.palette.find((p) => p.id === "visual-designer")).toMatchObject({
        id: "visual-designer",
        label: "Visual Designer"
      });
      expect(viewA.roles.palette.find((p) => p.id === "custom-qa")).toMatchObject({
        id: "custom-qa",
        custom: true
      });
      expect(viewA.roles.members["codex:seat-1"]).toMatchObject({
        assigned: null,
        effective: ["implementer"],
        source: "user",
        inherited: ["implementer"],
        inherited_source: "user",
        joined_at: joinA1.member.joined_at
      });
      expect(viewA.roles.members["codex:seat-2"]).toMatchObject({
        assigned: ["custom-qa"],
        effective: ["custom-qa"],
        source: "agent",
        joined_at: joinA2.member.joined_at
      });

      const actions = new PortalActions(dataDir, makeDeclared(), Date.now, 60_000, undefined, OPERATOR);
      try {
        // 1. Update ONLY codex:seat-1 in roomA to Visual Designer + custom-qa -> codex:seat-2 in roomA and codex:seat-1 in roomB untouched
        const r1 = await actions.run("room.set_roles", {
          request_id: "role-1",
          args: {
            rooms: [{
              room_id: roomA.room_id,
              expected_version: 1,
              changes: [{
                subject: "agent:codex:seat-1",
                roles: ["visual-designer", "custom-qa"],
                expected_joined_at: joinA1.member.joined_at
              }]
            }]
          }
        });
        expect(r1.status).toBe(200);
        expect(r1.body).toMatchObject({ ok: true, result: { rooms: [{ room_id: roomA.room_id, version: 2, recipients: ["codex:seat-1"] }] } });
        // B11: role notice goes ONLY to members whose effective roles changed (codex:seat-2 stayed custom-qa and must NOT be notified).
        const r1Seq = (r1.body as { ok: true; result: { rooms: Array<{ event_seq: number | null }> } }).result.rooms[0]!.event_seq;
        expect(typeof r1Seq).toBe("number");
        const r1Event = service.db.prepare<[number], { to_agent_id: string | null; payload_json: string }>(
          "SELECT to_agent_id, payload_json FROM room_events WHERE event_seq = ?"
        ).get(r1Seq!)!;
        expect(r1Event.to_agent_id).toBe("codex:seat-1");
        expect((JSON.parse(r1Event.payload_json) as { recipients?: string[] }).recipients).toBeUndefined();

        const snap1 = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR.agent_id, new Date());
        const viewA1 = snap1.rooms.find((r) => r.id === roomA.room_id)!;
        const viewB1 = snap1.rooms.find((r) => r.id === roomB.room_id)!;
        expect(viewA1.roles.members["codex:seat-1"]!.assigned).toEqual(["visual-designer", "custom-qa"]);
        expect(viewA1.roles.members["codex:seat-2"]!.assigned).toEqual(["custom-qa"]);
        expect(viewB1.roles.members["codex:seat-1"]!.assigned).toBeNull();
        expect(viewB1.roles.version).toBe(0);

        // 2. Explicit No roles ([]) vs Use inherited roles (null)
        const rNone = await actions.run("room.set_roles", {
          request_id: "role-none",
          args: {
            rooms: [{
              room_id: roomA.room_id,
              expected_version: 2,
              changes: [{
                subject: "agent:codex:seat-1",
                roles: [],
                expected_joined_at: joinA1.member.joined_at
              }]
            }]
          }
        });
        expect(rNone.status).toBe(200);
        const afterNone = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR.agent_id, new Date())
          .rooms.find((r) => r.id === roomA.room_id)!;
        expect(afterNone.roles.members["codex:seat-1"]!.assigned).toEqual([]);
        expect(afterNone.roles.members["codex:seat-1"]!.effective).toEqual([]);
        expect(afterNone.roles.members["codex:seat-1"]!.source).toBe("agent");

        // Room-level harness default + inherit null (still never touches user roles.json!)
        const rInherit = await actions.run("room.set_roles", {
          request_id: "role-inherit",
          args: {
            rooms: [{
              room_id: roomA.room_id,
              expected_version: 3,
              changes: [
                { subject: "harness:codex", roles: ["architect"] },
                { subject: "agent:codex:seat-1", roles: null, expected_joined_at: joinA1.member.joined_at }
              ]
            }]
          }
        });
        expect(rInherit.status).toBe(200);
        const afterInherit = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR.agent_id, new Date())
          .rooms.find((r) => r.id === roomA.room_id)!;
        expect(afterInherit.roles.members["codex:seat-1"]!.assigned).toBeNull();
        expect(afterInherit.roles.members["codex:seat-1"]!.effective).toEqual(["architect"]);
        expect(afterInherit.roles.members["codex:seat-1"]!.source).toBe("room");
        expect(afterInherit.roles.members["codex:seat-1"]!.inherited_source).toBe("room");
        expect(fs.readFileSync(rolesJsonPath, "utf8")).toBe(originalRolesJson);

        // 3. Stale expected_version fails closed with zero writes
        const rStaleVer = await actions.run("room.set_roles", {
          request_id: "role-stale-ver",
          args: {
            rooms: [{
              room_id: roomA.room_id,
              expected_version: 3,
              changes: [{ subject: "agent:codex:seat-1", roles: ["tester"], expected_joined_at: joinA1.member.joined_at }]
            }]
          }
        });
        expect(rStaleVer.status).toBe(409);
        expect(rStaleVer.body).toMatchObject({ ok: false, code: "stale_roles" });

        // 4. Wrong expected_joined_at fails closed with zero writes
        const rStaleMember = await actions.run("room.set_roles", {
          request_id: "role-stale-member",
          args: {
            rooms: [{
              room_id: roomA.room_id,
              expected_version: 4,
              changes: [{ subject: "agent:codex:seat-1", roles: ["tester"], expected_joined_at: "2020-01-01T00:00:00.000Z" }]
            }]
          }
        });
        expect(rStaleMember.status).toBe(409);
        expect(rStaleMember.body).toMatchObject({ ok: false, code: "stale_roles" });

        // 4b. B05: Departed member with expected_joined_at fails closed with zero writes
        service.leaveRoom({ room_id: roomA.room_id, agent_id: "codex:seat-2" });
        const rDeparted = await actions.run("room.set_roles", {
          request_id: "role-departed-member",
          args: {
            rooms: [{
              room_id: roomA.room_id,
              expected_version: 4,
              changes: [{ subject: "agent:codex:seat-2", roles: ["tester"], expected_joined_at: joinA2.member.joined_at }]
            }]
          }
        });
        expect(rDeparted.status).toBe(409);
        expect(rDeparted.body).toMatchObject({ ok: false, code: "stale_roles" });
        expect(service.getRoomRoles({ room_id: roomA.room_id }).version).toBe(4);

        // 5. Missing expected_joined_at for agent: subject rejected at parser (400)
        const rMissingJoined = await actions.run("room.set_roles", {
          request_id: "role-missing-joined",
          args: {
            rooms: [{
              room_id: roomA.room_id,
              expected_version: 4,
              changes: [{ subject: "agent:codex:seat-1", roles: ["tester"] }]
            }]
          }
        });
        expect(rMissingJoined.status).toBe(400);

        // 6. Atomic multi-room batch rollback: roomB ok (v0) + roomA stale (v1) -> NEITHER commits
        const rRollback = await actions.run("room.set_roles", {
          request_id: "role-batch-rollback",
          args: {
            rooms: [
              {
                room_id: roomB.room_id,
                expected_version: 0,
                changes: [{ subject: "agent:codex:seat-1", roles: ["reviewer"], expected_joined_at: joinB1.member.joined_at }]
              },
              {
                room_id: roomA.room_id,
                expected_version: 1,
                changes: [{ subject: "agent:codex:seat-1", roles: ["reviewer"], expected_joined_at: joinA1.member.joined_at }]
              }
            ]
          }
        });
        expect(rRollback.status).toBe(409);
        expect(service.getRoomRoles({ room_id: roomB.room_id }).version).toBe(0);

        // 7. Archived room refuses role writes
        const roomCDir = path.join(dataDir, "room-c");
        fs.mkdirSync(roomCDir, { recursive: true });
        const roomC = service.openRoom({ context_path: roomCDir });
        service.setRoomArchived({ agent_id: OPERATOR.agent_id, room_id: roomC.room_id, archived: true });
        const rArchived = await actions.run("room.set_roles", {
          request_id: "role-archived",
          args: {
            rooms: [{
              room_id: roomC.room_id,
              expected_version: 0,
              changes: [{ subject: "harness:codex", roles: ["tester"] }]
            }]
          }
        });
        expect(rArchived.status).toBe(409);
        expect(rArchived.body).toMatchObject({ ok: false, code: "room_archived" });

        // 7b. Down/closing room refuses role writes (B02)
        const roomDDir = path.join(dataDir, "room-d");
        fs.mkdirSync(roomDDir, { recursive: true });
        const roomD = service.openRoom({ context_path: roomDDir });
        service.db.prepare(
          "INSERT INTO room_down_attempts (attempt_id, room_id, actor, phase, started_at, deadline_at) VALUES ('down-roles-1', ?, ?, 'closing', '2026-12-15T00:00:00.000Z', '2026-12-15T00:10:00.000Z')"
        ).run(roomD.room_id, OPERATOR.agent_id);
        const rClosing = await actions.run("room.set_roles", {
          request_id: "role-closing",
          args: {
            rooms: [{
              room_id: roomD.room_id,
              expected_version: 0,
              changes: [{ subject: "harness:codex", roles: ["tester"] }]
            }]
          }
        });
        expect(rClosing.status).toBe(409);
        expect(rClosing.body).toMatchObject({ ok: false, code: "room_down" });

        // 7c. Room with an unfinished move refuses role writes (B03)
        const roomEDir = path.join(dataDir, "room-e");
        const roomEDest = path.join(dataDir, "room-e-dest");
        fs.mkdirSync(roomEDir, { recursive: true });
        fs.mkdirSync(roomEDest, { recursive: true });
        const roomE = service.openRoom({ context_path: roomEDir });
        const roomEDestRow = service.openRoom({ context_path: roomEDest });
        service.db.prepare(
          "INSERT INTO room_moves (source_room_id, destination_path, destination_room_id, plan_json, started_at) VALUES (?, ?, ?, '{}', '2026-12-15T00:00:00.000Z')"
        ).run(roomE.room_id, roomEDest, roomEDestRow.room_id);
        const rMoving = await actions.run("room.set_roles", {
          request_id: "role-moving",
          args: {
            rooms: [{
              room_id: roomE.room_id,
              expected_version: 0,
              changes: [{ subject: "harness:codex", roles: ["tester"] }]
            }]
          }
        });
        expect(rMoving.status).toBe(409);
        expect(rMoving.body).toMatchObject({ ok: false, code: "room_closing" });
      } finally {
        await actions.close();
      }

      // 8. Non-operator refused (403)
      const nonOpActions = new PortalActions(dataDir, makeDeclared(), Date.now, 60_000, undefined, NON_OPERATOR);
      try {
        const rForbidden = await nonOpActions.run("room.set_roles", {
          request_id: "role-non-op",
          args: {
            rooms: [{
              room_id: roomA.room_id,
              expected_version: 4,
              changes: [{ subject: "harness:codex", roles: ["tester"] }]
            }]
          }
        });
        expect(rForbidden.status).toBe(403);
        expect(rForbidden.body).toMatchObject({ ok: false, code: "operator_only" });
      } finally {
        await nonOpActions.close();
      }
      void commands;
    } finally {
      service.close();
    }
  });

  it("wires models.preview/apply/result/refresh with expected fences, stale/failed catalog blocks, and capability checks", async () => {
    const dataDir = makeTempDir("shrooms-g54-3-");
    const roomDir = path.join(dataDir, "room-main");
    const otherDir = path.join(dataDir, "room-other");
    fs.mkdirSync(roomDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });

    const service = makeService(dataDir);
    const root = prepareServerRoot(dataDir);
    const store = new ServerStore(serverDatabasePath(root.dir));
    const paths = serverPaths(root.dir);
    const lock = acquireOwnerLock(paths.lock, {
      pid: process.pid,
      process_started_at: getCurrentProcessStartedAt() ?? "live-daemon",
      socket_path: paths.legacySocket,
      capabilities: ["worker_model", "worker_model_codex", "model_plans", "model_catalog_v1"]
    }, () => "alive");

    try {
      const room = service.openRoom({ context_path: roomDir });
      const otherRoom = service.openRoom({ context_path: otherDir });
      service.joinPath({
        agent_id: "codex:w1",
        context_path: roomDir,
        process_metadata: makeMeta(process.pid, "codex", "codex-sess-1", "codex-w1")
      });
      const now = "2026-12-14T22:00:00.000Z";
      store.addWorker({
        worker_id: "w-codex-1",
        harness: "codex",
        cwd: roomDir,
        permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
        env: []
      }, OPERATOR.agent_id, now);
      store.recordGeneration({
        worker_id: "w-codex-1",
        generation: 1,
        session_id: "codex-sess-1",
        state: "idle",
        pid: process.pid,
        process_started_at: "proc-1",
        pgid: process.pid,
        started_at: now
      });
      store.updateGeneration("w-codex-1", 1, {
        thread_model: "gpt-alpha",
        thread_model_source: "observed",
        thread_effort: "low"
      });
      store.updateWorkerModelCatalog("w-codex-1", {
        models: [
          { id: "gpt-alpha", label: "Alpha", efforts: ["low", "medium", "high"], default_effort: "medium" },
          { id: "gpt-beta", label: "Beta", efforts: ["low", "high"], default_effort: "high" }
        ],
        default_model: "gpt-alpha",
        fetched_at: now
      });

      const snap = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR.agent_id, new Date());
      const workerSnap = snap.workers.find((w) => w.id === "w-codex-1")!;
      const fence = workerSnap.model!.fence!;

      const actions = new PortalActions(dataDir, makeDeclared(), Date.now, 60_000, undefined, OPERATOR);
      try {
        // 1. Preview effort-only change with valid expected fence + room_id
        const prev = await actions.run("models.preview", {
          request_id: "mp-1",
          args: {
            scope: { worker: "w-codex-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-codex-1", fence, room_id: room.room_id }
            }
          }
        });
        expect(prev.status).toBe(200);
        expect(prev.body.ok).toBe(true);
        const plan = (prev.body as { ok: true; result: { confirmation: string; targets: Array<{ worker: string; target_effort?: string; reason: string | null }> } }).result;
        expect(plan.confirmation).toMatch(/^[0-9a-f]{64}$/);
        expect(plan.targets[0]).toMatchObject({ worker: "w-codex-1", target_effort: "high", reason: null });

        // 2. Wrong room_id fails closed with zero writes
        const wrongRoom = await actions.run("models.preview", {
          request_id: "mp-wrong-room",
          args: {
            scope: { worker: "w-codex-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-codex-1", fence, room_id: otherRoom.room_id }
            }
          }
        });
        expect(wrongRoom.status).toBe(409);

        // 3. Stale expected fence fails closed with zero writes
        const staleFence = await actions.run("models.apply", {
          request_id: "ma-stale-fence",
          args: {
            scope: { worker: "w-codex-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-codex-1", fence: "0".repeat(24), room_id: room.room_id }
            },
            confirmation: plan.confirmation
          }
        });
        expect(staleFence.status).toBe(409);

        // 4. Failed catalog refresh blocks models.apply (zero writes!)
        store.updateWorkerModelCatalog("w-codex-1", {
          models: [
            { id: "gpt-alpha", label: "Alpha", efforts: ["low", "medium", "high"], default_effort: "medium" },
            { id: "gpt-beta", label: "Beta", efforts: ["low", "high"], default_effort: "high" }
          ],
          default_model: "gpt-alpha",
          fetched_at: now,
          refresh_status: "failed",
          refresh_error: "offline"
        } as never);
        const blockedApply = await actions.run("models.apply", {
          request_id: "ma-failed-cat",
          args: {
            scope: { worker: "w-codex-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-codex-1", fence, room_id: room.room_id }
            },
            confirmation: plan.confirmation
          }
        });
        expect(blockedApply.status).toBe(409);
        expect(blockedApply.body).toMatchObject({ ok: false, code: "target_active" });

        // 4b. B15: Stale catalog refresh blocks both preview and apply (zero writes!)
        store.updateWorkerModelCatalog("w-codex-1", {
          models: [
            { id: "gpt-alpha", label: "Alpha", efforts: ["low", "medium", "high"], default_effort: "medium" },
            { id: "gpt-beta", label: "Beta", efforts: ["low", "high"], default_effort: "high" }
          ],
          default_model: "gpt-alpha",
          fetched_at: now,
          refresh_status: "stale"
        } as never);
        const stalePreview = await actions.run("models.preview", {
          request_id: "mp-stale-cat",
          args: {
            scope: { worker: "w-codex-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-codex-1", fence, room_id: room.room_id }
            }
          }
        });
        expect(stalePreview.status).toBe(409);
        expect(stalePreview.body).toMatchObject({ ok: false, code: "target_active" });
        expect((stalePreview.body as { message?: string }).message).toMatch(/stale/i);
        const staleApply = await actions.run("models.apply", {
          request_id: "ma-stale-cat",
          args: {
            scope: { worker: "w-codex-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-codex-1", fence, room_id: room.room_id }
            },
            confirmation: plan.confirmation
          }
        });
        expect(staleApply.status).toBe(409);
        expect(staleApply.body).toMatchObject({ ok: false, code: "target_active" });
        expect((staleApply.body as { message?: string }).message).toMatch(/stale/i);
        expect(store.worker("w-codex-1")?.model_change_json).toBeNull();

        // Restore fresh catalog before lifecycle and keeper-inbox checks
        store.updateWorkerModelCatalog("w-codex-1", {
          models: [
            { id: "gpt-alpha", label: "Alpha", efforts: ["low", "medium", "high"], default_effort: "medium" },
            { id: "gpt-beta", label: "Beta", efforts: ["low", "high"], default_effort: "high" }
          ],
          default_model: "gpt-alpha",
          fetched_at: now
        });

        // 4c. B19: models.apply with expected.room_id refuses while the room is closing or moving (zero writes!)
        service.db.prepare(
          "INSERT INTO room_down_attempts (attempt_id, room_id, actor, phase, started_at, deadline_at) VALUES ('down-models-1', ?, ?, 'closing', ?, '2026-12-15T00:10:00.000Z')"
        ).run(room.room_id, OPERATOR.agent_id, now);
        try {
          const closingApply = await actions.run("models.apply", {
            request_id: "ma-room-closing",
            args: {
              scope: { worker: "w-codex-1" },
              edit: {
                effort: "high",
                expected: { worker_id: "w-codex-1", fence, room_id: room.room_id }
              },
              confirmation: plan.confirmation
            }
          });
          expect(closingApply.status).toBe(409);
          expect(closingApply.body).toMatchObject({ ok: false, code: "room_closing" });
          expect(store.worker("w-codex-1")?.model_change_json).toBeNull();
        } finally {
          service.db.prepare("DELETE FROM room_down_attempts WHERE attempt_id = 'down-models-1'").run();
        }
        service.db.prepare(
          "INSERT INTO room_moves (source_room_id, destination_path, destination_room_id, plan_json, started_at) VALUES (?, ?, ?, '{}', ?)"
        ).run(room.room_id, otherDir, otherRoom.room_id, now);
        try {
          const movingApply = await actions.run("models.apply", {
            request_id: "ma-room-moving",
            args: {
              scope: { worker: "w-codex-1" },
              edit: {
                effort: "high",
                expected: { worker_id: "w-codex-1", fence, room_id: room.room_id }
              },
              confirmation: plan.confirmation
            }
          });
          expect(movingApply.status).toBe(409);
          expect(movingApply.body).toMatchObject({ ok: false, code: "room_closing" });
          expect(store.worker("w-codex-1")?.model_change_json).toBeNull();
        } finally {
          service.db.prepare("DELETE FROM room_moves WHERE source_room_id = ?").run(room.room_id);
        }

        // 4d. B20: expected.keeper_inbox mismatch refuses ("This keeper changed"); matching inbox passes
        const keeperStart = getCurrentProcessStartedAt() ?? "proc-k1";
        service.registerKeeper({
          alias: "k-fence",
          agent_id: "codex:keeper-1",
          endpoint: {
            harness_session_id: "harness:codex-keeper-sess-1",
            host_id: HOST,
            pid: process.pid,
            process_started_at: keeperStart,
            transport: "codex_queue",
            address: "codex-keeper-sess-1",
            secret: "fixture-secret"
          }
        });
        const liveInbox = service.listKeepers({ conversationTokens: true }).find((k) => k.alias === "k-fence")!.conversation_inbox!;
        expect(liveInbox).toBeTruthy();
        store.addWorker({
          worker_id: "w-keeper-1",
          harness: "codex",
          cwd: roomDir,
          keeper: { alias: "k-fence", remote_control: false },
          permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
          env: []
        }, OPERATOR.agent_id, now);
        store.recordGeneration({
          worker_id: "w-keeper-1",
          generation: 1,
          session_id: "codex-keeper-sess-1",
          state: "idle",
          pid: process.pid,
          process_started_at: keeperStart,
          pgid: process.pid,
          started_at: now
        });
        store.updateGeneration("w-keeper-1", 1, {
          thread_model: "gpt-alpha",
          thread_model_source: "observed",
          thread_effort: "low"
        });
        store.updateWorkerModelCatalog("w-keeper-1", {
          models: [
            { id: "gpt-alpha", label: "Alpha", efforts: ["low", "high"], default_effort: "low" }
          ],
          default_model: "gpt-alpha",
          fetched_at: now
        });
        const keeperFence = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR.agent_id, new Date())
          .workers.find((w) => w.id === "w-keeper-1")!.model!.fence!;
        const wrongInbox = await actions.run("models.preview", {
          request_id: "mp-wrong-keeper-inbox",
          args: {
            scope: { worker: "w-keeper-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-keeper-1", fence: keeperFence, keeper_inbox: "0".repeat(64) }
            }
          }
        });
        expect(wrongInbox.body).toEqual({ ok: false, code: "target_active", message: expect.stringContaining("This keeper changed") });
        expect(wrongInbox.status).toBe(409);
        const okInbox = await actions.run("models.preview", {
          request_id: "mp-ok-keeper-inbox",
          args: {
            scope: { worker: "w-keeper-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-keeper-1", fence: keeperFence, keeper_inbox: liveInbox }
            }
          }
        });
        expect(okInbox.body).toEqual({ ok: true, result: expect.anything() });
        expect(okInbox.status).toBe(200);
        const keeperPlan = (okInbox.body as { ok: true; result: { confirmation: string } }).result;
        const appliedKeeper = await actions.run("models.apply", {
          request_id: "ma-ok-keeper-inbox",
          args: {
            scope: { worker: "w-keeper-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-keeper-1", fence: keeperFence, keeper_inbox: liveInbox }
            },
            confirmation: keeperPlan.confirmation
          }
        });
        expect(appliedKeeper.status).toBe(200);
        expect(appliedKeeper.body).toMatchObject({
          ok: true,
          result: { id: keeperPlan.confirmation, results: [{ worker: "w-keeper-1", status: "queued" }] }
        });
        const keeperResult = await actions.run("models.result", {
          request_id: "mr-ok-keeper-inbox",
          args: { confirmation: keeperPlan.confirmation }
        });
        expect(keeperResult.status).toBe(200);
        const rawInboxId = service.db.prepare<[string], { inbox_id: string }>(
          "SELECT inbox_id FROM keeper_inboxes WHERE alias = ?"
        ).get("k-fence")!.inbox_id;
        expect(rawInboxId).toBeTruthy();
        expect(JSON.stringify(okInbox.body)).not.toContain(rawInboxId);
        expect(JSON.stringify(appliedKeeper.body)).not.toContain(rawInboxId);
        expect(JSON.stringify(keeperResult.body)).not.toContain(rawInboxId);

        // Apply cleanly on w-codex-1
        const applied = await actions.run("models.apply", {
          request_id: "ma-ok",
          args: {
            scope: { worker: "w-codex-1" },
            edit: {
              effort: "high",
              expected: { worker_id: "w-codex-1", fence, room_id: room.room_id }
            },
            confirmation: plan.confirmation
          }
        });
        expect(applied.status).toBe(200);
        expect(applied.body).toMatchObject({
          ok: true,
          result: { id: plan.confirmation, results: [{ worker: "w-codex-1", status: "queued" }] }
        });

        // 5. models.result reads back receipt cleanly
        const res = await actions.run("models.result", {
          request_id: "mr-1",
          args: { confirmation: plan.confirmation }
        });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          ok: true,
          result: { id: plan.confirmation, results: [{ worker: "w-codex-1", status: "queued" }] }
        });

        // 6. models.refresh distinguishes missing model_catalog_v1 (Shrooms daemon upgrade required)
        lock();
        const oldLock = acquireOwnerLock(paths.lock, {
          pid: process.pid,
          process_started_at: getCurrentProcessStartedAt() ?? "live-daemon",
          socket_path: paths.legacySocket,
          capabilities: ["worker_model", "worker_model_codex", "model_plans"]
        }, () => "alive");
        try {
          const refUpgrade = await actions.run("models.refresh", {
            request_id: "mref-upgrade",
            args: { worker_id: "w-codex-1", fence }
          });
          expect(refUpgrade.status).toBe(409);
          expect(refUpgrade.body).toMatchObject({ ok: false, code: "daemon_upgrade_required" });
        } finally {
          oldLock();
        }
      } finally {
        await actions.close();
      }
    } finally {
      lock();
      store.close();
      service.close();
    }
  });

  it("proves two successive catalogs with unseen IDs, changed/removed options, mixed accounts, staged fleet drift, and offline refresh on one unchanged build", async () => {
    const dataDir = makeTempDir("shrooms-g54-two-cat-");
    const roomDir = path.join(dataDir, "room-fleet");
    fs.mkdirSync(roomDir, { recursive: true });

    const service = makeService(dataDir);
    const root = prepareServerRoot(dataDir);
    const store = new ServerStore(serverDatabasePath(root.dir));
    const paths = serverPaths(root.dir);
    const lock = acquireOwnerLock(paths.lock, {
      pid: process.pid,
      process_started_at: getCurrentProcessStartedAt() ?? "live-daemon",
      socket_path: paths.legacySocket,
      capabilities: ["worker_model", "worker_model_codex", "model_plans", "model_catalog_v1"]
    }, () => "alive");

    try {
      service.openRoom({ context_path: roomDir });
      const now = "2026-12-15T01:40:00.000Z";
      const later = "2026-12-15T01:45:00.000Z";

      for (const [workerId, agentId, sessId, pid, desired] of [
        ["w-acct-a", "codex:acct-a", "sess-a", process.pid, "running"],
        ["w-acct-b", "codex:acct-b", "sess-b", process.pid, "running"],
        ["w-offline", "codex:offline", "sess-off", process.pid, "stopped"]
      ] as const) {
        service.joinPath({
          agent_id: agentId,
          context_path: roomDir,
          process_metadata: makeMeta(pid, "codex", sessId, workerId)
        });
        store.addWorker({
          worker_id: workerId,
          harness: "codex",
          cwd: roomDir,
          model: workerId === "w-acct-a" ? "unseen-v1-legacy" : "shared-v1",
          permissions: { harness: "codex", sandbox: "workspace-write", approval: "on-request" },
          env: []
        }, OPERATOR.agent_id, now);
        if (desired === "stopped") {
          store.setDesired(workerId, "stopped", OPERATOR.agent_id, now);
        } else {
          store.recordGeneration({
            worker_id: workerId,
            generation: 1,
            session_id: sessId,
            state: "idle",
            pid,
            process_started_at: `proc-${workerId}`,
            pgid: pid,
            started_at: now
          });
          store.updateGeneration(workerId, 1, {
            thread_model: workerId === "w-acct-a" ? "unseen-v1-legacy" : "shared-v1",
            thread_model_source: "observed",
            thread_effort: "calm"
          });
        }
      }

      // Catalog v1: mixed accounts (acct-a has unseen-v1-legacy + shared-v1; acct-b only has shared-v1)
      store.updateWorkerModelCatalog("w-acct-a", {
        models: [
          { id: "unseen-v1-legacy", label: "Legacy V1", efforts: ["calm", "brisk"], default_effort: "calm" },
          { id: "shared-v1", label: "Shared One", efforts: ["calm", "brisk"], default_effort: "calm" }
        ],
        default_model: "shared-v1",
        fetched_at: now,
        account_binding: "acct-hash-a",
        refresh_status: "fresh"
      });
      store.updateWorkerModelCatalog("w-acct-b", {
        models: [
          { id: "shared-v1", label: "Shared One", efforts: ["calm"], default_effort: "calm" }
        ],
        default_model: "shared-v1",
        fetched_at: now,
        account_binding: "acct-hash-b",
        refresh_status: "fresh"
      });
      store.updateWorkerModelCatalog("w-offline", {
        models: [],
        default_model: null,
        fetched_at: now,
        refresh_status: "failed",
        refresh_error: "Reload failed. Showing last known catalog."
      });

      const actions = new PortalActions(dataDir, makeDeclared(), Date.now, 60_000, undefined, OPERATOR);
      try {
        // 1. Staged harness fleet preview under catalog v1 (heterogeneous: w-acct-a accepts brisk, w-acct-b skips unsupported effort, w-offline skips stopped)
        const v1Preview = await actions.run("models.preview", {
          request_id: "fleet-v1-prev",
          args: { scope: { harness: "codex" }, edit: { model: "shared-v1", effort: "brisk" } }
        });
        expect(v1Preview.status).toBe(200);
        const v1Plan = (v1Preview.body as { ok: true; result: { confirmation: string; targets: Array<{ worker: string; reason: string | null }> } }).result;
        expect(v1Plan.targets.find((t) => t.worker === "w-acct-a")?.reason).toBeNull();
        expect(v1Plan.targets.find((t) => t.worker === "w-acct-b")?.reason).toMatch(/unsupported/i);
        expect(v1Plan.targets.find((t) => t.worker === "w-offline")?.reason).toBe("Worker stopped");

        // 2. Catalog v2 arrives on the SAME unchanged build: unseen-v1-legacy removed, unseen-v2-nova added with unseen effort "hyper", shared-v1 relabeled
        store.updateWorkerModelCatalog("w-acct-a", {
          models: [
            { id: "unseen-v2-nova", label: "Nova 2099", efforts: ["calm", "hyper"], default_effort: "hyper" },
            { id: "shared-v1", label: "Shared Renamed", efforts: ["calm", "brisk"], default_effort: "brisk" }
          ],
          default_model: "unseen-v2-nova",
          fetched_at: later,
          account_binding: "acct-hash-a",
          refresh_status: "fresh"
        });

        // Snapshot exposes missing current pin (unseen-v1-legacy) without replacing it, plus the new unseen choice
        const snap2 = buildPortalSnapshot(service, readServerSnapshot(dataDir), OPERATOR.agent_id, new Date());
        const wA = snap2.workers.find((w) => w.id === "w-acct-a")!;
        expect(wA.model?.configured).toBe("unseen-v1-legacy");
        expect(wA.model?.thread).toBe("unseen-v1-legacy");
        expect(wA.model?.choices.map((c) => c.id)).toEqual(["unseen-v2-nova", "shared-v1"]);
        expect(wA.model?.choices.find((c) => c.id === "shared-v1")?.label).toBe("Shared Renamed");

        // 3. Staged v1 fleet confirmation is rejected after catalog v2 drift (zero writes)
        const staleApply = await actions.run("models.apply", {
          request_id: "fleet-v1-stale",
          args: {
            scope: { harness: "codex" },
            edit: { model: "shared-v1", effort: "brisk" },
            confirmation: v1Plan.confirmation
          }
        });
        expect(staleApply.status).toBe(400);
        expect(store.worker("w-acct-a")?.model_change_json).toBeNull();

        // 4. Fresh v2 preview + apply succeeds with unseen model ID + unseen effort ID on w-acct-a while w-acct-b (mixed account) cleanly skips
        const v2Preview = await actions.run("models.preview", {
          request_id: "fleet-v2-prev",
          args: { scope: { harness: "codex" }, edit: { model: "unseen-v2-nova", effort: "hyper" } }
        });
        expect(v2Preview.status).toBe(200);
        const v2Plan = (v2Preview.body as { ok: true; result: { confirmation: string; targets: Array<{ worker: string; reason: string | null; target_model?: string; target_effort?: string }> } }).result;
        expect(v2Plan.targets.find((t) => t.worker === "w-acct-a")).toMatchObject({
          reason: null,
          target_model: "unseen-v2-nova",
          target_effort: "hyper"
        });
        expect(v2Plan.targets.find((t) => t.worker === "w-acct-b")?.reason).toMatch(/absent from live catalog/i);

        const v2Apply = await actions.run("models.apply", {
          request_id: "fleet-v2-apply",
          args: {
            scope: { harness: "codex" },
            edit: { model: "unseen-v2-nova", effort: "hyper" },
            confirmation: v2Plan.confirmation
          }
        });
        expect(v2Apply.status).toBe(200);
        expect(v2Apply.body).toMatchObject({
          ok: true,
          result: { id: v2Plan.confirmation, results: [{ worker: "w-acct-a", status: "queued" }] }
        });

        // 5. Offline worker refresh is refused cleanly (stopped worker has no live session to refresh)
        const wOff = snap2.workers.find((w) => w.id === "w-offline")!;
        const offlineRef = await actions.run("models.refresh", {
          request_id: "offline-ref",
          args: { worker_id: "w-offline", fence: wOff.model!.fence! }
        });
        expect(offlineRef.status).toBe(400);
        expect(offlineRef.body).toMatchObject({ ok: false });
      } finally {
        await actions.close();
      }
    } finally {
      lock();
      store.close();
      service.close();
    }
  });
});
