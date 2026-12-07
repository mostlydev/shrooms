import { randomUUID } from "node:crypto";
import { formatSteerOutcome, type WorkerSteerResult } from "../cli/server-commands.js";
import { ProtocolError } from "../errors.js";
import type { DerivedIdentity } from "../identity.js";
import { readPortalProfile } from "../portal-model.js";
import type { WorkerSpec } from "../server/adapter.js";
import { readLiveServerCapabilities, resolveLiveServerSocket, type ProcessLivenessReader } from "../server/daemon.js";
import { sendIntakePoke } from "../server/intake.js";
import { inspectServerState } from "../server/root.js";
import { serverPaths, systemProcessLiveness } from "../server/run.js";
import { readServerDaemonStatus, readServerWorkers, withHeldDeliveries } from "../server/snapshot.js";
import { ServerStore, type ControlRequestRow, type SteerOutcome } from "../server/state.js";

const DEFAULT_WAIT_MS = 2000;
const DEFAULT_POLL_MS = 50;

export interface HeldDeliverySteerResult extends WorkerSteerResult {
  room_id: string;
  worker_id: string;
  token: string;
}

function toSteerResult(row: ControlRequestRow): WorkerSteerResult {
  return {
    worker: row.worker_id,
    request_id: row.request_id,
    status: row.state === "pending" || row.state === "running" ? "queued" : row.outcome as SteerOutcome,
    how: row.delivery_mode,
    generation: row.generation,
    native_turn_id: row.native_turn_id,
    error: row.error,
    room_event_seq: row.room_event_seq
  };
}

async function waitForSteer(store: ServerStore, requestId: string, waitMs: number, pollMs: number): Promise<WorkerSteerResult> {
  const deadline = Date.now() + Math.max(0, waitMs);
  while (true) {
    const row = store.controlRequest(requestId);
    if (!row || row.kind !== "ack_reminder") {
      throw new ProtocolError("steer_failed", "The ack reminder request disappeared before finishing.");
    }
    const result = toSteerResult(row);
    const remaining = deadline - Date.now();
    if (result.status !== "queued" || remaining <= 0) return result;
    await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(10, pollMs), remaining)));
  }
}

/**
 * Sends the held-delivery ack steer remedy (`Run: tt ack <token>`) to an idle
 * managed worker from the operator's portal, fenced to the exact unacknowledged
 * token and live generation.
 */
