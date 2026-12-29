import { resolveDatabasePath } from "../db.js";
import { findHarnessRootInAncestry } from "../identity.js";
import { createSystemProcessInspector } from "../process-utils.js";
import { TalkingStickService } from "../service.js";
import { openSqlite, type SqliteDatabase } from "../sqlite.js";
import type { InterruptHookOptions } from "./interrupt-hook.js";

/** Room messages the server could not write to this worker because its turn is still running. */
export function waitingMessages(sessionId: string, cwd: string, options: InterruptHookOptions): string | null {
  let db: SqliteDatabase | undefined;
  try {
    const inspector = options.inspector ?? createSystemProcessInspector();
    const parent = options.parentPid ?? process.ppid;
    const root = findHarnessRootInAncestry("claude", parent, inspector.inspect(parent), inspector, 20, true);
    if (!root?.startTime) return null;
    if (!options.service) {
      db = openSqlite(resolveDatabasePath(), { fileMustExist: true, timeout: 1_000 });
      db.pragma("foreign_keys = ON");
    }
    return (options.service ?? new TalkingStickService({ db })).prepareHarnessHookDelivery({ harness: "claude", context_path: cwd,
      mid_turn: true, harness_session_id: `harness:${sessionId}`, pid: root.pid, processStartedAt: root.startTime });
  } finally {
    try { db?.close(); } catch { /* the message is still queued */ }
  }
}
