import type { TalkingStickCommands } from "../commands.js";
import { roomShortName } from "../cli/room-selector.js";
import { ProtocolError } from "../errors.js";
import { acquireLaunchLock } from "../launch-record.js";
import { roomResolver, workerBelongsToRoom } from "../seat-census.js";
import type { WorkerSpec } from "../server/adapter.js";
import { inspectServerState, workerStateDirectory } from "../server/root.js";
import { readServerSnapshot } from "../server/snapshot.js";
import { resolveLiveServerSocket } from "../server/daemon.js";
import { sendIntakePoke } from "../server/intake.js";
import { serverPaths, systemProcessLiveness } from "../server/run.js";
import { ServerStore, serverDatabasePath } from "../server/state.js";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { DerivedIdentity } from "../identity.js";
import { changeRoomArchive } from "../room-archive.js";
import { removeStoppedWorker, requestWorkerControl } from "../server/worker-control.js";

export function retirePortalRoom(commands: TalkingStickCommands, dataDir: string,
  input: { room_id: string; name: string; discard_open?: boolean }) {
  const { room } = commands.getRoomState({ room_id: input.room_id, read_only: true });
  const unlock = acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const root = inspectServerState(dataDir);
    if (root.kind !== "none" && root.kind !== "ready") {
      throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before deleting this room.");
    }
    const retire = () => {
      const { retired } = commands.retireUnoccupiedRoom({ room_id: input.room_id, allow_gone_managed: true,
        ...(input.discard_open ? { discard_open: true } : {}), check: current => {
        if (current.canonical_path !== room.canonical_path || roomShortName(current) !== input.name) {
          throw new ProtocolError("invalid_input", "The room changed. Check its name before deleting it.");
        }
      } });
      if (!retired) throw new ProtocolError("room_not_found", "The room no longer exists.");
      return { room_id: input.room_id, retired };
    };
    if (root.kind === "none") return retire();
    // Server transaction first, then room transaction: the headless invite and
    // down-room recovery use the same lock order. No worker is removed here.
    const store = new ServerStore(serverDatabasePath(root.root.dir));
    try {
      return store.transaction(() => {
        const resolve = roomResolver(context_path => commands.peekRoomForPath({ context_path }));
        const worker = store.workers().find(row => workerBelongsToRoom(
          (JSON.parse(row.spec_json) as WorkerSpec).cwd, room.canonical_path, resolve));
        if (worker) {
          throw new ProtocolError("target_active",
            `Remove worker ${worker.worker_id} first. Deleting a room never removes its workers.`);
        }
        return retire();
      });
    } finally { store.close(); }
  } finally { unlock(); }
}

function daemonStatus(dataDir: string): string | null {
  const snapshot = readServerSnapshot(dataDir);
  return snapshot.kind === "ready" ? snapshot.daemon : null;
}

/** Who a one-step close acts on: the room's workers by record, and its other members by the moment they joined. */
export function roomCloseFingerprint(workerIds: readonly string[], members: ReadonlyArray<{ agent_id: string; joined_at: string }>): string {
  return createHash("sha256").update(JSON.stringify([
    [...workerIds].sort(), members.map(member => `${member.agent_id}@${member.joined_at}`).sort()
  ])).digest("hex").slice(0, 16);
}

export interface RoomCloseResult {
  room_id: string;
  outcome: "archived" | "deleted";
  /** Each member the close acted on, in the words the operator reads. */
  members: Array<{ id: string; label: string; result: "stopped and removed" | "removed from the room";
    /** Whether the closing notice reached the member. Absent for a worker record with no member in the room. */
    told?: RoomCloseTold }>;
}

export type RoomCloseTold = "told" | "notice queued" | "not reached";

/** How long members have, after being told, before the room's workers are stopped. */
export const ROOM_CLOSE_NOTICE_MS = 5_000;

function noticeWait(): number {
  const typed = Number(process.env.TT_ROOM_CLOSE_NOTICE_MS);
  return process.env.TT_ROOM_CLOSE_NOTICE_MS && Number.isFinite(typed) ? Math.min(60_000, Math.max(0, typed)) : ROOM_CLOSE_NOTICE_MS;
}

