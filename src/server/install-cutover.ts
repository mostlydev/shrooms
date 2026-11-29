import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../atomic-write.js";
import { resolveDatabasePath } from "../db.js";
import { readServerOwnerLock } from "./daemon.js";
import { openSqlite } from "../sqlite.js";
import {
  DEFAULT_BOOTOUT_WAIT_MS, PREVIOUS_LAUNCHD_LABEL, defaultSleepSync, installLaunchAgent,
  launchAgentPath, launchAgentPlist, launchdDomain, previousRollbackProgram, readInstalledLaunchAgent,
  readLaunchAgentRuntime, restorePreviousLauncher, systemLaunchctl, waitForLaunchAgentAbsent,
  type InstallLaunchAgentOptions
} from "./launchd.js";
import {
  canonicalPath, previousServerRoot, rollbackServerRename, withServerRename,
  type MigrationGuards, type ServerRoot
} from "./root.js";

function roomSchemaAlreadyRenamed(dataDir: string): boolean {
  const file = resolveDatabasePath({ dataDir });
  if (!fs.existsSync(file)) return false;
  const db = openSqlite(file, { readonly: true, timeout: 1_000 });
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'keeper_inboxes'").get());
  } finally { db.close(); }
}

function supportsPreviousCommand(program: string[]): boolean {
  const [executable, ...args] = program;
  try {
    return execFileSync(executable, [...args.slice(0, -1), "--help"], {
      encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"]
    }).includes("tt supervisor");
  } catch { return false; }
}

function waitForPreviousOwner(previousRoot: string, guards: MigrationGuards, options: InstallLaunchAgentOptions): void {
  const file = path.join(previousRoot, "owner.lock");
  const deadline = Date.now() + (options.bootoutWaitMs ?? DEFAULT_BOOTOUT_WAIT_MS);
  for (;;) {
    const owner = readServerOwnerLock(file);
    if (owner === "missing" || (owner !== "unknown" && guards.liveness(owner.pid, owner.process_started_at) === "gone")) return;
    const remaining = deadline - Date.now();
    if (owner === "unknown" || remaining <= 0) throw new Error("Could not confirm the previous worker service exited.");
    (options.sleep ?? defaultSleepSync)(Math.min(options.pollIntervalMs ?? 100, remaining));
  }
}

type CutoverOptions = InstallLaunchAgentOptions & { preserveStopped?: boolean };

interface CutoverIntent {
  version: 1;
  root: string;
  wasLoaded: boolean;
}

/** Serialize automatic first-run and installer cutovers for this data directory. */
export function installRenamedServer(root: ServerRoot, guards: MigrationGuards, options: CutoverOptions): string {
  if (process.platform !== "darwin" && !options.launchctl) throw new Error("tt server install supports macOS launchd only.");
  const release = guards.acquireLock(path.join(root.dataDir, "server.cutover.lock"));
  try { return switchLaunchAgent(root, guards, options); }
  finally { release(); }
}

