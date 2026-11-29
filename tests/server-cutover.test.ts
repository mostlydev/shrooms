import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { keeperServerBackupPath, openDatabase } from "../src/db.js";
import { openSqlite } from "../src/sqlite.js";
import { installRenamedServer } from "../src/server/install-cutover.js";
import { LAUNCHD_LABEL, PREVIOUS_LAUNCHD_LABEL, launchAgentPath, launchAgentPlist, type LaunchctlRunner } from "../src/server/launchd.js";
import { acquireOwnerLock } from "../src/server/daemon.js";
import { inspectServerState, serverRootFor, workerStateDirectory } from "../src/server/root.js";
import { ServerStore } from "../src/server/state.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(running = true) {
  const tmp = fs.mkdtempSync("/tmp/tt-swap-");
  dirs.push(tmp);
  const home = path.join(tmp, "home");
  const dataDir = path.join(tmp, "data");
  const env = { HOME: home, TT_SERVER_STATE_DIR: path.join(tmp, "next") };
  fs.mkdirSync(dataDir);
  const root = serverRootFor(dataDir, env);
  const oldRoot = path.join(fs.realpathSync(tmp), "previous", root.id);
  fs.mkdirSync(path.join(oldRoot, "workers", "held", "codex"), { recursive: true });
  const nativeFile = path.join(oldRoot, "workers", "held", "codex", "thread.jsonl");
  fs.writeFileSync(nativeFile, "native history");
  const marker = path.join(dataDir, "supervisor.root.json");
  fs.writeFileSync(marker, JSON.stringify({ version: 1, root: oldRoot, id: root.id }));
  fs.writeFileSync(path.join(oldRoot, "root.json"), JSON.stringify({ version: 1, id: root.id, data_dir: root.dataDir }));
  const prior = new ServerStore(path.join(oldRoot, "supervisor.sqlite"));
  prior.db.pragma("wal_autocheckpoint = 0");
  for (const name of ["held", "stopped"]) {
    prior.addWorker({ worker_id: name, cwd: dataDir, harness: "claude", permissions: { harness: "claude", mode: "default" }, env: [] },
      "human:fixture", "before");
  }
  prior.db.prepare("UPDATE workers SET hold_reason = 'crash_loop' WHERE worker_id = 'held'").run();
  prior.setDesired("stopped", "stopped", "human:fixture", "before");
  const exe = path.join(tmp, "old.sh");
  fs.writeFileSync(exe, 'printf "%s\\n" "tt supervisor status"\n');
  const oldJob = launchAgentPath(home, PREVIOUS_LAUNCHD_LABEL);
  fs.mkdirSync(path.dirname(oldJob), { recursive: true });
  fs.writeFileSync(oldJob, launchAgentPlist({ program: ["/bin/sh", exe, "supervisor", "run"], dataDir, logPath: path.join(oldRoot, "logs/job"),
    stateBase: path.dirname(oldRoot), searchPath: "/old/bin" })
    .replace(LAUNCHD_LABEL, PREVIOUS_LAUNCHD_LABEL).replace("TT_SERVER_STATE_DIR", "TT_SUPERVISOR_STATE_DIR"));
  const liveness = () => "gone" as const;
  const guards = { liveness, acquireLock: (lockPath: string) =>
    acquireOwnerLock(lockPath, { pid: process.pid, process_started_at: "test" }, liveness) };
  let oldLoaded = running;
  let newLoaded = false;
  let rejectNew = false;
  const trace: string[] = [];
  const launchctl: LaunchctlRunner = ([action, target, file]) => {
    const old = target.endsWith(PREVIOUS_LAUNCHD_LABEL);
    if (action === "print") {
      if (old ? oldLoaded : newLoaded) return "pid = 100";
      throw new Error("job absent");
    }
    if (action === "bootout") {
      expect(old).toBe(true);
      expect(oldLoaded).toBe(true);
      trace.push("old stopped");
      oldLoaded = false;
    }
    if (action === "bootstrap" && file === oldJob) {
      expect(newLoaded).toBe(false);
      expect(fs.existsSync(path.join(oldRoot, "root.json"))).toBe(true);
      trace.push("old restored");
      oldLoaded = true;
    }
    if (action === "bootstrap" && file !== oldJob) {
      expect(oldLoaded).toBe(false);
      expect(fs.existsSync(path.join(root.dir, "server.sqlite"))).toBe(true);
      trace.push("new attempted");
      if (rejectNew) throw new Error("fixture refused bootstrap");
      newLoaded = true;
    }
  };
  return { home, root, oldRoot, oldJob, marker, nativeFile, prior, guards, trace, env,
    failNew: () => { rejectNew = true; }, getJobs: () => [oldLoaded, newLoaded],
    options: { program: ["/bin/sh", "server", "run"], dataDir, logPath: path.join(root.dir, "logs", "launchd.log"),
      homeDir: home, stateBase: path.dirname(root.dir), launchctl } };
}

