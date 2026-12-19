import { createHash } from "node:crypto";
import { roomShortName } from "../cli/room-selector.js";
import { workerBelongsToRoom } from "../seat-census.js";
import type { Harness, WorkerSpec } from "../server/adapter.js";
import { inspectServerState } from "../server/root.js";
import { serverDatabasePath, type DesiredState, type ServerStore } from "../server/state.js";
import { openSqlite, type SqliteDatabase } from "../sqlite.js";

/** Internal WeakMap carrying non-serializable worker generation proofs alongside a ServerSnapshot without adding own keys. */
const foreignHostedWorkersBySnapshot = new WeakMap<object, readonly ForeignHostedWorkerRecord[] | null>();

export function attachForeignHostedWorkers<T extends object>(snapshot: T, workers: readonly ForeignHostedWorkerRecord[] | null): T {
  foreignHostedWorkersBySnapshot.set(snapshot, workers);
  return snapshot;
}

export function getForeignHostedWorkers(snapshot: object): readonly ForeignHostedWorkerRecord[] | null {
  return foreignHostedWorkersBySnapshot.get(snapshot) ?? null;
}

export interface ForeignHostedGenerationRecord {
  generation: number;
  pid: number | null;
  process_started_at: string | null;
  session_id: string | null;
  delivery_token_hash: string | null;
}

export interface ForeignHostedWorkerRecord {
  worker_id: string;
  created_at: string;
  desired: DesiredState;
  desired_version: number;
  cwd: string;
  harness: Harness;
  keeper: boolean;
  live_generations: ForeignHostedGenerationRecord[];
}

export interface ForeignHostedOwnerMatch {
  room_id: string;
  canonical_path: string;
  joined_at: string;
}

export interface ForeignHostedMemberCandidate {
  room_id: string;
  agent_id: string;
  joined_at: string;
  label: string;
  harness: string | null;
  host_id: string;
  address: string;
  worker_id: string;
  generation: number;
  pid: number;
  process_started_at: string;
  session_id: string;
  raw_session_id: string;
  token_hash: string;
  owners: ForeignHostedOwnerMatch[];
  /** Room-only safety refusal for standalone detach (archived, closing, moving, stick/guard, pending delivery). */
  detach_disabled_reason: string | null;
  /** Target-room member safety refusal for archive close (stick/guard, pending delivery). */
  close_disabled_reason: string | null;
}

export interface ForeignHostedMemberProof {
  room_id: string;
  agent_id: string;
  joined_at: string;
  label: string;
  worker_id: string;
  worker_created_at: string;
  worker_desired: DesiredState;
  worker_desired_version: number;
  host_id: string;
  address: string;
  generation: number;
  pid: number;
  process_started_at: string;
  session_id: string;
  token_hash: string;
  owner_room_id: string;
  owner_room_name: string;
  owner_canonical_path: string;
  owner_joined_at: string;
  detach_disabled_reason: string | null;
  close_disabled_reason: string | null;
  /** Opaque confirmation digest binding identity, generation, ownership, and version without exposing secrets. */
  fence: string;
}

/** Opaque digest over the exact foreign-hosted worker and membership proof tuple. Never returns raw secrets. */
export function foreignHostedFence(input: {
  room_id: string;
  agent_id: string;
  joined_at: string;
  worker_id: string;
  worker_created_at: string;
  worker_desired: DesiredState;
  worker_desired_version: number;
  host_id: string;
  address: string;
  generation: number;
  pid: number;
  process_started_at: string;
  session_id: string;
  token_hash: string;
  owner_room_id: string;
  owner_canonical_path: string;
  owner_joined_at: string;
}): string {
  return createHash("sha256").update(JSON.stringify([
    "foreign_hosted_v1",
    input.room_id,
    input.agent_id,
    input.joined_at,
    input.worker_id,
    input.worker_created_at,
    input.worker_desired,
    input.worker_desired_version,
    input.host_id,
    input.address,
    input.generation,
    input.pid,
    input.process_started_at,
    input.session_id,
    input.token_hash,
    input.owner_room_id,
    input.owner_canonical_path,
    input.owner_joined_at
  ])).digest("hex").slice(0, 32);
}