function switchLaunchAgent(root: ServerRoot, guards: MigrationGuards, options: CutoverOptions): string {
  const previous = readInstalledLaunchAgent(options.homeDir, true);
  const previousRoot = previousServerRoot(root);
  const launchctl = options.launchctl ?? systemLaunchctl;
  const domain = launchdDomain();
  const oldRunning = readLaunchAgentRuntime(launchctl, PREVIOUS_LAUNCHD_LABEL);
  if (oldRunning.loaded && !previous) throw new Error("The previous launchd job is loaded without a recoverable plist.");
  if (previous && (previous.parsed.label !== PREVIOUS_LAUNCHD_LABEL || !previous.parsed.dataDir ||
      canonicalPath(previous.parsed.dataDir) !== root.dataDir)) {
    throw new Error("The previous launchd job serves a different data directory.");
  }
  if (previous?.parsed.stateBase && previousRoot && path.join(canonicalPath(previous.parsed.stateBase), root.id) !== previousRoot) {
    throw new Error("The previous launchd job and worker root marker name different state directories.");
  }

  const previousArchive = previous ? `${previous.path}.retired` : null;
  if (previousArchive && fs.existsSync(previousArchive)) {
    throw new Error(`The archive ${previousArchive} already exists. Move it outside LaunchAgents before switching the service.`);
  }
  const nextJob = readInstalledLaunchAgent(options.homeDir);
  if (readLaunchAgentRuntime(launchctl).loaded && (!nextJob?.parsed.dataDir ||
      canonicalPath(nextJob.parsed.dataDir) !== root.dataDir ||
      !nextJob.parsed.stateBase || path.join(canonicalPath(nextJob.parsed.stateBase), root.id) !== root.dir)) {
    throw new Error("A different server job is already loaded. Its state was left in place.");
  }
  const intentFile = path.join(root.dataDir, "server.cutover.json");
  const intent = fs.existsSync(intentFile)
    ? JSON.parse(fs.readFileSync(intentFile, "utf8")) as CutoverIntent
    : { version: 1, root: root.dir, wasLoaded: oldRunning.loaded };
  if (intent.version !== 1 || intent.root !== root.dir || typeof intent.wasLoaded !== "boolean") {
    throw new Error("The cutover journal does not match this server root.");
  }
  let rollbackProgram: string[] | undefined;
  if (intent.wasLoaded && previous && previousRoot) {
    let program = previousRollbackProgram(previous);
    if (!supportsPreviousCommand(program)) {
      const entry = program[1];
      const preserved = entry && path.basename(path.dirname(entry)) === "dist"
        ? [program[0], path.join(path.dirname(path.dirname(entry)), ".dist-before-server", path.basename(entry)), ...program.slice(2)]
        : null;
      if (!preserved || !supportsPreviousCommand(preserved)) {
        throw new Error("Keep a runnable copy of the previous build at its installed path before switching the service.");
      }
      program = preserved;
    }
    rollbackProgram = program;
  }
  if (oldRunning.loaded && (!rollbackProgram || !previousRoot)) {
    throw new Error("The previous job is still loaded, but its worker root or launcher is missing.");
  }
  writeFileAtomic(intentFile, JSON.stringify(intent), 0o600);

  if (oldRunning.loaded) {
    if (roomSchemaAlreadyRenamed(root.dataDir)) {
      throw new Error("The room schema has already changed. Stop the previous service before retrying the server install.");
    }
    // An interrupted cutover may re-enter while launchd is still tearing down
    // a job whose earlier bootout request already succeeded.
    try { launchctl(["bootout", `${domain}/${PREVIOUS_LAUNCHD_LABEL}`]); }
    catch { /* The absence check below decides whether it is safe to continue. */ }
    if (!waitForLaunchAgentAbsent(launchctl, domain, {
      timeoutMs: options.bootoutWaitMs ?? DEFAULT_BOOTOUT_WAIT_MS,
      pollIntervalMs: options.pollIntervalMs ?? 100, sleep: options.sleep ?? defaultSleepSync
    }, PREVIOUS_LAUNCHD_LABEL)) throw new Error("The previous launchd job did not unload. Its state was left in place.");
  }

  const file = launchAgentPath(options.homeDir);
  try {
    const start = () => {
      // An interrupted install may already have loaded the new job.
      const next = { ...options, searchPath: previous?.parsed.searchPath ?? options.searchPath };
      if (readLaunchAgentRuntime(launchctl).loaded) return;
      if (options.preserveStopped && !intent.wasLoaded) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeFileAtomic(file, launchAgentPlist(next), 0o644);
        return;
      }
      installLaunchAgent({ ...next, replace: false });
    };
    if (previousRoot) {
      waitForPreviousOwner(previousRoot, guards, options);
      withServerRename(root, guards, start);
    } else start();
  } catch (error) {
    if (readLaunchAgentRuntime(launchctl).loaded || roomSchemaAlreadyRenamed(root.dataDir)) throw error;
    rollbackServerRename(root, guards);
    if (previous && rollbackProgram) {
      restorePreviousLauncher(previous, rollbackProgram);
      try { launchctl(["bootstrap", domain, previous.path]); }
      catch {
        throw new AggregateError([error], `The server install failed and the old job could not be reloaded. Its plist is at ${previous.path}.`);
      }
    }
    fs.rmSync(intentFile, { force: true });
    throw error;
  }
  if (previous && previousArchive) {
    fs.renameSync(previous.path, previousArchive);
    fs.rmSync(`${previous.path}.rollback-executable`, { force: true });
  }
  fs.rmSync(intentFile, { force: true });
  return file;
}
