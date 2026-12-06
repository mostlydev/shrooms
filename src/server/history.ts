import type { SqliteDatabase } from "../sqlite.js";
import { PANE_HANDOFF_ACTION } from "./pane-handoff.js";

// A long-lived worker's history is bounded by count, never by age: a quiet
// week deletes nothing a reader still needs. A removed worker's records are
// cleared with it (ServerStore.removeWorker), not here.

/** Ended generations kept per worker, beside every generation that has not ended. */
export const ENDED_GENERATIONS_KEPT = 20;
/** Newest audit rows kept overall. Rows a decision reads are kept beyond it. */
export const AUDIT_ROWS_KEPT = 5_000;
/** Newest `history_pruned` records kept; they sit outside the audit cap so they never displace history. */
export const HISTORY_RECORDS_KEPT = 20;
/** The most rows one batch deletes from each table, so one transaction stays short. */
export const HISTORY_PRUNE_BATCH = 500;
/** The newest requests `tt server approvals` lists; they outlive their generation. */
export const RECENT_APPROVALS_SHOWN = 20;
/** Crashes inside CRASH_WINDOW_MS that hold a worker. History keeps this many per worker. */
export const CRASH_LIMIT = 5;
export const HISTORY_PRUNED_ACTION = "history_pruned";

export const SERVER_HISTORY_TABLES = ["generations", "inputs", "approvals", "bootstrap_sessions", "crashes", "audit"] as const;
export type ServerHistoryTable = typeof SERVER_HISTORY_TABLES[number];
export type ServerHistoryCounts = Record<ServerHistoryTable, number>;

export interface ServerHistoryPruneResult {
  dry_run: boolean;
  /**
   * Rows deleted, or in a dry run every row repeated passes would delete.
   * The pass's own `history_pruned` records are trimmed too but never counted.
   */
  deleted: number;
  counts: ServerHistoryCounts;
  /**
   * The same counts per worker id; audit rows that name no worker are under "".
   * A map with no prototype: a worker may be named `constructor`.
   */
  workers: Record<string, ServerHistoryCounts>;
  /** A real batch hit its limit somewhere, so another may find more. Always false in a dry run. */
  more: boolean;
}

// The generations a reader may still need: every one not ended (starting,
// running or stopping) and the newest ended ones. The latest generation is
// always one of these, so generation numbers never repeat.
const KEPT = `kept AS (
  SELECT worker_id, generation FROM generations WHERE ended_at IS NULL
  UNION
  SELECT worker_id, generation FROM (SELECT worker_id, generation,
    ROW_NUMBER() OVER (PARTITION BY worker_id ORDER BY generation DESC) AS newer
    FROM generations WHERE ended_at IS NOT NULL) WHERE newer <= ${ENDED_GENERATIONS_KEPT}
)`;

// A row of an older generation, never one ahead of its worker's latest.
const prunedGeneration = (x: string) => `(${x}.generation <=
    (SELECT MAX(g.generation) FROM generations g WHERE g.worker_id = ${x}.worker_id)
  AND NOT EXISTS (SELECT 1 FROM kept k WHERE k.worker_id = ${x}.worker_id AND k.generation = ${x}.generation))`;

// A session's one enrolment prompt is remembered while any kept generation
// can resume that session; forgetting it sooner would prompt it again.
const prunedBootstrap = (b: string) => `(EXISTS (SELECT 1 FROM inputs bi WHERE bi.input_id = ${b}.input_id
    AND ${prunedGeneration("bi")})
  AND NOT EXISTS (SELECT 1 FROM generations bg JOIN kept bk ON bk.worker_id = bg.worker_id AND bk.generation = bg.generation
    WHERE bg.worker_id = ${b}.worker_id AND bg.session_id = ${b}.session_id))`;

// Each rule selects (id, worker_id). The delete and the dry run share it, so
// a census counts exactly what passes delete. Deleting a row never makes a
// kept row eligible, nor the reverse, so the set is the same across batches.
const RULES: Record<ServerHistoryTable, string> = {
  bootstrap_sessions: `SELECT b.rowid AS id, b.worker_id FROM bootstrap_sessions b WHERE ${prunedBootstrap("b")}`,
  // An input stays while an enrolment that is not itself going points at it.
  inputs: `SELECT i.rowid AS id, i.worker_id FROM inputs i WHERE ${prunedGeneration("i")}
    AND NOT EXISTS (SELECT 1 FROM bootstrap_sessions b WHERE b.input_id = i.input_id AND NOT ${prunedBootstrap("b")})`,
  approvals: `SELECT a.rowid AS id, a.worker_id FROM approvals a WHERE ${prunedGeneration("a")}
    AND a.approval_id NOT IN (SELECT approval_id FROM approvals ORDER BY requested_at DESC, rowid DESC LIMIT ${RECENT_APPROVALS_SHOWN})`,
  generations: `SELECT g0.rowid AS id, g0.worker_id FROM generations g0 WHERE g0.ended_at IS NOT NULL AND ${prunedGeneration("g0")}`,
  // The crash window counts the newest crashes and holds at the limit. Older
  // ones cannot change that answer: if any were inside the window, all kept are too.
  crashes: `SELECT id, worker_id FROM (SELECT rowid AS id, worker_id,
    ROW_NUMBER() OVER (PARTITION BY worker_id ORDER BY at DESC, rowid DESC) AS newer FROM crashes)
    WHERE newer > ${CRASH_LIMIT}`,
  // Beyond the newest rows, each row a decision reads stays whatever its age:
  // a worker's latest pane handoff (`rooms up --panes` restores from it) and
  // the membership stop of its latest generation (a resume after a room
  // departure must be fresh), and the newest hold per still-held worker (for
  // down-room recovery). This pass's own records are not history: they
  // are trimmed apart, to a cap of their own, and never counted.
  audit: `SELECT a.id, a.worker_id FROM audit a WHERE a.action != '${HISTORY_PRUNED_ACTION}'
      AND a.id < (SELECT id FROM audit WHERE action != '${HISTORY_PRUNED_ACTION}' ORDER BY id DESC LIMIT 1 OFFSET ${AUDIT_ROWS_KEPT - 1})
      AND a.id NOT IN (SELECT MAX(id) FROM audit WHERE action = '${PANE_HANDOFF_ACTION}' AND worker_id IS NOT NULL GROUP BY worker_id)
      AND a.id NOT IN (SELECT MAX(h.id) FROM audit h JOIN workers w ON w.worker_id = h.worker_id
        WHERE h.action = 'hold' AND w.hold_reason IS NOT NULL GROUP BY h.worker_id)
      AND a.id NOT IN (SELECT MAX(s.id) FROM audit s
        JOIN (SELECT worker_id, MAX(generation) AS generation FROM generations GROUP BY worker_id) lg ON lg.worker_id = s.worker_id
        WHERE s.action = 'membership_stop' AND json_extract(s.detail, '$.generation') = lg.generation
        GROUP BY s.worker_id)`
};

