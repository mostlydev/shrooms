import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeFileAtomic } from "../atomic-write.js";
import { openSqlite } from "../sqlite.js";
import { assertNotForbiddenTestHome } from "../test-home-guard.js";

// The server's own state lives outside the tt data directory, which
// workers must be able to write for their room calls. One resolver decides
// where it is; nothing creates a root while older state still waits to move.

const ROOT_FILE = "root.json";
const JOURNAL_FILE = "migration.json";
/** In the data directory: which root owns its server, so another base never quietly starts a second. */
const OWNER_MARKER = "server.root.json";
const PREVIOUS_OWNER_MARKER = "supervisor.root.json";
const PREVIOUS_DATABASE = "supervisor.sqlite";

export interface ServerRoot {
  /** The protected directory holding all server-owned state. */
  dir: string;
  /** A stable id for the data directory it serves. */
  id: string;
  /** That data directory, canonical. */
  dataDir: string;
}

interface RootRecord {
  version: 1;
  id: string;
  data_dir: string;
  created_at: string;
  migrated_from_legacy?: boolean;
  worker_state_dir?: string;
  last_socket_path?: string;
  known_socket_paths?: string[];
}

export type ServerStateKind =
  /** The root is initialized for this data directory. */
  | "ready"
  /** No server state anywhere yet. */
  | "none"
  /** State from before the move is still in the data directory. */
  | "legacy"
  /** A migration started and did not finish. */
  | "migrating"
  | "rename_required";

export class ServerStateError extends Error {}
/** The resolved root cannot hold a UNIX socket; nothing was read or written under it. */
export class ServerPathTooLongError extends ServerStateError {}

/** A path's canonical form, even if it doesn't exist yet: its nearest existing ancestor, resolved, plus the rest. */
export function canonicalPath(target: string): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) return path.join(existing, ...rest.reverse());
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

/** Where server roots live: an explicit absolute TT_SERVER_STATE_DIR, else the platform's user state directory. */
export function serverStateBase(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const explicit = env.TT_SERVER_STATE_DIR;
  if (explicit !== undefined) {
    if (!path.isAbsolute(explicit)) throw new ServerStateError("TT_SERVER_STATE_DIR must be an absolute directory.");
    return assertNotForbiddenTestHome(path.resolve(explicit), "server state");
  }
  const home = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  if (platform === "darwin") return assertNotForbiddenTestHome(path.join(home, "Library", "Application Support", "talking-stick", "server"), "server state");
  const xdg = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, ".local", "state");
  return assertNotForbiddenTestHome(path.join(xdg, "talking-stick", "server"), "server state");
}

export function serverRootFor(dataDir: string, env: NodeJS.ProcessEnv = process.env): ServerRoot {
  const canonical = canonicalPath(dataDir);
  const id = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  const dir = path.join(canonicalPath(serverStateBase(env)), id);
  return { dir, id, dataDir: canonical };
}

/** Everything the older layout kept in the data directory. */
export function legacyPaths(dataDir: string) {
  return {
    database: path.join(dataDir, PREVIOUS_DATABASE),
    dir: path.join(dataDir, "supervisor"),
    lock: path.join(dataDir, "supervisor", "owner.lock"),
    marker: path.join(dataDir, OWNER_MARKER)
  };
}

function hasLegacyState(dataDir: string): boolean {
  const legacy = legacyPaths(dataDir);
  return fs.existsSync(legacy.database) || fs.existsSync(path.join(legacy.dir, "workers")) ||
    fs.existsSync(path.join(legacy.dir, "logs"));
}

function readRootRecord(root: ServerRoot): RootRecord | null {
  const file = path.join(root.dir, ROOT_FILE);
  if (!fs.existsSync(file)) return null;
  let record: RootRecord;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")) as RootRecord; }
  catch { throw new ServerStateError(`${file} is unreadable; nothing will guess what it held.`); }
  // An id collision or a copied root must never serve another data directory.
  if (record.version !== 1 || record.id !== root.id || record.data_dir !== root.dataDir) {
    throw new ServerStateError(`${file} belongs to ${record.data_dir ?? "another directory"}, not ${root.dataDir}.`);
  }
  return record;
}

