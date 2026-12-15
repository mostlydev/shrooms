import { createHash } from "node:crypto";
import fs from "node:fs";
import type { TalkingStickCommands } from "../commands.js";
import { isProtocolError, ProtocolError } from "../errors.js";
import type { DerivedIdentity } from "../identity.js";
import { acquireLaunchLock, LaunchLockBusyError } from "../launch-record.js";
import type { RoomDownProgress, StopFence } from "../room-down.js";
import { readServerSnapshot } from "../server/snapshot.js";
import { previewKickStop } from "../cli/kick-stop.js";
import { finishRoomDown } from "../cli/room-down.js";

const TIMEOUT = 600_000;
const CLOSE_TIMEOUT_MS = 2_000;
type Plan = ReturnType<TalkingStickCommands["roomDownPlan"]>;

function conflict(message: string): never {
  throw new ProtocolError("stale_down_attempt", message);
}

function canonical(folder: string) {
  try { return fs.realpathSync(folder); } catch { return null; }
}

// A preview is a projection, not an instruction to stop every worker with this cwd.
function prepare(commands: TalkingStickCommands, dataDir: string, actor: string, plan: Plan) {
  if (plan.moving || plan.archived || plan.state === "closed" ||
      plan.phase === "closing" || plan.phase === "stopping" || plan.phase === "down") {
    conflict("Room unavailable or already stopping. Refresh the room.");
  }
  const folder = canonical(plan.path);
  if (!folder) conflict("Room folder unavailable. Check the room before stopping.");
  if (plan.owner === actor || plan.members.some(member => member.agent === actor)) {
    conflict("Release the stick before stopping this room.");
  }
  if (plan.owner?.startsWith("human:") ||
      plan.members.some(member => member.agent.startsWith("human:") || member.session_kind === "human_guardian")) {
    conflict("Another human session is active in this room. Wait for them to leave or release the stick before stopping.");
  }
  const census = readServerSnapshot(dataDir);
  if (census.kind !== "ready" && census.kind !== "none") conflict("Worker status unavailable. Check the server first.");
  const workers = (census.kind === "ready" ? census.workers : [])
    .filter(w => w.desired === "running" || (w.generation && !w.generation.ended_at))
    .sort((a, b) => a.worker_id.localeCompare(b.worker_id));
  const owned = workers.filter(w => canonical(w.cwd) === folder);
  const fences = new Map<string, StopFence>();
  const matched = new Set<string>();
  const members = plan.members.map(({ agent, endpoint, identity }) => {
    const pid = identity.harness_pid ?? identity.pid;
    const candidates = pid !== null
      ? workers.filter(w => w.generation && !w.generation.ended_at && w.generation.pid === pid)
      : [];
    const worker = candidates[0];
    if (endpoint || worker) {
      const generation = worker?.generation;
      if (candidates.length !== 1 || !generation || !owned.includes(worker) || worker.keeper ||
          worker.pane_handoff || worker.restart_pending || worker.desired !== "running" ||
          !endpoint?.endsWith("#" + worker.worker_id + "@" + generation.generation) ||
          !worker.generation_process_started_at || !generation.session_id ||
          identity.harness_process_started_at?.trim() !== worker.generation_process_started_at.trim() ||
          identity.harness_session_id !== "harness:" + generation.session_id || matched.has(worker.worker_id)) {
        conflict("A worker belongs elsewhere or its identity changed. Check Members and detach shared workers first.");
      }
      matched.add(worker.worker_id);
    }
    const stop = previewKickStop({ commands }, plan.id, agent, actor, dataDir);
    if (stop.affected_members.length || (endpoint && stop.method !== "server")) {
      conflict("A process is shared or its worker could not be verified. Check Members first.");
    }
    fences.set(agent, { method: stop.method, owner_path: folder, ...(worker ? { worker: {
      id: worker.worker_id, generation: worker.generation!.generation, version: worker.desired_version,
      created: worker.created_at, cwd: worker.cwd
    } } : {}) });
    return { agent, method: stop.method, worker: worker?.worker_id ?? null };
  });
  const unmatched = owned.filter(w => !matched.has(w.worker_id)).map(w => w.worker_id);
  const scope = owned.map(w => [w.worker_id, w.created_at, w.cwd, w.desired, w.desired_version,
    w.generation?.generation, w.generation?.pid, w.generation_process_started_at, w.generation?.session_id]);
  const confirmation = createHash("sha256").update(JSON.stringify([actor, TIMEOUT, plan, folder, scope, members])).digest("hex");
  return { fences, preview: { room_id: plan.id, confirmation, timeout_ms: TIMEOUT, owner: plan.owner,
    reserved: plan.reserved, members, unmatched } };
}

