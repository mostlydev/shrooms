import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { TalkingStickService } from "../src/service.js";
import { TalkingStickCommands } from "../src/commands.js";
import { deriveHumanCliIdentity } from "../src/identity.js";
import { changeRoomArchive } from "../src/room-archive.js";
import { buildPortalSnapshot } from "../src/portal-model.js";
import { prepareServerRoot } from "../src/server/root.js";
import { ServerStore, serverDatabasePath } from "../src/server/state.js";
import { chatManagementKey, renderChatManagement, type ChatManagementMenu } from "../src/cli/chat-management.js";

const AT = "2026-10-01T12:00:00.000Z";
const HOST = "archive-host";
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  vi.unstubAllEnvs();
});

function profile() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt-archive-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
  vi.stubEnv("TT_SERVER_STATE_DIR", path.join(root, "server"));
  let now = new Date(AT);
  const nativeWakeTransport = { deliver: vi.fn(() => ({ outcome: "queued" as const })) };
  const service = new TalkingStickService({ dataDir, hostId: HOST, now: () => now,
    processLivenessChecker: () => "alive", nativeWakeTransport });
  cleanup.push(() => service.close());
  const commands = new TalkingStickCommands(service);
  const identity = deriveHumanCliIdentity();
  const folder = (name: string) => fs.mkdirSync(path.join(root, name), { recursive: true })!;
  const room = (name: string) => service.openRoom({ context_path: folder(name) });
  const change = (id: string, archived: boolean) => changeRoomArchive(commands, dataDir, identity, { room_id: id, archived });
  return { service, commands, identity, dataDir, room, change, nativeWakeTransport, future: () => { now = new Date("2026-11-01T12:00:00.000Z"); } };
}

test("operator archive survives console exit and idle GC; restore keeps the exact room and its open goal", () => {
  const { service, room, change, future } = profile();
  const alpha = room("alpha");
  const beta = room("beta");
  const emptyArchived = room("empty-archived");
  change(emptyArchived.room_id, true);
  service.joinPath({ room_id: alpha.room_id, context_path: alpha.canonical_path, agent_id: "human:fixture:chat:console",
    process_metadata: { session_kind: "human_chat" } });
  const keeper = "human:fixture:chat:console";
  const goal = service.addGoal({ room_id: alpha.room_id, agent_id: keeper, brief: "Preserve", completion_criterion: "Same goal ID" });
  expect(change(alpha.room_id, true).archived_at).toBe(AT);
  service.leaveRoom({ room_id: alpha.room_id, agent_id: keeper });
  future();
  service.collectGarbage();
  expect(service.listRooms({ read_only: true }).rooms).toEqual([]);
  expect(service.listRooms({ read_only: true, include_archived: true }).rooms.map(item => item.room_id)).toEqual([alpha.room_id, emptyArchived.room_id]);
  expect(service.listRooms({ read_only: true, include_archived: true }).rooms.some(item => item.room_id === beta.room_id)).toBe(false);
  expect(change(alpha.room_id, false)).toMatchObject({ room_id: alpha.room_id, archived_at: null });
  expect(service.listGoals({ room_id: alpha.room_id })).toMatchObject([{ goal_id: goal.goal_id, status: "open" }]);
  expect(service.listRooms({ read_only: true }).rooms[0]?.room_id).toBe(alpha.room_id);
});

test("archive refuses active and held worker records, permits a stopped worker, and does not remove it", () => {
  const { service, room, dataDir, change } = profile();
  const alpha = room("alpha");
  const store = new ServerStore(serverDatabasePath(prepareServerRoot(dataDir).dir));
  cleanup.push(() => store.close());
  store.addWorker({ worker_id: "w1", harness: "claude", cwd: alpha.canonical_path,
    permissions: { harness: "claude", mode: "default" }, env: [] }, "human:operator", AT);
  expect(() => change(alpha.room_id, true)).toThrow(/Stop w1/);
  store.setDesired("w1", "paused", "human:operator", AT);
  expect(() => change(alpha.room_id, true)).toThrow(/Stop w1/);
  store.setDesired("w1", "stopped", "human:operator", AT);
  store.hold("w1", "auth_required", AT);
  expect(() => change(alpha.room_id, true)).toThrow(/still held/);
  store.releaseHold("w1", "auth_required", AT);
  expect(change(alpha.room_id, true).archived_at).toBe(AT);
  expect(store.worker("w1")?.desired).toBe("stopped");
  expect(() => service.assertRoomAdmission(alpha.room_id)).toThrow(/archived/);
});