/** Entries a root may hold before it is initialized: only an owner lock. */
function unrecordedEntries(root: ServerRoot): string[] {
  if (!fs.existsSync(root.dir)) return [];
  return fs.readdirSync(root.dir).filter((entry) => entry !== "owner.lock");
}

/** The migration in progress. Whether it committed is root.json's alone to say, so no second write can disagree. */
interface Journal { version: 1; id: string; from: string; retired: string; started_at: string }

/** A journal is trusted only if it names this root, this data directory and a retirement path inside it. */
function readJournal(root: ServerRoot): Journal | null {
  const file = path.join(root.dir, JOURNAL_FILE);
  if (!fs.existsSync(file)) return null;
  let journal: Journal;
  try { journal = JSON.parse(fs.readFileSync(file, "utf8")) as Journal; }
  catch { throw new ServerStateError(`${file} is unreadable; the migration it recorded can't be trusted.`); }
  const retiredOk = typeof journal.retired === "string" && path.dirname(journal.retired) === root.dataDir &&
    /^server-legacy-[0-9TZ-]+$/.test(path.basename(journal.retired));
  if (journal.version !== 1 || journal.id !== root.id || journal.from !== root.dataDir || !retiredOk) {
    throw new ServerStateError(`${file} doesn't describe a migration of ${root.dataDir} into ${root.dir}.`);
  }
  // Only a root this migration committed may sit beside it.
  const record = readRootRecord(root);
  if (record && !record.migrated_from_legacy) {
    throw new ServerStateError(`${file} sits beside a root.json that no migration wrote.`);
  }
  return journal;
}

/**
 * The data directory names the root that owns its server. It is
 * provenance against a changed base or HOME, not a security boundary: the
 * data directory is worker-writable, and the root's own root.json decides.
 */
function checkOwnerMarker(root: ServerRoot): void {
  const file = legacyPaths(root.dataDir).marker;
  if (!fs.existsSync(file)) return;
  let marker: { root?: string; id?: string };
  try { marker = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new ServerStateError(`${file} is unreadable; nothing will guess which server owns ${root.dataDir}.`); }
  if (marker.root !== root.dir || marker.id !== root.id) {
    throw new ServerStateError(`The server for ${root.dataDir} lives in ${marker.root ?? "an unknown root"}, not ${root.dir}. ` +
      `Set TT_SERVER_STATE_DIR to ${marker.root ? path.dirname(marker.root) : "its base"} rather than starting a second one.`);
  }
}

function writeOwnerMarker(root: ServerRoot, extra: Record<string, unknown> = {}): void {
  writeFileAtomic(legacyPaths(root.dataDir).marker,
    `${JSON.stringify({ version: 1, root: root.dir, id: root.id, ...extra }, null, 2)}\n`, 0o600);
}

/** What state exists for this data directory. It writes nothing. */
export function inspectServerState(dataDir: string, env: NodeJS.ProcessEnv = process.env): { root: ServerRoot; kind: ServerStateKind } {
  const root = serverRootFor(dataDir, env);
  checkOwnerMarker(root);
  if (fs.existsSync(previousMarker(root)) &&
      (!fs.existsSync(legacyPaths(root.dataDir).marker) || !fs.existsSync(path.join(root.dir, ROOT_FILE)))) {
    return { root, kind: "rename_required" };
  }
  if (readJournal(root)) return { root, kind: "migrating" };
  const record = readRootRecord(root);
  const legacy = hasLegacyState(root.dataDir);
  if (record && legacy) {
    throw new ServerStateError(`Server state exists both in ${root.dir} and in ${root.dataDir}. ` +
      "Neither is overwritten; move one aside by hand.");
  }
  if (record) return { root, kind: "ready" };
  // Anything in a root that no record or journal explains is someone's state: never initialized over, never deleted.
  const unknown = unrecordedEntries(root);
  if (unknown.length) {
    throw new ServerStateError(`${root.dir} holds ${unknown.slice(0, 3).join(", ")} without a root.json; ` +
      "nothing will be created over or delete it. Move it aside by hand.");
  }
  return { root, kind: legacy ? "legacy" : "none" };
}

function isSocketPathString(value: unknown): value is string {
  return typeof value === "string" && (value.startsWith("\\\\.\\pipe\\") || path.isAbsolute(value));
}

