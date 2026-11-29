import type { SqliteDatabase } from "./sqlite.js";

// A room that lives for months keeps its history bounded by supersession or
// count, never by age. Each rule leaves anything still in flight: an unread
// delivery, an unanswered question, an unclaimed invite.

/** Settled delivery batches kept per member, so a late `tt ack` of a recent token still reads as acknowledged. */
export const NATIVE_BATCHES_KEPT = 20;
/** Answered visitor requests kept per room, so `tt room replies` and a `--request-key` retry still find them. */
export const VISITOR_REQUESTS_KEPT = 100;
/** Claimed invites kept per room and harness. A claim already copied invited_by to its member. */
export const CLAIMED_INVITES_KEPT = 1;
/** The most rows (or visitor requests) one maintenance pass deletes from each table. */
export const ROOM_HISTORY_BATCH = 100;

export const ROOM_HISTORY_TABLES = ["native_delivery_batches", "visitor_requests", "visitor_replies",
  "visitor_reply_deliveries", "room_invites"] as const;
export type RoomHistoryTable = typeof ROOM_HISTORY_TABLES[number];
export type RoomHistoryCounts = Record<RoomHistoryTable, number>;

export interface RoomHistoryPruneResult {
  dry_run: boolean;
  /** Rows deleted, or in a dry run every row repeated passes would delete. */
  deleted: number;
  totals: RoomHistoryCounts;
  /** The same counts per room id; rooms with nothing to delete are absent. A plain map with no prototype. */
  rooms: Record<string, RoomHistoryCounts>;
  /** A real pass hit its limit somewhere, so another may find more. Always false in a dry run. */
  more: boolean;
}

// Each rule selects (id, room_id). The delete and the dry run share it, so a
// census counts exactly what passes delete. Deleting a row never makes a
// kept row eligible, nor the reverse, so the set is the same across passes.
const RULES = {
  // Settled once none of its events waits unread for its member. One a wake
  // endpoint or an interrupt still names is never touched, and an
  // unacknowledged batch counts only when nothing fenced it for writing.
  // Only settled batches are ranked, so batches still in flight never use up
  // the places kept for settled ones.
  native_delivery_batches: `SELECT id, room_id FROM (SELECT b.rowid AS id, b.room_id,
      ROW_NUMBER() OVER (PARTITION BY b.room_id, b.agent_id ORDER BY b.rowid DESC) AS newer
      FROM native_delivery_batches b
      WHERE (b.acknowledged_at IS NOT NULL OR b.delivery_mode IS NULL)
        AND NOT EXISTS (SELECT 1 FROM json_each(b.event_seqs_json) j JOIN native_event_receipts n
          ON n.room_id = b.room_id AND n.agent_id = b.agent_id AND n.event_seq = j.value
          WHERE n.consumed_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM member_wake_endpoints w WHERE w.batch_id = b.token)
        AND NOT EXISTS (SELECT 1 FROM interrupt_deliveries i WHERE i.delivery_token = b.token))
    WHERE newer > ${NATIVE_BATCHES_KEPT}`,
  // Answered, with every push back to the visitor settled. An unanswered
  // request stays: someone may still reply to it. Its replies and pushes go
  // with it. Only answered requests are ranked, so newer unanswered ones
  // never push an answer out.
  visitor_requests: `SELECT id, room_id, request_id FROM (SELECT r.rowid AS id, r.room_id, r.request_id,
      ROW_NUMBER() OVER (PARTITION BY r.room_id ORDER BY r.created_at DESC, r.rowid DESC) AS newer
      FROM visitor_requests r
      WHERE EXISTS (SELECT 1 FROM visitor_replies p WHERE p.request_id = r.request_id)
        AND NOT EXISTS (SELECT 1 FROM visitor_reply_deliveries d WHERE d.request_id = r.request_id
          AND d.status IN ('pending', 'dispatching')))
    WHERE newer > ${VISITOR_REQUESTS_KEPT}`,
  // Only an unclaimed invite links a join or keeps its room; those stay.
  room_invites: `SELECT id, room_id FROM (SELECT rowid AS id, room_id,
      ROW_NUMBER() OVER (PARTITION BY room_id, harness ORDER BY created_at DESC, rowid DESC) AS newer
      FROM room_invites WHERE joined_agent_id IS NOT NULL)
    WHERE newer > ${CLAIMED_INVITES_KEPT}`
};

