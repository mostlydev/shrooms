import type { SqliteDatabase } from "./sqlite.js";
import type { KickMemberProof } from "./types.js";

export type RoomDownPhase = "closing" | "stopping" | "down";
type AttemptPhase = RoomDownPhase | "cancelled" | "reopened";
export type ParkStatus = "requested" | "parked" | "timed_out" | "not_joined";
export type StopStatus = "pending" | "stopped" | "queued" | "unverified" | "manual";
export type StopFenceMethod = "server" | "pane" | "session" | "process" | "shared_process" | "none";

export interface StopFence {
  method: StopFenceMethod;
  owner_path: string;
  worker?: { id: string; generation: number; created: string; version: number; cwd: string };
}

export const PORTAL_SHUTDOWN_ATTEMPT_PREFIX = "portal:";

export function isPortalShutdownAttempt(attemptId: string): boolean {
  return attemptId.startsWith(PORTAL_SHUTDOWN_ATTEMPT_PREFIX);
}

const VALID_STOP_FENCE_METHODS = new Set<string>(["server", "pane", "session", "process", "shared_process", "none"]);

export function isValidStopFence(value: unknown): value is StopFence {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.method !== "string" || !VALID_STOP_FENCE_METHODS.has(candidate.method)) return false;
  if (typeof candidate.owner_path !== "string" || !candidate.owner_path) return false;
  const worker = candidate.worker;
  if (candidate.method === "server" && (!worker || typeof worker !== "object")) return false;
  if (worker !== undefined) {
    if (!worker || typeof worker !== "object") return false;
    const w = worker as Record<string, unknown>;
    if (typeof w.id !== "string" || !w.id ||
        typeof w.generation !== "number" || !Number.isInteger(w.generation) || w.generation < 1 ||
        typeof w.created !== "string" || !w.created ||
        typeof w.version !== "number" || !Number.isInteger(w.version) || w.version < 0 ||
        typeof w.cwd !== "string" || !w.cwd) {
      return false;
    }
  }
  return true;
}

export interface ParkReport {
  status?: string;
  next_action?: string;
  git_state: "clean" | "dirty" | "unknown";
  unpushed: string[];
}

export interface RoomDownAttempt {
  attempt_id: string;
  room_id: string;
  actor: string;
  phase: AttemptPhase;
  started_at: string;
  deadline_at: string;
  snapshot_id: string | null;
  wait_for_stories: boolean;
  ended_at: string | null;
  owner_at_stop: string | null;
}

interface AttemptRow extends Omit<RoomDownAttempt, "wait_for_stories"> {
  wait_for_stories: number;
  missing_stories_json: string;
}

interface MemberRow {
  agent_id: string;
  request_event_seq: number | null;
  identity_json: string | null;
  server_address: string | null;
  park_status: ParkStatus;
  report_json: string | null;
  parked_at: string | null;
  stop_status: StopStatus;
  stop_started_at: string | null;
  stop_owner: string | null;
  stop_detail: string | null;
}

export type RoomDownIdentity = KickMemberProof & {
  display_name?: string | null;
  stop_fence?: StopFence | null;
};

export interface RoomDownMember {
  agent_id: string;
  request_event_seq: number | null;
  identity: RoomDownIdentity | null;
  server_address: string | null;
  park_status: ParkStatus;
  report: ParkReport | null;
  parked_at: string | null;
  stop_status: StopStatus;
  stop_started_at: string | null;
  stop_owner: string | null;
  stop_detail: string | null;
}

export interface RoomDownProgress extends RoomDownAttempt {
  missing_stories: string[];
  members: RoomDownMember[];
}

export function memberStopProof(member: KickMemberProof): KickMemberProof {
  return {
    joined_at: member.joined_at, harness_session_id: member.harness_session_id,
    harness_host_id: member.harness_host_id, harness_pid: member.harness_pid,
    harness_process_started_at: member.harness_process_started_at, host_id: member.host_id,
    pid: member.pid, process_started_at: member.process_started_at
  };
}

export class RoomDownStore {
  constructor(private readonly db: SqliteDatabase) {}

  phase(roomId: string): RoomDownPhase | undefined {
    return this.db.prepare<[string], { phase: RoomDownPhase }>(`
      SELECT phase FROM room_down_attempts WHERE room_id = ?
      AND phase IN ('closing', 'stopping', 'down')`).get(roomId)?.phase;
  }