test("rename copies WAL state and switches one job while preserving the native home path", () => {
  const f = fixture();
  try {
    expect(inspectServerState(f.root.dataDir, f.env).kind).toBe("rename_required");
    expect(() => openDatabase({ dataDir: f.root.dataDir })).toThrow("before opening the room database");
    const file = installRenamedServer(f.root, f.guards, f.options);
    expect(f.trace).toEqual(["old stopped", "new attempted"]);
    expect(f.getJobs()).toEqual([false, true]);
    expect(fs.readFileSync(file, "utf8")).toContain("/old/bin");
    expect(fs.existsSync(f.oldJob)).toBe(false);
    expect(fs.existsSync(f.marker)).toBe(false);
    expect(workerStateDirectory(f.root)).toBe(f.oldRoot);
    expect(fs.readFileSync(f.nativeFile, "utf8")).toBe("native history");
    const copy = new ServerStore(path.join(f.root.dir, "server.sqlite"));
    try {
      expect(copy.worker("held")).toMatchObject({ desired: "running", hold_reason: "crash_loop" });
      expect(copy.worker("stopped")).toMatchObject({ desired: "stopped" });
    } finally { copy.close(); }
    expect(inspectServerState(f.root.dataDir, f.env).kind).toBe("ready");
  } finally { f.prior.close(); }
});

test("a rejected bootstrap restores the old job and leaves the upgrade retryable", () => {
  const f = fixture();
  try {
    f.failNew();
    expect(() => installRenamedServer(f.root, f.guards, f.options)).toThrow("fixture refused bootstrap");
    expect(f.trace).toEqual(["old stopped", "new attempted", "old restored"]);
    expect(f.getJobs()).toEqual([true, false]);
    expect(fs.existsSync(f.oldJob)).toBe(true);
    expect(fs.existsSync(f.root.dir)).toBe(false);
    expect(inspectServerState(f.root.dataDir, f.env).kind).toBe("rename_required");
  } finally { f.prior.close(); }
});

test("an automatic upgrade renames an unloaded job without starting it", () => {
  const f = fixture(false);
  try {
    expect(fs.existsSync(installRenamedServer(f.root, f.guards, { ...f.options, preserveStopped: true }))).toBe(true);
    expect(f.trace).toEqual([]);
    expect(f.getJobs()).toEqual([false, false]);
  } finally { f.prior.close(); }
});

test("retry after bootout honors the recorded running state", () => {
  const f = fixture(false);
  try {
    fs.writeFileSync(path.join(f.root.dataDir, "server.cutover.json"),
      JSON.stringify({ version: 1, root: f.root.dir, wasLoaded: true }));
    installRenamedServer(f.root, f.guards, { ...f.options, preserveStopped: true });
    expect(f.trace).toEqual(["new attempted"]);
    expect(f.getJobs()).toEqual([false, true]);
    expect(fs.existsSync(path.join(f.root.dataDir, "server.cutover.json"))).toBe(false);
  } finally { f.prior.close(); }
});