/** How long a close waits for the room's workers to end before it gives up and leaves the room open. */
export const ROOM_CLOSE_WAIT_MS = 30_000;

/**
 * Closes a whole room in one step: tells its members, stops its server
 * workers, removes its other members, removes the stopped workers' records,
 * then archives or deletes the room. Stopping is the one part that can fail,
 * so it comes first and nothing is removed until every worker has ended. A
 * room whose worker will not stop is left open, with the worker named, and
 * its members are told it was not closed.
 *
 * The notice is not a question. Members get a few seconds to save their work
 * and no reply is waited for.
 *
 * Only workers whose folder resolves to this room are touched, and no file
 * in the room's folder is.
 */
export async function closePortalRoom(commands: TalkingStickCommands, dataDir: string,
  who: { operator: DerivedIdentity; observer: DerivedIdentity },
  input: { room_id: string; name: string; then: "archive" | "delete"; members: string; reason?: string },
  options: { now?: () => number; waitMs?: number; pollMs?: number; noticeMs?: number } = {}): Promise<RoomCloseResult> {
  const now = options.now ?? Date.now;
  const at = () => new Date(now()).toISOString();
  const { room } = commands.getRoomState({ room_id: input.room_id, read_only: true });
  if (roomShortName(room) !== input.name) throw new ProtocolError("invalid_input", "The room changed. Check its name before closing it.");
  const refusal = commands.roomCloseRefusal(input.room_id, input.then === "archive");
  if (refusal) {
    throw new ProtocolError("room_blocked", refusal === "Open blockers"
      ? "Answer the room's open blockers before closing it, or delete the room instead." : `${refusal}. Try again when that has finished.`);
  }
  const root = inspectServerState(dataDir);
  if (root.kind !== "none" && root.kind !== "ready") {
    throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before closing this room.");
  }
  const results: RoomCloseResult["members"] = [];
  const unlock = acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const store = root.kind === "ready" ? new ServerStore(serverDatabasePath(root.root.dir)) : null;
    try {
      const resolve = roomResolver(context_path => commands.peekRoomForPath({ context_path }));
      const roomWorkers = () => store ? store.workers().filter(row => {
        const spec = JSON.parse(row.spec_json) as WorkerSpec;
        return !spec.keeper && workerBelongsToRoom(spec.cwd, room.canonical_path, resolve);
      }) : [];
      const workers = roomWorkers();
      const others = commands.roomCloseMembers(input.room_id);
      if (roomCloseFingerprint(workers.map(worker => worker.worker_id), others) !== input.members) {
        throw new ProtocolError("invalid_input", "The room's members changed. Open the room's menu again to see who is there now.");
      }
      const live = () => new Set(store ? store.liveGenerations().map(row => row.worker_id) : []);
      // A worker is done when its process has ended and the room sees its member as gone.
      const unfinished = () => {
        const alive = live();
        return [...new Set([...workers.filter(worker => alive.has(worker.worker_id)).map(worker => worker.worker_id),
          ...commands.roomCloseRunning(input.room_id)])];
      };
      if (store && root.kind === "ready" && workers.length) {
        const running = workers.filter(worker => live().has(worker.worker_id));
        if (running.length && daemonStatus(dataDir) !== "running") {
          throw new ProtocolError("server_not_running",
            `The rooms server is not running, so ${running.map(worker => worker.worker_id).join(", ")} cannot be stopped. Start it, then close the room.`);
        }
      }
      // Everyone hears it first, through their usual wake path, so nobody just loses the room.
      const audience = commands.roomCloseAudience(input.room_id);
      const toldBy = new Map<string, RoomCloseTold>();
      const tell = async (body: string) => commands.sendMessageAndWake(who.observer,
        { room_id: input.room_id, body, to_agent_ids: audience.slice(0, 64).map(member => member.agent_id) });
      if (audience.length) {
        try {
          const sent = await tell(`The operator is ${input.then === "archive" ? "closing" : "deleting"} this room.` +
            (input.reason ? ` Reason: ${input.reason}${/[.!?]$/.test(input.reason) ? "" : "."}` : "") +
            " Its workers are about to be stopped and its other members removed. Save or finish what you are doing now. No reply is needed.");
          for (const delivery of sent.deliveries ?? []) {
            toldBy.set(delivery.agent_id, delivery.status === "unreachable" || delivery.state === "failed" ? "not reached"
              : delivery.status === "pending" || delivery.state === "queued" ? "notice queued" : "told");
          }
        } catch { /* a notice that cannot be sent does not stop the operator closing the room */ }
        if ([...toldBy.values()].some(told => told !== "not reached")) await sleep(options.noticeMs ?? noticeWait());
      }
      const told = (agentId: string): RoomCloseTold => toldBy.get(agentId) ?? "not reached";
      try {
      if (store && root.kind === "ready" && workers.length) {
        store.transaction(() => {
          for (const worker of workers) {
            if (store.worker(worker.worker_id)?.desired !== "stopped") requestWorkerControl(store, "stop", worker.worker_id, who.operator.agent_id, at());
          }
        });
        // The request is durable. Waking the server makes it act now rather than on its next tick.
        try {
          const socket = resolveLiveServerSocket(serverPaths(root.root.dir), systemProcessLiveness());
          if (socket) await sendIntakePoke(socket);
        } catch { /* the server acts on its next tick */ }
        const deadline = Date.now() + (options.waitMs ?? ROOM_CLOSE_WAIT_MS);
        while (unfinished().length && Date.now() < deadline) await sleep(options.pollMs ?? 250);
      }
      const left = unfinished();
      if (left.length) {
        const alive = live();
        const stopped = workers.filter(worker => !alive.has(worker.worker_id) && !left.includes(worker.worker_id)).map(worker => worker.worker_id);
        throw new ProtocolError("target_active",
          `${left.join(", ")} did not stop, so the room is still open and nothing was removed.` +
          (stopped.length ? ` Stopped: ${stopped.join(", ")}.` : "") + " Try again in a moment, or stop it from its own menu.");
      }
      // Someone may have joined while the room was being told and its workers stopped.
      if (roomCloseFingerprint(roomWorkers().map(worker => worker.worker_id), commands.roomCloseMembers(input.room_id)) !== input.members) {
        throw new ProtocolError("invalid_input", "The room's members changed while it was closing, so it is still open and nothing was removed." +
          " Open the room's menu again to see who is there now.");
      }
      } catch (error) {
        if (toldBy.size) {
          try { await tell(`The room was not closed. ${error instanceof Error ? error.message : String(error)}`); } catch { /* best effort */ }
        }
        throw error;
      }
      // Everything that could refuse has passed. The other members go first, then the stopped workers' records.
      for (const member of others) {
        commands.kickMember(who.observer, { room_id: input.room_id, target_agent_id: member.agent_id, force: true, preserve_room: true,
          ...(member.agent_id.startsWith("human:") ? {} : { unmanaged_joined_at: member.joined_at }) });
        results.push({ id: member.agent_id, label: member.label, result: "removed from the room", told: told(member.agent_id) });
      }
      if (store && root.kind === "ready") {
        for (const worker of workers) {
          removeStoppedWorker(store, workerStateDirectory(root.root), worker.worker_id, who.operator.agent_id, at(), current => {
            const cwd = (JSON.parse(current.spec_json) as WorkerSpec).cwd;
            if (commands.peekRoomForPath({ context_path: cwd }).room?.room_id !== input.room_id) {
              throw new ProtocolError("invalid_input", `${worker.worker_id} no longer belongs to this room.`);
            }
          });
          const member = audience.find(entry => entry.worker_id === worker.worker_id);
          results.push({ id: worker.worker_id, label: member?.label ?? worker.worker_id, result: "stopped and removed",
            ...(member ? { told: told(member.agent_id) } : {}) });
        }
      }
    } finally { store?.close(); }
  } finally { unlock(); }
  // The room is empty now. Archiving and deleting re-check that under their own locks.
  if (input.then === "archive") {
    changeRoomArchive(commands, dataDir, who.operator, { room_id: input.room_id, archived: true });
    return { room_id: input.room_id, outcome: "archived", members: results };
  }
  retirePortalRoom(commands, dataDir, { room_id: input.room_id, name: input.name, discard_open: true });
  return { room_id: input.room_id, outcome: "deleted", members: results };
}