  retainRoom(roomId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM room_down_attempts a
      WHERE a.room_id = ? AND a.phase IN ('closing', 'stopping', 'down')
        AND (a.phase != 'down' OR NOT EXISTS (
          SELECT 1 FROM room_moves m WHERE m.source_room_id = a.room_id
            AND m.completed_at >= a.ended_at
        ))`).get(roomId));
  }

  pruneSuperseded(): void {
    // The latest attempt is still used to report the result to a racing caller.
    this.db.prepare(`DELETE FROM room_down_attempts WHERE rowid IN (
      SELECT rowid FROM room_down_attempts
      WHERE phase IN ('cancelled', 'reopened')
        AND rowid NOT IN (SELECT MAX(rowid) FROM room_down_attempts GROUP BY room_id)
      ORDER BY rowid LIMIT 100
    )`).run();
  }

  forgetMovedSource(roomId: string, completedAt: string): void {
    // The shutdown that backed the move is over. Preserve a subsequent down.
    this.db.prepare(`DELETE FROM room_down_attempts
      WHERE room_id = ? AND phase = 'down' AND ended_at <= ?`).run(roomId, completedAt);
  }

  parkCursor(roomId: string, agentId: string): number | undefined {
    const row = this.db.prepare<[string, string], { request_event_seq: number }>(`
      SELECT m.request_event_seq FROM room_down_members m JOIN room_down_attempts a USING (attempt_id)
      WHERE a.room_id = ? AND a.phase = 'closing' AND m.agent_id = ?
        AND m.park_status = 'requested' AND m.request_event_seq IS NOT NULL`).get(roomId, agentId);
    return row ? row.request_event_seq - 1 : undefined;
  }

  progress(roomId: string): RoomDownProgress | null {
    const row = this.db.prepare<[string], AttemptRow>(`
      SELECT * FROM room_down_attempts WHERE room_id = ? ORDER BY rowid DESC LIMIT 1`).get(roomId);
    if (!row) return null;
    const { missing_stories_json, wait_for_stories, ...attempt } = row;
    const members = this.db.prepare<[string], MemberRow>(`
      SELECT * FROM room_down_members WHERE attempt_id = ? ORDER BY rowid`).all(row.attempt_id);
    return {
      ...attempt, wait_for_stories: Boolean(wait_for_stories), missing_stories: JSON.parse(missing_stories_json) as string[],
      members: members.map(({ identity_json, report_json, ...member }) => ({
        ...member,
        identity: identity_json ? JSON.parse(identity_json) as RoomDownIdentity : null,
        report: report_json ? JSON.parse(report_json) as ParkReport : null
      }))
    };
  }

  start(attempt: Pick<RoomDownAttempt, "attempt_id" | "room_id" | "actor" | "started_at" | "deadline_at">): void {
    this.db.prepare(`INSERT INTO room_down_attempts
      (attempt_id, room_id, actor, phase, started_at, deadline_at) VALUES (?, ?, ?, 'closing', ?, ?)`)
      .run(attempt.attempt_id, attempt.room_id, attempt.actor, attempt.started_at, attempt.deadline_at);
  }

  addMember(attemptId: string, agentId: string, request: { seq: number; identity: RoomDownIdentity; serverAddress: string | null } | null): void {
    this.db.prepare(`INSERT OR IGNORE INTO room_down_members
      (attempt_id, agent_id, request_event_seq, identity_json, server_address, park_status) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(attemptId, agentId, request?.seq ?? null, request ? JSON.stringify(request.identity) : null,
        request?.serverAddress ?? null, request ? "requested" : "not_joined");
  }

  park(attemptId: string, agentId: string, report: ParkReport, at: string): void {
    this.db.prepare(`UPDATE room_down_members SET park_status = 'parked', report_json = ?, parked_at = ?
      WHERE attempt_id = ? AND agent_id = ?`).run(JSON.stringify(report), at, attemptId, agentId);
  }

  setSnapshot(attemptId: string, snapshotId: string, waitForStories: boolean): void {
    this.db.prepare("UPDATE room_down_attempts SET snapshot_id = ?, wait_for_stories = ? WHERE attempt_id = ?")
      .run(snapshotId, Number(waitForStories), attemptId);
  }

  beginStops(attemptId: string, missing: string[], owner: string | null): void {
    this.db.prepare("UPDATE room_down_members SET park_status = 'timed_out' WHERE attempt_id = ? AND park_status = 'requested'")
      .run(attemptId);
    this.db.prepare("UPDATE room_down_attempts SET phase = 'stopping', missing_stories_json = ?, owner_at_stop = ? WHERE attempt_id = ?")
      .run(JSON.stringify(missing), owner, attemptId);
  }

  finishPhase(attemptId: string, phase: "down" | "cancelled" | "reopened", at: string): void {
    this.db.prepare("UPDATE room_down_attempts SET phase = ?, ended_at = COALESCE(ended_at, ?) WHERE attempt_id = ?").run(phase, at, attemptId);
  }

  claimStop(attemptId: string, agentId: string, owner: string, at: string): boolean {
    return this.db.prepare(`UPDATE room_down_members SET stop_started_at = ?, stop_owner = ?
      WHERE attempt_id = ? AND agent_id = ? AND stop_status = 'pending' AND stop_owner IS NULL`)
      .run(at, owner, attemptId, agentId).changes === 1;
  }

  recordStop(attemptId: string, agentId: string, owner: string, status: Exclude<StopStatus, "pending">, detail: string): void {
    this.db.prepare(`UPDATE room_down_members SET stop_status = ?, stop_detail = ?
      WHERE attempt_id = ? AND agent_id = ? AND stop_owner = ? AND stop_status = 'pending'`)
      .run(status, detail, attemptId, agentId, owner);
  }
}