// Project only the statuses. Raw park reports, process details and delivery addresses stay local.
export function shutdownStatus(progress: RoomDownProgress) {
  return { attempt: progress.attempt_id, phase: progress.phase, deadline: progress.deadline_at,
    members: progress.members.map(m => ({ agent: m.agent_id, park: m.park_status, stop: m.stop_status })) };
}

export class PortalShutdown {
  private readonly abort = new AbortController();
  private readonly jobs = new Map<string, Promise<void>>();

  constructor(private readonly dataDir: string, private readonly operator: DerivedIdentity) {}

  private actor() {
    if (!this.operator.agent_id.startsWith("human:")) throw new ProtocolError("operator_only", "Only an operator can stop a room.");
    return this.operator.agent_id;
  }

  preview(commands: TalkingStickCommands, id: string) {
    const actor = this.actor();
    return prepare(commands, this.dataDir, actor, commands.roomDownPlan(id, actor)).preview;
  }

  cancel(commands: TalkingStickCommands, id: string, attempt: string) {
    return shutdownStatus(commands.cancelRoomDown(id, this.actor(), this.operator.process_metadata, attempt));
  }

  start(commands: TalkingStickCommands, id: string, confirmation: string) {
    const actor = this.actor();
    const { room } = commands.getRoomState({ room_id: id, read_only: true });
    let release: () => void;
    try {
      release = acquireLaunchLock(this.dataDir, room.canonical_path, { timeoutMs: 0 });
    } catch (error) {
      if (error instanceof LaunchLockBusyError) {
        throw new ProtocolError("target_active", "This room is currently starting or stopping. Wait a moment and try again.");
      }
      throw error;
    }
    let initial: RoomDownProgress;
    try {
      // Gather external worker/process/realpath evidence under the launch lock
      // before entering SQLite's write transaction, then recheck DB facts inside it.
      const plan = commands.roomDownPlan(id, actor);
      if (plan.path !== room.canonical_path) conflict("Room moved. Preview again.");
      const prepared = prepare(commands, this.dataDir, actor, plan);
      if (prepared.preview.confirmation !== confirmation) conflict("Room or workers changed. Preview again.");
      const expectedPlan = JSON.stringify(plan);
      initial = commands.startRoomDown({
        room_id: id, agent_id: actor, timeout_ms: TIMEOUT,
        process_metadata: this.operator.process_metadata,
        fenced: true,
        verify: livePlan => {
          if (livePlan.path !== room.canonical_path || JSON.stringify(livePlan) !== expectedPlan) {
            conflict("Room or workers changed. Preview again.");
          }
          return prepared.fences;
        }
      });
    } finally { release(); }

    // The database transaction accepts only a new attempt. A reconnect never creates a second runner.
    const key = id + "/" + initial.attempt_id;
    const run = async () => {
      // Failed wake delivery does not abandon collection. Missing reports time out normally.
      try { await commands.flushWakes(id); } catch { console.warn("Room stop wake failed", key); }
      await finishRoomDown({ commands }, room, actor, initial, undefined, this.operator.process_metadata, {
        dataDir: this.dataDir, signal: this.abort.signal
      });
    };
    this.jobs.set(key, run().catch(error => {
      // A cancelled attempt can be replaced while its runner is sleeping.
      if (isProtocolError(error) && error.code === "stale_down_attempt") return;
      console.warn("Room stop interrupted. Check tt down --print before continuing.", key);
    }).finally(() => this.jobs.delete(key)));
    return shutdownStatus(initial);
  }

  async close(timeoutMs = CLOSE_TIMEOUT_MS) {
    this.abort.abort();
    const pending = [...this.jobs.values()];
    if (!pending.length) return;
    // Bound portal shutdown against a stuck wake or stop; any claimed stop stays
    // owned by this PID so CLI recovery marks it unverified instead of replaying.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
