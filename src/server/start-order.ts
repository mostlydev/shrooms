import type { SqliteDatabase } from "../sqlite.js";

/**
 * Who comes back first when many workers wait to start: keepers, since the
 * operator reaches the rooms through them, then workers with unread room
 * messages, then the rest by id. It only orders workers that are due, so a
 * failing one waits out its own retry while the others start.
 */
export type StartRank = 0 | 1 | 2;

export function startRank(worker: { keeper: boolean; session_id: string | null }, unread: ReadonlySet<string>): StartRank {
  if (worker.keeper) return 0;
  return worker.session_id !== null && unread.has(worker.session_id) ? 1 : 2;
}

export function compareStartOrder(a: { worker_id: string; rank: StartRank }, b: { worker_id: string; rank: StartRank }): number {
  return a.rank - b.rank || a.worker_id.localeCompare(b.worker_id);
}

/** Native sessions with a message in an open room that they have not read. Empty when that can't be told. */
export function sessionsWithUnread(roomDb: SqliteDatabase | undefined): Set<string> {
  try {
    return new Set(roomDb?.prepare<[], { session: string }>(`SELECT DISTINCT substr(m.harness_session_id, 9) AS session
      FROM native_event_receipts n
      JOIN room_members m ON m.room_id = n.room_id AND m.agent_id = n.agent_id
      JOIN path_rooms r ON r.room_id = n.room_id AND r.state != 'closed'
      WHERE n.consumed_at IS NULL AND m.harness_session_id LIKE 'harness:%'`).all().map((row) => row.session));
  } catch {
    return new Set();
  }
}