export async function steerHeldDeliveryFromPortal(
  dataDir: string,
  operator: DerivedIdentity,
  input: { room_id: string; worker_id: string; token: string },
  options: {
    now?: () => number;
    liveness?: ProcessLivenessReader;
    timeoutMs?: number;
    pollMs?: number;
  } = {}
): Promise<HeldDeliverySteerResult> {
  if (!operator.agent_id.startsWith("human:")) {
    throw new ProtocolError("operator_only", "Only an operator can send an ack reminder.");
  }
  const state = inspectServerState(dataDir);
  if (state.kind !== "ready") {
    throw new ProtocolError("invalid_input", "Worker state is unavailable.");
  }
  const paths = serverPaths(state.root.dir);
  const liveness = options.liveness ?? systemProcessLiveness();
  if (readServerDaemonStatus(paths.lock, liveness) !== "running") {
    throw new ProtocolError("server_not_running", "The rooms server is not running. Check tt server status.");
  }
  if (!readLiveServerCapabilities(paths.lock, liveness).includes("ack_reminder")) {
    throw new ProtocolError(
      "daemon_upgrade_required",
      "The running rooms server does not support portal ack reminders yet. Restart the rooms server and try again."
    );
  }

  const store = new ServerStore(paths.database);
  try {
    const current = store.worker(input.worker_id);
    if (!current) {
      throw new ProtocolError("worker_not_found", `No worker named ${input.worker_id}.`);
    }
    const spec = JSON.parse(current.spec_json) as WorkerSpec;
    const profile = readPortalProfile(dataDir, service => {
      if (!service) return { held: [], roomId: null as string | null };
      return {
        held: service.heldDeliveries(),
        roomId: service.verifyWorkerOperator({
          cwd: spec.cwd,
          agent_id: operator.agent_id,
          is_operator: true
        }).room_id
      };
    });
    const status = withHeldDeliveries(readServerWorkers(store.db), profile.held)
      .find(worker => worker.worker_id === input.worker_id);
    const held = status?.held_delivery;
    if (!held) {
      throw new ProtocolError("held_delivery_cleared", "This worker no longer has a held delivery.");
    }
    if (held.room_id !== input.room_id) {
      throw new ProtocolError("target_active", "The held delivery belongs to a different room. Check the needs list and try again.");
    }
    if (!profile.roomId || profile.roomId !== held.room_id) {
      throw new ProtocolError("target_active", "This worker's folder no longer routes to the held delivery's room.");
    }
    if (held.token !== input.token) {
      throw new ProtocolError("held_delivery_changed", "The held delivery token changed. Check the needs list and try again.");
    }
    const expectedGeneration = status.generation?.generation;
    const expectedDesiredVersion = status.desired_version;
    if (expectedGeneration === undefined) {
      throw new ProtocolError("held_delivery_cleared", "This worker is no longer running that generation.");
    }

    const requestId = randomUUID();
    const createdAt = new Date((options.now ?? Date.now)()).toISOString();
    store.transaction(() => {
      const latest = store.worker(input.worker_id);
      const generation = store.latestGeneration(input.worker_id);
      if (!latest || latest.desired !== "running" || latest.hold_reason || latest.restart_next ||
          latest.desired_version !== expectedDesiredVersion || !generation || generation.ended_at !== null ||
          generation.generation !== expectedGeneration || generation.state !== "idle" ||
          generation.turn_phase !== null) {
        throw new ProtocolError("target_active", "The worker changed while confirming. Check the needs list and try again.");
      }
      store.createControlRequest({
        request_id: requestId,
        worker_id: input.worker_id,
        kind: "ack_reminder",
        actor: operator.agent_id,
        keeper_alias: null,
        held_delivery_token: input.token,
        interrupt_first: false,
        authorized_generation: generation.generation,
        authorized_desired_version: latest.desired_version,
        authorized_room_id: held.room_id,
        authorized_is_operator: true,
        authorized_process_json: null,
        created_at: createdAt
      });
    });

    const socket = resolveLiveServerSocket(paths, liveness);
    if (socket) await sendIntakePoke(socket);

    const result = await waitForSteer(store, requestId, options.timeoutMs ?? DEFAULT_WAIT_MS, options.pollMs ?? DEFAULT_POLL_MS);
    if (result.status === "uncertain") {
      throw new ProtocolError("steer_uncertain", formatSteerOutcome(result));
    }
    if (result.status !== "accepted" && result.status !== "queued") {
      if (result.error?.startsWith("unknown_kind:") || (result.status as string) === "unsupported") {
        throw new ProtocolError(
          "daemon_upgrade_required",
          "The running rooms server does not support portal ack reminders yet. Restart the rooms server and try again."
        );
      }
      if (result.error === "held_delivery_cleared") {
        throw new ProtocolError("held_delivery_cleared", "This worker no longer has a held delivery.");
      }
      if (result.error === "held_delivery_changed") {
        throw new ProtocolError("held_delivery_changed", "The held delivery token changed. Check the needs list and try again.");
      }
      if (result.error === "room_mismatch") {
        throw new ProtocolError("target_active", "This worker's folder no longer routes to the held delivery's room.");
      }
      if (result.error === "worker_busy") {
        throw new ProtocolError("target_active", "The worker started a turn before the ack reminder could be sent.");
      }
      throw new ProtocolError("steer_failed", formatSteerOutcome(result));
    }
    return { ...result, room_id: held.room_id, worker_id: input.worker_id, token: input.token };
  } finally {
    store.close();
  }
}
