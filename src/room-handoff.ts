import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ProtocolError } from "./errors.js";
import { ROOM_DECLARATION_FILE, ROOM_DECLARATION_ID, readDeclaration, resolveContextPath } from "./path-resolution.js";
import type { SqliteDatabase } from "./sqlite.js";

const MAX_STORY_BYTES = 32 * 1024;
const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

export interface RoomHandoffPointer {
  snapshot_id: string;
  source_path: string;
  created_at: string;
  state: "open" | "complete";
  active: boolean;
  story_count: number;
  requested_count: number;
  missing_count: number;
  missing_agents: string[];
  messages_since: number;
  turns_since: number;
  inherited: boolean;
}

export interface RoomHandoffStory {
  agent_id: string;
  created_at: string;
  body: string;
}

export interface RoomHandoffLogbook {
  snapshot_id: string;
  source_path: string;
  created_at: string;
  context: string;
  requested: string[];
  stories: RoomHandoffStory[];
}

interface SnapshotRow {
  snapshot_id: string;
  source_room_id: string;
  declaration_id: string;
  room_scope: string;
  source_path: string;
  created_at: string;
  context: string;
  requested_json: string;
  retired: number;
  after_event_seq: number | null;
}

function declarationIdentity(directory: string): { id: string; scope: string } | null {
  if (!fs.existsSync(path.join(directory, ROOM_DECLARATION_FILE))) return null;
  const resolved = resolveContextPath(directory);
  const declaration = resolved.declaration;
  return declaration?.id && !declaration.problem && declaration.directory === resolved.canonical_context_path
    ? { id: declaration.id, scope: declaration.rel_path }
    : null;
}

/** Seed older declarations explicitly. Join and other read paths never write to the checkout. */
export interface RoomHandoffDeclarationChange {
  file: string;
  id: string;
  change: "created" | "enabled";
}

