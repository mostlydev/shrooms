import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { attachmentsDir, extractReferencedAttachmentNames, scanAgedAttachments } from "./attachments.js";
import { defaultPolicy, resolveDataDir } from "./config.js";
import { keeperServerBackupPath, resolveDatabasePath, withImmediateTransaction } from "./db.js";
import { compactGrokSessionLog } from "./grok-session-store.js";
import { createSystemProcessInspector } from "./process-utils.js";
import { RoomHandoffStore } from "./room-handoff.js";
import { canonicalPath, inspectServerState, serverRootFor, workerStateDirectory } from "./server/root.js";
import { ServerStore, serverDatabasePath } from "./server/state.js";
import { TalkingStickService } from "./service.js";
import { pruneCliSessions, resolveCliSessionPath, type CliSession } from "./session-store.js";
import { openSqlite, type SqliteDatabase } from "./sqlite.js";

const roomTables = {
  room: [
    "path_rooms", "room_members", "member_credentials", "lost_room_members", "revoked_room_members",
    "ended_room_members", "ended_harness_sessions", "member_gone_observations", "room_events",
    "notes", "room_roles", "room_goals", "goal_requests", "room_blockers", "room_moves", "room_down_attempts",
    "room_down_members", "room_invites", "room_receivers", "member_wake_endpoints",
    "interrupt_deliveries", "message_receipts", "native_event_receipts", "native_delivery_batches",
    "visitor_requests", "visitor_replies", "visitor_reply_deliveries", "human_chat_cursors",
    "human_message_acknowledgements", "room_handoff_snapshots", "room_handoff_stories",
    "room_handoff_reads", "codex_turn_activity"
  ],
  keeper: ["room_keepers", "keeper_deliveries", "keeper_notice_reviews", "keeper_worker_notices", "keeper_digest_rooms", "keeper_automatic_approval_requests", "keeper_blocker_waits", "keeper_blocker_checks"],
  worker: ["managed_room_memberships", "managed_room_guards"],
  set: ["set_goals", "set_goal_child_archive"]
};
const serverTables = {
  worker: ["workers", "generations", "crashes", "bootstrap_sessions", "inputs", "approvals", "audit"]
};

type Owner = "room" | "keeper" | "worker" | "set";
type Counts = Record<Owner, Record<string, number>>;
type DatabaseSize = { before_bytes: number; after_bytes: number; reusable_bytes: number };
type Backup = { path: string; bytes: number; stat: fs.Stats };

export interface ProfileGcOptions {
  dryRun: boolean;
  vacuum?: boolean;
  dataDir?: string;
  now?: Date;
}

export interface ProfileGcReport {
  dry_run: boolean;
  owners: Counts;
  attachments: number;
  grok_session_records: number;
  cli_sessions: number;
  backups: Array<{ path: string; bytes: number }>;
  databases: { rooms?: DatabaseSize; server?: DatabaseSize };
  vacuumed: boolean;
}