/** Last socket path recorded by this root's daemon. */
export function readLastSocketPath(stateDir: string): string | null {
  const file = path.join(stateDir, ROOT_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RootRecord> | null;
    return isSocketPathString(record?.last_socket_path) ? record.last_socket_path : null;
  } catch {
    return null;
  }
}

/** All socket paths recorded for this root whose prior generations or guards may still need cleanup. */
export function readKnownSocketPaths(stateDir: string): string[] {
  const file = path.join(stateDir, ROOT_FILE);
  if (!fs.existsSync(file)) return [];
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RootRecord> | null;
    const paths: string[] = [];
    if (Array.isArray(record?.known_socket_paths)) {
      for (const candidate of record.known_socket_paths) {
        if (isSocketPathString(candidate)) paths.push(candidate);
      }
    }
    if (isSocketPathString(record?.last_socket_path)) paths.push(record.last_socket_path);
    return [...new Set(paths)];
  } catch {
    return [];
  }
}

export function recordLastSocketPath(root: ServerRoot, socketPath: string): void {
  const record = readRootRecord(root);
  if (!record) return;
  const known = [...new Set([
    ...(Array.isArray(record.known_socket_paths) ? record.known_socket_paths.filter(isSocketPathString) : []),
    ...(isSocketPathString(record.last_socket_path) ? [record.last_socket_path] : []),
    socketPath
  ])];
  if (record.last_socket_path === socketPath &&
      Array.isArray(record.known_socket_paths) &&
      record.known_socket_paths.length === known.length &&
      record.known_socket_paths.every((item, idx) => item === known[idx])) {
    return;
  }
  writeFileAtomic(path.join(root.dir, ROOT_FILE),
    `${JSON.stringify({ ...record, last_socket_path: socketPath, known_socket_paths: known }, null, 2)}\n`, 0o600);
}

/** Drops prior socket paths once no prior generation or room cleanup row still needs them. */
export function pruneKnownSocketPaths(root: ServerRoot, activeSocketPath: string, retained: ReadonlySet<string>): void {
  const record = readRootRecord(root);
  if (!record || !Array.isArray(record.known_socket_paths)) return;
  const next = [...new Set([
    ...record.known_socket_paths.filter((item) => isSocketPathString(item) && (item === activeSocketPath || retained.has(item))),
    activeSocketPath
  ])];
  if (next.length === record.known_socket_paths.length &&
      next.every((item, idx) => item === record.known_socket_paths![idx])) {
    return;
  }
  writeFileAtomic(path.join(root.dir, ROOT_FILE),
    `${JSON.stringify({ ...record, last_socket_path: activeSocketPath, known_socket_paths: next }, null, 2)}\n`, 0o600);
}

/**
 * The root for a command that may write: initializes it when there is no
 * state at all, and refuses while older state waits to be migrated.
 */
export function prepareServerRoot(dataDir: string, env: NodeJS.ProcessEnv = process.env): ServerRoot {
  const { root, kind } = inspectServerState(dataDir, env);
  if (kind === "rename_required") {
    throw new ServerStateError("Existing worker state needs the server cutover. Run `tt server install` on macOS or `tt server migrate` after stopping the old daemon.");
  }
  if (kind === "legacy" || kind === "migrating") {
    throw new ServerStateError(`Server state in ${root.dataDir} must move to ${root.dir} first: ` +
      "stop the server, then run `tt server migrate`.");
  }
  if (kind === "none") {
    writeRootRecord(root, false);
    writeOwnerMarker(root);
  }
  return root;
}