test("archiving keeps the keeper designation and mutes new and already pending wakes until restored", async () => {
  const { service, room, change, nativeWakeTransport } = profile();
  const alpha = room("alpha");
  const keeper = "codex:keeper";
  service.registerKeeper({ alias: "fixture", agent_id: keeper, endpoint: {
    transport: "codex_queue", address: "fixture", secret: null,
    harness_session_id: "harness:fixture", host_id: HOST, pid: 400, process_started_at: AT
  } });
  service.setRoomKeeper({ room_id: alpha.room_id, agent_id: "human:operator", alias: "fixture" });
  const hold = { worker_id: "w1", generation: 1, hold_reason: "example", body: "check", cwd: alpha.canonical_path };
  expect(service.recordWorkerHold(hold)).not.toBeNull();
  change(alpha.room_id, true);
  expect(service.getRoomKeeper(alpha.room_id)?.alias).toBe("fixture");
  expect(service.listKeepers()[0]?.rooms).toEqual([]);
  expect(service.recordWorkerHold({ ...hold, generation: 2 })).toBeNull();
  await service.flushWakes(alpha.room_id);
  expect(nativeWakeTransport.deliver).not.toHaveBeenCalled();
  const view = buildPortalSnapshot(service, { kind: "none" }, "human:operator", new Date(AT));
  expect(view.rooms).toEqual([]);
  expect(view.needs).toEqual([]);
  expect(view.archived_rooms).toMatchObject([{ id: alpha.room_id, management_menu: [
    { action: "room.restore", enabled: true }, { action: "room.delete", enabled: true }
  ] }]);
  change(alpha.room_id, false);
  expect(service.listKeepers()[0]?.rooms).toMatchObject([{ room_id: alpha.room_id }]);
  await service.flushWakes(alpha.room_id);
  expect(nativeWakeTransport.deliver).toHaveBeenCalledOnce();
});

test("the read-only snapshot still works on a room database without the archive column", () => {
  const { service, room } = profile();
  const original = room("alpha");
  service.db.exec("ALTER TABLE path_rooms DROP COLUMN archived_at");
  const view = buildPortalSnapshot(service, { kind: "none" }, "human:operator", new Date(AT));
  expect(view.rooms.map(room => room.id)).toEqual([original.room_id]);
  expect(view.archived_rooms).toEqual([]);
});

test("chat uses the catalogue's single confirmation and refuses disabled actions", () => {
  const menu: ChatManagementMenu = { title: "#alpha", selected: 0, confirm: null, items: [
    { action: "room.archive", args: { room_id: "a" }, label: "Archive", enabled: false, reason: "1 member" },
    { action: "room.delete", args: { room_id: "a", name: "alpha" }, label: "Delete",
      enabled: true, reason: null, effect: "Delete alpha and its history" }
  ] };
  expect(renderChatManagement(menu, 12, {})).toContain("› Archive · 1 member");
  expect(chatManagementKey(menu, "enter")).toEqual({ kind: "none" });
  chatManagementKey(menu, "down");
  expect(chatManagementKey(menu, "enter")).toEqual({ kind: "none" });
  expect(renderChatManagement(menu, 12, {})).toContain("Room history is removed. Folder files stay.");
  expect(chatManagementKey(menu, "enter")).toEqual({ kind: "submit", confirmed: true, item: menu.items[1] });
});

test("chat shows what a one-step close does, a sentence to a line, and always how to confirm", () => {
  const close = { action: "room.close", args: { room_id: "a", name: "alpha", then: "archive", members: "0123456789abcdef" },
    label: "Close room", enabled: true, reason: null, effect: "Close alpha",
    note: "Stops and removes w1; work in progress is interrupted. Removes codex 1a2b3 from the room; its own session stays open. " +
      "The room is archived with its history, notes and goals; Restore brings it back." };
  const menu: ChatManagementMenu = { title: "#alpha", selected: 0, confirm: null, items: [close] };
  expect(renderChatManagement(menu, 12, {})).toContain("› Close room");
  expect(chatManagementKey(menu, "enter")).toEqual({ kind: "none" });
  expect(renderChatManagement(menu, 12, {})).toEqual(["Close alpha",
    "Stops and removes w1; work in progress is interrupted.",
    "Removes codex 1a2b3 from the room; its own session stays open.",
    "The room is archived with its history, notes and goals; Restore brings it back.",
    "Enter confirm · Esc cancel"]);
  expect(renderChatManagement(menu, 3, {})).toEqual(["Close alpha", "Stops and removes w1; work in progress is interrupted.",
    "Enter confirm · Esc cancel"]);
  expect(chatManagementKey(menu, "enter")).toEqual({ kind: "submit", confirmed: true, item: close });
});