function statIfPresent(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

function sizeOnDisk(file: string): number {
  return ["", "-wal"].reduce((size, suffix) => size + (statIfPresent(file + suffix)?.size ?? 0), 0);
}

function reusableBytes(db: SqliteDatabase): number {
  const pageSize = db.prepare<[], { page_size: number }>("PRAGMA page_size").get()!.page_size;
  const free = db.prepare<[], { freelist_count: number }>("PRAGMA freelist_count").get()!.freelist_count;
  return pageSize * free;
}

function compactDatabase(db: SqliteDatabase): void {
  db.exec("VACUUM");
  // Chat and the daemon can keep other connections open. Checkpoint the
  // compacted pages so the size reflects both the database and its WAL.
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

function directoryBytes(file: string, stat: fs.Stats): number {
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let size = 0;
  for (const name of fs.readdirSync(file)) {
    const child = path.join(file, name);
    const childStat = statIfPresent(child);
    if (childStat) size += directoryBytes(child, childStat);
  }
  return size;
}

function legacyBackups(dataDir: string, activePaths: string[]): Backup[] {
  if (!statIfPresent(dataDir)) return [];
  const candidates = fs.readdirSync(dataDir).filter(name =>
    name === "backups" || name === "talking-stick.db" || name === "talking-stick.db-wal" ||
    name === "talking-stick.db-shm" || name === path.basename(keeperServerBackupPath(resolveDatabasePath({ dataDir }))) ||
    /^(?:server|supervisor)-legacy-[0-9][0-9TZ-]*$/.test(name));
  return candidates.sort().flatMap(name => {
    const file = path.join(dataDir, name);
    const stat = statIfPresent(file);
    const directory = name === "backups" || /^(?:server|supervisor)-legacy-/.test(name);
    if (!stat || !(directory ? stat.isDirectory() : stat.isFile()) ||
        activePaths.some(active => isInside(file, active))) return [];
    return [{ path: file, bytes: directoryBytes(file, stat), stat }];
  });
}

// VACUUM INTO copies committed WAL contents too. Never open the original with
// a service or migrator during preview, and never make a blank profile.
function copyDatabase(source: string, destination: string): number {
  const original = openSqlite(source, { readonly: true, timeout: 5000 });
  try {
    const reusable = reusableBytes(original);
    original.prepare("VACUUM INTO ?").run(destination);
    return reusable;
  } finally {
    original.close();
  }
}

function tableCounts(db: SqliteDatabase, groups: Partial<Record<Owner, string[]>>): Map<string, number> {
  const tables = new Set(db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all().map(row => row.name));
  return new Map(Object.values(groups).flat().filter(table => tables.has(table)).map(table => [
    table, db.prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`).get()!.count
  ]));
}

function sweep(
  db: SqliteDatabase, groups: Partial<Record<Owner, string[]>>, collect: () => boolean, owners: Counts
): void {
  const before = tableCounts(db, groups);
  let previous = before;
  const seen = new Set<string>();
  for (;;) {
    const filesRemoved = collect();
    const after = tableCounts(db, groups);
    const changed = filesRemoved || [...after].some(([table, count]) => count < (previous.get(table) ?? 0));
    if (changed) seen.clear();
    const cursors = groups.room
      ? JSON.stringify(db.prepare("SELECT * FROM gc_cursors ORDER BY name").all())
      : "";
    previous = after;
    if (!changed && seen.has(cursors)) break;
    seen.add(cursors);
  }
  for (const [owner, tables] of Object.entries(groups) as [Owner, string[]][]) {
    for (const table of tables) {
      const count = (before.get(table) ?? 0) - (previous.get(table) ?? 0);
      if (count > 0) owners[owner][table] = (owners[owner][table] ?? 0) + count;
    }
  }
}

function existingSessionOwners(db: SqliteDatabase): Set<string> {
  return new Set(db.prepare<[], { room_id: string; agent_id: string }>(`
    SELECT room_id, agent_id FROM room_members UNION SELECT room_id, agent_id FROM lost_room_members`)
    .all().map(row => JSON.stringify([row.room_id, row.agent_id])));
}

function sessionRetention(owners: Set<string>, now: Date): (session: CliSession) => boolean {
  const cutoff = now.getTime() - defaultPolicy.idleRoomTtlMs;
  const inspector = createSystemProcessInspector();
  return session => {
    if (!session || typeof session.updated_at !== "string") return true;
    if (!(Date.parse(session.updated_at) <= cutoff)) return true;
    if (owners.has(JSON.stringify([session.room_id, session.agent_id]))) return true;
    if (!session.guardian_pid) return false;
    const process = inspector.inspect(session.guardian_pid);
    return process !== null && (!process?.startTime || !session.guardian_process_started_at ||
      process.startTime.trim() === session.guardian_process_started_at.trim());
  };
}

export function collectProfileGarbage(options: ProfileGcOptions): ProfileGcReport {
  const dataDir = canonicalPath(options.dataDir ?? resolveDataDir());
  const now = options.now ?? new Date();
  const root = serverRootFor(dataDir);
  const serverPath = serverDatabasePath(root.dir);
  const roomPath = resolveDatabasePath({ dataDir });
  if (statIfPresent(path.join(dataDir, "server.root.json")) ||
      statIfPresent(path.join(dataDir, "supervisor.root.json")) ||
      statIfPresent(path.join(root.dir, "migration.json"))) {
    const state = inspectServerState(dataDir);
    if (state.kind !== "ready") throw new Error("Finish migrating the server profile before collecting garbage.");
  }
  const backups = legacyBackups(dataDir, [
    roomPath, canonicalPath(root.dir), canonicalPath(workerStateDirectory(root))
  ]);
  const report: ProfileGcReport = {
    dry_run: options.dryRun, owners: { room: {}, keeper: {}, worker: {}, set: {} },
    attachments: 0, grok_session_records: 0, cli_sessions: 0, backups: [], databases: {}, vacuumed: false
  };
  const scratch = options.dryRun ? fs.mkdtempSync(path.join(os.tmpdir(), "rooms-gc-")) : undefined;
  const agedAttachments = scanAgedAttachments(dataDir, { nowMs: now.getTime() });
  let sessionOwners = new Set<string>();
  try {
    if (statIfPresent(roomPath)?.isFile()) {
      const database = scratch ? path.join(scratch, "rooms.sqlite") : roomPath;
      const before = sizeOnDisk(roomPath);
      const priorReusable = scratch ? copyDatabase(roomPath, database) : 0;
      const service = new TalkingStickService({ dbPath: database, now: () => now });
      try {
        const countRemovedAttachments = () =>
          agedAttachments.filter(name => !statIfPresent(path.join(attachmentsDir(dataDir), name))).length;
        let removedAttachments = 0;
        sweep(service.db, roomTables, () => {
          service.collectGarbage();
          withImmediateTransaction(service.db, () => new RoomHandoffStore(service.db).pruneOrphanedActiveSnapshots());
          if (scratch) return false;
          const previousRemoved = removedAttachments;
          removedAttachments = countRemovedAttachments();
          return removedAttachments > previousRemoved;
        }, report.owners);
        const referenced = extractReferencedAttachmentNames(service.db.prepare<[], { payload_json: string }>(
          `SELECT payload_json FROM room_events WHERE payload_json LIKE '%"attachments"%'`
        ).all().map(row => row.payload_json));
        report.attachments = options.dryRun
          ? agedAttachments.filter(name => !referenced.has(name)).length
          : removedAttachments;
        sessionOwners = existingSessionOwners(service.db);
        const reusable = priorReusable + reusableBytes(service.db);
        if (options.vacuum && !options.dryRun) compactDatabase(service.db);
        report.databases.rooms = { before_bytes: before, after_bytes: before, reusable_bytes: reusable };
      } finally {
        service.close();
      }
      if (!options.dryRun) report.databases.rooms.after_bytes = sizeOnDisk(roomPath);
    }
    if (statIfPresent(serverPath)?.isFile()) {
      const database = scratch ? path.join(scratch, "server.sqlite") : serverPath;
      const before = sizeOnDisk(serverPath);
      const priorReusable = scratch ? copyDatabase(serverPath, database) : 0;
      const store = new ServerStore(database);
      try {
        sweep(store.db, serverTables, () => store.pruneOrphanedWorkerRecords() > 0, report.owners);
        // Preview also prunes here, but on the scratch copy. That makes its
        // freelist include pages reclaimed by bounded history. Use actual
        // deletion counts because pruning may write its own audit entries.
        let more: boolean;
        do {
          const result = store.pruneHistory({ maxBatches: 10, at: now.toISOString() });
          for (const [table, count] of Object.entries(result.counts)) {
            if (count > 0) report.owners.worker[table] = (report.owners.worker[table] ?? 0) + count;
          }
          more = result.more;
        } while (more);
        const reusable = priorReusable + reusableBytes(store.db);
        if (options.vacuum && !options.dryRun) compactDatabase(store.db);
        report.databases.server = { before_bytes: before, after_bytes: before, reusable_bytes: reusable };
      } finally {
        store.close();
      }
      if (!options.dryRun) report.databases.server.after_bytes = sizeOnDisk(serverPath);
    }
    report.grok_session_records = compactGrokSessionLog(path.join(dataDir, "grok-sessions.jsonl"), now, options.dryRun);
    report.cli_sessions = pruneCliSessions(resolveCliSessionPath({ dataDir }), sessionRetention(sessionOwners, now), options.dryRun);
    for (const candidate of backups) {
      if (!options.dryRun) {
        const current = statIfPresent(candidate.path);
        if (!current || current.dev !== candidate.stat.dev || current.ino !== candidate.stat.ino) continue;
        fs.rmSync(candidate.path, { recursive: current.isDirectory() });
      }
      report.backups.push({ path: candidate.path, bytes: candidate.bytes });
    }
    report.vacuumed = Boolean(options.vacuum && !options.dryRun && Object.keys(report.databases).length);
    return report;
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}
