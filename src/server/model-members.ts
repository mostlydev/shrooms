import fs from "node:fs";
import { resolveDatabasePath } from "../db.js";
import { openSqlite } from "../sqlite.js";
import type { ModelEnvironment, ModelMembership } from "./model-plan.js";

/** Room membership adds context, never authority to mutate a worker. */
export function modelEnvironment(dataDir: string, available: boolean): ModelEnvironment {
  const file = resolveDatabasePath({ dataDir });
  const members: ModelMembership[] = [];
  const blocks = new Map<string, string>();
  if (fs.existsSync(file)) {
    const db = openSqlite(file, { readonly: true, timeout: 1000 });
    try {
      const rows = db.prepare(`
        WITH seats AS (
          SELECT m.room_id, m.agent_id AS id, m.harness_name AS harness, m.harness_session_id AS session, 0 AS keeper, NULL AS inbox
          FROM room_members m WHERE m.harness_name IS NOT NULL
          UNION ALL
          SELECT k.room_id, i.agent_id, CASE i.transport WHEN 'claude_inbox' THEN 'claude' WHEN 'antigravity_app' THEN 'antigravity' ELSE 'codex' END,
                 i.harness_session_id, 1, i.inbox_id FROM keeper_inboxes i LEFT JOIN room_keepers k ON k.inbox_id=i.inbox_id
        )
        SELECT r.room_id, r.canonical_path, seats.*, CASE
          WHEN r.archived_at IS NOT NULL THEN 'Archived room'
          WHEN EXISTS (SELECT 1 FROM room_down_attempts a WHERE a.room_id=r.room_id AND a.phase IN ('closing','stopping','down')) THEN 'Room down'
          WHEN EXISTS (SELECT 1 FROM room_moves v WHERE v.completed_at IS NULL AND r.room_id IN (v.source_room_id,v.destination_room_id)) THEN 'Room moving'
          END AS blocked
        FROM path_rooms r LEFT JOIN seats ON seats.room_id=r.room_id
        UNION ALL SELECT NULL, NULL, seats.*, NULL FROM seats WHERE seats.room_id IS NULL
        ORDER BY 1, 4`).all() as Array<{ canonical_path: string; room_id: string; id: string; harness: string;
          session: string | null; keeper: number; inbox: string | null; blocked: string | null }>;
      for (const row of rows) {
        if (row.blocked) blocks.set(row.canonical_path, row.blocked);
        if (!row.id) continue;
        members.push({ id: row.id, harness: row.harness === "agy" ? "antigravity" : row.harness,
          session: row.session?.replace(/^harness:/, "") ?? null, room: row.room_id ?? "(unassigned)",
          keeper: !!row.keeper, inbox: row.inbox ?? undefined, blocked: row.blocked ?? undefined });
      }
    } finally { db.close(); }
  }
  return { members, available, blocked: cwd => blocks.get(cwd) ?? null };
}
