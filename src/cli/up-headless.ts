import { confirmCliHeadlessAccess } from "./headless-access.js";
import type { ApprovalPrompter } from "../keeper-approval.js";
import { approveKeeperAfterLaunch } from "./keeper-approval.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDataDir } from "../config.js";
import { DEFAULT_AGENT_PAIR, readLaunchDefaults, resolveAgentChoice } from "../launch-defaults.js";
import { acquireLaunchLock } from "../launch-record.js";
import type { RoomMember } from "../types.js";
import { resolveContextPath } from "../path-resolution.js";
import { findOccupiedSeat, readSeatSnapshot, roomResolver, seatRoster, workerBelongsToRoom } from "../seat-census.js";
import { resolvePrimarySkillTargetPath } from "../skill-install.js";
import { resolveOpenCodeV2Executable } from "../server/adapters/opencode-gate.js";
import type { WorkerSpec } from "../server/adapter.js";
import type { ProcessLivenessReader } from "../server/daemon.js";
import { LAUNCHD_LABEL, launchAgentPath, systemLaunchctl, type LaunchctlRunner } from "../server/launchd.js";
import { inspectServerState, prepareServerRoot, type ServerRoot } from "../server/root.js";
import { serverPaths } from "../server/run.js";
import {
  readServerDaemonStatus,
  readServerWorkers,
  type ServerDaemonStatus,
  type ServerWorkerStatus
} from "../server/snapshot.js";
import { ServerStore, type HoldReason } from "../server/state.js";
import {
  findOnPath,
  installedLaunchAgents,
  launchUnavailableReason,
  parseLaunchAgents,
  type LaunchAgent
} from "../workspace-launch.js";
import { holdRemedy, isAuthHold } from "../server/hold-remedy.js";
import type { DerivedIdentity } from "../identity.js";
import { deriveCliIdentity } from "./identity.js";
import { printResult } from "./output.js";
import { getStringOption, hasOption, type ParsedCommand } from "./parser.js";
import type { Runtime } from "./runtime.js";
import { roomShortName } from "./room-selector.js";
import { pickDeepestRoom } from "./session.js";
import { defaultWorkerPermissions, installServerService, RESTRICTED_WORKER_NOTE } from "./server-commands.js";

// tt up --headless: one supervised worker per agent in a directory, plus the
// server itself when none runs. Workers join the room their directory
// resolves to, exactly as tt server add workers do.

/** Flags that only mean something for panes; a headless launch refuses them rather than ignoring them. */
const PANE_ONLY_FLAGS = ["in", "new-tab", "new-workspace", "save", "choose", "room", "timeout"];
const PREFIX = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export interface HeadlessUpOptions {
  approvalPrompter?: ApprovalPrompter;
  confirmFullAccess?: (dataDir: string) => void | Promise<void>;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  launchctl?: LaunchctlRunner;
  liveness?: ProcessLivenessReader;
  caller?: DerivedIdentity;
  /** Replaces installing the macOS user agent (tests); returns the plist path. */
  installService?: (dataDir: string, root: ServerRoot, options: { searchPath?: string; replace: false }) => string;
}

export interface HeadlessWorker {
  agent: LaunchAgent;
  worker: string;
  action: "add" | "added" | "exists" | "restart" | "restart_queued";
  /** The worker's own stored permissions; an existing worker keeps whatever it was added with. */
  unrestricted: boolean;
  /** For an existing worker: what the server last recorded. */
  desired?: string;
  hold_reason?: HoldReason | null;
}

export type HeadlessService =
  | { state: "running" }
  | { state: "starting"; plist: string }
  | { state: "unknown"; remedy: string }
  | { state: "installed"; plist: string }
  | { state: "would_install"; plist: string }
  | { state: "not_started"; detail: string; remedy: string };

export interface HeadlessUpResult {
  status: "started" | "nothing_to_add" | "preview";
  canonical_path: string;
  room: string;
  room_path: string;
  /** The permissions newly added workers get. */
  new_workers: "unrestricted" | "restricted";
  workers: HeadlessWorker[];
  skipped: string[];
  service: HeadlessService;
  next_steps: string[];
}

export function agentLabel(agent: LaunchAgent): string {
  return agent === "antigravity" ? "agy" : agent;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A worker-name prefix from the room's short name: lowercase, worker-id safe, never empty. */
export function headlessPrefix(roomName: string): string {
  const slug = roomName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40).replace(/-+$/, "");
  return slug || "room";
}

