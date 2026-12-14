import { createHash } from "node:crypto";
import type { SqliteDatabase } from "./sqlite.js";
import type { AgentId } from "./types.js";

/** Default continuous room-wide inactivity before the first idle check and between silent rechecks. */
export const DEFAULT_ROOM_IDLE_CHECK_MS = 15 * 60_000;

/** Default bounded grace window after waking the room lead before escalating once to the designated keeper. */
export const DEFAULT_ROOM_IDLE_GRACE_MS = 15 * 60_000;

/**
 * Non-message room events that represent substantive progress or a fresh start
 * (advancing the stall episode key and rearming future idle detection).
 * Bare claim/release, generated idle checks/escalations, worker attention/hold
 * notices, ACKs, standby/join/leave chatter, and status pings are deliberately
 * excluded so check pickup or housekeeping never resets grace or loops wakes.
 */
export const SUBSTANTIVE_NON_MESSAGE_EVENT_TYPES = [
  "pass",
  "takeover",
  "goal_added",
  "goal_updated",
  "goal_closed",
  "goal_confirmed",
  "blocker_added",
  "blocker_resolved",
  "blocker_withdrawn",
  "blocker_confirmed",
  "room_reopened",
  "room_down_cancelled",
  "room_resumed",
  "room_restored",
  "room_moved"
] as const;

const SUBSTANTIVE_NON_MESSAGE_SQL = SUBSTANTIVE_NON_MESSAGE_EVENT_TYPES.map((t) => `'${t}'`).join(", ");

/**
 * SQL predicate for `room_events` rows that count as substantive progress:
 * - substantive non-message events (goal/blocker transitions, explicit pass/takeover, room recovery)
 * - `message_sent` ONLY when it is an operator message (`human:*`), resolves a blocker,
 *   or explicitly addresses at least one other peer agent (excluding passive agent room
 *   broadcasts and self-messages so status chatter never resets grace or loops wakes).
 */
export const SUBSTANTIVE_IDLE_EVENT_SQL = `(
  event_type IN (${SUBSTANTIVE_NON_MESSAGE_SQL})
  OR (
    event_type = 'message_sent' AND (
      from_agent_id LIKE 'human:%'
      OR json_extract(payload_json, '$.resolves') IS NOT NULL
      OR (to_agent_id IS NOT NULL AND (from_agent_id IS NULL OR to_agent_id != from_agent_id))
      OR (
        json_type(payload_json, '$.recipients') = 'array'
        AND EXISTS (
          SELECT 1
          FROM json_each(payload_json, '$.recipients') r
          WHERE r.value != COALESCE(from_agent_id, '')
        )
      )
    )
  )
)`;

export interface RoomIdleGoalSummary {
  goal_id: string;
  brief: string;
}

export interface RoomIdleBlockerSummary {
  blocker_id: string;
  goal_id: string | null;
  body: string;
}

export interface RoomIdleEpisode {
  episode_key: string;
  open_goals: RoomIdleGoalSummary[];
  open_blockers: RoomIdleBlockerSummary[];
  last_substantive_event_seq: number;
}

export interface RoomIdleWatchRow {
  room_id: string;
  idle_since_at: string | null;
  last_eval_at: string | null;
  episode_key: string | null;
  woken_at: string | null;
  woken_agent_id: string | null;
  woken_event_seq: number | null;
  wait_episode_key: string | null;
  wait_explained_at: string | null;
  wait_reason: string | null;
  escalated_at: string | null;
  escalated_event_seq: number | null;
  updated_at: string;
}

export interface ActiveRoomIdleWait {
  episode_key: string;
  reason: string;
  explained_at: string;
  open_goal_ids: string[];
  open_blocker_ids: string[];
}

export interface IdleRoomEndpointRef {
  agent_id: AgentId;
  endpoint_address: string;
  delivery_secret: string;
}

