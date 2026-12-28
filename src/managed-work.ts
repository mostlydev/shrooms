import type { SqliteDatabase } from "./sqlite.js";
import { parseServerAddress } from "./native-wake.js";
import { createHash } from "node:crypto";

// Missing evidence or another writer is not evidence of a read. Keep the
// pre-consumed denial exception identical in the display and write fence.
export function managedEvents(db: SqliteDatabase, room: string, agent: string, token: string, seqs: number[]) {
  return eventReader(db)(room, agent, token, seqs);
}

function eventReader(db: SqliteDatabase) {
  const query = db.prepare<[string, string, string, number], {
    event_type: string; outstanding: number; held: number; uncertain: number;
  }>(`SELECT e.event_type,
      (n.consumed_at IS NULL OR (e.event_type = 'worker_approval_denied' AND n.acknowledged_at IS NULL)) outstanding,
      COALESCE(MAX(mb.delivery_mode IN ('codex_queue_held','managed_writing','managed_written')),0) held,
      COALESCE(MAX(mb.delivery_mode IS NOT NULL),0) uncertain
    FROM native_event_receipts n JOIN room_events e USING(room_id,event_seq)
    LEFT JOIN native_delivery_batches mb ON mb.room_id=n.room_id AND mb.agent_id=n.agent_id
      AND mb.acknowledged_at IS NULL AND mb.token != ? AND mb.delivery_mode IS NOT NULL
      AND EXISTS (SELECT 1 FROM json_each(mb.event_seqs_json) WHERE value=n.event_seq)
    WHERE n.room_id=? AND n.agent_id=? AND n.event_seq=? GROUP BY e.event_seq`);
  return (room: string, agent: string, token: string, seqs: number[]) => seqs.map(seq => {
    const row = query.get(token, room, agent, seq);
    return { seq, pending: !!row?.outstanding && !row.held, ordinary: row?.event_type === "message_sent" && !row.held && !row.uncertain };
  });
}

export interface WorkerQueue {
  worker_id: string; generation: number | null; session_id: string | null; delivery_token_hash: string | null;
  queued_inputs: number; oldest_queued_at: string | null; waiting: string | null;
}

export function outstandingWork(db: SqliteDatabase | undefined, worker: WorkerQueue) {
  const unknown = { outstanding_inputs: worker.queued_inputs, oldest_outstanding_at: worker.oldest_queued_at, queue_unknown: true };
  let count = 0, oldest: string | null = null;
  try {
    if (worker.queued_inputs > 128) return unknown;
    const rows: [string, string | null][] = JSON.parse(worker.waiting ?? "[]");
    if (rows.length !== worker.queued_inputs) return unknown;
    // Oldest refers to the original journal time of a surviving delivery.
    // Count a mixed batch once even if several messages remain in it.
    const lookup = db?.prepare<[string, string], { room_id: string; agent_id: string; address: string; secret: string; event_seqs_json: string; acknowledged_at: string | null }>(
          `SELECT b.room_id,b.agent_id,w.address,w.secret,b.event_seqs_json,b.acknowledged_at FROM native_delivery_batches b
           JOIN member_wake_endpoints w USING(room_id,agent_id,harness_session_id,host_id)
           JOIN room_members m ON m.room_id=b.room_id AND m.agent_id=b.agent_id
             AND m.harness_session_id=b.harness_session_id AND m.harness_host_id=b.host_id
           WHERE w.transport='server' AND b.token=? AND b.harness_session_id=? AND b.delivery_mode IS NULL`);
    const inspect = db && eventReader(db);
    for (const [at, token] of rows) {
      if (token !== null) {
        if (!lookup || !inspect || !token || !worker.session_id) return unknown;
        const batch = lookup.get(token, "harness:" + worker.session_id);
        if (!batch || createHash("sha256").update(batch.secret).digest("hex") !== worker.delivery_token_hash) return unknown;
        const target = parseServerAddress(batch.address);
        if (target?.worker_id !== worker.worker_id || target.generation !== worker.generation) return unknown;
        // Read during the turn: the server drops its copy when the turn ends.
        if (batch.acknowledged_at) continue;
        const seqs = JSON.parse(batch.event_seqs_json);
        if (!Array.isArray(seqs) || !seqs.length || seqs.length > 256 || !seqs.every(Number.isSafeInteger)) return unknown;
        const events = inspect(batch.room_id, batch.agent_id, token, seqs);
        if (events.every(event => event.ordinary && !event.pending)) continue;
        if (events.some(event => !event.ordinary && !event.pending)) return unknown;
      }
      count++;
      if (!oldest || at < oldest) oldest = at;
    }
    return { outstanding_inputs: count, oldest_outstanding_at: oldest, queue_unknown: false };
  } catch { return unknown; }
}
