import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { openSqlite } from "../src/sqlite.js";
import { canonicalPath, inspectServerState, legacyPaths, migrateServerState, prepareServerRoot,
  serverRootFor, serverStateBase } from "../src/server/root.js";
import { ServerStore } from "../src/server/state.js";
import { serverPaths } from "../src/server/run.js";
import { readServerSnapshot } from "../src/server/snapshot.js";
import { LAUNCHD_LABEL, launchAgentPlist } from "../src/server/launchd.js";
import { handleServerCommand } from "../src/cli/server-commands.js";
import type { ParsedCommand } from "../src/cli/parser.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); vi.unstubAllEnvs(); });

function dirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tt-root-"));
  // A short base keeps UNIX socket paths in bounds; Windows has no /tmp.
  const state = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "tt-rs-"));
  cleanup.push(() => { fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); });
  const dataDir = path.join(base, "data");
  fs.mkdirSync(dataDir);
  return { base, dataDir, env: { ...process.env, TT_SERVER_STATE_DIR: state } as NodeJS.ProcessEnv, state };
}

/** Older state, as a server before this change left it: the DB beside the data, a subtree with homes and logs. */
function legacyState(dataDir: string, options: { keepWriterOpen?: boolean; nativeHome?: boolean } = {}) {
  const legacy = legacyPaths(dataDir);
  const store = new ServerStore(legacy.database);
  store.addWorker({ worker_id: "w1", harness: "codex", cwd: dataDir, permissions: { harness: "codex", sandbox: "read-only", approval: "on-request" },
    env: [] }, "human:op", "t");
  // Rows only in the WAL: the copy must still carry them.
  store.db.pragma("wal_autocheckpoint = 0");
  store.addWorker({ worker_id: "w2", harness: "claude", cwd: dataDir, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
  fs.mkdirSync(path.join(legacy.dir, "workers", "w1"), { recursive: true });
  fs.writeFileSync(path.join(legacy.dir, "workers", "w1", "process-1.json"), "{}", { mode: 0o600 });
  if (options.nativeHome) {
    fs.mkdirSync(path.join(legacy.dir, "workers", "w1", "codex", "sessions"), { recursive: true });
    fs.writeFileSync(path.join(legacy.dir, "workers", "w1", "codex", "sessions", "thread.jsonl"), "native history\n", { mode: 0o600 });
  }
  fs.mkdirSync(path.join(legacy.dir, "logs"), { recursive: true });
  fs.writeFileSync(path.join(legacy.dir, "logs", "daemon.log"), "old log\n");
  fs.writeFileSync(path.join(legacy.dir, "control.token"), "old-token");
  if (options.keepWriterOpen) cleanup.push(() => store.close()); else store.close();
  return legacy;
}

const gone = () => "gone" as const;
const noLock = { acquireLock: () => () => {}, liveness: gone };

describe("where server state lives", () => {
  test("the base is an explicit absolute override, or the platform's user state directory", () => {
    expect(() => serverStateBase({ TT_SERVER_STATE_DIR: "relative" })).toThrow("absolute");
    expect(serverStateBase({ HOME: "/Users/u" }, "darwin")).toBe("/Users/u/Library/Application Support/talking-stick/server");
    expect(serverStateBase({ HOME: "/home/u", XDG_STATE_HOME: "/xdg" }, "linux")).toBe("/xdg/talking-stick/server");
    expect(serverStateBase({ HOME: "/home/u", XDG_STATE_HOME: "relative" }, "linux")).toBe("/home/u/.local/state/talking-stick/server");
  });

  test("a path that doesn't exist yet resolves through its nearest existing ancestor, and aliases share one root", () => {
    const { base, dataDir, env } = dirs();
    fs.symlinkSync(dataDir, path.join(base, "alias"));
    expect(canonicalPath(path.join(base, "alias", "not", "yet"))).toBe(path.join(fs.realpathSync(dataDir), "not", "yet"));
    expect(serverRootFor(path.join(base, "alias"), env)).toEqual(serverRootFor(dataDir, env));
    expect(serverRootFor(dataDir, env).dir.startsWith(fs.realpathSync(env.TT_SERVER_STATE_DIR!))).toBe(true);
  });

  test("a long state directory is accepted now that sockets live outside the state root", () => {
    const { dataDir } = dirs();
    const longBase = `/tmp/${"x".repeat(90)}`;
    const root = serverRootFor(dataDir, { TT_SERVER_STATE_DIR: longBase });
    expect(root.dir.startsWith(canonicalPath(longBase))).toBe(true);
  });

  test("a root is initialized once, and one recorded for another data directory is refused", () => {
    const { base, dataDir, env } = dirs();
    expect(inspectServerState(dataDir, env).kind).toBe("none");
    const root = prepareServerRoot(dataDir, env);
    expect(fs.statSync(root.dir).mode & 0o777).toBe(0o700);
    expect(inspectServerState(dataDir, env).kind).toBe("ready");
    expect(fs.existsSync(path.join(dataDir, "server"))).toBe(false);
    // A copied root never serves a different directory.
    const other = path.join(base, "other");
    fs.mkdirSync(other);
    const otherRoot = serverRootFor(other, env);
    fs.cpSync(root.dir, otherRoot.dir, { recursive: true });
    expect(() => inspectServerState(other, env)).toThrow("belongs to");
  });
});

describe("older state in the data directory", () => {
  test("blocks every writing path, and reading creates nothing, until it is migrated", () => {
    const { dataDir, env } = dirs();
    legacyState(dataDir);
    expect(inspectServerState(dataDir, env).kind).toBe("legacy");
    expect(() => prepareServerRoot(dataDir, env)).toThrow("tt server migrate");
    expect(fs.existsSync(serverRootFor(dataDir, env).dir)).toBe(false);
  });

  test("migration copies the database with its WAL, the homes and the logs, keeps the old files, and is not repeated", () => {
    const { dataDir, env } = dirs();
    const legacy = legacyState(dataDir, { keepWriterOpen: true });
    expect(fs.existsSync(`${legacy.database}-wal`)).toBe(true);
    const result = migrateServerState(dataDir, noLock, env);
    expect(result.status).toBe("migrated");
    const root = serverRootFor(dataDir, env);
    const moved = new ServerStore(path.join(root.dir, "server.sqlite"));
    cleanup.push(() => moved.close());
    expect(moved.workers().map((worker) => worker.worker_id).sort()).toEqual(["w1", "w2"]);
    expect(fs.readFileSync(path.join(root.dir, "workers", "w1", "process-1.json"), "utf8")).toBe("{}");
    expect(fs.readFileSync(path.join(root.dir, "logs", "daemon.log"), "utf8")).toBe("old log\n");
    // The token is made afresh by the next daemon, never carried over.
    expect(fs.existsSync(path.join(root.dir, "control.token"))).toBe(false);
    expect(fs.statSync(path.join(root.dir, "server.sqlite")).mode & 0o777).toBe(0o600);
    // The old files are kept aside, and the data directory no longer holds server state.
    expect(fs.existsSync(legacy.database)).toBe(false);
    expect(fs.existsSync(legacy.dir)).toBe(false);
    expect(fs.existsSync(path.join(result.retired!, path.basename(legacy.database)))).toBe(true);
    expect(fs.existsSync(path.join(result.retired!, "server", "workers", "w1", "process-1.json"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(legacy.marker, "utf8"))).toMatchObject({ root: root.dir, id: root.id, migrated: { retired: result.retired } });
    expect(inspectServerState(dataDir, env).kind).toBe("ready");
    expect(migrateServerState(dataDir, noLock, env).status).toBe("nothing_to_migrate");
  });

  test("a server holding either lock stops the migration before anything moves", () => {
    const { dataDir, env } = dirs();
    const legacy = legacyState(dataDir);
    const root = serverRootFor(dataDir, env);
    for (const held of [legacyPaths(root.dataDir).lock, path.join(root.dir, "owner.lock")]) {
      expect(() => migrateServerState(dataDir, { liveness: gone, acquireLock: (lock: string) => {
        if (lock === held) throw new Error("Another server owns it.");
        return () => {};
      } }, env)).toThrow("Another server");
      expect(fs.existsSync(legacy.database)).toBe(true);
      expect(fs.existsSync(path.join(serverRootFor(dataDir, env).dir, "root.json"))).toBe(false);
    }
  });

  test("a migration interrupted before its commit is refused everywhere, then redone from the untouched old state", () => {
    const { dataDir, env } = dirs();
    const legacy = legacyState(dataDir);
    const root = serverRootFor(dataDir, env);
    fs.mkdirSync(root.dir, { recursive: true });
    fs.writeFileSync(path.join(root.dir, "migration.json"), JSON.stringify({ version: 1, id: root.id, from: root.dataDir, committed: false,
      retired: path.join(root.dataDir, "server-legacy-2026-10-26T01-00-00-000Z"), started_at: "t" }));
    fs.writeFileSync(path.join(root.dir, "server.sqlite"), "half a copy");
    expect(inspectServerState(dataDir, env).kind).toBe("migrating");
    expect(() => prepareServerRoot(dataDir, env)).toThrow("tt server migrate");
    expect(migrateServerState(dataDir, noLock, env).status).toBe("migrated");
    const moved = new ServerStore(path.join(root.dir, "server.sqlite"));
    cleanup.push(() => moved.close());
    expect(moved.workers()).toHaveLength(2);
    expect(fs.existsSync(legacy.database)).toBe(false);
  });

  test("a migration interrupted after its commit only finishes retiring the old files, keeping the new state", () => {
    const { dataDir, env } = dirs();
    const legacy = legacyState(dataDir);
    const root = serverRootFor(dataDir, env);
    fs.mkdirSync(root.dir, { recursive: true });
    // The committed copy has a row the old database lacks: a rerun must not copy over it.
    const committed = new ServerStore(path.join(root.dir, "server.sqlite"));
    committed.addWorker({ worker_id: "after", harness: "claude", cwd: dataDir, permissions: { harness: "claude", mode: "default" }, env: [] }, "human:op", "t");
    committed.close();
    fs.writeFileSync(path.join(root.dir, "root.json"), JSON.stringify({ version: 1, id: root.id, data_dir: root.dataDir,
      created_at: "t", migrated_from_legacy: true }));
    const retired = path.join(root.dataDir, "server-legacy-2026-10-26T01-00-00-000Z");
    fs.writeFileSync(path.join(root.dir, "migration.json"), JSON.stringify({ version: 1, id: root.id, from: root.dataDir, committed: true, retired, started_at: "t" }));
    expect(migrateServerState(dataDir, noLock, env)).toMatchObject({ status: "migrated", retired });
    const kept = new ServerStore(path.join(root.dir, "server.sqlite"));
    cleanup.push(() => kept.close());
    expect(kept.workers().map((worker) => worker.worker_id)).toEqual(["after"]);
    expect(fs.existsSync(path.join(retired, path.basename(legacy.database)))).toBe(true);
    expect(fs.existsSync(legacy.dir)).toBe(false);
    expect(inspectServerState(dataDir, env).kind).toBe("ready");
  });

  test("a second lock that fails releases the first", () => {
    const { dataDir, env } = dirs();
    legacyState(dataDir);
    let calls = 0;
    const released: number[] = [];
    expect(() => migrateServerState(dataDir, { liveness: gone, acquireLock: () => {
      const call = ++calls;
      if (call === 2) throw new Error("new root busy");
      return () => { released.push(call); };
    } }, env)).toThrow("new root busy");
    expect(released).toEqual([1]);
  });

  test("the old lock is held until the old files are retired and the tombstone written", () => {
    const { dataDir, env } = dirs();
    const legacy = legacyState(dataDir);
    const canonical = legacyPaths(serverRootFor(dataDir, env).dataDir);
    const seen: Array<{ tombstone: boolean; lockStillThere: boolean }> = [];
    migrateServerState(dataDir, { liveness: gone, acquireLock: (lock: string) => {
      fs.writeFileSync(lock, "held");
      return () => {
        if (lock === canonical.lock) seen.push({ tombstone: fs.existsSync(legacy.marker), lockStillThere: fs.existsSync(lock) });
        fs.rmSync(lock, { force: true });
      };
    } }, env);
    expect(seen).toEqual([{ tombstone: true, lockStillThere: true }]);
    expect(fs.existsSync(legacy.dir)).toBe(false);
  });

  test("a root holding state no record explains is refused, and nothing in it is deleted", () => {
    const { dataDir, env } = dirs();
    legacyState(dataDir);
    const root = serverRootFor(dataDir, env);
    fs.mkdirSync(root.dir, { recursive: true });
    const valuable = path.join(root.dir, "server.sqlite");
    fs.writeFileSync(valuable, "existing unknown server state");
    expect(() => migrateServerState(dataDir, noLock, env)).toThrow("without a root.json");
    expect(() => prepareServerRoot(dataDir, env)).toThrow("without a root.json");
    expect(fs.readFileSync(valuable, "utf8")).toBe("existing unknown server state");
  });

  test("a journal for another root, an odd retirement path, or a phase the root contradicts is refused", () => {
    const { dataDir, env } = dirs();
    legacyState(dataDir);
    const root = serverRootFor(dataDir, env);
    fs.mkdirSync(root.dir, { recursive: true });
    const good = { version: 1, id: root.id, from: root.dataDir, committed: false,
      retired: path.join(root.dataDir, "server-legacy-2026-10-26T01-00-00-000Z"), started_at: "t" };
    for (const journal of [{ ...good, id: "0".repeat(16) }, { ...good, from: "/elsewhere" }, { ...good, retired: "/etc/server-legacy-x" },
      { ...good, retired: path.join(root.dataDir, "anything") }]) {
      fs.writeFileSync(path.join(root.dir, "migration.json"), JSON.stringify(journal));
      expect(() => migrateServerState(dataDir, noLock, env)).toThrow();
      expect(fs.existsSync(legacyPaths(root.dataDir).database)).toBe(true);
    }
    // Nor beside a root.json that no migration wrote.
    fs.writeFileSync(path.join(root.dir, "migration.json"), JSON.stringify(good));
    fs.writeFileSync(path.join(root.dir, "root.json"), JSON.stringify({ version: 1, id: root.id, data_dir: root.dataDir, created_at: "t" }));
    expect(() => migrateServerState(dataDir, noLock, env)).toThrow("no migration wrote");
    expect(fs.existsSync(legacyPaths(root.dataDir).database)).toBe(true);
  });

  test("a recorded generation that may still run, or a populated native home, stops the migration", () => {
    for (const [pid, started, reading] of [[42, "t", "alive"], [42, "t", "unknown"], [null, null, "gone"]] as const) {
      const { dataDir, env } = dirs();
      const legacy = legacyState(dataDir);
      const store = new ServerStore(legacy.database);
      store.recordGeneration({ worker_id: "w1", generation: 1, pid, process_started_at: started, pgid: null, session_id: null,
        state: "busy", started_at: "t", delivery_token_hash: null });
      store.close();
      expect(() => migrateServerState(dataDir, { acquireLock: () => () => {}, liveness: () => reading }, env)).toThrow("may still be running");
      expect(fs.existsSync(legacy.database)).toBe(true);
      expect(inspectServerState(dataDir, env).kind).toBe("legacy");
    }
    const { dataDir, env } = dirs();
    legacyState(dataDir, { nativeHome: true });
    expect(() => migrateServerState(dataDir, noLock, env)).toThrow("can't be relocated safely yet");
    expect(inspectServerState(dataDir, env).kind).toBe("legacy");
  });

  test.each([false, true])("a rerun checks again for a generation that may run (journal committed: %s)", (committed) => {
    const { dataDir, env } = dirs();
    const legacy = legacyState(dataDir);
    const store = new ServerStore(legacy.database);
    store.recordGeneration({ worker_id: "w1", generation: 1, pid: 42, process_started_at: "t", pgid: null, session_id: null,
      state: "busy", started_at: "t", delivery_token_hash: null });
    store.close();
    const root = serverRootFor(dataDir, env);
    fs.mkdirSync(root.dir, { recursive: true });
    if (committed) {
      // After the commit the old database may already be aside; the copy still records the open generation.
      fs.copyFileSync(legacy.database, path.join(root.dir, "server.sqlite"));
      fs.writeFileSync(path.join(root.dir, "root.json"), JSON.stringify({ version: 1, id: root.id, data_dir: root.dataDir,
        created_at: "t", migrated_from_legacy: true }));
      fs.mkdirSync(path.join(root.dataDir, "server-legacy-2026-10-26T01-00-00-000Z"));
      fs.renameSync(legacy.database, path.join(root.dataDir, "server-legacy-2026-10-26T01-00-00-000Z", "server.sqlite"));
    }
    fs.writeFileSync(path.join(root.dir, "migration.json"), JSON.stringify({ version: 1, id: root.id, from: root.dataDir, committed,
      retired: path.join(root.dataDir, "server-legacy-2026-10-26T01-00-00-000Z"), started_at: "t" }));
    expect(() => migrateServerState(dataDir, { acquireLock: () => () => {}, liveness: () => "alive" }, env)).toThrow("may still be running");
    expect(fs.existsSync(path.join(root.dir, "migration.json"))).toBe(true);
    expect(fs.existsSync(path.join(legacy.dir, "workers", "w1", "process-1.json"))).toBe(true);
  });

  test("an ended generation, or one whose exact process is gone, doesn't stop it", () => {
    const { dataDir, env } = dirs();
    const legacy = legacyState(dataDir);
    const store = new ServerStore(legacy.database);
    store.recordGeneration({ worker_id: "w1", generation: 1, pid: 42, process_started_at: "t", pgid: null, session_id: null,
      state: "busy", started_at: "t", delivery_token_hash: null });
    store.close();
    const asked: number[] = [];
    expect(migrateServerState(dataDir, { acquireLock: () => () => {}, liveness: (pid) => { asked.push(pid); return "gone"; } }, env).status)
      .toBe("migrated");
    expect(asked).toEqual([42]);
  });

  test("a data directory names its root, so another base or HOME never starts a second server", () => {
    const { dataDir, env, state } = dirs();
    const root = prepareServerRoot(dataDir, env);
    expect(JSON.parse(fs.readFileSync(legacyPaths(root.dataDir).marker, "utf8"))).toEqual({ version: 1, root: root.dir, id: root.id });
    const elsewhere = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "tt-rs2-"));
    cleanup.push(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
    const moved = { ...env, TT_SERVER_STATE_DIR: elsewhere };
    expect(() => prepareServerRoot(dataDir, moved)).toThrow(`Set TT_SERVER_STATE_DIR to ${fs.realpathSync(state)}`);
    expect(() => inspectServerState(dataDir, moved)).toThrow("lives in");
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  test("the user agent is given the installed root's base, so it resolves the same root", () => {
    const { dataDir, env } = dirs();
    const root = prepareServerRoot(dataDir, env);
    const plist = launchAgentPlist({ program: ["/bin/tt", "server", "run"], dataDir, logPath: "/x/log", stateBase: path.dirname(root.dir) });
    expect(plist).toContain(`<key>TT_SERVER_STATE_DIR</key>\n    <string>${path.dirname(root.dir)}</string>`);
    expect(serverRootFor(dataDir, { HOME: "/nowhere", TT_SERVER_STATE_DIR: path.dirname(root.dir) }).dir).toBe(root.dir);
  });

  test.each(["journaled", "copied", "committed", "marked", "database_retired", "files_retired", "done"] as const)(
    "a crash after %s never starts a second server, and a rerun finishes with every row", (crashAt) => {
      const { dataDir, env } = dirs();
      legacyState(dataDir, { keepWriterOpen: true });
      expect(() => migrateServerState(dataDir, { ...noLock, step: (name) => { if (name === crashAt) throw new Error(`crash at ${name}`); } }, env))
        .toThrow(`crash at ${crashAt}`);
      // Another base never sees an empty data directory: the old state or the owner marker is always there.
      const elsewhere = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "tt-rs3-"));
      cleanup.push(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
      expect(() => prepareServerRoot(dataDir, { ...env, TT_SERVER_STATE_DIR: elsewhere })).toThrow();
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      // The rerun completes; nothing is lost or copied twice.
      expect(["migrated", "nothing_to_migrate"]).toContain(migrateServerState(dataDir, noLock, env).status);
      const root = serverRootFor(dataDir, env);
      expect(inspectServerState(dataDir, env).kind).toBe("ready");
      const moved = new ServerStore(path.join(root.dir, "server.sqlite"));
      cleanup.push(() => moved.close());
      expect(moved.workers().map((worker) => worker.worker_id).sort()).toEqual(["w1", "w2"]);
      const legacy = legacyPaths(root.dataDir);
      expect(fs.existsSync(legacy.database)).toBe(false);
      expect(fs.existsSync(legacy.dir)).toBe(false);
      expect(JSON.parse(fs.readFileSync(legacy.marker, "utf8"))).toMatchObject({ root: root.dir, migrated: { retired: expect.any(String) } });
    });

  test("state in both places is never merged or overwritten", () => {
    const { dataDir, env } = dirs();
    prepareServerRoot(dataDir, env);
    const legacy = legacyState(dataDir);
    expect(() => inspectServerState(dataDir, env)).toThrow("both");
    expect(() => migrateServerState(dataDir, noLock, env)).toThrow("both");
    expect(fs.existsSync(legacy.database)).toBe(true);
  });
});

describe("read-only server snapshots", () => {
  test("absent, incomplete and legacy roots do not initialize or migrate", () => {
    const fresh = dirs();
    expect(readServerSnapshot(fresh.dataDir, { env: fresh.env })).toEqual({ kind: "none" });
    expect(fs.existsSync(serverRootFor(fresh.dataDir, fresh.env).dir)).toBe(false);
    const incomplete = prepareServerRoot(fresh.dataDir, fresh.env);
    expect(readServerSnapshot(fresh.dataDir, { env: fresh.env })).toEqual({ kind: "unavailable", reason: "database" });
    expect(fs.existsSync(serverPaths(incomplete.dir).database)).toBe(false);

    const old = dirs();
    legacyState(old.dataDir);
    expect(readServerSnapshot(old.dataDir, { env: old.env })).toEqual({ kind: "needs_migration" });
    expect(fs.existsSync(serverRootFor(old.dataDir, old.env).dir)).toBe(false);
  });

  test("reads committed WAL changes, projects only status fields, and sees a removed worker", () => {
    const { base, dataDir, env } = dirs();
    const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
    const store = new ServerStore(paths.database);
    cleanup.push(() => store.close());
    store.db.pragma("wal_autocheckpoint = 0");
    const cwd = path.join(base, "room with spaces");
    store.addWorker({ worker_id: "w1", harness: "claude", cwd, permissions: { harness: "claude", mode: "default" },
      env: [{ name: "CUSTOM", from: "literal", value: "not-a-status-field" }] }, "human:op", "created");
    store.recordGeneration({ worker_id: "w1", generation: 1, pid: 10, process_started_at: "old process", pgid: 10,
      session_id: "old", state: "idle", started_at: "first generation" });
    store.endGeneration("w1", 1, "ended", {});
    store.recordGeneration({ worker_id: "w1", generation: 2, pid: 11, process_started_at: "process start", pgid: 11,
      session_id: "latest", state: "busy", started_at: "generation start" });
    store.journalInput({ input_id: "input1", worker_id: "w1", generation: 2, mode: "start_turn", source: "test", created_at: "time" });
    store.updateInput("input1", "w1", 2, "uncertain", "time");
    store.recordApproval({ approval_id: "approval1", worker_id: "w1", generation: 2, native_request_id: "native", tool: "Bash",
      summary: "private request", detail: "private detail", requested_at: "time" });
    store.settleApproval("approval1", "denied", "server", "time");
    store.hold("w1", "deny_undelivered", "time");
    expect(fs.existsSync(`${paths.database}-wal`)).toBe(true);
    expect(readServerSnapshot(dataDir, { env })).toEqual({
      kind: "ready", daemon: "stopped", workers: [{
        worker_id: "w1", harness: "claude", cwd, created_at: "created", desired: "running", desired_version: 1, hold_reason: "deny_undelivered",
        hold_kind: "operator", next_start_at: null, generation: { generation: 2, state: "busy", pid: 11, session_id: "latest",
          started_at: "generation start", ended_at: null, last_model_activity_at: null },
        generation_process_started_at: "process start", queued_inputs: 0, waiting_steers: 0, oldest_queued_at: null, uncertain_inputs: 1, received_unfinished_inputs: 0, denied_requests: 1,
        // This fixture never creates the worker's folder.
        folder_missing: true, hold_boot_count: 0, stale: true, stale_reason: "folder_missing",
        recovery: { phase: "blocked", since: "time", next_at: null, ahead: 0, conversation: "same", cause: "deny_undelivered",
          action: "tt server resume w1" },
        model: {
          worker_id: "w1", configured: null, thread: null, thread_source: "unknown",
          last_turn: null, last_turn_source: null, default_model: null, choices: [], catalog_fetched_at: null,
          supported: process.platform !== "win32",
          unsupported_reason: process.platform !== "win32" ? null : "Managed Claude model switching is unavailable on this platform.",
          modes: process.platform !== "win32" ? expect.any(Array) : [],
          change: null, fence: expect.any(String), revision: 0
        }
      }]
    });
    store.updateGeneration("w1", 2, { last_model_activity_at: "2026-04-01T10:00:00.000Z" });
    store.journalInput({ input_id: "env1", worker_id: "w1", generation: 2, mode: "start_turn", source: "tt_envelope", created_at: "time", batch_token: "b1" });
    store.journalInput({ input_id: "q2", worker_id: "w1", generation: 2, mode: "steer", source: "operator", created_at: "time" });
    store.updateInput("q2", "w1", 2, "queued", "time");
    store.journalInput({ input_id: "old1", worker_id: "w1", generation: 1, mode: "start_turn", source: "tt_envelope", created_at: "time", batch_token: "b0" });
    expect(readServerSnapshot(dataDir, { env })).toMatchObject({
      kind: "ready",
      workers: [{ worker_id: "w1", queued_inputs: 2, generation: { last_model_activity_at: "2026-04-01T10:00:00.000Z" } }]
    });
    store.endGeneration("w1", 2, "ended", { reason: "stopped" });
    expect(readServerSnapshot(dataDir, { env })).toMatchObject({
      kind: "ready",
      workers: [{ worker_id: "w1", queued_inputs: 0 }]
    });
    store.db.prepare("DELETE FROM workers WHERE worker_id = ?").run("w1");
    expect(readServerSnapshot(dataDir, { env })).toEqual({ kind: "ready", daemon: "stopped", workers: [] });
  });

  test("uses exact owner liveness and distinguishes an unconfirmed owner", () => {
    const { dataDir, env } = dirs();
    const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
    new ServerStore(paths.database).close();
    fs.writeFileSync(paths.lock, '{"pid":513,"process_started_at":"original start"}');
    const liveness = vi.fn(() => "alive" as const);
    expect(readServerSnapshot(dataDir, { env, liveness })).toEqual({ kind: "ready", daemon: "running", workers: [] });
    expect(liveness).toHaveBeenCalledWith(513, "original start");
    expect(readServerSnapshot(dataDir, { env, liveness: () => "gone" })).toEqual({ kind: "ready", daemon: "stopped", workers: [] });
    expect(readServerSnapshot(dataDir, { env, liveness: () => "unknown" })).toEqual({ kind: "ready", daemon: "unknown", workers: [] });
    fs.writeFileSync(paths.lock, '{"pid":513,"process_started_at":"original start","capabilities":["ack_reminder"]}');
    expect(readServerSnapshot(dataDir, { env, liveness })).toEqual({
      kind: "ready", daemon: "running", workers: [], capabilities: ["ack_reminder"]
    });
    expect(readServerSnapshot(dataDir, { env, liveness: () => "gone" })).toEqual({ kind: "ready", daemon: "stopped", workers: [] });
    fs.writeFileSync(paths.lock, '{"pid":513}');
    liveness.mockClear();
    expect(readServerSnapshot(dataDir, { env, liveness })).toMatchObject({ daemon: "unknown" });
    expect(liveness).not.toHaveBeenCalled();
  });

  test("reads a checkpointed database and degrades when SQLite is exclusively locked", () => {
    const { dataDir, env } = dirs();
    const paths = serverPaths(prepareServerRoot(dataDir, env).dir);
    new ServerStore(paths.database).close();
    expect(readServerSnapshot(dataDir, { env })).toEqual({ kind: "ready", daemon: "stopped", workers: [] });
    const writer = openSqlite(paths.database);
    cleanup.push(() => writer.close());
    writer.pragma("journal_mode = DELETE");
    writer.exec("BEGIN EXCLUSIVE");
    try {
      expect(readServerSnapshot(dataDir, { env })).toEqual({ kind: "unavailable", reason: "database" });
    } finally {
      writer.exec("ROLLBACK");
    }
    expect(readServerSnapshot(dataDir, { env })).toMatchObject({ kind: "ready" });
  });
});

describe("tt server migrate", () => {
  function cli(dataDir: string, env: NodeJS.ProcessEnv) {
    vi.stubEnv("TALKING_STICK_DATA_DIR", dataDir);
    vi.stubEnv("TT_SERVER_STATE_DIR", env.TT_SERVER_STATE_DIR!);
    for (const key of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_MANAGED_BY_NPM", "OPENCODE", "TT_HARNESS_AGENT_ID"]) vi.stubEnv(key, "");
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { output.push(String(chunk)); return true; });
    cleanup.push(() => write.mockRestore());
    return async (args: string[]) => {
      output.length = 0;
      const parsed: ParsedCommand = { name: "server", positionals: args, options: new Map<string, string | true>([["json", true]]) };
      await handleServerCommand(parsed);
      return output.length ? JSON.parse(output.join("")) : null;
    };
  }

  test("reading or adding before migration is refused and creates nothing; migration restores access", async () => {
    const { base, dataDir, env } = dirs();
    vi.stubEnv("HOME", base);
    legacyState(dataDir);
    const run = cli(dataDir, env);
    await expect(run(["status"])).rejects.toThrow("tt server migrate");
    await expect(run(["add", "w3"])).rejects.toThrow("tt server migrate");
    expect(fs.existsSync(serverRootFor(dataDir, env).dir)).toBe(false);
    vi.stubEnv("TT_HARNESS_AGENT_ID", "codex:test");
    expect(await run(["migrate"])).toMatchObject({ status: "migrated" });
    expect((await run(["status"])).workers.map((w: { worker_id: string }) => w.worker_id).sort()).toEqual(["w1", "w2"]);
  });

  test("with the user agent installed, migration waits for it to be uninstalled", async () => {
    const { base, dataDir, env } = dirs();
    vi.stubEnv("HOME", base);
    legacyState(dataDir);
    fs.mkdirSync(path.join(base, "Library", "LaunchAgents"), { recursive: true });
    fs.writeFileSync(path.join(base, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`), "<plist/>");
    const run = cli(dataDir, env);
    await expect(run(["migrate"])).rejects.toThrow("uninstall");
    expect(fs.existsSync(legacyPaths(dataDir).database)).toBe(true);
  });

  test("status, a removed control or an unknown action with no state at all creates nothing", async () => {
    const { dataDir, env } = dirs();
    const run = cli(dataDir, env);
    expect(await run(["status"])).toEqual({ daemon: "stopped", socket_path: null,
      summary: { total: 0, running: 0, held: 0, stale: 0, folder_missing: 0, paused: 0, stopped: 0 }, workers: [], recent_requests: [] });
    for (const args of [["approve", "a1"], ["deny", "a1"], ["interrupt", "w1"], ["reconcile", "b1"], ["frobnicate"]]) {
      await expect(run(args)).rejects.toThrow();
    }
    expect(fs.existsSync(serverRootFor(dataDir, env).dir)).toBe(false);
  });
});

test("a WAL-only row survives even when SQLite never checkpointed it", () => {
  // Guards the premise of the migration test above.
  const { dataDir } = dirs();
  const db = openSqlite(path.join(dataDir, "x.sqlite"));
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE t (v); INSERT INTO t VALUES (1)");
  db.prepare("VACUUM INTO ?").run(path.join(dataDir, "y.sqlite"));
  db.close();
  const copy = openSqlite(path.join(dataDir, "y.sqlite"));
  expect(copy.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 1 });
  copy.close();
});

// Codex's reproducer from the #218 review (#32859), kept verbatim.
test("review: crash after root.json commit but before journal phase update is recoverable", () => {
  const { dataDir, env } = dirs(); const legacy = legacyState(dataDir);
  const root = serverRootFor(dataDir, env); fs.mkdirSync(root.dir, { recursive: true });
  const db = new ServerStore(path.join(root.dir, "server.sqlite")); db.close();
  fs.writeFileSync(path.join(root.dir, "migration.json"), JSON.stringify({ version: 1, id: root.id, from: root.dataDir,
    committed: false, retired: path.join(root.dataDir, "server-legacy-2026-10-26T01-00-00-000Z"), started_at: "t" }));
  fs.writeFileSync(path.join(root.dir, "root.json"), JSON.stringify({ version: 1, id: root.id, data_dir: root.dataDir,
    created_at: "t", migrated_from_legacy: true }));
  expect(migrateServerState(dataDir, noLock, env).status).toBe("migrated");
  expect(fs.existsSync(legacy.database)).toBe(false);
});