interface RawWorkerRow {
  worker_id: string;
  spec_json: string;
  created_at: string;
  desired: DesiredState;
  desired_version: number;
}

interface RawLiveGenRow {
  worker_id: string;
  generation: number;
  pid: number | null;
  process_started_at: string | null;
  session_id: string | null;
  delivery_token_hash: string | null;
}

function groupWorkers(workers: readonly RawWorkerRow[], liveGens: readonly RawLiveGenRow[]): ForeignHostedWorkerRecord[] {
  const byWorker = new Map<string, ForeignHostedGenerationRecord[]>();
  for (const gen of liveGens) {
    const list = byWorker.get(gen.worker_id) ?? [];
    list.push({
      generation: gen.generation,
      pid: gen.pid,
      process_started_at: gen.process_started_at,
      session_id: gen.session_id,
      delivery_token_hash: gen.delivery_token_hash
    });
    byWorker.set(gen.worker_id, list);
  }
  return workers.map(row => {
    const spec = JSON.parse(row.spec_json) as WorkerSpec;
    return {
      worker_id: row.worker_id,
      created_at: row.created_at,
      desired: row.desired,
      desired_version: row.desired_version,
      cwd: spec.cwd,
      harness: spec.harness,
      keeper: Boolean(spec.keeper),
      live_generations: byWorker.get(row.worker_id) ?? []
    };
  });
}

export function readForeignHostedWorkerRecords(store: ServerStore): ForeignHostedWorkerRecord[] {
  const workers = store.workers().map(row => ({
    worker_id: row.worker_id,
    spec_json: row.spec_json,
    created_at: row.created_at,
    desired: row.desired,
    desired_version: row.desired_version
  }));
  const liveGens = store.liveGenerations().map(gen => ({
    worker_id: gen.worker_id,
    generation: gen.generation,
    pid: gen.pid,
    process_started_at: gen.process_started_at,
    session_id: gen.session_id,
    delivery_token_hash: gen.delivery_token_hash
  }));
  return groupWorkers(workers, liveGens);
}

export function readForeignHostedWorkerRecordsFromDb(db: SqliteDatabase): ForeignHostedWorkerRecord[] | null {
  try {
    const columns = new Set(db.prepare<[], { name: string }>("PRAGMA table_info(generations)").all().map(col => col.name));
    if (!columns.has("delivery_token_hash")) return null;
    const workers = db.prepare<[], RawWorkerRow>(
      "SELECT worker_id, spec_json, created_at, desired, desired_version FROM workers ORDER BY worker_id"
    ).all();
    const liveGens = db.prepare<[], RawLiveGenRow>(
      `SELECT worker_id, generation, pid, process_started_at, session_id, delivery_token_hash
       FROM generations WHERE ended_at IS NULL`
    ).all();
    return groupWorkers(workers, liveGens);
  } catch {
    return null;
  }
}

export function readForeignHostedWorkerRecordsReadOnly(dataDir: string):
  | { kind: "none" }
  | { kind: "ready"; workers: ForeignHostedWorkerRecord[] }
  | { kind: "unavailable" } {
  const state = inspectServerState(dataDir);
  if (state.kind === "none") return { kind: "none" };
  if (state.kind !== "ready") return { kind: "unavailable" };
  try {
    const db = openSqlite(serverDatabasePath(state.root.dir), { readonly: true, timeout: 1000 });
    try {
      const workers = readForeignHostedWorkerRecordsFromDb(db);
      return workers ? { kind: "ready", workers } : { kind: "unavailable" };
    } finally {
      db.close();
    }
  } catch {
    return { kind: "unavailable" };
  }
}

/**
 * Positively proves which managed members of `targetCanonicalPath` belong to a live
 * non-keeper worker hosted by a different active room `O`. Every ambiguity or missing
 * corroboration fails closed (omitted from the returned map).
 */