export function enableRoomHandoff(directory: string): RoomHandoffDeclarationChange | undefined {
  const file = path.join(directory, ROOM_DECLARATION_FILE);
  const existing = fs.statSync(file, { throwIfNoEntry: false });
  if (existing && readDeclaration(file).id) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + ".handoff-lock";
  let fd: number;
  try {
    fd = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ProtocolError("invalid_input", "The room declaration is being updated. Retry after it finishes.");
    }
    throw error;
  }
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    const old = fs.statSync(file, { throwIfNoEntry: false });
    if (old) {
      const declaration = readDeclaration(file);
      if (declaration.problem) throw new ProtocolError("invalid_input", declaration.problem);
      if (declaration.id) return;
    }
    const text = old ? fs.readFileSync(file, "utf8") : "# shrooms room boundary.\n";
    const id = randomUUID();
    fs.writeFileSync(temporary, `${text}${text.endsWith("\n") ? "" : "\n"}id = "${id}"\n`,
      { flag: "wx", mode: old?.mode ?? 0o644 });
    if (!old) fs.linkSync(temporary, file);
    else fs.renameSync(temporary, file);
    return { file, id, change: old ? "enabled" : "created" };
  } finally {
    fs.rmSync(temporary, { force: true });
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

export class RoomHandoffStore {
  constructor(private readonly db: SqliteDatabase) {}

  private lookup(directory: string, snapshotId?: string): SnapshotRow | undefined {
    const identity = declarationIdentity(directory);
    if (!identity) return undefined;
    return this.db.prepare<[string, string, string | null, string | null], SnapshotRow>(`
      SELECT * FROM room_handoff_snapshots
      WHERE declaration_id = ? AND room_scope = ? AND
        (snapshot_id = ? OR (? IS NULL AND retired = 0))`)
      .get(identity.id, identity.scope, snapshotId ?? null, snapshotId ?? null);
  }

  pointer(directory: string, roomId: string, unreadBy?: string): RoomHandoffPointer | null {
    const snapshot = this.lookup(directory);
    if (!snapshot || (unreadBy && this.db.prepare(`
      SELECT 1 FROM room_handoff_reads WHERE snapshot_id = ? AND agent_id = ?
    `).get(snapshot.snapshot_id, unreadBy))) return null;
    const authors = this.db.prepare<[string], { agent_id: string }>(
      "SELECT agent_id FROM room_handoff_stories WHERE snapshot_id = ?"
    ).all(snapshot.snapshot_id);
    return this.summarize(snapshot, authors, roomId);
  }

  show(directory: string, snapshotId?: string): RoomHandoffLogbook | null {
    const snapshot = this.lookup(directory, snapshotId);
    return snapshot ? this.materialize(snapshot) : null;
  }

  read(directory: string, roomId: string, agentId: string, snapshotId?: string) {
    const snapshot = this.lookup(directory, snapshotId);
    if (!snapshot) return null;
    const logbook = this.materialize(snapshot);
    const summary = this.summarize(snapshot, logbook.stories, roomId);
    this.db.prepare("INSERT OR IGNORE INTO room_handoff_reads (snapshot_id, agent_id) VALUES (?, ?)")
      .run(snapshot.snapshot_id, agentId);
    return { logbook, summary };
  }

  clear(directory: string, roomId: string): boolean {
    const snapshot = this.lookup(directory);
    if (!snapshot) return false;
    this.assertLocalLogbook(snapshot.declaration_id, snapshot.room_scope, roomId);
    const cleared = this.db.prepare("UPDATE room_handoff_snapshots SET retired = 1 WHERE snapshot_id = ? AND retired = 0")
      .run(snapshot.snapshot_id).changes === 1;
    if (cleared) this.pruneRetiredSnapshots();
    return cleared;
  }

  private materialize(snapshot: SnapshotRow): RoomHandoffLogbook {
    const { snapshot_id, source_path, created_at, context, requested_json } = snapshot;
    return { snapshot_id, source_path, created_at, context, requested: JSON.parse(requested_json) as string[],
      stories: this.stories(snapshot_id) };
  }

  private summarize(snapshot: SnapshotRow, stories: { agent_id: string }[], roomId: string): RoomHandoffPointer {
    const authors = new Set(stories.map(story => story.agent_id));
    const requested = JSON.parse(snapshot.requested_json) as string[];
    const missing = requested.filter(agent => !authors.has(agent));
    // Pre-migration snapshots have only the saved date. New snapshots store
    // an event cursor so even work at the same timestamp counts.
    const after = snapshot.after_event_seq === null ? "created_at > ?" : "event_seq > ?";
    const counts = this.db.prepare<[string, string, string | number], { messages_since: number; turns_since: number }>(`
      SELECT COUNT(CASE WHEN event_type = 'message_sent' THEN 1 END) AS messages_since,
        COUNT(CASE WHEN event_type = 'claim' THEN 1 END) AS turns_since
      FROM room_events WHERE room_id IN (?, ?) AND ${after} AND event_type IN ('message_sent', 'claim')
    `).get(roomId, snapshot.source_room_id, snapshot.after_event_seq ?? snapshot.created_at)!;
    return { snapshot_id: snapshot.snapshot_id, source_path: snapshot.source_path, created_at: snapshot.created_at,
      state: missing.length ? "open" : "complete", active: snapshot.retired === 0,
      story_count: authors.size, requested_count: requested.length, missing_count: missing.length,
      missing_agents: missing, inherited: snapshot.source_room_id !== roomId, ...counts };
  }

  private stories(snapshotId: string): RoomHandoffStory[] {
    return this.db.prepare<[string], RoomHandoffStory>(`
      SELECT agent_id, created_at, body FROM room_handoff_stories WHERE snapshot_id = ? ORDER BY agent_id`).all(snapshotId);
  }

  private assertLocalLogbook(declarationId: string, scope: string, roomId: string): void {
    const liveSource = this.db.prepare<[string, string, string], { canonical_path: string }>(`
      SELECT r.canonical_path FROM room_handoff_snapshots s JOIN path_rooms r ON r.room_id = s.source_room_id
      WHERE s.declaration_id = ? AND s.room_scope = ? AND s.source_room_id != ? AND r.state != 'closed'
        AND EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = r.room_id AND m.session_kind != 'human_chat')
      LIMIT 1`).get(declarationId, scope, roomId);
    if (liveSource) {
      throw new ProtocolError("target_active", `The live room at ${liveSource.canonical_path} already owns this logbook. Move that room or use a separate declaration ID.`);
    }
  }

  insert(directory: string, roomId: string, source: Omit<RoomHandoffLogbook, "snapshot_id">, afterEventSeq: number): RoomHandoffLogbook {
    const identity = declarationIdentity(directory);
    if (!identity) throw new ProtocolError("invalid_input", "Enable a shrooms declaration for this room first.");
    this.assertLocalLogbook(identity.id, identity.scope, roomId);
    this.db.prepare("UPDATE room_handoff_snapshots SET retired = 1 WHERE declaration_id = ? AND room_scope = ? AND retired = 0")
      .run(identity.id, identity.scope);
    const snapshotId = randomUUID();
    this.db.prepare(`INSERT INTO room_handoff_snapshots
      (snapshot_id, declaration_id, room_scope, source_room_id, source_path, created_at, context, requested_json, after_event_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(snapshotId, identity.id, identity.scope, roomId, source.source_path, source.created_at, source.context,
        JSON.stringify(source.requested), afterEventSeq);
    for (const story of source.stories) this.saveStory(snapshotId, story);
    this.pruneRetiredSnapshots();
    return { ...source, snapshot_id: snapshotId };
  }

  /** Removes retired snapshots for a deleted room; active snapshots survive moves and restarts. */
  pruneRetiredForRoom(roomId: string): number {
    return this.db.prepare("DELETE FROM room_handoff_snapshots WHERE source_room_id = ? AND retired = 1")
      .run(roomId).changes;
  }

  /**
   * Prunes retired handoff snapshots in small batches: deletes every retired
   * snapshot whose source room is gone, and keeps at most the latest retired
   * snapshot per (declaration_id, room_scope) for surviving rooms.
   */
  pruneRetiredSnapshots(limit = 50): number {
    const ids = this.db.prepare<[number], { snapshot_id: string }>(`
      SELECT snapshot_id FROM room_handoff_snapshots s
      WHERE s.retired = 1
        AND (
          NOT EXISTS (SELECT 1 FROM path_rooms r WHERE r.room_id = s.source_room_id)
          OR s.rowid NOT IN (
            SELECT MAX(latest.rowid) FROM room_handoff_snapshots latest
            WHERE latest.retired = 1
            GROUP BY latest.declaration_id, latest.room_scope
          )
        )
      ORDER BY s.rowid ASC
      LIMIT ?
    `).all(limit);
    let deleted = 0;
    const stmt = this.db.prepare("DELETE FROM room_handoff_snapshots WHERE snapshot_id = ? AND retired = 1");
    for (const row of ids) deleted += stmt.run(row.snapshot_id).changes;
    return deleted;
  }

  /** Only explicit GC checks orphaned active logbooks against the disk. */
  pruneOrphanedActiveSnapshots(): void {
    const candidates = this.db.prepare<[], Pick<SnapshotRow, "snapshot_id" | "declaration_id" | "room_scope" | "source_path">>(`
      SELECT s.snapshot_id, s.declaration_id, s.room_scope, s.source_path FROM room_handoff_snapshots s
      WHERE s.retired = 0 AND NOT EXISTS (SELECT 1 FROM path_rooms r WHERE r.room_id = s.source_room_id)
        AND NOT EXISTS (SELECT 1 FROM room_moves m WHERE m.snapshot_id = s.snapshot_id)
        AND NOT EXISTS (SELECT 1 FROM room_down_attempts a WHERE a.snapshot_id = s.snapshot_id)`).all();
    if (!candidates.length) return;
    // A moved declaration can still own the logbook after its original
    // source path is gone, including while a saved destination is idle-closed.
    const live = new Set(this.db.prepare<[], { canonical_path: string }>(`
      SELECT canonical_path FROM path_rooms UNION SELECT canonical_path FROM room_set_members`)
      .all().map(row => declarationIdentity(row.canonical_path)).filter(Boolean).map(identity =>
        JSON.stringify([identity!.id, identity!.scope])));
    const remove = this.db.prepare("DELETE FROM room_handoff_snapshots WHERE snapshot_id = ?");
    for (const candidate of candidates) {
      if (live.has(JSON.stringify([candidate.declaration_id, candidate.room_scope]))) continue;
      try {
        fs.statSync(candidate.source_path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") remove.run(candidate.snapshot_id);
      }
    }
  }

  setActivityCursor(snapshotId: string, afterEventSeq: number): void {
    this.db.prepare("UPDATE room_handoff_snapshots SET after_event_seq = ? WHERE snapshot_id = ?")
      .run(afterEventSeq, snapshotId);
  }

  add(directory: string, roomId: string, story: RoomHandoffStory, snapshotId?: string): { story: RoomHandoffStory; added: boolean } {
    const snapshot = this.lookup(directory, snapshotId);
    if (!snapshot || snapshot.source_room_id !== roomId) {
      throw new ProtocolError("invalid_input", "Start a room handoff here before contributing a story.");
    }
    if (snapshot.retired) throw new ProtocolError("invalid_input", "This room handoff is no longer active.");
    const prior = this.db.prepare<[string, string], RoomHandoffStory>(
      "SELECT agent_id, created_at, body FROM room_handoff_stories WHERE snapshot_id = ? AND agent_id = ?")
      .get(snapshot.snapshot_id, story.agent_id);
    if (prior) {
      if (prior.body === story.body) return { story: prior, added: false };
      throw new ProtocolError("invalid_input", "This member already contributed to the snapshot. Start another handoff for a new story.");
    }
    this.saveStory(snapshot.snapshot_id, story);
    return { story, added: true };
  }

  private saveStory(snapshotId: string, story: RoomHandoffStory): void {
    if (!story.body.trim() || Buffer.byteLength(story.body) > MAX_STORY_BYTES) {
      throw new ProtocolError("invalid_input", "A handoff story must contain text and fit in 32 KiB.");
    }
    this.db.prepare(`INSERT INTO room_handoff_stories (snapshot_id, agent_id, created_at, body)
      VALUES (?, ?, ?, ?)`).run(snapshotId, story.agent_id, story.created_at, story.body);
  }
}

function storyFile(agentId: string): string {
  const readable = agentId.replace(/[^a-zA-Z0-9.-]+/g, "-").slice(0, 80);
  const suffix = createHash("sha256").update(agentId).digest("hex").slice(0, 12);
  return `story-${readable}-${suffix}.md`;
}

export function renderRoomLogbook(logbook: RoomHandoffLogbook): string {
  const lines = ["# Room logbook", "", `Snapshot: ${logbook.snapshot_id}`, `Date: ${logbook.created_at}`,
    `Source room: ${logbook.source_path}`, "", logbook.context, "", "## Individual stories", ""];
  const authors = new Set(logbook.stories.map(story => story.agent_id));
  for (const story of logbook.stories) {
    lines.push(`- [${story.agent_id}](${storyFile(story.agent_id)}) · ${story.created_at}`);
  }
  const missing = logbook.requested.filter(agent => !authors.has(agent));
  if (missing.length) lines.push("", `Still missing: ${missing.join(", ")}`);
  return lines.join("\n") + "\n";
}

export function exportRoomLogbook(directory: string, logbook: RoomHandoffLogbook): string {
  const encoded = JSON.stringify(logbook);
  if (Buffer.byteLength(encoded) > MAX_BUNDLE_BYTES) throw new Error("This room handoff exceeds the export limit.");
  // Reserve a new directory so an existing CONTEXT.md can never be overwritten.
  fs.mkdirSync(directory, { mode: 0o700 });
  const created: string[] = [];
  try {
    const write = (name: string, value: string) => {
      const file = path.join(directory, name);
      const fd = fs.openSync(file, "wx", 0o600);
      created.push(file);
      try { fs.writeFileSync(fd, value); }
      finally { fs.closeSync(fd); }
    };
    for (const story of logbook.stories) {
      write(storyFile(story.agent_id), `# ${story.agent_id}\n\n${story.created_at}\n\n${story.body}\n`);
    }
    write("handoff.json", encoded);
    write("CONTEXT.md", renderRoomLogbook(logbook));
  } catch (error) {
    for (const file of created) fs.rmSync(file, { force: true });
    try { fs.rmdirSync(directory); } catch { /* A concurrent caller added a file. */ }
    throw error;
  }
  return path.join(directory, "CONTEXT.md");
}

export function readRoomLogbookExport(directory: string): RoomHandoffLogbook {
  const file = path.join(directory, "handoff.json");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let value: unknown;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BUNDLE_BYTES) throw new Error("Invalid room handoff bundle.");
    const bytes = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) throw new Error("Room handoff changed while being read.");
    value = JSON.parse(bytes.subarray(0, stat.size).toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
  const parsed = value as Partial<RoomHandoffLogbook> | null;
  const date = (input: unknown): input is string => typeof input === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input)
    && Number.isFinite(Date.parse(input));
  const author = (input: unknown): input is string => typeof input === "string" && /^[\w:.-]{1,128}$/.test(input);
  if (!parsed || typeof parsed.snapshot_id !== "string" || !ROOM_DECLARATION_ID.test(parsed.snapshot_id) ||
      typeof parsed.source_path !== "string" || !parsed.source_path || !date(parsed.created_at) ||
      typeof parsed.context !== "string" || !Array.isArray(parsed.requested) || !parsed.requested.every(author) ||
      !Array.isArray(parsed.stories) || !parsed.stories.every(story => story && author(story.agent_id) && date(story.created_at)
        && typeof story.body === "string" && story.body.trim() && Buffer.byteLength(story.body) <= MAX_STORY_BYTES) ||
      new Set(parsed.stories.map(story => story.agent_id)).size !== parsed.stories.length) {
    throw new Error("Invalid room handoff bundle.");
  }
  return { snapshot_id: parsed.snapshot_id, source_path: parsed.source_path, created_at: parsed.created_at,
    context: parsed.context, requested: parsed.requested,
    stories: parsed.stories.map(({ agent_id, created_at, body }) => ({ agent_id, created_at, body })) };
}
