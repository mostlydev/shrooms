import type { SqliteDatabase } from "./sqlite.js";
import type { LaunchAgent } from "./workspace-launch.js";
import type { WorkerSpec } from "./server/adapter.js";

export interface RoomMovePlan {
  panes: LaunchAgent[];
  workers: Array<{ source_id: string; spec: WorkerSpec; source_record?: { created_at: string; spec_hash: string } }>;
}

export interface RoomMove {
  source_room_id: string;
  destination_path: string;
  destination_room_id: string | null;
  snapshot_id: string | null;
  plan: RoomMovePlan;
  started_at: string;
  completed_at: string | null;
}

interface RoomMoveRow extends Omit<RoomMove, "plan"> {
  plan_json: string;
}

export class RoomMoveStore {
  constructor(private readonly db: SqliteDatabase) {}

  private map(row: RoomMoveRow | undefined): RoomMove | null {
    if (!row) return null;
    const { plan_json, ...rest } = row;
    return { ...rest, plan: JSON.parse(plan_json) as RoomMovePlan };
  }

  relation(roomId: string): "moving" | "moved" | "destination" | undefined {
    const row = this.db.prepare<[string, string], Pick<RoomMove, "source_room_id" | "completed_at">>(`
      SELECT source_room_id, completed_at FROM room_moves WHERE source_room_id = ? OR destination_room_id = ?
      ORDER BY completed_at IS NULL DESC LIMIT 1`).get(roomId, roomId);
    return row?.source_room_id === roomId ? row.completed_at ? "moved" : "moving" : row ? "destination" : undefined;
  }

  retainRoom(roomId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM room_moves
      WHERE completed_at IS NULL AND (source_room_id = ? OR destination_room_id = ?) LIMIT 1`)
      .get(roomId, roomId));
  }

  pruneCompleted(removedDestination?: string): { source_room_id: string; completed_at: string }[] {
    // Keep the move available for retries while both ends exist. Older
    // versions could leave a completed record with a null destination.
    return this.db.prepare<[string | null], { source_room_id: string; completed_at: string }>(`
      DELETE FROM room_moves WHERE source_room_id IN (
        SELECT source_room_id FROM room_moves WHERE completed_at IS NOT NULL
          AND destination_room_id IS ? ORDER BY completed_at LIMIT 100
      ) RETURNING source_room_id, completed_at`).all(removedDestination ?? null);
  }

  clearCompletedSource(roomId: string): void {
    this.db.prepare("DELETE FROM room_moves WHERE source_room_id = ? AND completed_at IS NOT NULL").run(roomId);
  }

  source(roomId: string): RoomMove | null {
    return this.map(this.db.prepare<[string], RoomMoveRow>("SELECT * FROM room_moves WHERE source_room_id = ?").get(roomId));
  }

  destination(directory: string): RoomMove | null {
    return this.map(this.db.prepare<[string], RoomMoveRow>("SELECT * FROM room_moves WHERE destination_path = ?").get(directory));
  }

  begin(source: string, destination: string, plan: RoomMovePlan, at: string): void {
    this.db.prepare(`INSERT INTO room_moves (source_room_id, destination_path, plan_json, started_at)
      VALUES (?, ?, ?, ?)`).run(source, destination, JSON.stringify(plan), at);
  }

  open(source: string, destination: string, snapshot: string): void {
    this.db.prepare(`UPDATE room_moves SET destination_room_id = ?, snapshot_id = ?
      WHERE source_room_id = ?`).run(destination, snapshot, source);
  }

  complete(source: string, at: string): void {
    this.db.prepare("UPDATE room_moves SET completed_at = ? WHERE source_room_id = ?").run(at, source);
  }
}