// The pass's own records beyond the newest few, oldest first.
const OLD_RECORDS = `SELECT id FROM audit WHERE action = '${HISTORY_PRUNED_ACTION}'
  AND id < (SELECT id FROM audit WHERE action = '${HISTORY_PRUNED_ACTION}' ORDER BY id DESC LIMIT 1 OFFSET ${HISTORY_RECORDS_KEPT - 1})
  ORDER BY id LIMIT ?`;

// Enrolments go before the inputs they name, so a batch never breaks that reference.
const DELETE_ORDER: ServerHistoryTable[] = ["bootstrap_sessions", "inputs", "approvals", "generations", "crashes", "audit"];
const KEY: Record<ServerHistoryTable, string> = {
  generations: "rowid", inputs: "rowid", approvals: "rowid", bootstrap_sessions: "rowid", crashes: "rowid", audit: "id"
};

/** An empty result. Its per-worker map has no prototype, so any worker name is an ordinary key. */
export function emptyServerHistoryResult(dryRun: boolean): ServerHistoryPruneResult {
  return { dry_run: dryRun, deleted: 0, counts: emptyServerHistoryCounts(),
    workers: Object.create(null) as Record<string, ServerHistoryCounts>, more: false };
}

export function emptyServerHistoryCounts(): ServerHistoryCounts {
  return { generations: 0, inputs: 0, approvals: 0, bootstrap_sessions: 0, crashes: 0, audit: 0 };
}

export function addHistoryCount(result: ServerHistoryPruneResult, table: ServerHistoryTable, workerId: string | null, count: number): void {
  if (!count) return;
  const worker = result.workers[workerId ?? ""] ??= emptyServerHistoryCounts();
  worker[table] += count;
  result.counts[table] += count;
  result.deleted += count;
}

/** Every row repeated passes would delete now, per table and worker. Reads only. */
export function censusServerHistory(db: SqliteDatabase): ServerHistoryPruneResult {
  const result = emptyServerHistoryResult(true);
  for (const table of DELETE_ORDER) {
    for (const row of db.prepare<[], { worker_id: string | null; count: number }>(
      `WITH ${KEPT} SELECT worker_id, COUNT(*) AS count FROM (${RULES[table]}) GROUP BY worker_id`).all()) {
      addHistoryCount(result, table, row.worker_id, row.count);
    }
  }
  return result;
}

/**
 * One batch; the caller holds the write transaction. Each table loses at
 * most `limit` rows. A batch that deleted anything records one
 * `history_pruned` audit row with its counts.
 */
export function pruneServerHistoryBatch(db: SqliteDatabase, at: string, limit = HISTORY_PRUNE_BATCH): ServerHistoryPruneResult {
  const result = emptyServerHistoryResult(false);
  const run = (table: ServerHistoryTable, extra = "") => {
    const rows = db.prepare<[number], { worker_id: string | null }>(`WITH ${KEPT}
      DELETE FROM ${table} WHERE ${KEY[table]} IN (SELECT id FROM (${RULES[table]}) x ${extra} ORDER BY id LIMIT ?)
      RETURNING worker_id`).all(limit);
    for (const row of rows) addHistoryCount(result, table, row.worker_id, 1);
    if (rows.length >= limit) result.more = true;
  };
  for (const table of DELETE_ORDER) {
    // An enrolment past this batch's limit still names its input.
    run(table, table === "inputs" ? "WHERE NOT EXISTS (SELECT 1 FROM bootstrap_sessions b JOIN inputs i ON i.input_id = b.input_id WHERE i.rowid = x.id)" : "");
  }
  if (result.deleted > 0) {
    db.prepare("INSERT INTO audit (at, actor, action, worker_id, detail) VALUES (?, 'server', ?, NULL, ?)")
      .run(at, HISTORY_PRUNED_ACTION, JSON.stringify(result.counts));
  }
  // The pass's own records keep a cap of their own. They are trimmed in every
  // batch, also one that found no history to delete, within what is left of
  // the audit limit, so a batch never deletes more audit rows than its limit.
  // They are not history: trimming them is not counted and writes no record,
  // since a dry run cannot foresee records a real run writes.
  const room = limit - result.counts.audit;
  if (room > 0) db.prepare(`DELETE FROM audit WHERE id IN (${OLD_RECORDS})`).run(room);
  // Records still over their cap wait for the next batch.
  if (db.prepare(`SELECT 1 FROM (${OLD_RECORDS})`).get(1)) result.more = true;
  return result;
}