export interface EvaluateIdleRoomInput {
  room_id: string;
  now?: Date;
  check_interval_ms?: number;
  grace_ms?: number;
  /** True when any worker in the room is actively executing work (busy/starting/turn/approval/control). */
  has_busy_worker: boolean;
  /** True when any worker in the room has queued waiting inputs (suppresses fresh idle start, never resets an active check's grace). */
  has_queued_input?: boolean;
  /** Live, running, non-held, idle server endpoints currently serving this room (never stopped or held). */
  idle_server_endpoints: ReadonlyArray<IdleRoomEndpointRef>;
}

export type EvaluateIdleRoomResult =
  | {
      action: "none";
      reason:
        | "ineligible"
        | "busy"
        | "idle_started"
        | "idle_restarted"
        | "below_threshold"
        | "within_grace"
        | "already_escalated";
    }
  | {
      action: "silent_recheck";
      reason: "explained_wait";
      episode_key: string;
    }
  | {
      action: "woke_lead";
      room_id: string;
      episode_key: string;
      lead_agent_id: AgentId;
      event_seq: number;
      endpoint: IdleRoomEndpointRef | null;
    }
  | {
      action: "escalated";
      room_id: string;
      episode_key: string;
      event_seq: number;
      reason: "no_eligible_lead" | "no_progress_after_wake";
      keeper_notified: boolean;
    };

export type IdleCheckFlushOutcome =
  | "delivered"
  | "ambiguous"
  | "definite_failure"
  | "skipped";

export function hasMapIdleWatchTable(db: SqliteDatabase): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'room_idle_watch'").get()
  );
}

/**
 * Valid, unexpired stick ownership or next-turn reservation suppresses idle detection.
 * Expired leases or reservations do NOT suppress an idle room.
 */
export function hasValidRoomOwnership(
  room: {
    owner: string | null;
    lease_expires_at: string | null;
    reserved_for: string | null;
    claim_expires_at: string | null;
  },
  nowMs: number
): boolean {
  if (room.owner !== null) {
    const exp = room.lease_expires_at ? Date.parse(room.lease_expires_at) : NaN;
    if (!Number.isFinite(exp) || exp > nowMs) return true;
  }
  if (room.reserved_for !== null) {
    const exp = room.claim_expires_at ? Date.parse(room.claim_expires_at) : NaN;
    if (!Number.isFinite(exp) || exp > nowMs) return true;
  }
  return false;
}

export function computeRoomIdleEpisode(db: SqliteDatabase, roomId: string): RoomIdleEpisode {
  const goalRows = db.prepare<[string], { id: number; brief: string }>(`
    SELECT id, brief
    FROM room_goals
    WHERE room_id = ? AND status = 'open'
    ORDER BY id ASC
  `).all(roomId);
  const open_goals: RoomIdleGoalSummary[] = goalRows.map((row) => ({
    goal_id: `G${row.id}`,
    brief: row.brief
  }));

  const blockerRows = db.prepare<[string], { id: number; goal_id: string | null; body: string }>(`
    SELECT id, goal_id, body
    FROM room_blockers
    WHERE room_id = ? AND closed_at IS NULL
    ORDER BY id ASC
  `).all(roomId);
  const open_blockers: RoomIdleBlockerSummary[] = blockerRows.map((row) => ({
    blocker_id: `B${row.id}`,
    goal_id: row.goal_id,
    body: row.body
  }));

  const lastSeqRow = db.prepare<[string], { max_seq: number | null }>(`
    SELECT MAX(event_seq) AS max_seq
    FROM room_events
    WHERE room_id = ? AND ${SUBSTANTIVE_IDLE_EVENT_SQL}
  `).get(roomId);
  const last_substantive_event_seq = lastSeqRow?.max_seq ?? 0;

  const episode_key = createHash("sha256")
    .update(JSON.stringify({
      v: 1,
      goals: open_goals.map((g) => [g.goal_id, g.brief]),
      blockers: open_blockers.map((b) => [b.blocker_id, b.goal_id]),
      last_seq: last_substantive_event_seq
    }))
    .digest("hex")
    .slice(0, 24);

  return { episode_key, open_goals, open_blockers, last_substantive_event_seq };
}