function writeRootRecord(root: ServerRoot, migrated: boolean): void {
  fs.mkdirSync(root.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(root.dir, 0o700);
  const record: RootRecord = { version: 1, id: root.id, data_dir: root.dataDir, created_at: new Date().toISOString(),
    ...(migrated ? { migrated_from_legacy: true } : {}) };
  writeFileAtomic(path.join(root.dir, ROOT_FILE), `${JSON.stringify(record, null, 2)}\n`, 0o600);
}

export interface MigrationResult { status: "migrated" | "nothing_to_migrate"; root: string; retired?: string }

/**
 * Moves older state into the protected root, while holding both owner locks
 * so no server of either layout runs. The database is copied as one
 * consistent snapshot (VACUUM INTO includes its WAL), verified, and only then
 * is the root marked ready. The old files are kept, moved aside.
 *
 * A journal records the phase. Before the commit, a rerun discards its own
 * partial copy and starts over, the old state untouched. After it, a rerun
 * only finishes moving the old files aside. The old owner lock stays held,
 * at its own path, until that is done.
 */
export interface MigrationGuards {
  /** Takes an owner lock at that path, throwing if a live server holds it. */
  acquireLock(lockPath: string): () => void;
  /** Exact-process liveness, for the old layout's recorded generations. */
  liveness(pid: number, processStartedAt: string): "alive" | "gone" | "unknown";
  /** Called after each durable step; tests throw from it to crash there. */
  step?(name: MigrationStep): void;
}

export type MigrationStep = "journaled" | "copied" | "committed" | "marked" | "database_retired" | "files_retired" | "done";

export function migrateServerState(dataDir: string, guards: MigrationGuards,
  env: NodeJS.ProcessEnv = process.env): MigrationResult {
  const { acquireLock } = guards;
  const { root, kind } = inspectServerState(dataDir, env);
  if (kind === "rename_required") {
    withServerRename(root, guards, () => {});
    return { status: "migrated", root: root.dir };
  }
  if (kind === "ready" || kind === "none") return { status: "nothing_to_migrate", root: root.dir };
  const legacy = legacyPaths(root.dataDir);
  const journalFile = path.join(root.dir, JOURNAL_FILE);
  const releases: Array<() => void> = [];
  try {
    fs.mkdirSync(root.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(root.dir, 0o700);
    fs.mkdirSync(legacy.dir, { recursive: true, mode: 0o700 });
    releases.push(acquireLock(legacy.lock));
    releases.push(acquireLock(path.join(root.dir, "owner.lock")));
    // Re-read under the locks: what was seen before them may have changed.
    let journal = readJournal(root);
    // Every attempt, a rerun included, checks that nothing may still be running before anything moves.
    requireQuiescent(legacy, path.join(root.dir, "server.sqlite"), guards.liveness);
    const step = guards.step ?? (() => {});
    if (!journal) {
      if (inspectServerState(dataDir, env).kind !== "legacy") throw new ServerStateError(`${root.dir} changed; nothing was migrated.`);
      journal = { version: 1, id: root.id, from: root.dataDir, started_at: new Date().toISOString(),
        retired: path.join(root.dataDir, `server-legacy-${new Date().toISOString().replace(/[:.]/g, "-")}`) };
      writeJournal(journalFile, journal);
      step("journaled");
    }
    if (!readRootRecord(root)) {
      // Only this journal's own partial copy is discarded: the root held nothing else when it began.
      for (const entry of fs.readdirSync(root.dir)) {
        if (entry !== "owner.lock" && entry !== JOURNAL_FILE) fs.rmSync(path.join(root.dir, entry), { recursive: true, force: true });
      }
      copyLegacyState(root, legacy);
      step("copied");
      // The one commit point: from here the root is the state.
      writeRootRecord(root, true);
      step("committed");
    }
    // Before any old file moves, the data directory names its new owner, so a
    // changed base can't find it empty and start a second server.
    writeOwnerMarker(root, { migrated: { retired: journal.retired } });
    step("marked");
    // Retire the old files: moved aside, never deleted. The old directory keeps
    // only its held lock, so no older server can start in the meantime.
    fs.mkdirSync(journal.retired, { recursive: true, mode: 0o700 });
    for (const file of [legacy.database, `${legacy.database}-wal`, `${legacy.database}-shm`]) {
      if (fs.existsSync(file)) fs.renameSync(file, path.join(journal.retired, path.basename(file)));
    }
    step("database_retired");
    if (fs.existsSync(legacy.dir)) {
      const keep = path.join(journal.retired, "server");
      fs.mkdirSync(keep, { recursive: true, mode: 0o700 });
      for (const entry of fs.readdirSync(legacy.dir)) {
        if (entry !== "owner.lock") fs.renameSync(path.join(legacy.dir, entry), path.join(keep, entry));
      }
    }
    step("files_retired");
    writeOwnerMarker(root, { migrated: { retired: journal.retired, at: new Date().toISOString() } });
    fs.rmSync(journalFile, { force: true });
    step("done");
    return { status: "migrated", root: root.dir, retired: journal.retired };
  } finally {
    for (const release of releases.reverse()) { try { release(); } catch { /* already gone */ } }
    // The old directory held only its lock; remove it once that is released.
    try { fs.rmdirSync(legacy.dir); } catch { /* not empty, or already gone */ }
  }
}

/**
 * Nothing moves while the old layout may still have a running worker. A dead
 * server doesn't prove its children are dead, and a copy taken while one
 * writes would lose what it writes after. Native homes stay put for now: a
 * native session index may record absolute paths that a move would break.
 */
function requireQuiescent(legacy: ReturnType<typeof legacyPaths>, copied: string, liveness: MigrationGuards["liveness"]): void {
  // The old database while it is there; after a commit has moved it aside, the copy holds the same generations.
  const database = fs.existsSync(legacy.database) ? legacy.database : fs.existsSync(copied) ? copied : null;
  if (database) requireStoppedGenerations(database, liveness);
  const workers = path.join(legacy.dir, "workers");
  if (!fs.existsSync(workers)) return;
  for (const worker of fs.readdirSync(workers)) {
    for (const home of ["codex", "grok"]) {
      const dir = path.join(workers, worker, home);
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
        throw new ServerStateError(`${dir} holds native session state, which can't be relocated safely yet. ` +
          "Nothing was moved. Stop that worker, then archive its native home elsewhere by hand; removing the worker leaves the directory.");
      }
    }
  }
}

function requireStoppedGenerations(database: string, liveness: MigrationGuards["liveness"]): void {
  const db = openSqlite(database, { readonly: true, timeout: 5000 });
  try {
    const open = db.prepare("SELECT worker_id, generation, pid, process_started_at FROM generations WHERE ended_at IS NULL")
      .all() as Array<{ worker_id: string; generation: number; pid: number | null; process_started_at: string | null }>;
    for (const row of open) {
      const state = row.pid === null || !row.process_started_at ? "unknown" : liveness(row.pid, row.process_started_at);
      if (state !== "gone") {
        throw new ServerStateError(`Worker ${row.worker_id} generation ${row.generation} may still be running (${state}); ` +
          "stop it under the previous daemon before migrating. Nothing was moved.");
      }
    }
  } finally {
    db.close();
  }
}

function previousMarker(root: ServerRoot): string {
  return path.join(root.dataDir, PREVIOUS_OWNER_MARKER);
}

export function previousServerRoot(root: ServerRoot): string | null {
  const marker = previousMarker(root);
  if (!fs.existsSync(marker)) return null;
  const record = JSON.parse(fs.readFileSync(marker, "utf8")) as { version?: number; root?: string; id?: string };
  if (record.version !== 1 || record.id !== root.id || !record.root || !path.isAbsolute(record.root) ||
      path.basename(record.root) !== root.id || canonicalPath(record.root) !== record.root || record.root === root.dir) {
    throw new ServerStateError("The old worker root marker does not identify a distinct root for this data directory.");
  }
  return record.root;
}

/** Native worker data may contain absolute paths. Keep it at its original root. */
export function workerStateDirectory(root: ServerRoot): string {
  return readRootRecord(root)?.worker_state_dir ?? root.dir;
}

/** Stage the renamed database and owner record while the former owner is fenced.
 * Only a new, proven staged root may be reused after an interrupted cutover. */
export function withServerRename(root: ServerRoot, guards: MigrationGuards, start: () => void): void {
  const previous = previousServerRoot(root);
  if (!previous) throw new ServerStateError("No existing worker root was found to rename.");
  const previousDatabase = path.join(previous, PREVIOUS_DATABASE);
  const previousRecord = path.join(previous, ROOT_FILE);
  const retiredRecord = path.join(previous, "retired-root.json");
  const originalPath = fs.existsSync(previousRecord) ? previousRecord : retiredRecord;
  const original = JSON.parse(fs.readFileSync(originalPath, "utf8")) as RootRecord;
  if (original.version !== 1 || original.id !== root.id || original.data_dir !== root.dataDir ||
      !fs.existsSync(previousDatabase) || (originalPath === previousRecord && fs.existsSync(retiredRecord))) {
    throw new ServerStateError("The old worker root does not match its data directory or its database is missing.");
  }
  const release = guards.acquireLock(path.join(previous, "owner.lock"));
  try {
    requireStoppedGenerations(previousDatabase, guards.liveness);
    const staged = readRootRecord(root);
    if (staged) {
      if (staged.worker_state_dir !== previous) {
        throw new ServerStateError("The destination already belongs to another server state.");
      }
    } else {
      if (fs.existsSync(root.dir)) throw new ServerStateError(`The destination ${root.dir} already exists.`);
      const base = path.dirname(root.dir);
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      const staging = fs.mkdtempSync(path.join(base, ".rename-"));
      try {
        const database = path.join(staging, "server.sqlite");
        const source = openSqlite(previousDatabase, { readonly: true, timeout: 5000 });
        try { source.prepare("VACUUM INTO ?").run(database); } finally { source.close(); }
        fs.chmodSync(database, 0o600);
        verifyCopy(previousDatabase, database);
        // Only server-owned data moves. Workers retain their exact state paths.
        const logs = path.join(previous, "logs");
        if (fs.existsSync(logs)) fs.cpSync(logs, path.join(staging, "logs"), { recursive: true, preserveTimestamps: true });
        writeFileAtomic(path.join(staging, ROOT_FILE), JSON.stringify({ ...original, worker_state_dir: previous }), 0o600);
        fs.renameSync(staging, root.dir);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    }
    if (originalPath === previousRecord) fs.renameSync(previousRecord, retiredRecord);
    writeOwnerMarker(root);
    start();
    fs.unlinkSync(previousMarker(root));
  } finally { release(); }
}

export function rollbackServerRename(root: ServerRoot, guards: MigrationGuards): void {
  const previous = previousServerRoot(root);
  if (!previous) return;
  const record = readRootRecord(root);
  if (!record || record.worker_state_dir !== previous) return;
  const releasePrevious = guards.acquireLock(path.join(previous, "owner.lock"));
  try {
    const release = guards.acquireLock(path.join(root.dir, "owner.lock"));
    try {
      requireStoppedGenerations(path.join(root.dir, "server.sqlite"), guards.liveness);
      const retiredRecord = path.join(previous, "retired-root.json");
      if (!fs.existsSync(path.join(previous, ROOT_FILE))) fs.renameSync(retiredRecord, path.join(previous, ROOT_FILE));
      const backup = fs.mkdtempSync(path.join(path.dirname(root.dir), ".failed-rename-"));
      fs.renameSync(root.dir, path.join(backup, root.id));
      fs.rmSync(legacyPaths(root.dataDir).marker, { force: true });
    } finally { release(); }
  } finally { releasePrevious(); }
}

function writeJournal(file: string, journal: Journal): void {
  writeFileAtomic(file, JSON.stringify(journal), 0o600);
}

function copyLegacyState(root: ServerRoot, legacy: ReturnType<typeof legacyPaths>): void {
  const database = path.join(root.dir, "server.sqlite");
  if (fs.existsSync(legacy.database)) {
    const source = openSqlite(legacy.database, { timeout: 5000 });
    try {
      source.prepare("VACUUM INTO ?").run(`${database}.copy`);
    } finally {
      source.close();
    }
    fs.chmodSync(`${database}.copy`, 0o600);
    verifyCopy(legacy.database, `${database}.copy`);
    fs.renameSync(`${database}.copy`, database);
  }
  // Native homes, process evidence and logs; sockets, the token and locks are made afresh.
  for (const sub of ["workers", "logs"]) {
    const from = path.join(legacy.dir, sub);
    if (!fs.existsSync(from)) continue;
    fs.cpSync(from, path.join(root.dir, sub), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true,
      filter: (source) => !fs.lstatSync(source).isSocket() });
  }
}

/** The copy must hold the same rows as the source, and pass SQLite's own check. */
function verifyCopy(sourcePath: string, copyPath: string): void {
  const source = openSqlite(sourcePath, { timeout: 5000 });
  const copy = openSqlite(copyPath, { timeout: 5000 });
  try {
    const check = copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (check.integrity_check !== "ok") throw new ServerStateError("The copied server database failed its integrity check.");
    const tables = (source.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>)
      .map((row) => row.name);
    for (const table of tables) {
      const count = (db: typeof source) => (db.prepare(`SELECT COUNT(*) AS n FROM "${table.replace(/"/g, '""')}"`).get() as { n: number }).n;
      if (count(source) !== count(copy)) throw new ServerStateError(`The copied server database lost rows in ${table}.`);
    }
  } finally {
    copy.close();
    source.close();
  }
}
