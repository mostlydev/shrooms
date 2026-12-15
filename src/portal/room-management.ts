import type { TalkingStickCommands } from "../commands.js";
import { roomShortName } from "../cli/room-selector.js";
import { ProtocolError } from "../errors.js";
import { acquireLaunchLock } from "../launch-record.js";
import { isActiveServerWorker, roomResolver, workerBelongsToRoom } from "../seat-census.js";
import type { WorkerSpec } from "../server/adapter.js";
import { inspectServerState, workerStateDirectory } from "../server/root.js";
import { holdsSeat, latestPaneHandoff } from "../server/pane-handoff.js";
import { readServerSnapshot, type ServerWorkerStatus } from "../server/snapshot.js";
import { resolveLiveServerSocket } from "../server/daemon.js";
import { sendIntakePoke } from "../server/intake.js";
import { serverPaths, systemProcessLiveness } from "../server/run.js";
import { ServerStore, serverDatabasePath, type DesiredState } from "../server/state.js";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { DerivedIdentity } from "../identity.js";
import { removeStoppedWorker, requestWorkerControl } from "../server/worker-control.js";
import { readForeignHostedWorkerRecords, resolveForeignHostedMembers, type ForeignHostedMemberProof } from "./foreign-hosted.js";

export function retirePortalRoom(commands: TalkingStickCommands, dataDir: string,
  input: { room_id: string; name: string }) {
  const { room } = commands.getRoomState({ room_id: input.room_id, read_only: true });
  const unlock = acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const root = inspectServerState(dataDir);
    if (root.kind !== "none" && root.kind !== "ready") {
      throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before deleting this room.");
    }
    const retire = () => {
      const { retired } = commands.retireUnoccupiedRoom({ room_id: input.room_id, allow_gone_managed: true, check: current => {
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

function namesList(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * What a one-step close does to each member, in the sentences its confirmation shows. Members that are
 * running are told first and interrupted; ones that have already ended are only cleared away. Empty for an empty room.
 */
export interface DetachedForeignMemberScope {
  agent_id: string;
  joined_at: string;
  owner_room_id: string;
  fence: string;
}

export function closeNote(workers: ReadonlyArray<{ label: string; running: boolean; active?: boolean }>, others: ReadonlyArray<{ label: string; live: boolean }>,
  keepWorkers = false, detached: ReadonlyArray<{ label: string; owner_room_name: string }> = []): string {
  const names = (list: ReadonlyArray<{ label: string }>) => namesList(list.map(entry => entry.label));
  const running = workers.filter(worker => worker.running);
  const pending = workers.filter(worker => !worker.running && worker.active);
  const stopped = workers.filter(worker => !worker.running && !worker.active);
  const [live, gone] = [others.filter(member => member.live), others.filter(member => !member.live)];
  const parts: string[] = [];
  if (running.length) {
    parts.push(`${names(running)} ${running.length === 1 ? "is" : "are"} told, then stopped${keepWorkers ? "" : " and removed"}; any work in progress is interrupted.`);
  }
  if (pending.length) {
    parts.push(`${keepWorkers ? "Stops" : "Stops and removes"} ${names(pending)}, with no running worker process.`);
  }
  if (live.length) {
    parts.push(`${names(live)} ${live.length === 1 ? "is" : "are"} told and removed from the room; ` +
      `${live.length === 1 ? "its session stays" : "their sessions stay"} open.`);
  }
  for (const foreign of detached) {
    parts.push(`Detaches ${foreign.label} from this room only; its worker stays running in ${foreign.owner_room_name}.`);
  }
  // An archived room keeps its workers' records, stopped, so they can be started again once it is restored.
  const cleared = keepWorkers ? gone : [...stopped, ...gone];
  if (cleared.length) parts.push(`Removes ${names(cleared)}, no longer running.`);
  if (keepWorkers && workers.length) {
    parts.push(`${names(workers)} ${workers.length === 1 ? "stays" : "stay"} with the room, stopped, to start again after Restore.`);
  }
  return parts.length ? `${parts.join(" ")} ` : "";
}

export interface RoomCloseWorker {
  worker_id: string;
  created_at: string;
  desired: DesiredState;
  desired_version: number;
  pane_handoff?: ServerWorkerStatus["pane_handoff"];
  run: { generation: number; started_at: string } | null;
}

export function roomCloseWorkerScope(worker: Pick<ServerWorkerStatus, "worker_id" | "created_at" | "desired" |
  "desired_version" | "pane_handoff"> & { generation: Pick<NonNullable<ServerWorkerStatus["generation"]>, "generation" | "started_at" | "ended_at"> | null }): RoomCloseWorker {
  const { worker_id, created_at, desired, desired_version, pane_handoff, generation } = worker;
  return { worker_id, created_at, desired, desired_version, pane_handoff,
    run: generation?.ended_at === null ? { generation: generation.generation, started_at: generation.started_at } : null };
}

export function isActiveRoomCloseWorker(worker: RoomCloseWorker): boolean {
  return isActiveServerWorker({ desired: worker.desired, pane_handoff: worker.pane_handoff,
    generation: worker.run ? { ended_at: null } : null });
}

function handoffScope(handoff: RoomCloseWorker["pane_handoff"]): string | null {
  return handoff ? JSON.stringify([handoff.state, handoff.room_id, handoff.pane_id, handoff.at]) : null;
}

/**
 * What the operator confirmed: the room's workers, each by its record (an id can be removed and added
 * again, so the record is named by when it was added) and by the run it has going (none for one that has
 * ended; a run is named by its number and start, since numbering restarts with a new record), its other
 * members by the moment they joined, and, for a delete, the open goals and blockers it discards.
 * A worker can own a seat without a running process, so include its desired state and pane handoff.
 */
export function roomCloseFingerprint(workers: readonly RoomCloseWorker[],
  members: ReadonlyArray<{ agent_id: string; joined_at: string; lost?: true; live?: boolean }>, discarded: readonly string[] = [],
  archivedAt: string | null = null, detached: readonly DetachedForeignMemberScope[] = []): string {
  // An archived room's confirmation names when it was archived, so it is no use once the room is restored
  // or archived again; an open room's confirmation is no use once the room is archived.
  return createHash("sha256").update(JSON.stringify([
    ...(archivedAt ? [`archived:${archivedAt}`] : []),
    workers.map(worker => JSON.stringify([worker.worker_id, worker.created_at, worker.run?.generation ?? null,
      worker.run?.started_at ?? null, worker.desired, worker.desired_version, handoffScope(worker.pane_handoff)])).sort(),
    members.map(member => JSON.stringify([member.agent_id, member.joined_at, Boolean(member.lost), Boolean(member.live)])).sort(),
    [...discarded].sort(),
    ...(detached.length ? [detached.map(member => JSON.stringify([
      member.agent_id, member.joined_at, member.owner_room_id, member.fence
    ])).sort()] : [])
  ])).digest("hex").slice(0, 16);
}

export function checkRoomCloseRefusal(commands: TalkingStickCommands, roomId: string, then: "archive" | "delete", still = ""): void {
  const refusal = commands.roomCloseRefusal(roomId, then === "archive");
  if (refusal) throw new ProtocolError("room_blocked", refusal === "Open blockers"
    ? `Answer the room's open blockers before closing it, or delete the room instead${still}.`
    : `${refusal}${still}. Try again when that has finished.`);
}

export interface RoomCloseResult {
  room_id: string;
  outcome: "archived" | "deleted";
  /** Each member the close acted on, in the words the operator reads. */
  members: Array<{ id: string; label: string; result: "stopped and removed" | "stopped, record kept" | "removed from the room" | "detached from the room" | "stopped, record left behind";
    /** Whether the closing notice reached the member. Absent when there was no running member to notify. */
    told?: RoomCloseTold }>;
  /** Set only when the room closed but some cleanup did not finish: what is left and how to clear it. */
  note?: string;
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
/**
 * Detach a single proven foreign-hosted managed member from `input.room_id` ONLY,
 * leaving its owning room and running server worker untouched.
 */
export function detachPortalForeignMember(
  commands: TalkingStickCommands,
  dataDir: string,
  operator: DerivedIdentity,
  input: { room_id: string; agent_id: string; joined_at: string; owner_room_id: string; fence: string }
): { room_id: string; agent_id: string; owner_room_id: string; owner_room_name: string; worker_id: string; detached: true; remaining_members: number } {
  const { room } = commands.getRoomState({ room_id: input.room_id, read_only: true });
  const unlock = acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const root = inspectServerState(dataDir);
    if (root.kind !== "ready") {
      throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before detaching this member.");
    }
    const store = new ServerStore(serverDatabasePath(root.root.dir));
    try {
      const resolve = roomResolver(context_path => commands.peekRoomForPath({ context_path }));
      return store.transaction(() => {
        const resolveProof = (): ForeignHostedMemberProof => {
          const current = commands.getRoomState({ room_id: input.room_id, read_only: true }).room;
          commands.checkRoomCloseOperator(current.room_id, operator);
          if (current.canonical_path !== room.canonical_path) {
            throw new ProtocolError("invalid_input", "The room changed. Open its menu again.");
          }
          const proofs = resolveForeignHostedMembers(
            commands.inspectForeignHostedCandidates(current.room_id),
            readForeignHostedWorkerRecords(store),
            current.canonical_path,
            resolve
          );
          const proof = proofs.get(input.agent_id);
          if (!proof || proof.joined_at !== input.joined_at || proof.owner_room_id !== input.owner_room_id || proof.fence !== input.fence) {
            throw new ProtocolError("target_active", "The member or its hosting worker changed. Open its menu again.");
          }
          if (proof.detach_disabled_reason) {
            throw new ProtocolError("target_active", `${proof.detach_disabled_reason}. Nothing was detached.`);
          }
          return proof;
        };
        const initial = resolveProof();
        const detached = commands.detachForeignHostedMember({
          room_id: initial.room_id,
          agent_id: initial.agent_id,
          joined_at: initial.joined_at,
          host_id: initial.host_id,
          address: initial.address,
          token_hash: initial.token_hash,
          session_id: initial.session_id,
          pid: initial.pid,
          process_started_at: initial.process_started_at,
          owner_room_name: initial.owner_room_name,
          operator_id: operator.agent_id,
          process_metadata: operator.process_metadata,
          verify: () => { resolveProof(); }
        });
        return {
          ...detached,
          owner_room_id: initial.owner_room_id,
          owner_room_name: initial.owner_room_name,
          worker_id: initial.worker_id
        };
      });
    } finally {
      store.close();
    }
  } finally {
    unlock();
  }
}

export async function closePortalRoom(commands: TalkingStickCommands, dataDir: string,
  who: { operator: DerivedIdentity; observer?: DerivedIdentity },
  input: { room_id: string; name: string; then: "archive" | "delete"; members: string },
  options: { now?: () => number; waitMs?: number; pollMs?: number; noticeMs?: number; inactiveOnly?: boolean } = {}): Promise<RoomCloseResult> {
  const now = options.now ?? Date.now;
  const at = () => new Date(now()).toISOString();
  const { room } = commands.getRoomState({ room_id: input.room_id, read_only: true });
  const results: RoomCloseResult["members"] = [];
  const leftBehind: string[] = [];
  const untouched: string[] = [];
  const unlock = acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const root = inspectServerState(dataDir);
    if (root.kind !== "none" && root.kind !== "ready") {
      throw new ProtocolError("target_active", "Worker state is unavailable. Check server status before closing this room.");
    }
    const store = root.kind === "ready" ? new ServerStore(serverDatabasePath(root.root.dir)) : null;
    try {
      const resolve = roomResolver(context_path => commands.peekRoomForPath({ context_path }));
      const roomWorkers = () => store ? store.workers().filter(row => {
        const spec = JSON.parse(row.spec_json) as WorkerSpec;
        return !spec.keeper && workerBelongsToRoom(spec.cwd, room.canonical_path, resolve);
      }) : [];
      // The room's own worker records. An ended server-run member that belongs to none of them is named in the
      // confirmation and removed with the room; the member of one of them leaves when that worker is removed.
      const recordIds = () => new Set(roomWorkers().map(row => row.worker_id));
      // Include active seats even when the worker has no live generation yet.
      const scopes = (): RoomCloseWorker[] => {
        const running = new Map(store?.liveGenerations().map(row => [row.worker_id, row]));
        return roomWorkers().map(worker => {
          const handoff = worker.desired === "running" ? null : latestPaneHandoff(store!.db, worker.worker_id);
          const pane_handoff = handoff && holdsSeat(handoff) &&
            handoff.generation === (store!.latestGeneration(worker.worker_id)?.generation ?? null)
            ? { state: handoff.state, room_id: handoff.room_id, pane_id: handoff.pane_id ?? null, at: handoff.at } : undefined;
          return roomCloseWorkerScope({ ...worker, pane_handoff, generation: running.get(worker.worker_id) ?? null });
        });
      };
      // Normalize only the stops made by this close. An independent stop/resume
      // or pane handoff after confirmation is still a scope change.
      const stopped = new Map<string, { before: RoomCloseWorker; desiredVersion: number }>();
      const confirmedScopes = (current: readonly RoomCloseWorker[]) => current.map(worker => {
        const stop = stopped.get(worker.worker_id);
        return stop && worker.desired === "stopped" && worker.desired_version === stop.desiredVersion &&
          handoffScope(worker.pane_handoff) === handoffScope(stop.before.pane_handoff)
          ? { ...worker, desired: stop.before.desired, desired_version: stop.before.desired_version,
            run: worker.run ?? stop.before.run }
          : worker;
      });
      // Proven foreign-hosted members can be detached ONLY during a reversible archive close, never delete.
      const detachedProofs = (currentCanonicalPath = room.canonical_path): ForeignHostedMemberProof[] => {
        if (input.then !== "archive" || !store) return [];
        const resolved = resolveForeignHostedMembers(
          commands.inspectForeignHostedCandidates(input.room_id),
          readForeignHostedWorkerRecords(store),
          currentCanonicalPath,
          resolve
        );
        return [...resolved.values()]
          .filter(proof => proof.close_disabled_reason === null)
          .sort((a, b) => a.agent_id.localeCompare(b.agent_id));
      };
      const detachedScopes = (proofs: readonly ForeignHostedMemberProof[]): DetachedForeignMemberScope[] => proofs.map(proof => ({
        agent_id: proof.agent_id, joined_at: proof.joined_at, owner_room_id: proof.owner_room_id, fence: proof.fence
      }));
      // The room must still be what the operator confirmed. Checked now, again after the notice, and in the final write.
      const verify = (still = "") => {
        const current = commands.getRoomState({ room_id: input.room_id, read_only: true }).room;
        commands.checkRoomCloseOperator(current.room_id, who.operator);
        const currentWorkers = scopes();
        const currentDetached = detachedProofs(current.canonical_path);
        if (options.inactiveOnly && (currentWorkers.some(isActiveRoomCloseWorker) ||
            currentDetached.length > 0 ||
            commands.roomCloseAudience(current.room_id).some(member => member.live))) {
          throw new ProtocolError("invalid_input", "A member or worker is active now. Preview the room again, then confirm.");
        }
        if (current.canonical_path !== room.canonical_path || roomShortName(current) !== input.name) {
          throw new ProtocolError("invalid_input", `The room changed${still}. Check its name before closing it.`);
        }
        checkRoomCloseRefusal(commands, input.room_id, input.then, still);
        if (roomCloseFingerprint(confirmedScopes(currentWorkers), commands.roomCloseMembers(input.room_id, recordIds()),
          input.then === "delete" ? commands.roomCloseOpen(input.room_id) : [], current.archived_at ?? null,
          detachedScopes(currentDetached)) !== input.members) {
          throw new ProtocolError("invalid_input", `The room's members or open work changed${still}.` +
            " Open the room's menu again to see what is there now.");
        }
      };
      verify();
      const workers = roomWorkers();
      const ownedIds = recordIds();
      const others = commands.roomCloseMembers(input.room_id, ownedIds);
      const detached = detachedProofs();
      const detachedIds = new Set(detached.map(member => member.agent_id));
      // Refuse before sending any closing notice or wake if an unowned live managed member
      // remains attached (e.g. permanent delete while a foreign-hosted member is still attached,
      // or an unowned member that failed positive foreign-ownership proof).
      const unownedLive = commands.roomCloseRunningMembers(input.room_id)
        .filter(member => !(member.worker_id && ownedIds.has(member.worker_id)) && !detachedIds.has(member.agent_id));
      if (unownedLive.length) {
        throw new ProtocolError("target_active",
          input.then === "delete"
            ? "Detach hosted members before deleting this room, so it is still open and nothing was stopped or removed."
            : `${unownedLive.map(member => member.label).join(", ")} cannot be stopped from this room, so it is still open and nothing was stopped or removed.`);
      }
      const live = () => new Set(store ? store.liveGenerations().map(row => row.worker_id) : []);
      // A worker is done when its process has ended and the room sees its member as gone.
      // Proven foreign-hosted members being detached on archive are never stopped or waited on.
      const unfinished = () => {
        const alive = live();
        return [...new Set([...workers.filter(worker => alive.has(worker.worker_id)).map(worker => worker.worker_id),
          ...commands.roomCloseRunningMembers(input.room_id)
            .filter(member => !detachedIds.has(member.agent_id))
            .map(member => member.label)])];
      };
      const running = workers.filter(worker => live().has(worker.worker_id));
      if (running.length && daemonStatus(dataDir) !== "running") {
        throw new ProtocolError("server_not_running",
          `The rooms server is not running, so ${running.map(worker => worker.worker_id).join(", ")} cannot be stopped. Start it, then close the room.`);
      }
      // Running members hear it first through their usual wake path. Ended, lost, and detached foreign-hosted
      // members are not sent a closing notice or wake.
      const audience = commands.roomCloseAudience(input.room_id);
      const noticeRecipients = audience.filter(member => member.live && !detachedIds.has(member.agent_id));
      const observer = who.observer ?? who.operator;
      const toldBy = new Map<string, RoomCloseTold>();
      const tell = async (body: string) => commands.sendMessageAndWake(observer,
        { room_id: input.room_id, body, to_agent_ids: noticeRecipients.slice(0, 64).map(member => member.agent_id) });
      if (noticeRecipients.length) {
        try {
          const sent = await tell(`The operator is ${input.then === "archive" ? "closing" : "deleting"} this room.` +
            " Its workers are about to be stopped and its other members removed. Save what you can now. No reply is needed.");
          for (const delivery of sent.deliveries ?? []) {
            toldBy.set(delivery.agent_id, delivery.status === "unreachable" || delivery.state === "failed" ? "not reached"
              : delivery.status === "pending" || delivery.state === "queued" ? "notice queued" : "told");
          }
        } catch { /* a notice that cannot be sent does not stop the operator closing the room */ }
        if ([...toldBy.values()].some(told => told !== "not reached")) await sleep(options.noticeMs ?? noticeWait());
      }
      const told = (agentId: string): RoomCloseTold => toldBy.get(agentId) ?? "not reached";
      const unchanged = ", so it is still open and nothing was stopped or removed";
      // The workers this attempt told to stop, named in any later refusal.
      const stopRequested: string[] = [];
      try {
        // A join, a new goal or a blocker while the room was being told: nothing has been stopped yet.
        if (!options.inactiveOnly && store && root.kind === "ready" && workers.length) {
          // The check and the stop requests are one step under both write locks, the server's taken
          // first: neither the room nor a worker record can change between them. A stop is named
          // only once that step has committed.
          stopRequested.push(...store.transaction(() => {
            const requested: string[] = [];
            commands.closeRoomStops({
              verify: () => {
                for (const worker of workers) {
                  if (store.worker(worker.worker_id)?.spec_json !== worker.spec_json) {
                    throw new ProtocolError("target_active", `${worker.worker_id} changed${unchanged}.`);
                  }
                }
                verify(unchanged);
              },
              stop: () => {
                for (const worker of scopes()) {
                  if (worker.desired === "stopped") {
                    stopped.set(worker.worker_id, { before: worker, desiredVersion: worker.desired_version });
                    continue;
                  }
                  const stop = requestWorkerControl(store, "stop", worker.worker_id, who.operator.agent_id, at());
                  stopped.set(worker.worker_id, { before: worker, desiredVersion: stop.desired_version });
                  requested.push(worker.worker_id);
                }
              }
            });
            return requested;
          }));
          // The request is durable. Waking the server makes it act now rather than on its next tick.
          try {
            const socket = resolveLiveServerSocket(serverPaths(root.root.dir), systemProcessLiveness());
            if (socket) await sendIntakePoke(socket);
          } catch { /* the server acts on its next tick */ }
          const deadline = Date.now() + (options.waitMs ?? ROOM_CLOSE_WAIT_MS);
          while (unfinished().length && Date.now() < deadline) await sleep(options.pollMs ?? 250);
        } else verify(unchanged);
        const left = unfinished();
        if (left.length) {
          throw new ProtocolError("target_active",
            `${left.join(", ")} did not stop, so the room is still open and nothing was removed. Try again in a moment, or stop it from its own menu.`);
        }
        // The room's side is one write: the members leave and the room is archived or deleted, or nothing changes.
        // It runs under the server's write lock, taken first as archive and delete do, with the stopped records
        // checked under that lock, so no worker of this room can change or start while the room commits.
        const closeRoomSide = (finalDetached: readonly ForeignHostedMemberProof[] = []) => commands.closeRoom({
          room_id: input.room_id, then: input.then, observer_id: observer.agent_id,
          operator_id: who.operator.agent_id, process_metadata: who.operator.process_metadata,
          members: others, worker_ids: recordIds(),
          ...(finalDetached.length ? { detached: finalDetached.map(member => ({
            agent_id: member.agent_id, joined_at: member.joined_at, host_id: member.host_id,
            address: member.address, token_hash: member.token_hash, session_id: member.session_id,
            pid: member.pid, process_started_at: member.process_started_at, owner_room_name: member.owner_room_name
          })) } : {}),
          verify: () => verify(", so it is still open and nothing was removed")
        });
        if (store) {
          store.transaction(() => {
            const alive = live();
            for (const worker of workers) {
              const current = store.worker(worker.worker_id);
              if (!current || current.spec_json !== worker.spec_json || current.created_at !== worker.created_at ||
                current.desired !== "stopped" || alive.has(worker.worker_id)) {
                throw new ProtocolError("target_active", `${worker.worker_id} changed, so the room is still open and nothing was removed.`);
              }
            }
            const finalDetached = detachedProofs();
            // An archived room keeps these records. Their members leave with the room, which retires each
            // saved conversation; it is recorded here, in the step that commits only if the room's side does.
            if (input.then === "archive") {
              for (const worker of workers) store.recordRoomClosed(worker.worker_id, who.operator.agent_id, at(), input.room_id);
            }
            closeRoomSide(finalDetached);
          });
        } else closeRoomSide();
        for (const member of others) {
          results.push({ id: member.agent_id, label: member.label, result: "removed from the room",
            ...(member.live ? { told: told(member.agent_id) } : {}) });
        }
        for (const member of detached) {
          results.push({ id: member.agent_id, label: member.label, result: "detached from the room" });
        }
      } catch (error) {
        // A refusal after stops began says exactly which workers this attempt stopped.
        const refusal = error instanceof ProtocolError && stopRequested.length
          ? new ProtocolError(error.code, `${error.message} This attempt told ${stopRequested.join(", ")} to stop; start ${
            stopRequested.length === 1 ? "it" : "them"} again from the room if the room is to stay open.`, error.details)
          : error;
        if (toldBy.size) {
          try { await tell(`The room was not closed. ${refusal instanceof Error ? refusal.message : String(refusal)}`); } catch { /* best effort */ }
        }
        throw refusal;
      }
      // The room is closed. An archived room keeps its workers' records, stopped. A deleted one has them
      // cleared: they are in another database, so that is a separate step, and one that fails is reported
      // so the record can be removed again later.
      for (const worker of workers) {
        const member = audience.find(entry => entry.worker_id === worker.worker_id);
        const entry = { id: worker.worker_id, label: member?.label ?? worker.worker_id, ...(member?.live ? { told: told(member.agent_id) } : {}) };
        if (input.then === "archive") { results.push({ ...entry, result: "stopped, record kept" }); continue; }
        try {
          if (!store || root.kind !== "ready") throw new Error("Worker state is unavailable.");
          removeStoppedWorker(store, workerStateDirectory(root.root), worker.worker_id, who.operator.agent_id, at(), current => {
            // Only the record this close stopped: one added again under the same id is left alone.
            if (current.spec_json !== worker.spec_json || current.created_at !== worker.created_at) {
              throw new ProtocolError("invalid_input", `${worker.worker_id} changed.`);
            }
          });
          results.push({ ...entry, result: "stopped and removed" });
        } catch {
          // The record this close stopped may already be gone: removed by someone else, or removed and added
          // again under the same id. Nothing of it is left to clear, and a record now under that id is not it.
          // A record that changed after the room closed is left as it is, with no command that would remove it.
          let now: "gone" | "replaced" | "changed" | "same" = "same";
          try {
            const current = store?.worker(worker.worker_id);
            if (store) {
              now = !current ? "gone" : current.created_at !== worker.created_at ? "replaced"
                : current.spec_json !== worker.spec_json ? "changed" : "same";
            }
          } catch { /* unreadable: report it as left behind */ }
          if (now === "gone" || now === "replaced") results.push({ ...entry, result: "stopped and removed" });
          else results.push({ ...entry, result: "stopped, record left behind" });
          if (now === "same") leftBehind.push(worker.worker_id);
          else if (now !== "gone") untouched.push(worker.worker_id);
        }
      }
    } finally { store?.close(); }
  } finally { unlock(); }
  return { room_id: input.room_id, outcome: input.then === "archive" ? "archived" : "deleted", members: results,
    ...(leftBehind.length || untouched.length ? { note: [
      leftBehind.length ? `The stopped record of ${leftBehind.join(", ")} could not be removed. Run ${
        leftBehind.map(id => `tt server remove ${id}`).join(" and ")}.` : "",
      untouched.length ? `${untouched.join(", ")} changed after the room closed and was left untouched.` : ""
    ].filter(Boolean).join(" ") } : {}) };
}