export function readActiveRoomIdleWait(db: SqliteDatabase, roomId: string): ActiveRoomIdleWait | null {
  if (!hasMapIdleWatchTable(db)) return null;
  const row = db.prepare<[string], RoomIdleWatchRow>(
    "SELECT * FROM room_idle_watch WHERE room_id = ?"
  ).get(roomId);
  if (!row || !row.wait_episode_key || !row.wait_reason || !row.wait_explained_at) return null;
  const episode = computeRoomIdleEpisode(db, roomId);
  if (episode.open_goals.length === 0 || episode.open_blockers.length === 0) return null;
  if (row.wait_episode_key !== episode.episode_key) return null;
  return {
    episode_key: episode.episode_key,
    reason: row.wait_reason,
    explained_at: row.wait_explained_at,
    open_goal_ids: episode.open_goals.map((g) => g.goal_id),
    open_blocker_ids: episode.open_blockers.map((b) => b.blocker_id)
  };
}

export function normalizeScopedIdList(ids: ReadonlyArray<string>, prefix: "G" | "B"): string[] {
  const normalized = new Set<string>();
  for (const raw of ids) {
    for (const part of raw.split(",")) {
      const token = part.trim().toUpperCase();
      if (!token) continue;
      if (!new RegExp(`^${prefix}[1-9][0-9]*$`).test(token)) {
        throw new Error(`Invalid ${prefix === "G" ? "goal" : "blocker"} ID "${part.trim()}".`);
      }
      normalized.add(token);
    }
  }
  return [...normalized].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

export function formatRoomIdleCheckBody(episode: RoomIdleEpisode): string {
  const goalList = episode.open_goals.map((g) => g.goal_id).join(", ");
  const goalCsv = episode.open_goals.map((g) => g.goal_id).join(",");
  const blockerList = episode.open_blockers.map((b) => b.blocker_id).join(", ");
  const blockerCsv = episode.open_blockers.map((b) => b.blocker_id).join(",");
  const blockerPart = episode.open_blockers.length > 0
    ? ` Open blockers: ${blockerList} (do not let one blocked goal hide independent work).`
    : " Open blockers: none.";
  const waitHint = episode.open_blockers.length > 0
    ? ` If every open goal genuinely waits on those unchanged human decisions, preserve the existing request and record \`tt room idle-wait --episode ${episode.episode_key} --goals ${goalCsv} --blockers ${blockerCsv} "<reason>"\` so silent 15-minute rechecks do not repeat wakes.`
    : "";
  return (
    `Idle room progress check [episode ${episode.episode_key}]: this room has been continuously idle with open goals (${goalList}).${blockerPart} ` +
    `Inspect open goals and pending handoffs, resume authorized work via explicitly addressed peer assignments (never passive \`tt msg send room\`), ` +
    `close completed goals with evidence, or raise a real blocker.${waitHint} ` +
    `No implicit approvals or resuming intentionally stopped workers.`
  );
}

export function formatRoomIdleEscalationBody(input: {
  roomPath: string;
  reason: "no_eligible_lead" | "no_progress_after_wake" | "wake_failed";
  openGoals: ReadonlyArray<RoomIdleGoalSummary>;
  openBlockers: ReadonlyArray<RoomIdleBlockerSummary>;
  leadId: AgentId | null;
}): string {
  const goalList = input.openGoals.map((g) => g.goal_id).join(", ");
  const blockerPart = input.openBlockers.length > 0
    ? ` (open blockers: ${input.openBlockers.map((b) => b.blocker_id).join(", ")})`
    : " (no open blockers)";
  const why =
    input.reason === "no_eligible_lead"
      ? "no eligible live idle room lead is available to wake"
      : input.reason === "wake_failed"
        ? `the idle check wake to room lead ${input.leadId ?? "unknown"} definitely failed delivery`
        : `room lead ${input.leadId ?? "unknown"} made no recorded progress or explained wait within the grace window (external work without a room or server signal may appear idle)`;
  return `Idle room stalled in ${input.roomPath}: open goals ${goalList}${blockerPart}; ${why}. Inspect room goals, handoffs, and worker status before intervening.`;
}
