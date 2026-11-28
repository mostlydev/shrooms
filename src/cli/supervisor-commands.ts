import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDataDir } from "../config.js";
import type { EnvReference, Harness, WorkerPermissions, WorkerSpec } from "../supervisor/adapter.js";
import { parseOpenCodeModelRef } from "../supervisor/adapters/opencode-gate.js";
import { preflightWorkerExecutable } from "../supervisor/executable.js";
import { builtinAdapters } from "../supervisor/adapters/index.js";
import {
  defaultSleepSync,
  installLaunchAgent,
  launchAgentPath,
  launchAgentPlist,
  readInstalledLaunchAgent,
  readLaunchAgentRuntime,
  supervisorProgram,
  uninstallLaunchAgent,
  type InstallLaunchAgentOptions,
  type LaunchctlRunner,
  type ParsedLaunchAgentPlist
} from "../supervisor/launchd.js";
import { isStandalone, isInstalledRelease, standaloneRoot } from "../standalone-mode.js";
import { createFileLog, runSupervisor, supervisorPaths, systemProcessLiveness } from "../supervisor/run.js";
import { acquireOwnerLock, readSupervisorOwnerLock, type ProcessLivenessReader } from "../supervisor/daemon.js";
import { createSystemProcessInspector, getCurrentProcessStartedAt, type ProcessInspector } from "../process-utils.js";
import { SupervisorStore, type GenerationRow } from "../supervisor/state.js";
import { findWorkerGcTarget, listReleasedManagedGuards, sharedHostBlocks } from "../supervisor/membership-gc.js";
import { resolveDatabasePath } from "../db.js";
import { openSqlite } from "../sqlite.js";
import { hasUnrestrictedPermissions, readSupervisorDaemonStatus, readSupervisorWorkers } from "../supervisor/snapshot.js";
import { deriveCliIdentity } from "./identity.js";
import { printResult } from "./output.js";
import { getStringOption, getStringOptions, hasOption, type ParsedCommand } from "./parser.js";
import { displayText, safeDetail } from "../supervisor/approval-detail.js";
import { inspectSupervisorState, migrateSupervisorState, prepareSupervisorRoot, supervisorRootFor, type SupervisorRoot } from "../supervisor/root.js";
import { isModelCredential, MODEL_CREDENTIAL_MESSAGE } from "../supervisor/adapters/process.js";

// tt supervisor: the optional managed headless supervisor (docs/supervisor.md).

export const SUPERVISOR_USAGE = [
  "tt supervisor status | gc --dry-run",
  "tt supervisor add <worker> --harness claude|codex|grok|agy|opencode --cwd PATH [--model M] [--restricted | --permission-mode default|plan|bypassPermissions]",
  "  [--sandbox read-only|workspace-write|danger-full-access --approval on-request|untrusted|never] [--env NAME[=literal:VALUE]]",
  "  Headless workers bypass tool prompts by default. Use --restricted for standard harness permissions.",
  "tt supervisor pause|resume|stop|remove <worker>",
  "tt supervisor restart <worker> [--fresh]",
  "tt supervisor approvals [show <approval-id>]",
  "tt supervisor run | install [--print] | uninstall [--print] | migrate | logs [--lines N]"
].join("\n");

export class SupervisorCommandError extends Error {}

/** Said wherever a restricted worker is added, so nobody expects it to stop and ask. */
export const RESTRICTED_WORKER_NOTE =
  "Restricted: anything this harness would ask about is refused, not prompted. It can only do what its own settings already allow.";

const WORKER_ID = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const KNOWN_ACTIONS = new Set(["status", "approvals", "logs", "gc", "add", "pause", "resume", "stop", "restart", "remove",
  "run", "install", "uninstall", "migrate"]);
const ALLOWED_OPTIONS: Record<string, ReadonlySet<string>> = {
  status: new Set(["json", "text", "agent"]),
  approvals: new Set(["json", "text", "agent"]),
  logs: new Set(["json", "text", "agent", "lines"]),
  gc: new Set(["json", "text", "agent", "dry-run"]),
  add: new Set(["json", "text", "harness", "cwd", "model", "restricted", "permission-mode", "sandbox", "approval", "env", "resume"]),
  pause: new Set(["json", "text"]),
  resume: new Set(["json", "text"]),
  stop: new Set(["json", "text"]),
  remove: new Set(["json", "text"]),
  restart: new Set(["json", "text", "fresh"]),
  run: new Set(["json", "text"]),
  install: new Set(["json", "text", "print"]),
  uninstall: new Set(["json", "text", "print"]),
  migrate: new Set(["json", "text"])
};
/** Removed with the human gate: a headless worker's prompts are denied at once, and nothing is left to decide. */
const REMOVED_ACTIONS = new Set(["approve", "deny", "interrupt", "reconcile"]);

