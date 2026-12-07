import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { TalkingStickCommands } from "../commands.js";
import { ProtocolError } from "../errors.js";
import type { DerivedIdentity } from "../identity.js";
import type { KickMemberProof } from "../types.js";
import type { WorkerSpec } from "../server/adapter.js";
import { resolveLiveServerSocket } from "../server/daemon.js";
import { sendIntakePoke } from "../server/intake.js";
import { hasSharedGeneration } from "../server/membership-gc.js";
import { holdsSeat, latestPaneHandoff } from "../server/pane-handoff.js";
import { inspectServerState, workerStateDirectory } from "../server/root.js";
import { serverPaths, systemProcessLiveness } from "../server/run.js";
import { readServerDaemonStatus } from "../server/snapshot.js";
import { ServerStore, type GenerationRow, type WorkerRow } from "../server/state.js";
import { removeStoppedWorker, requestWorkerControl } from "../server/worker-control.js";

export interface WorkerRemoval {
  room_id: string;
  worker_id: string;
  agent_id: string;
  joined_at: string;
  worker: string;
}

/** Bind the menu to the record and exact process, not just a reusable worker name. */
export function workerRemovalFingerprint(
  worker: Pick<WorkerRow, "worker_id" | "created_at" | "desired_version">,
  generation: Pick<GenerationRow, "generation" | "started_at" | "pid" | "session_id" | "ended_at">,
  processStartedAt: string | null
): string {
  return createHash("sha256").update(JSON.stringify([
    worker.worker_id, worker.created_at, worker.desired_version, generation.generation,
    generation.started_at, generation.pid, processStartedAt, generation.session_id, generation.ended_at
  ])).digest("hex").slice(0, 16);
}

/**
 * What a Start from a stopped worker's menu was offered for: this record, not
 * a later one added under the same id, and its last run as it then was.
 */
export function workerStartFingerprint(
  worker: Pick<WorkerRow, "worker_id" | "created_at" | "desired_version">,
  generation: Pick<GenerationRow, "generation" | "started_at" | "session_id" | "ended_at"> | null
): string {
  return createHash("sha256").update(JSON.stringify([
    worker.worker_id, worker.created_at, worker.desired_version,
    generation ? [generation.generation, generation.started_at, generation.session_id, generation.ended_at] : null
  ])).digest("hex").slice(0, 16);
}

export async function stopAndRemovePortalWorker(commands: TalkingStickCommands, dataDir: string,
  operator: DerivedIdentity, input: WorkerRemoval, options: { now?: () => number; waitMs?: number } = {}) {
  const at = () => new Date((options.now ?? Date.now)()).toISOString();
  const root = inspectServerState(dataDir);
  if (root.kind !== "ready") throw new ProtocolError("target_active", "Worker state is unavailable.");
  const paths = serverPaths(root.root.dir);
  const liveness = systemProcessLiveness();
  const store = new ServerStore(paths.database);
  const changed = () => new ProtocolError("target_active", "The worker or member changed. Open its menu again.");
  const verifyRoom = (spec: WorkerSpec) => {
    commands.checkRoomCloseOperator(input.room_id, operator);
    if (spec.keeper || commands.peekRoomForPath({ context_path: spec.cwd }).room?.room_id !== input.room_id) throw changed();
  };
  try {
    // Server lock first, then room lock. No await between validation and the durable stop.
    const selected = store.transaction(() => {
      let stopped: { worker: WorkerRow; run: GenerationRow; proof: KickMemberProof; version: number } | undefined;
      commands.closeRoomStops({
        verify: () => {
          const worker = store.worker(input.worker_id);
          const run = store.latestGeneration(input.worker_id);
          if (!worker || !run || run.ended_at !== null || !run.pid || !run.process_started_at || !run.session_id ||
              input.worker !== workerRemovalFingerprint(worker, run, run.process_started_at)) throw changed();
          const spec = JSON.parse(worker.spec_json) as WorkerSpec;
          verifyRoom(spec);
          const member = commands.getRoomState({ room_id: input.room_id, read_only: true }).members.find(row => row.agent_id === input.agent_id);
          if (!member || member.joined_at !== input.joined_at || !member.harness_host_id ||
              member.harness_pid !== run.pid || member.harness_process_started_at?.trim() !== run.process_started_at.trim() ||
              member.harness_session_id !== `harness:${run.session_id}` || member.harness_name !== spec.harness ||
              member.process_liveness !== "alive") throw changed();
          const live = store.liveGenerations();
          const handoff = latestPaneHandoff(store.db, input.worker_id);
          if (live.filter(row => row.worker_id === input.worker_id).length !== 1 || hasSharedGeneration(live, run) ||
              (handoff?.generation === run.generation && holdsSeat(handoff)) ||
              commands.kickProcessPeers(member.harness_host_id, run.pid, run.process_started_at.trim(), input.room_id, input.agent_id).length) {
            throw new ProtocolError("target_active", "This worker shares a process or is moving to a pane. Nothing was stopped or removed.");
          }
          if (readServerDaemonStatus(paths.lock, liveness) !== "running") {
            throw new ProtocolError("target_active", "The rooms server is not running. Nothing was stopped or removed.");
          }
          const { joined_at, harness_session_id, harness_host_id, harness_pid, harness_process_started_at, host_id, pid, process_started_at } = member;
          stopped = { worker, run, proof: { joined_at, harness_session_id, harness_host_id, harness_pid,
            harness_process_started_at, host_id, pid, process_started_at }, version: worker.desired_version };
        },
        stop: () => {
          const target = stopped!;
          if (target.worker.desired !== "stopped") {
            target.version = requestWorkerControl(store, "stop", input.worker_id, operator.agent_id, at()).desired_version;
          }
        }
      });
      return stopped!;
    });
    const verifyRecord = (current: WorkerRow) => {
      if (current.created_at !== selected.worker.created_at || current.spec_json !== selected.worker.spec_json ||
          current.desired !== "stopped" || current.desired_version !== selected.version ||
          store.latestGeneration(input.worker_id)?.generation !== selected.run.generation) throw changed();
      const handoff = latestPaneHandoff(store.db, input.worker_id);
      if (handoff?.generation === selected.run.generation && holdsSeat(handoff)) throw changed();
      verifyRoom(JSON.parse(current.spec_json) as WorkerSpec);
    };
    try {
      const socket = resolveLiveServerSocket(paths, liveness);
      if (socket) await sendIntakePoke(socket);
    } catch { /* the server will see the durable stop on its next tick */ }
    const deadline = Date.now() + (options.waitMs ?? 15_000);
    const ended = () => !store.liveGenerations().some(row => row.worker_id === input.worker_id) &&
      liveness(selected.run.pid!, selected.run.process_started_at!) === "gone";
    while (!ended()) {
      const current = store.worker(input.worker_id);
      if (!current) throw changed();
      verifyRecord(current);
      if (Date.now() >= deadline) {
        throw new ProtocolError("target_active", "The worker has not stopped. Nothing was removed. Check its status before trying again.");
      }
      await sleep(150);
    }
    removeStoppedWorker(store, workerStateDirectory(root.root), input.worker_id, operator.agent_id, at(), current => {
      // Recheck after the wait so a restart, replacement, move, or rejoin is not removed.
      if (!ended()) throw changed();
      commands.removeStoppedWorkerMember({
        room_id: input.room_id, agent_id: input.agent_id, operator_id: operator.agent_id,
        process_metadata: operator.process_metadata, proof: selected.proof, verify: () => verifyRecord(current)
      });
    });
    return { worker_id: input.worker_id, removed: true };
  } finally { store.close(); }
}