export function emptyRoomHistoryCounts(): RoomHistoryCounts {
  return { native_delivery_batches: 0, visitor_requests: 0, visitor_replies: 0, visitor_reply_deliveries: 0, room_invites: 0 };
}

function addRoomCount(result: RoomHistoryPruneResult, table: RoomHistoryTable, roomId: string, count: number): void {
  if (!count) return;
  (result.rooms[roomId] ??= emptyRoomHistoryCounts())[table] += count;
  result.totals[table] += count;
  result.deleted += count;
}

/**
 * One pass, inside the caller's write transaction: at most `limit` batches,
 * visitor requests (with their replies and pushes) and invites. A dry run
 * deletes nothing and reports every row repeated passes would delete.
 */
export function pruneRoomHistory(db: SqliteDatabase, options: { dryRun?: boolean; limit?: number } = {}): RoomHistoryPruneResult {
  const dryRun = options.dryRun ?? false;
  const limit = options.limit ?? ROOM_HISTORY_BATCH;
  const result: RoomHistoryPruneResult = { dry_run: dryRun, deleted: 0, totals: emptyRoomHistoryCounts(), rooms: Object.create(null) as Record<string, RoomHistoryCounts>, more: false };
  if (dryRun) {
    for (const table of ["native_delivery_batches", "room_invites"] as const) {
      for (const row of db.prepare<[], { room_id: string; count: number }>(
        `SELECT room_id, COUNT(*) AS count FROM (${RULES[table]}) GROUP BY room_id`).all()) {
        addRoomCount(result, table, row.room_id, row.count);
      }
    }
    for (const row of db.prepare<[], { room_id: string; requests: number; replies: number; pushes: number }>(`
      SELECT r.room_id, COUNT(*) AS requests,
        SUM((SELECT COUNT(*) FROM visitor_replies p WHERE p.request_id = r.request_id)) AS replies,
        SUM((SELECT COUNT(*) FROM visitor_reply_deliveries d WHERE d.request_id = r.request_id)) AS pushes
      FROM (${RULES.visitor_requests}) r GROUP BY r.room_id`).all()) {
      addRoomCount(result, "visitor_requests", row.room_id, row.requests);
      addRoomCount(result, "visitor_replies", row.room_id, row.replies);
      addRoomCount(result, "visitor_reply_deliveries", row.room_id, row.pushes);
    }
    return result;
  }
  for (const table of ["native_delivery_batches", "room_invites"] as const) {
    const rows = db.prepare<[number], { room_id: string }>(`DELETE FROM ${table}
      WHERE rowid IN (SELECT id FROM (${RULES[table]}) ORDER BY id LIMIT ?) RETURNING room_id`).all(limit);
    for (const row of rows) addRoomCount(result, table, row.room_id, 1);
    if (rows.length >= limit) result.more = true;
  }
  const requests = db.prepare<[number], { room_id: string; request_id: string }>(
    `SELECT room_id, request_id FROM (${RULES.visitor_requests}) ORDER BY id LIMIT ?`).all(limit);
  for (const { room_id: roomId, request_id: requestId } of requests) {
    addRoomCount(result, "visitor_reply_deliveries", roomId,
      db.prepare("DELETE FROM visitor_reply_deliveries WHERE request_id = ?").run(requestId).changes);
    addRoomCount(result, "visitor_replies", roomId, db.prepare("DELETE FROM visitor_replies WHERE request_id = ?").run(requestId).changes);
    addRoomCount(result, "visitor_requests", roomId, db.prepare("DELETE FROM visitor_requests WHERE request_id = ?").run(requestId).changes);
  }
  if (requests.length >= limit) result.more = true;
  return result;
}