export interface SupervisorCommandOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  program?: string[];
  launchctl?: LaunchctlRunner;
  liveness?: ProcessLivenessReader;
  inspector?: ProcessInspector;
  sleep?: (ms: number) => void;
  startupWaitMs?: number;
}

function fail(message: string): never {
  throw new SupervisorCommandError(message);
}

function openStore(stateDir: string): SupervisorStore {
  return new SupervisorStore(supervisorPaths(stateDir).database);
}

function workerArg(parsed: ParsedCommand): string {
  const worker = parsed.positionals[1];
  if (!worker) fail("Name the worker.");
  return worker;
}

export function defaultWorkerPermissions(harness: Harness, { restricted = false } = {}): WorkerPermissions {
  if (harness === "codex") {
    return restricted ? { harness, sandbox: "workspace-write", approval: "on-request" }
      : { harness, sandbox: "danger-full-access", approval: "never" };
  }
  return { harness, mode: restricted ? "default" : "bypassPermissions" };
}

function parsePermissions(parsed: ParsedCommand, harness: Harness): WorkerPermissions {
  for (const option of ["permission-mode", "sandbox", "approval"]) {
    if (hasOption(parsed, option) && !getStringOption(parsed, option)) fail(`--${option} needs a value.`);
  }
  const requestedMode = getStringOption(parsed, "permission-mode");
  const sandbox = getStringOption(parsed, "sandbox");
  const approval = getStringOption(parsed, "approval");
  const restricted = hasOption(parsed, "restricted");
  if (restricted && (requestedMode !== undefined || sandbox !== undefined || approval !== undefined)) {
    fail("--restricted cannot be combined with explicit permission options.");
  }
  if (requestedMode === undefined && sandbox === undefined && approval === undefined) {
    return defaultWorkerPermissions(harness, { restricted });
  }
  const mode = requestedMode;
  if (harness === "claude") {
    if (sandbox || approval) fail("--sandbox and --approval are Codex settings.");
    if (mode !== undefined && mode !== "default" && mode !== "plan" && mode !== "bypassPermissions") {
      fail("--permission-mode must be default, plan or bypassPermissions.");
    }
    return { harness, mode: mode ?? "bypassPermissions" };
  }
  if (harness === "codex") {
    if (mode && (sandbox || approval)) fail("Choose --permission-mode or the --sandbox and --approval pair.");
    if (!sandbox && !approval) {
      if (mode === "default" || mode === "bypassPermissions") {
        return defaultWorkerPermissions(harness, { restricted: mode === "default" });
      }
      fail("A Codex worker takes --permission-mode default or bypassPermissions.");
    }
    if (sandbox !== "read-only" && sandbox !== "workspace-write" && sandbox !== "danger-full-access") {
      fail("A Codex worker needs --sandbox read-only, workspace-write or danger-full-access.");
    }
    if (approval !== "on-request" && approval !== "untrusted" && approval !== "never") {
      fail("A Codex worker needs --approval on-request, untrusted or never.");
    }
    return { harness, sandbox, approval };
  }
  if (harness === "antigravity" || harness === "opencode") {
    if (sandbox || approval) fail("--sandbox and --approval are Codex settings.");
    if (mode !== undefined && mode !== "default" && mode !== "bypassPermissions") {
      fail(`A ${harness} worker needs --permission-mode default or bypassPermissions.`);
    }
    return { harness, mode: mode ?? "bypassPermissions" };
  }
  if (sandbox || approval) fail("--sandbox and --approval are Codex settings.");
  if (mode !== undefined && mode !== "default" && mode !== "bypassPermissions") {
    fail("A Grok worker takes --permission-mode default or bypassPermissions.");
  }
  return { harness, mode: mode ?? "bypassPermissions" };
}