export function resolveForeignHostedMembers(
  candidates: readonly ForeignHostedMemberCandidate[],
  workers: readonly ForeignHostedWorkerRecord[],
  targetCanonicalPath: string,
  resolve: (folder: string) => string | null
): Map<string, ForeignHostedMemberProof> {
  const result = new Map<string, ForeignHostedMemberProof>();
  if (!candidates.length || !workers.length) return result;
  const byId = new Map(workers.map(worker => [worker.worker_id, worker]));

  for (const candidate of candidates) {
    // 1. Require at least one other active, non-archived room in managed_room_memberships + live membership/endpoint.
    if (candidate.owners.length === 0) continue;

    // 2. Look up the exact server worker W named by the wake endpoint.
    const worker = byId.get(candidate.worker_id);
    if (!worker || worker.keeper || worker.desired === "stopped") continue;
    const normalizedHarness = candidate.harness === "agy" ? "antigravity" : candidate.harness;
    if (normalizedHarness !== worker.harness) continue;

    // 3. Target room R must not own this live worker record.
    if (workerBelongsToRoom(worker.cwd, targetCanonicalPath, resolve)) continue;

    // 4. Worker must have exactly one live generation matching every identity & delivery-token field.
    if (worker.live_generations.length !== 1) continue;
    const gen = worker.live_generations[0]!;
    if (
      gen.generation !== candidate.generation ||
      gen.pid !== candidate.pid ||
      !gen.process_started_at ||
      gen.process_started_at.trim() !== candidate.process_started_at ||
      !gen.session_id ||
      gen.session_id !== candidate.raw_session_id ||
      !gen.delivery_token_hash ||
      gen.delivery_token_hash !== candidate.token_hash
    ) {
      continue;
    }

    // 5. No other worker may hold a live generation sharing this delivery token or process+session tuple.
    const ambiguousWorker = workers.some(other => other.worker_id !== worker.worker_id && other.live_generations.some(og =>
      og.delivery_token_hash === candidate.token_hash ||
      (og.pid === candidate.pid && og.process_started_at?.trim() === candidate.process_started_at && og.session_id === candidate.raw_session_id)
    ));
    if (ambiguousWorker) continue;

    // 6. Corroborate authoritative owner room O against worker.cwd (cwd alone never suffices: O must
    // also have active non-archived managed_room_memberships + live membership/endpoint). A worker
    // visiting multiple foreign rooms still resolves uniquely to its sole cwd-corroborated owner room;
    // 0 or >1 corroborated owners fail closed.
    const matchingOwners = candidate.owners.filter(owner =>
      owner.room_id !== candidate.room_id && workerBelongsToRoom(worker.cwd, owner.canonical_path, resolve)
    );
    if (matchingOwners.length !== 1) continue;
    const owner = matchingOwners[0]!;

    const ownerRoomName = roomShortName({ canonical_path: owner.canonical_path });
    const base = {
      room_id: candidate.room_id,
      agent_id: candidate.agent_id,
      joined_at: candidate.joined_at,
      worker_id: worker.worker_id,
      worker_created_at: worker.created_at,
      worker_desired: worker.desired,
      worker_desired_version: worker.desired_version,
      host_id: candidate.host_id,
      address: candidate.address,
      generation: gen.generation,
      pid: candidate.pid,
      process_started_at: candidate.process_started_at,
      session_id: candidate.session_id,
      token_hash: candidate.token_hash,
      owner_room_id: owner.room_id,
      owner_canonical_path: owner.canonical_path,
      owner_joined_at: owner.joined_at
    };
    result.set(candidate.agent_id, {
      ...base,
      label: candidate.label,
      owner_room_name: ownerRoomName,
      detach_disabled_reason: candidate.detach_disabled_reason,
      close_disabled_reason: candidate.close_disabled_reason,
      fence: foreignHostedFence(base)
    });
  }
  return result;
}