function chooseHeadlessWorkerName(
  prefix: string,
  canonicalPath: string,
  agent: LaunchAgent,
  takenIds: ReadonlySet<string>
): string | null {
  const label = agentLabel(agent);
  const base = `${prefix}-${label}`.slice(0, 48).replace(/-+$/, "");
  if (!takenIds.has(base)) return base;
  const hash = createHash("sha256").update(canonicalPath).digest("hex").slice(0, 6);
  const maxPrefix = Math.max(1, 48 - label.length - hash.length - 2);
  const disambiguated = `${prefix.slice(0, maxPrefix).replace(/-+$/, "") || "room"}-${label}-${hash}`;
  return takenIds.has(disambiguated) ? null : disambiguated;
}

export function realDirectory(dir: string): string {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

function unescapeXml(value: string): string {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

type InstalledService =
  | { kind: "absent" }
  | { kind: "unreadable" }
  | { kind: "serves"; dataDir: string; stateBase: string | null; searchPath: string | null };

function plistValue(plist: string, key: string): string | null {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist);
  return match ? unescapeXml(match[1]) : null;
}

/** Which data directory, server state folder, and PATH the installed user agent serves, read from its plist. */
function installedService(homeDir?: string): InstalledService {
  let plist: string;
  try {
    plist = fs.readFileSync(launchAgentPath(homeDir), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
  const dataDir = plistValue(plist, "TALKING_STICK_DATA_DIR");
  return dataDir === null
    ? { kind: "unreadable" }
    : {
      kind: "serves",
      dataDir,
      stateBase: plistValue(plist, "TT_SERVER_STATE_DIR"),
      searchPath: plistValue(plist, "PATH")
    };
}

/**
 * The PATH workers and the user agent run with. A desktop app's shell often
 * lacks the terminal's PATH, so when tt itself isn't on it, the folder of the
 * standard install (or of this executable) goes first; workers need tt.
 */
export function workerSearchPath(env: NodeJS.ProcessEnv, homeDir: string | undefined, platform: NodeJS.Platform): string | undefined {
  if (findOnPath("tt", env, platform)) return env.PATH;
  const candidates = [path.join(homeDir ?? os.homedir(), ".local", "bin"), path.dirname(process.execPath)];
  const dir = candidates.find((candidate) => findOnPath("tt", { PATH: candidate }, platform));
  return dir ? [dir, env.PATH].filter(Boolean).join(path.delimiter) : env.PATH;
}

/** Combines two PATH strings, preserving order and deduplicating entries. */
export function mergeSearchPaths(primary: string | undefined, secondary: string | undefined): string | undefined {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const raw of [primary, secondary]) {
    if (!raw) continue;
    for (const entry of raw.split(path.delimiter)) {
      if (!entry || seen.has(entry)) continue;
      seen.add(entry);
      entries.push(entry);
    }
  }
  return entries.length > 0 ? entries.join(path.delimiter) : undefined;
}

export function matchingServiceSearchPath(
  dataDir: string,
  root: ServerRoot,
  platform: NodeJS.Platform,
  homeDir: string | undefined
): string | undefined {
  if (platform !== "darwin") return undefined;
  const installed = installedService(homeDir);
  if (installed.kind !== "serves" || !installed.searchPath) return undefined;
  if (path.resolve(installed.dataDir) !== path.resolve(dataDir)) return undefined;
  if (installed.stateBase === null || path.resolve(installed.stateBase) !== path.resolve(path.dirname(root.dir))) {
    return undefined;
  }
  return installed.searchPath;
}

export function servicePathCoversAgent(
  agent: LaunchAgent,
  servicePath: string,
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: NodeJS.Platform
): boolean {
  const serviceEnv = { ...env, PATH: servicePath };
  if (!findOnPath("tt", serviceEnv, platform)) return false;
  if (agent === "opencode") {
    try {
      resolveOpenCodeV2Executable(serviceEnv);
      return true;
    } catch {
      return false;
    }
  }
  return launchUnavailableReason(agent, serviceEnv, homeDir, platform) === null;
}

/** Checks whether one harness can start headlessly on workerEnv, returning its OpenCode V2 path when applicable. */
export function checkHeadlessAgentAvailability(
  agent: LaunchAgent,
  workerEnv: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: NodeJS.Platform
): { ok: true; openCodeExecutable?: string } | { ok: false; reason: string } {
  if (agent === "opencode") {
    const skill = resolvePrimarySkillTargetPath("opencode", { homeDir });
    if (!fs.existsSync(path.join(skill, "SKILL.md"))) {
      return { ok: false, reason: "skill missing · tt install opencode" };
    }
    try {
      return { ok: true, openCodeExecutable: resolveOpenCodeV2Executable(workerEnv) };
    } catch {
      return { ok: false, reason: "OpenCode 2.4+ is required" };
    }
  }
  const reason = launchUnavailableReason(agent, workerEnv, homeDir, platform);
  return reason ? { ok: false, reason } : { ok: true };
}

function serviceLoaded(launchctl: LaunchctlRunner): boolean {
  try {
    launchctl(["print", `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * What to do about the server process. A live owner, or one whose state
 * can't be read, is left alone. On macOS a stopped server is installed as
 * the user agent only when nothing else holds that per-user label: an agent
 * for another data directory, one whose plist can't be read, or one that is
 * loaded and still starting (another launch may have just installed it) is
 * never booted out.
 */
export function planService(daemon: ServerDaemonStatus, dataDir: string, root: ServerRoot, platform: NodeJS.Platform,
  homeDir: string | undefined, launchctl: LaunchctlRunner): HeadlessService {
  const checkStatus = "Could not tell whether the server is running; check tt server status.";
  if (daemon === "running") return { state: "running" };
  if (daemon === "unknown") return { state: "unknown", remedy: checkStatus };
  if (platform !== "darwin") {
    return { state: "not_started", detail: "No server is running.",
      remedy: "Run tt server run in a terminal and leave it open; the workers start then." };
  }
  const plist = launchAgentPath(homeDir);
  const installed = installedService(homeDir);
  const stateBase = path.dirname(root.dir);
  if (installed.kind === "serves" && (path.resolve(installed.dataDir) !== path.resolve(dataDir) ||
      (installed.stateBase !== null && path.resolve(installed.stateBase) !== path.resolve(stateBase)))) {
    return { state: "not_started",
      detail: `The installed server user agent serves ${installed.dataDir}` +
        `${installed.stateBase ? ` with state in ${installed.stateBase}` : ""}, not ${dataDir} with state in ${stateBase}.`,
      remedy: "Run tt server run for this data directory, or tt server install to point the user agent here." };
  }
  const loaded = serviceLoaded(launchctl);
  // An agent from before the state folder was recorded can't be matched to these workers.
  if (installed.kind === "unreadable" || (installed.kind === "serves" && installed.stateBase === null) ||
      (installed.kind === "absent" && loaded)) {
    return { state: "unknown", remedy: `Something else holds the server's user agent (${plist}). ${checkStatus}` };
  }
  if (loaded) return { state: "starting", plist };
  return { state: "would_install", plist };
}

/** The worker roster; one that cannot be read refuses the launch as the preview does. */
function readRoster(store: ServerStore): ServerWorkerStatus[] {
  try {
    return readServerWorkers(store.db);
  } catch {
    throw new Error("Cannot tell which headless workers hold seats here. Server database is unreadable; see tt server status. Nothing was added.");
  }
}

/** One lock per user, since the user agent's label is per user whatever the data directory. */
function serviceLockDir(homeDir: string | undefined): string {
  return path.join(homeDir ?? os.homedir(), "Library", "Application Support", "talking-stick");
}

export interface RunHeadlessRoomInput {
  contextPath: string;
  requested?: LaunchAgent[];
  restricted: boolean;
  prefixOption?: string;
  preview: boolean;
  /** Skip calling ensureService / planService per room when orchestrating a set. */
  skipService?: boolean;
  /** Suppress the per-room keeper request; batch launches ask once for the whole set instead. */
  suppressKeeperApproval?: boolean;
  /** Disambiguate colliding default worker names with a path hash (used for saved sets). */
  disambiguateName?: boolean;
  /** Worker IDs already planned for earlier rooms in the same batch (so previews avoid duplicate names). */
  reservedWorkerNames?: Set<string>;
}

export interface RunHeadlessRoomOutcome {
  result: HeadlessUpResult;
  roomId?: string;
  approval?: Awaited<ReturnType<typeof approveKeeperAfterLaunch>>;
  searchPath?: string;
  root?: ServerRoot;
}

export async function runHeadlessRoom(
  runtime: Runtime,
  parsed: ParsedCommand,
  input: RunHeadlessRoomInput,
  options: HeadlessUpOptions = {}
): Promise<RunHeadlessRoomOutcome> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const launchctl = options.launchctl ?? systemLaunchctl;
  const { contextPath, requested, restricted, prefixOption, preview } = input;
  if (platform === "win32") throw new Error("Headless workers run on macOS and Linux; the server has no Windows process control yet.");
  if (prefixOption !== undefined && !PREFIX.test(prefixOption)) {
    throw new Error("--prefix is lowercase letters, digits, '.', '_' or '-', starting with a letter or digit, up to 40 characters.");
  }
  if (!fs.statSync(contextPath, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${contextPath} is not a directory. Create it first, then run tt up --headless again.`);
  }
  const resolved = resolveContextPath(contextPath);
  const cwd = resolved.canonical_context_path;
  // Workers join the room their directory resolves to; name them after it.
  const room = pickDeepestRoom(runtime.commands.listRooms({ context_path: cwd, include_archived: true }).rooms);
  const roomPath = room?.canonical_path ?? resolved.room_path;
  const roomName = roomShortName({ canonical_path: roomPath });
  const prefix = prefixOption ?? headlessPrefix(roomName);

  const dataDir = resolveDataDir({ env });
  const caller = options.caller ?? deriveCliIdentity(parsed);
  const actor = caller.agent_id;
  // A declined first launch must not reopen a down or archived room.
  if (!preview && !restricted) {
    const confirmAccess = options.confirmFullAccess ?? (dir => confirmCliHeadlessAccess(dir, hasOption(parsed, "json")));
    await confirmAccess(dataDir);
  }
  if (!preview && (room?.lifecycle || room?.archived_at)) {
    const unlock = acquireLaunchLock(dataDir, roomPath);
    try { runtime.commands.activateRoom(room.room_id, actor, caller.process_metadata); }
    finally { unlock(); }
  }
  const state = inspectServerState(dataDir, env);
  if (state.kind === "legacy" || state.kind === "migrating") {
    throw new Error(`Server state in ${state.root.dataDir} must move to ${state.root.dir} first: run tt server migrate.`);
  }
  const callerPath = workerSearchPath(env, options.homeDir, platform);
  const servicePath = matchingServiceSearchPath(dataDir, state.root, platform, options.homeDir);
  // Prefer the matching server service's PATH when present so callers without
  // version-manager shims still resolve the harnesses and runtime the daemon uses.
  const searchPath = servicePath ? mergeSearchPaths(servicePath, callerPath) : callerPath;
  const workerEnv = { ...env, PATH: searchPath };
  const defaults = requested ? {} : readLaunchDefaults(dataDir);
  const launchable: LaunchAgent[] = installedLaunchAgents(workerEnv, options.homeDir, true, platform).filter((agent) => agent !== "opencode");
  let openCodeExecutable: string | undefined;
  let openCodeReason = "OpenCode 2.4+ is required";
  if (!requested || requested.includes("opencode")) {
    const skill = resolvePrimarySkillTargetPath("opencode", { homeDir: options.homeDir });
    if (!fs.existsSync(path.join(skill, "SKILL.md"))) {
      openCodeReason = "skill missing · tt install opencode";
    } else {
      try {
        openCodeExecutable = resolveOpenCodeV2Executable(workerEnv);
        launchable.push("opencode");
      } catch { /* The availability reason above covers missing and older executables. */ }
    }
  }
  const choice = resolveAgentChoice({ requested, defaults, roomKey: roomPath, launchable });
  if (requested) {
    const missing = requested.flatMap((agent) => {
      const reason = agent === "opencode" ? openCodeExecutable ? null : openCodeReason
        : launchUnavailableReason(agent, workerEnv, options.homeDir, platform);
      return reason ? [`${agentLabel(agent)} (${reason})`] : [];
    });
    if (missing.length > 0) throw new Error(`Cannot start ${missing.join(", ")} here.`);
  }
  const agents = choice.agents;
  const skipped = choice.unavailable.map((agent) => `${agentLabel(agent)}: saved for tt up but cannot run headless here`);
  if (agents.length === 0) {
    throw new Error(choice.source === "pair"
      ? `Neither ${DEFAULT_AGENT_PAIR.join(" nor ")} is installed with its rooms skill. Install one, or name agents with --agents.`
      : "None of the saved agents can run headless here. Name agents with --agents.");
  }

  const readMembers = (roomId: string | undefined) =>
    roomId ? runtime.commands.getRoomState({ room_id: roomId, read_only: true }).members : [];
  const resolveRoom = roomResolver((dir) => runtime.commands.peekRoomForPath({ context_path: dir }));
  const plan = (existing: readonly ServerWorkerStatus[], members: RoomMember[], notices: string[],
    seatRoomPath = roomPath): HeadlessWorker[] => {
    const conflicts: string[] = [];
    const planned = agents.flatMap((agent): HeadlessWorker[] => {
      const harness = agent;
      const sameFolder = existing.find((worker) => worker.harness === harness && realDirectory(worker.cwd) === cwd);
      // This folder's own worker is reported below, not as another seat,
      // unless a move into a pane holds it.
      const occupied = findOccupiedSeat({ harness, roomCanonicalPath: seatRoomPath, members,
        workers: existing.filter((worker) => worker !== sameFolder || worker.pane_handoff), resolveRoom });
      if (occupied) {
        notices.push(occupied.detail);
        return [];
      }
      // Any remaining worker for this harness in the same room is stopped with an ended generation.
      // Reuse or restart it rather than adding a duplicate worker record for another folder of the room.
      const same = sameFolder ?? existing.find((worker) =>
        worker.harness === harness && workerBelongsToRoom(worker.cwd, seatRoomPath, resolveRoom)
      );
      if (same) {
        return [{ agent, worker: same.worker_id, action: same.stop_reason ? "restart" : "exists",
          unrestricted: same.unrestricted === true, desired: same.desired, hold_reason: same.hold_reason }];
      }
      const name = `${prefix}-${agentLabel(agent)}`;
      const takenIds = new Set<string>([
        ...existing.map((worker) => worker.worker_id),
        ...(input.reservedWorkerNames ?? [])
      ]);
      if (input.disambiguateName && !prefixOption) {
        const chosen = chooseHeadlessWorkerName(prefix, cwd, agent, takenIds);
        if (chosen) return [{ agent, worker: chosen, action: "add", unrestricted: !restricted }];
      }
      const taken = existing.find((worker) => worker.worker_id === name);
      if (taken) conflicts.push(`${name} already runs ${taken.harness} in ${taken.cwd}`);
      else if (takenIds.has(name)) conflicts.push(`${name} is already planned for another room in this set`);
      return [{ agent, worker: name, action: "add", unrestricted: !restricted }];
    });
    if (conflicts.length > 0) {
      throw new Error(`${conflicts.join("; ")}. Nothing was added. Pick another name with --prefix, e.g. tt up --headless --prefix ${prefix}-2.`);
    }
    return planned;
  };

  const buildResult = (status: HeadlessUpResult["status"], workers: HeadlessWorker[], service: HeadlessService): HeadlessUpResult => {
    const next: string[] = [];
    if (service.state === "not_started" || service.state === "unknown") next.push(service.remedy);
    for (const worker of workers) {
      if (worker.action === "exists" && worker.desired && worker.desired !== "running" && !isAuthHold(worker.hold_reason)) {
        next.push(`${worker.worker} is ${worker.desired}; tt server resume ${worker.worker} starts it again.`);
      } else if (worker.action === "exists" && worker.hold_reason) {
        next.push(`${worker.worker} is held (${worker.hold_reason}); ${holdRemedy(worker.worker, worker.hold_reason, worker.agent)}.`);
      }
    }
    next.push(`Watch and direct the room: tt chat ${shellQuote(cwd)}`);
    next.push(`From another session: tt room brief ${shellQuote(roomPath)}`);
    next.push("Workers join within a minute; tt server status shows their startup.");
    return { status, canonical_path: cwd, room: roomName, room_path: roomPath,
      new_workers: restricted ? "restricted" : "unrestricted", workers, skipped, service, next_steps: next };
  };

  const snapshotOptions = { env, liveness: options.liveness };
  if (preview) {
    const snapshot = readSeatSnapshot(dataDir, snapshotOptions);
    const roster = seatRoster(snapshot);
    if (roster.kind === "unknown") throw new Error(`${roster.detail} Nothing was added.`);
    const workers = plan(roster.workers, readMembers(room?.room_id), skipped);
    if (input.reservedWorkerNames) {
      for (const worker of workers) {
        if (worker.action === "add") input.reservedWorkerNames.add(worker.worker);
      }
    }
    const daemon = snapshot.kind === "ready" ? snapshot.daemon : snapshot.kind === "none" ? "stopped" : "unknown";
    const service = input.skipService
      ? { state: "running" as const }
      : planService(daemon, dataDir, state.root, platform, options.homeDir, launchctl);
    return { result: buildResult("preview", workers, service), roomId: room?.room_id, searchPath };
  }

  const root = prepareServerRoot(dataDir, env);
  const release = acquireLaunchLock(dataDir, roomPath);
  let workers: HeadlessWorker[];
  let targetRoomId: string;
  try {
    const store = new ServerStore(serverPaths(root.dir).database);
    try {
      const at = new Date().toISOString();
      // One transaction, so a conflict found late adds nothing at all.
      // Validate the current roster before opening or reactivating a room.
      const existingTarget = pickDeepestRoom(runtime.commands.listRooms({ context_path: cwd, read_only: true, include_archived: true }).rooms);
      plan(readRoster(store), readMembers(existingTarget?.room_id), [], existingTarget?.canonical_path ?? roomPath);
      const target = existingTarget ?? runtime.commands.openRoom({ context_path: cwd });
      targetRoomId = target.room_id;
      if (target.lifecycle || target.archived_at) runtime.commands.activateRoom(target.room_id, actor, caller.process_metadata);
      const members = readMembers(target.room_id);
      workers = store.transaction(() => {
        const planned = plan(readRoster(store), members, skipped, target.canonical_path);
        for (const worker of planned) {
          if (worker.action === "restart") {
            const restarted = store.requestRestart(worker.worker, true, actor, at);
            worker.action = "restart_queued";
            worker.desired = restarted.desired;
            worker.hold_reason = restarted.hold_reason;
            continue;
          }
          if (worker.action !== "add") continue;
          const harness = worker.agent;
          // Inherit the matching service PATH when it resolves tt and the harness.
          const pinPath = searchPath && !(servicePath && servicePathCoversAgent(harness, servicePath, env, options.homeDir, platform));
          const spec: WorkerSpec = { worker_id: worker.worker, harness, cwd,
            permissions: defaultWorkerPermissions(harness, { restricted }),
            env: [
              ...(pinPath ? [{ name: "PATH", from: "literal" as const, value: searchPath }] : []),
              ...(harness === "opencode" && openCodeExecutable
                ? [{ name: "OPENCODE_EXECUTABLE", from: "literal" as const, value: openCodeExecutable }] : [])
            ] };
          store.addWorker(spec, actor, at);
          worker.action = "added";
        }
        return planned;
      });
    } finally {
      store.close();
    }
  } finally {
    release();
  }

  const service = input.skipService
    ? { state: "running" as const }
    : ensureService(dataDir, root, platform, options, launchctl, searchPath);
  const result = buildResult(workers.some((worker) => worker.action === "added" || worker.action === "restart_queued") ? "started" : "nothing_to_add", workers, service);
  const approval = input.suppressKeeperApproval || service.state === "not_started" ? undefined
    : await approveKeeperAfterLaunch(runtime, parsed, targetRoomId, env, options.approvalPrompter);
  return { result, roomId: targetRoomId, approval, searchPath, root };
}

export async function handleHeadlessUp(runtime: Runtime, parsed: ParsedCommand, options: HeadlessUpOptions = {}): Promise<void> {
  for (const flag of PANE_ONLY_FLAGS) {
    if (hasOption(parsed, flag)) throw new Error(`--${flag} is for panes; tt up --headless takes --path, --agents, --prefix, --restricted and --print.`);
  }
  // A bare --path must never launch in the caller's own directory, nor a bare --agents start the default roster.
  for (const flag of ["path", "agents", "prefix"]) {
    if (hasOption(parsed, flag) && getStringOption(parsed, flag) === undefined) throw new Error(`--${flag} needs a value.`);
  }
  const preview = hasOption(parsed, "print");
  if (hasOption(parsed, "forget") && !hasOption(parsed, "json")) {
    process.stderr.write("[tt up] --forget is deprecated; launch records no longer block rooms up.\n");
  }
  const restricted = hasOption(parsed, "restricted");
  const requestedAgents = getStringOption(parsed, "agents");
  const requested = requestedAgents === undefined ? undefined : parseLaunchAgents(requestedAgents);
  const prefixOption = getStringOption(parsed, "prefix");
  const contextPath = getStringOption(parsed, "path") ?? parsed.positionals[0] ?? process.cwd();
  const { result, approval } = await runHeadlessRoom(runtime, parsed, {
    contextPath,
    requested,
    restricted,
    prefixOption,
    preview
  }, options);
  printResult(parsed, { ...result, ...approval }, () => [renderHeadless(result), approval?.keeper_message].filter(Boolean).join("\n"));
  if (result.service.state === "not_started") process.exitCode = 1;
}

/**
 * Starts the server when none runs. On macOS this is serialized per user
 * and rechecked under the lock, so two launches at once, even for different
 * data directories, never restart a service the other one just installed.
 */
export function ensureService(dataDir: string, root: ServerRoot, platform: NodeJS.Platform, options: HeadlessUpOptions,
  launchctl: LaunchctlRunner, searchPath: string | undefined): HeadlessService {
  if (platform !== "darwin") return planService(readServerDaemonStatus(serverPaths(root.dir).lock, options.liveness),
    dataDir, root, platform, options.homeDir, launchctl);
  const release = acquireLaunchLock(serviceLockDir(options.homeDir), "server-user-agent");
  try {
    const daemon = readServerDaemonStatus(serverPaths(root.dir).lock, options.liveness);
    const planned = planService(daemon, dataDir, root, platform, options.homeDir, launchctl);
    if (planned.state !== "would_install") return planned;
    try {
      // Never boot out a loaded agent here: one started since the check makes bootstrap fail instead.
      const plist = options.installService
        ? options.installService(dataDir, root, { searchPath, replace: false })
        : installServerService(dataDir, root, { launchctl, homeDir: options.homeDir, searchPath, replace: false });
      return { state: "installed", plist };
    } catch (error) {
      if (serviceLoaded(launchctl)) return { state: "starting", plist: planned.plist };
      return { state: "not_started", detail: `Installing the server's user agent failed: ${(error as Error).message}`,
        remedy: "Run tt server install from a terminal, or tt server run and leave it open." };
    }
  } finally {
    release();
  }
}

export function describeService(service: HeadlessService): string {
  switch (service.state) {
    case "running": return "Server: already running.";
    case "starting": return `Server: its macOS user agent is loaded and starting (${service.plist}).`;
    case "unknown": return "Server: state unknown.";
    case "installed": return `Server: installed and started the macOS user agent (${service.plist}). tt server uninstall removes it.`;
    case "would_install": return `Server: not running; would install and start the macOS user agent (${service.plist}).`;
    case "not_started": return `Server: not started. ${service.detail}`;
  }
}

export function renderHeadless(result: HeadlessUpResult): string {
  const heading = result.status === "preview" ? "Headless preview" : "Headless team";
  const lines = [`${heading} for ${result.room} (${result.canonical_path})`, ""];
  for (const worker of result.workers) {
    const outcome = worker.action === "added" ? `added as ${worker.worker}`
      : worker.action === "add" ? `would add as ${worker.worker}`
      : worker.action === "restart" ? `would start a fresh session for ${worker.worker}`
      : worker.action === "restart_queued" ? `queued a fresh session for ${worker.worker}`
      : `already set up as ${worker.worker}${worker.desired && worker.desired !== "running" ? ` (${worker.desired})` : ""}`;
    lines.push(`  ${agentLabel(worker.agent)}: ${outcome} · ${worker.unrestricted ? "unrestricted" : "restricted"}`);
  }
  for (const skip of result.skipped) lines.push(`  skipped ${skip}`);
  lines.push("", describeService(result.service));
  if (result.workers.some((worker) => (worker.action === "add" || worker.action === "added") && worker.unrestricted)) {
    lines.push("New workers approve their own tool use and run with your account's access; --restricted keeps each harness's own rules.");
  }
  if (result.workers.some((worker) => (worker.action === "add" || worker.action === "added") && !worker.unrestricted)) {
    lines.push(RESTRICTED_WORKER_NOTE);
  }
  lines.push("", "Next:", ...result.next_steps.map((step) => `  - ${step}`));
  return lines.join("\n");
}
