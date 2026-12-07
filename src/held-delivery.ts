import type { SqliteDatabase } from "./db.js";

/**
 * A server-written delivery its worker has not acknowledged, with newer unread
 * work waiting behind it. Nothing more reaches that worker until it runs
 * `tt ack <token>`.
 */
export interface HeldDelivery {
  room_id: string;
  agent_id: string;
  worker_id: string;
  generation: number;
  token: string;
  since: string | null;
  /** Unread events outside the held delivery. */
  unread: number;
  /** When the server reminded the worker about it; a delivery is reminded once. */
  reminded_at: string | null;
}

/** The label every surface shows for one held delivery. */
export function heldDeliveryLabel(held: Pick<HeldDelivery, "token" | "since">): string {
  return `delivery held: waiting for ack of ${held.token}${held.since ? ` since ${held.since}` : ""}`;
}

/** The exact steer text sent to clear a held delivery. */
export function heldDeliverySteerText(token: string): string {
  return `Run: tt ack ${token}`;
}

/** What the operator runs when the worker's own reminder did not clear it. */
export function heldDeliveryRemedy(workerId: string, token: string): string {
  return `tt server steer ${workerId} "${heldDeliverySteerText(token)}"`;
}

/** The one-line reminder written to the worker. It never repeats the delivery's content. */
export function heldDeliveryReminder(held: Pick<HeldDelivery, "token" | "unread">): string {
  return `[talking-stick] Your last delivery is still unacknowledged, so ${held.unread} newer room ` +
    `${held.unread === 1 ? "message is" : "messages are"} held back. Run: tt ack ${held.token}`;
}

/** Read-only. An older database without these tables or columns has no held deliveries. */
export function readHeldDeliveries(db: SqliteDatabase, endpointAddress?: string): HeldDelivery[] {
  let rows: Array<Omit<HeldDelivery, "worker_id" | "generation"> & { address: string }>;
  try {
    rows = db.prepare<[string | null, string | null], Omit<HeldDelivery, "worker_id" | "generation"> & { address: string }>(`
      SELECT w.room_id, w.agent_id, w.address, b.token, COALESCE(w.batch_started_at, w.last_attempt_at) AS since, b.reminded_at,
        (SELECT COUNT(*) FROM native_event_receipts n WHERE n.room_id = w.room_id AND n.agent_id = w.agent_id
          AND n.consumed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM json_each(b.event_seqs_json) j WHERE j.value = n.event_seq)) AS unread
      FROM member_wake_endpoints w JOIN native_delivery_batches b ON b.token = w.batch_id
      WHERE w.transport = 'server' AND w.awaiting_wait = 1 AND b.acknowledged_at IS NULL
        AND b.delivery_mode = 'managed_written' AND (? IS NULL OR w.address = ?)`).all(endpointAddress ?? null, endpointAddress ?? null);
  } catch {
    return [];
  }
  return rows.flatMap((row) => {
    // A server endpoint address is <socket>#<worker>@<generation>.
    const match = /#([^#@]+)@(\d+)$/.exec(row.address);
    if (!match || row.unread < 1) return [];
    const { address: _address, ...held } = row;
    return [{ ...held, worker_id: match[1], generation: Number(match[2]) }];
  });
}