/** NAME passes the supervisor's own value through; a literal value is named explicitly and is never a secret. */
export function parseEnvReference(raw: string): EnvReference {
  const [name, source] = raw.split(/=(.*)/s, 2);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${name} is not an environment variable name.`);
  if (name.startsWith("TT_SUPERVISOR_")) fail(`${name} is set by the supervisor.`);
  if (isModelCredential(name)) fail(MODEL_CREDENTIAL_MESSAGE(name));
  if (source === undefined) return { name, from: "inherit" };
  if (source.startsWith("literal:")) return { name, from: "literal", value: source.slice(8) };
  fail(`--env ${name} takes literal:VALUE (only for values that are not secret).`);
}

function describeStatus(store: SupervisorStore) {
  return {
    workers: readSupervisorWorkers(store.db).map(({ generation_process_started_at: _startedAt, ...worker }) => worker),
    recent_requests: store.recentApprovals().map((approval) => ({ approval_id: approval.approval_id, worker_id: approval.worker_id,
      generation: approval.generation, tool: approval.tool, summary: approval.summary, status: approval.status,
      requested_at: approval.requested_at }))
  };
}

function cliEntry(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
}

function currentSupervisorProgram(): string[] {
  return supervisorProgram({
    standalone: isStandalone(),
    execPath: process.execPath,
    cliEntry: cliEntry(),
    releaseRoot: isStandalone() && isInstalledRelease() ? standaloneRoot() : null
  });
}

/**
 * Installs and starts the macOS user agent for this data directory's prepared
 * root, as tt supervisor install does. Returns the plist path.
 */
export function installSupervisorService(dataDir: string, root: SupervisorRoot,
  options: Omit<InstallLaunchAgentOptions, "program" | "dataDir" | "logPath" | "stateBase"> & { program?: string[] } = {}): string {
  const program = options.program ?? currentSupervisorProgram();
  // The agent resolves the very root installed here, whatever its HOME or default base would be.
  return installLaunchAgent({ program, dataDir, logPath: supervisorPaths(root.dir).launchdLog,
    stateBase: path.dirname(root.dir), searchPath: process.env.PATH, ...options });
}

interface DaemonSummary {
  pid: number | null;
  program: string | null;
  program_args: string[] | null;
  data_dir: string | null;
  state_dir: string | null;
}

function countActiveWorkersInDb(databasePath: string): number {
  if (!fs.existsSync(databasePath)) return 0;
  try {
    const db = openSqlite(databasePath, { readonly: true, timeout: 1_000 });
    try {
      const row = db.prepare<[], { n: number }>(`
        SELECT COUNT(DISTINCT w.worker_id) AS n
        FROM workers w
        LEFT JOIN generations g ON g.worker_id = w.worker_id AND g.ended_at IS NULL
        WHERE w.desired = 'running' OR g.generation IS NOT NULL
      `).get();
      return row?.n ?? 0;
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}

function resolvePlistRoot(plist: ParsedLaunchAgentPlist): SupervisorRoot | null {
  if (!plist.dataDir) return null;
  try {
    const env = plist.stateBase
      ? { ...process.env, TT_SUPERVISOR_STATE_DIR: plist.stateBase }
      : process.env;
    return supervisorRootFor(plist.dataDir, env);
  } catch {
    return null;
  }
}

function inspectRunningDaemon(
  root: SupervisorRoot,
  existing: { parsed: ParsedLaunchAgentPlist } | null,
  options: SupervisorCommandOptions
): {
  running: (DaemonSummary & { process_started_at: string | null }) | null;
  loaded: boolean;
  workersToRestart: number;
} {
  const platform = options.platform ?? process.platform;
  const liveness = options.liveness ?? systemProcessLiveness();
  const inspector = options.inspector ?? createSystemProcessInspector({ cacheTtlMs: 0 });
  const runtime = platform === "darwin" || options.launchctl
    ? readLaunchAgentRuntime(options.launchctl)
    : { loaded: false, pid: null, program: null };

  const candidates: Array<{ root: SupervisorRoot; fromPlist: boolean }> = [];
  const plistRoot = existing ? resolvePlistRoot(existing.parsed) : null;
  if (plistRoot) candidates.push({ root: plistRoot, fromPlist: true });
  if (!plistRoot || plistRoot.dir !== root.dir) candidates.push({ root, fromPlist: false });

  let running: (DaemonSummary & { process_started_at: string | null }) | null = null;
  let runningDb: string | null = null;
  for (const candidate of candidates) {
    const candidatePaths = supervisorPaths(candidate.root.dir);
    const owner = readSupervisorOwnerLock(candidatePaths.lock);
    if (owner !== "missing" && owner !== "unknown" && liveness(owner.pid, owner.process_started_at) === "alive") {
      const inspected = inspector.inspect(owner.pid);
      const programArgs = candidate.fromPlist && existing?.parsed.program.length ? existing.parsed.program : null;
      running = {
        pid: owner.pid,
        process_started_at: owner.process_started_at,
        program: inspected?.command?.trim() || (programArgs ? programArgs.join(" ") : null) || runtime.program,
        program_args: programArgs,
        data_dir: candidate.root.dataDir,
        state_dir: candidate.root.dir
      };
      runningDb = candidatePaths.database;
      break;
    }
  }

  if (!running && runtime.loaded && runtime.pid !== null) {
    const inspected = inspector.inspect(runtime.pid);
    const programArgs = existing?.parsed.program.length ? existing.parsed.program : null;
    running = {
      pid: runtime.pid,
      process_started_at: inspected?.startTime?.trim() ?? null,
      program: inspected?.command?.trim() || (programArgs ? programArgs.join(" ") : null) || runtime.program,
      program_args: programArgs,
      data_dir: existing?.parsed.dataDir ?? null,
      state_dir: plistRoot?.dir ?? null
    };
    runningDb = plistRoot ? supervisorPaths(plistRoot.dir).database : supervisorPaths(root.dir).database;
  }

  const workersToRestart = running && runningDb
    ? countActiveWorkersInDb(runningDb)
    : runtime.loaded && plistRoot
      ? countActiveWorkersInDb(supervisorPaths(plistRoot.dir).database)
      : 0;

  return { running, loaded: runtime.loaded, workersToRestart };
}

function waitForStartedDaemon(
  root: SupervisorRoot,
  previous: { pid: number | null; process_started_at: string | null } | null,
  program: string[],
  options: SupervisorCommandOptions
): DaemonSummary {
  const paths = supervisorPaths(root.dir);
  const liveness = options.liveness ?? systemProcessLiveness();
  const inspector = options.inspector ?? createSystemProcessInspector({ cacheTtlMs: 0 });
  const sleep = options.sleep ?? defaultSleepSync;
  const waitMs = options.startupWaitMs ?? (options.launchctl ? 0 : 2_500);
  const deadline = Date.now() + Math.max(0, waitMs);
  const fallbackProgram = program.join(" ");

  for (;;) {
    const owner = readSupervisorOwnerLock(paths.lock);
    if (owner !== "missing" && owner !== "unknown") {
      const isSameAsPrevious = previous !== null && previous.pid === owner.pid &&
        (previous.process_started_at === null || previous.process_started_at.trim() === owner.process_started_at.trim());
      if (!isSameAsPrevious && liveness(owner.pid, owner.process_started_at) === "alive") {
        const inspected = inspector.inspect(owner.pid);
        return {
          pid: owner.pid,
          program: inspected?.command?.trim() || fallbackProgram,
          program_args: program,
          data_dir: root.dataDir,
          state_dir: root.dir
        };
      }
    }
    const runtime = readLaunchAgentRuntime(options.launchctl);
    if (runtime.loaded && runtime.pid !== null && runtime.pid !== previous?.pid) {
      const inspected = inspector.inspect(runtime.pid);
      return {
        pid: runtime.pid,
        program: inspected?.command?.trim() || fallbackProgram,
        program_args: program,
        data_dir: root.dataDir,
        state_dir: root.dir
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        pid: null,
        program: fallbackProgram,
        program_args: program,
        data_dir: root.dataDir,
        state_dir: root.dir
      };
    }
    sleep(Math.min(100, remaining));
  }
}

function formatDaemon(daemon: DaemonSummary | null): string {
  if (!daemon) return "not running";
  const program = daemon.program ?? daemon.program_args?.join(" ") ?? "unknown program";
  return daemon.pid !== null ? `pid ${daemon.pid} (${program})` : `starting (${program})`;
}

function stripStartTime(daemon: (DaemonSummary & { process_started_at: string | null }) | null): DaemonSummary | null {
  if (!daemon) return null;
  const { process_started_at: _startedAt, ...summary } = daemon;
  return summary;
}

function previewMembershipGc(dataDir: string, paths: ReturnType<typeof supervisorPaths>) {
  const empty = { workers: [], guardians: [] };
  const dbPath = resolveDatabasePath({ dataDir });
  if (!fs.existsSync(dbPath) || !fs.existsSync(paths.database) || readSupervisorDaemonStatus(paths.lock) !== "running") return empty;
  const rooms = openSqlite(dbPath, { readonly: true, timeout: 1_000 });
  try {
    if (!rooms.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'managed_room_memberships'").get()) return empty;
    const supervisor = openSqlite(paths.database, { readonly: true, timeout: 1_000 });
    try {
      const generations = supervisor.prepare<[], GenerationRow & { desired: string; restart_next: number; desired_version: number }>(`
        SELECT g.*, w.desired, w.restart_next, w.desired_version FROM generations g JOIN workers w ON w.worker_id = g.worker_id
        WHERE g.ended_at IS NULL ORDER BY g.worker_id`).all();
      const host = os.hostname();
      const liveness = systemProcessLiveness();
      const inspector = createSystemProcessInspector({ cacheTtlMs: 0 });
      const targetOf = (generation: typeof generations[number]) => {
        if (generation.desired !== "running" || generation.restart_next) return null;
        const target = findWorkerGcTarget(rooms, host, paths.socket, generation, new Date(), generation.desired_version);
        return target && liveness(target.pid, target.process_started_at) === "alive" ? target : null;
      };
      // A shared host is listed only when every live generation on it is a target.
      const workers = generations.flatMap(generation => {
        const target = targetOf(generation);
        if (!target || sharedHostBlocks(generations, generation, peer => targetOf(peer) !== null)) return [];
        return [target];
      });
      const guardians = listReleasedManagedGuards(rooms, host, paths.socket).filter(guard => {
        const current = inspector.inspect(guard.pid);
        return current?.ppid === 1 && current.startTime?.trim() === guard.process_started_at;
      });
      return { workers, guardians };
    } finally { supervisor.close(); }
  } finally { rooms.close(); }
}

export async function handleSupervisorCommand(parsed: ParsedCommand, options: SupervisorCommandOptions = {}): Promise<void> {
  const dataDir = resolveDataDir();
  const action = parsed.positionals[0] ?? "status";
  const actor = deriveCliIdentity(parsed).agent_id;
  const now = () => new Date().toISOString();
  // Unknown and removed actions refuse before anything is resolved or created.
  if (REMOVED_ACTIONS.has(action)) {
    fail(`tt supervisor ${action} was removed: a supervised worker's permission prompts are denied at once, ` +
      "so nothing waits on a decision. See `tt supervisor approvals` for what was denied.");
  }
  if (!KNOWN_ACTIONS.has(action)) fail(`Unknown supervisor action ${action}.\n${SUPERVISOR_USAGE}`);
  if (!["status", "approvals", "logs", "gc"].includes(action) && getStringOption(parsed, "agent")) {
    fail(`Change the supervisor (${action}) does not accept --agent.`);
  }
  const allowed = ALLOWED_OPTIONS[action];
  for (const key of parsed.options.keys()) {
    if (!allowed.has(key)) {
      fail(`Unknown option --${key} for tt supervisor ${action}.\n${SUPERVISOR_USAGE}`);
    }
  }
  if ((action === "install" || action === "uninstall") && parsed.positionals.length !== 1) {
    fail(`tt supervisor ${action} does not take positional arguments.`);
  }
  // Reading never creates state; writing prepares the protected root, and both
  // refuse while older state in the data directory still waits to move.
  const preview = (action === "install" || action === "uninstall") && hasOption(parsed, "print");
  const readOnly = ["status", "approvals", "logs", "gc"].includes(action) || preview;
  const state = inspectSupervisorState(dataDir);
  if (readOnly && (state.kind === "legacy" || state.kind === "migrating")) {
    fail(`Supervisor state in ${state.root.dataDir} must move to ${state.root.dir} first: run \`tt supervisor migrate\`.`);
  }
  const root = readOnly || action === "migrate" || action === "uninstall" ? state.root : prepareSupervisorRoot(dataDir);
  const paths = supervisorPaths(root.dir);

  if (action === "gc") {
    if (!hasOption(parsed, "dry-run") || parsed.positionals.length !== 1) fail("Use tt supervisor gc --dry-run to preview automatic cleanup.");
    const result = previewMembershipGc(dataDir, paths);
    printResult(parsed, result, () => [
      ...result.workers.map(target => `${target.worker_id}#${target.generation} (pid ${target.pid}) · ${target.reason}`),
      ...result.guardians.map(guard => `Guardian for ${guard.agent_id} (pid ${guard.pid}) · lease ended`)
    ].join("\n") || "No eligible worker or orphaned guardian.");
    return;
  }
  if (action === "run") {
    await runSupervisor({ dataDir, adapters: builtinAdapters(), log: createFileLog(paths.log) });
    return;
  }
  if (action === "install") {
    const program = options.program ?? currentSupervisorProgram();
    const stateBase = path.dirname(root.dir);
    const searchPath = process.env.PATH;
    const plistPath = launchAgentPath(options.homeDir);
    const existing = readInstalledLaunchAgent(options.homeDir);
    const before = inspectRunningDaemon(root, existing, options);
    if (preview) {
      const plist = launchAgentPlist({ program, dataDir, logPath: paths.launchdLog, stateBase, searchPath });
      const result = {
        status: "preview" as const,
        action: "install" as const,
        plist_path: plistPath,
        plist,
        program,
        data_dir: dataDir,
        state_dir: root.dir,
        state_base: stateBase,
        path: searchPath ?? null,
        log: paths.launchdLog,
        daemon_log: paths.log,
        existing_plist: existing ? {
          program: existing.parsed.program,
          data_dir: existing.parsed.dataDir,
          state_base: existing.parsed.stateBase,
          path: existing.parsed.searchPath
        } : null,
        running_daemon: stripStartTime(before.running),
        workers_to_restart: before.workersToRestart
      };
      printResult(parsed, result, () => [
        "Supervisor install preview (nothing was written or restarted):",
        `  Plist:     ${result.plist_path}`,
        `  Program:   ${result.program.join(" ")}`,
        `  Data dir:  ${result.data_dir}`,
        `  State dir: ${result.state_dir}`,
        `  PATH:      ${result.path ?? "(unset)"}`,
        `  Running:   ${formatDaemon(result.running_daemon)}`,
        `  Workers:   ${result.workers_to_restart} ${result.workers_to_restart === 1 ? "worker" : "workers"} would restart`,
        "",
        result.plist.trimEnd()
      ].join("\n"));
      return;
    }
    const file = installSupervisorService(dataDir, root, {
      program,
      launchctl: options.launchctl,
      homeDir: options.homeDir,
      sleep: options.sleep
    });
    const current = waitForStartedDaemon(root, before.running, program, options);
    const previous = stripStartTime(before.running);
    const result = {
      status: "installed" as const,
      plist: file,
      log: paths.log,
      launchd_log: paths.launchdLog,
      program,
      data_dir: dataDir,
      state_dir: root.dir,
      previous,
      current,
      workers_restarting: before.workersToRestart
    };
    printResult(parsed, result, () => {
      const workersNote = before.workersToRestart > 0
        ? ` (${before.workersToRestart} ${before.workersToRestart === 1 ? "worker" : "workers"} restarting)`
        : "";
      return previous
        ? `Installed ${file}; restarted supervisor (${formatDaemon(previous)} -> ${formatDaemon(current)})${workersNote}.`
        : `Installed ${file}; started supervisor (${formatDaemon(current)}).`;
    });
    return;
  }
  if (action === "migrate") {
    // launchd would restart a daemon on the old paths, so its agent goes first.
    if (fs.existsSync(launchAgentPath(options.homeDir))) fail("Run `tt supervisor uninstall` first; install again after migrating.");
    const startedAt = getCurrentProcessStartedAt();
    if (!startedAt?.trim()) fail("Can't read this process's start time, so it can't hold the supervisor's locks.");
    const liveness = systemProcessLiveness();
    const result = migrateSupervisorState(dataDir, { liveness,
      acquireLock: (lock) => acquireOwnerLock(lock, { pid: process.pid, process_started_at: startedAt }, liveness) });
    printResult(parsed, result, () => result.status === "migrated"
      ? `Moved the supervisor's state to ${result.root}; the old files are kept in ${result.retired}.`
      : `Nothing to migrate; the supervisor's state is in ${result.root}.`);
    return;
  }
  if (action === "uninstall") {
    const plistPath = launchAgentPath(options.homeDir);
    const existing = readInstalledLaunchAgent(options.homeDir);
    if (preview) {
      const before = inspectRunningDaemon(root, existing, options);
      const result = {
        status: "preview" as const,
        action: "uninstall" as const,
        plist_path: plistPath,
        installed: Boolean(existing || before.loaded),
        loaded: before.loaded,
        existing_plist: existing ? {
          program: existing.parsed.program,
          data_dir: existing.parsed.dataDir,
          state_base: existing.parsed.stateBase,
          path: existing.parsed.searchPath
        } : null,
        running_daemon: stripStartTime(before.running),
        workers_to_stop: before.workersToRestart
      };
      printResult(parsed, result, () => [
        "Supervisor uninstall preview (nothing was stopped or removed):",
        `  Plist:     ${result.plist_path}${result.installed ? "" : " (not installed)"}`,
        `  Loaded:    ${result.loaded ? "yes" : "no"}`,
        ...(result.existing_plist?.program.length ? [`  Program:   ${result.existing_plist.program.join(" ")}`] : []),
        `  Running:   ${formatDaemon(result.running_daemon)}`,
        `  Workers:   ${result.workers_to_stop} ${result.workers_to_stop === 1 ? "worker" : "workers"} would stop`
      ].join("\n"));
      return;
    }
    const removed = uninstallLaunchAgent({ homeDir: options.homeDir, launchctl: options.launchctl });
    printResult(parsed, { status: removed ? "uninstalled" : "not_installed", plist: plistPath },
      () => removed ? "Uninstalled the supervisor's user agent." : "The supervisor's user agent was not installed.");
    return;
  }
  if (action === "logs") {
    const lines = Number(getStringOption(parsed, "lines") ?? "50");
    const text = fs.existsSync(paths.log) ? fs.readFileSync(paths.log, "utf8").trimEnd().split("\n").slice(-Math.max(1, lines)).join("\n") : "";
    printResult(parsed, { log: paths.log, lines: text ? text.split("\n") : [] }, () => text || `No log yet at ${paths.log}.`);
    return;
  }
  if (state.kind === "none" && readOnly) {
    // No supervisor state yet: an empty answer, without creating any.
    if (action === "approvals" && parsed.positionals[1] === "show") fail("No such request.");
    const empty = { daemon: "stopped", workers: [], recent_requests: [] };
    printResult(parsed, action === "approvals" ? { recent_requests: [] } : empty,
      () => action === "approvals" ? "No permission requests." : "No workers.");
    return;
  }
  const store = openStore(root.dir);
  try {
    if (action === "approvals" && parsed.positionals[1] === "show") {
      // The whole request, read-only: what the worker asked for.
      const approval = store.approval(parsed.positionals[2] ?? "");
      if (!approval) fail("No such request. Run `tt supervisor approvals` for the recent ones.");
      printResult(parsed, { approval_id: approval.approval_id, worker_id: approval.worker_id, generation: approval.generation,
        tool: approval.tool, summary: approval.summary, status: approval.status, requested_at: approval.requested_at,
        detail_sha256: approval.detail_sha256, detail: approval.detail },
      () => [`${approval.approval_id}  ${approval.worker_id}#${approval.generation}  ${displayText(approval.tool, 80)}  ${approval.status}`,
        `sha256 ${approval.detail_sha256}`, safeDetail(approval.detail) || "(recorded before full detail was kept)"].join("\n"));
      return;
    }
    if (action === "status" || action === "approvals") {
      const status = describeStatus(store);
      const result = action === "approvals" ? { recent_requests: status.recent_requests }
        : { daemon: readSupervisorDaemonStatus(paths.lock), ...status };
      printResult(parsed, result, () => action === "approvals"
        ? (status.recent_requests.map((a) => `${a.approval_id}  ${a.worker_id}#${a.generation}  ${a.status}  ${displayText(a.tool, 80)}: ${displayText(a.summary, 500)}`)
          .join("\n") || "No permission requests.")
        : (status.workers.map((w) => `${w.worker_id}  ${w.harness}  ${w.desired}${w.hold_reason ? ` (held: ${w.hold_reason})` : ""}  ` +
            `${w.generation ? `#${w.generation.generation} ${w.generation.state}` : "never started"}${w.stop_reason ? ` · ${w.stop_reason}` : ""}` +
            `${w.unrestricted ? " · unrestricted" : ""}${w.start_remedy ? ` · ${[w.start_error, w.start_remedy].filter(Boolean).join(" ")}` : ""}` +
            `${w.queued_inputs ? `  ${w.queued_inputs} queued` : ""}` +
            `${w.uncertain_inputs ? `  ${w.uncertain_inputs} uncertain` : ""}` +
            `${w.denied_requests ? `  ${w.denied_requests} denied` : ""}`).join("\n") || "No workers."));
      return;
    }
    if (action === "add") {
      const workerId = workerArg(parsed);
      if (!WORKER_ID.test(workerId)) fail("A worker name is lowercase letters, digits, '.', '_' or '-', up to 48 characters.");
      if (store.worker(workerId)) fail(`Worker ${workerId} already exists.`);
      const name = getStringOption(parsed, "harness");
      const harness = name === "agy" ? "antigravity" : name;
      if (harness !== "claude" && harness !== "codex" && harness !== "grok" && harness !== "antigravity" && harness !== "opencode") fail("--harness must be claude, codex, grok, agy or opencode.");
      if (harness === "antigravity" && getStringOption(parsed, "model")) fail("Set the model in Antigravity settings.");
      const model = getStringOption(parsed, "model");
      if (harness === "opencode" && hasOption(parsed, "model")) {
        if (!model) fail("--model needs a value.");
        parseOpenCodeModelRef(model);
      }
      const cwd = getStringOption(parsed, "cwd");
      if (!cwd || !path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) fail("--cwd must be an existing absolute directory.");
      // An existing native session is never imported: nothing here can prove
      // it isn't running elsewhere. A worker resumes only sessions it started.
      if (getStringOption(parsed, "resume")) fail("--resume is not supported: a worker resumes only sessions it started itself.");
      const env = getStringOptions(parsed, "env").map(parseEnvReference);
      if (process.env.PATH && !env.some(ref => ref.name === "PATH")) {
        env.push({ name: "PATH", from: "literal", value: process.env.PATH });
      }
      const spec: WorkerSpec = { worker_id: workerId, harness, cwd, permissions: parsePermissions(parsed, harness),
        ...(model ? { model } : {}),
        env };
      preflightWorkerExecutable(spec);
      const row = store.addWorker(spec, actor, now());
      const unrestricted = hasUnrestrictedPermissions(spec.permissions);
      printResult(parsed, { status: "added", worker: row.worker_id, desired: row.desired,
        ...(unrestricted ? { unrestricted: true } : {}) },
        () => `Added ${row.worker_id}; the supervisor starts it on its next tick.` +
          (unrestricted ? " It auto-approves tools with your account's access." : ` ${RESTRICTED_WORKER_NOTE}`));
      return;
    }
    if (action === "pause" || action === "resume" || action === "stop") {
      const row = store.setDesired(workerArg(parsed), action === "pause" ? "paused" : action === "stop" ? "stopped" : "running",
        actor, now(), action === "resume");
      printResult(parsed, { worker: row.worker_id, desired: row.desired, desired_version: row.desired_version },
        () => `${row.worker_id} is now ${row.desired}.`);
      return;
    }
    if (action === "restart") {
      const row = store.requestRestart(workerArg(parsed), hasOption(parsed, "fresh"), actor, now());
      printResult(parsed, { worker: row.worker_id, desired_version: row.desired_version, fresh: hasOption(parsed, "fresh") },
        () => `${row.worker_id} restarts on the next tick${hasOption(parsed, "fresh") ? " in a new conversation" : ""}.`);
      return;
    }
    if (action === "remove") {
      const workerId = workerArg(parsed);
      const worker = store.worker(workerId);
      if (!worker) fail(`No worker named ${workerId}.`);
      if (worker.desired !== "stopped" || store.liveGenerations().some((row) => row.worker_id === workerId)) {
        fail(`Stop ${workerId} first; a worker is removed only when nothing of it runs.`);
      }
      store.transaction(() => {
        store.db.prepare("DELETE FROM workers WHERE worker_id = ?").run(workerId);
        store.audit(now(), actor, "remove", workerId);
      });
      printResult(parsed, { status: "removed", worker: workerId }, () => `Removed ${workerId}.`);
      return;
    }
    fail(`Unknown supervisor action ${action}.\n${SUPERVISOR_USAGE}`);
  } finally {
    store.close();
  }
}