test("the cutover waits for the previous owner to finish a tick before taking its snapshot", () => {
  const f = fixture();
  const lock = path.join(f.oldRoot, "owner.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 321, process_started_at: "previous" }));
  let finishing = true;
  const guards = { ...f.guards, liveness: () => finishing ? "alive" as const : "gone" as const };
  try {
    installRenamedServer(f.root, guards, { ...f.options, sleep: () => {
      expect(f.getJobs()).toEqual([false, false]);
      expect(fs.existsSync(f.root.dir)).toBe(false);
      f.prior.recordGeneration({ worker_id: "held", generation: 7, pid: 123, pgid: 123,
        process_started_at: "worker", session_id: "native-session", state: "idle", started_at: "before" });
      f.prior.endGeneration("held", 7, "ended", { type: "stopped" });
      finishing = false;
      fs.unlinkSync(lock);
    } });
    const store = new ServerStore(path.join(f.root.dir, "server.sqlite"));
    try {
      expect(store.db.prepare("SELECT session_id, ended_at FROM generations WHERE generation = 7").get())
        .toEqual({ session_id: "native-session", ended_at: "ended" });
    } finally { store.close(); }
  } finally { f.prior.close(); }
});

test("source launchers can roll back through the preserved previous build", () => {
  const f = fixture();
  try {
    const checkout = path.join(f.home, "dev");
    const next = path.join(checkout, "dist", "cli.js");
    const previous = path.join(checkout, ".dist-before-server", "cli.js");
    fs.mkdirSync(path.dirname(next), { recursive: true });
    fs.mkdirSync(path.dirname(previous), { recursive: true });
    fs.writeFileSync(next, 'printf "%s\n" "tt server status"\n');
    fs.writeFileSync(previous, 'printf "%s\n" "tt supervisor status"\n');
    const plist = fs.readFileSync(f.oldJob, "utf8");
    fs.writeFileSync(f.oldJob, plist.replace(/<string>[^<]*old\.sh<\/string>/, `<string>${next}</string>`));
    f.failNew();
    expect(() => installRenamedServer(f.root, f.guards, f.options)).toThrow("fixture refused bootstrap");
    expect(fs.readFileSync(f.oldJob, "utf8")).toContain(previous);
    expect(f.getJobs()).toEqual([true, false]);
  } finally { f.prior.close(); }
});

test("room migration renames the stored transport without changing unrelated rows", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-server-db-"));
  dirs.push(temp);
  const database = path.join(temp, "rooms.sqlite");
  openDatabase({ dbPath: database }).close();
  const backup = keeperServerBackupPath(database);
  expect(fs.existsSync(backup)).toBe(false);
  const old = openSqlite(database);
  try {
    old.exec(`ALTER TABLE room_down_members RENAME COLUMN server_address TO supervisor_address;
      DELETE FROM schema_migrations WHERE id = 48;
      INSERT INTO path_rooms (room_id, canonical_path, state, updated_at) VALUES ('r', '/r', 'open', 't');
      INSERT INTO room_members (room_id, agent_id, ordinal, status, joined_at, last_seen_at, standby_transport)
        VALUES ('r', 'claude:x', 1, 'active', 't', 't', 'supervisor'), ('r', 'claude:y', 2, 'active', 't', 't', 'cmux');
      INSERT INTO member_wake_endpoints
        (room_id, agent_id, transport, address, harness_session_id, host_id, generation, recorded_at, last_error)
        VALUES ('r', 'claude:x', 'supervisor', '/tmp/intake.sock#w@1', 'h', 'host', 1, 't', 'supervisor_timeout');`);
    const next = openDatabase({ dbPath: database });
    try {
      expect(next.prepare("SELECT standby_transport FROM room_members ORDER BY agent_id").all()).toEqual([
        { standby_transport: "server" }, { standby_transport: "cmux" }
      ]);
      expect(next.prepare("SELECT transport, address, last_error FROM member_wake_endpoints").get()).toEqual({
        transport: "server", address: "/tmp/intake.sock#w@1", last_error: "server_timeout"
      });
    } finally { next.close(); }
    const snapshot = openSqlite(backup, { readonly: true });
    try {
      expect(snapshot.prepare("SELECT transport, last_error FROM member_wake_endpoints").get()).toEqual({
        transport: "supervisor", last_error: "supervisor_timeout"
      });
      expect(snapshot.prepare("SELECT 1 FROM schema_migrations WHERE id = 48").get()).toBeUndefined();
    } finally { snapshot.close(); }
  } finally { old.close(); }
});
