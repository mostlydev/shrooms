import fs from "node:fs";
import path from "node:path";
import { resolveDataDir } from "../config.js";
import { ProtocolError } from "../errors.js";
import { resolveContextPath } from "../path-resolution.js";
import {
  expandHomePath,
  isPathOnlyArg,
  LITERAL_GLOB_PATTERN,
  MAX_SET_ROOMS,
  resolveTargetOrSet,
  ROOM_SET_NAME_PATTERN,
  validateRoomSetName,
  type ResolvedTarget,
  type RoomSet
} from "../room-sets.js";
import { readSeatSnapshot, seatRoster } from "../seat-census.js";
import { systemLaunchctl } from "../server/launchd.js";
import { inspectServerState, prepareServerRoot } from "../server/root.js";
import type { PathRoom } from "../types.js";
import { parseLaunchAgents, type LaunchAgent } from "../workspace-launch.js";
import { confirmCliHeadlessAccess } from "./headless-access.js";
import { approveSetKeeperAfterLaunch, type SetKeeperApprovalResult } from "./keeper-approval.js";
import { printResult } from "./output.js";
import { readSetStatus, renderSetStatusText, setKeeperLines, setStatusReader } from "./set-status.js";
import type { SetKeeperState } from "../types.js";
import { getStringOption, hasOption, type ParsedCommand } from "./parser.js";
import { resolveRoomSelector, RoomSelectorError } from "./room-selector.js";
import type { Runtime } from "./runtime.js";
import { pickDeepestRoom } from "./session.js";
import {
  agentLabel,
  describeService,
  ensureService,
  matchingServiceSearchPath,
  mergeSearchPaths,
  planService,
  runHeadlessRoom,
  workerSearchPath,
  type HeadlessService,
  type HeadlessUpOptions,
  type HeadlessWorker
} from "./up-headless.js";

export const SET_USAGE = "tt set list | show <name> | remove <name> [--json]";
export const SET_STATUS_USAGE = "tt status <set> | tt status --set <set> [--json]";

const SET_UP_PANE_ONLY_FLAGS = ["in", "new-tab", "new-workspace", "choose", "room", "timeout", "pane"];

export interface SetUpRoomOutcome {
  canonical_path: string;
  room: string;
  room_id: string | null;
  status: "started" | "nothing_to_add" | "preview" | "failed";
  workers: HeadlessWorker[];
  skipped: string[];
  error?: string;
}

export interface SetUpResult {
  status: "started" | "nothing_to_add" | "preview" | "partial" | "failed";
  set: string | null;
  saved: boolean;
  directories: string[];
  deduplicated_notes?: string[];
  default_agents: LaunchAgent[] | null;
  restricted: boolean;
  rooms: SetUpRoomOutcome[];
  service: HeadlessService;
  keeper_approval?: SetKeeperApprovalResult["keeper_approval"];
  keeper_message?: string;
  set_keeper?: SetKeeperApprovalResult["set_keeper"];
}

export function lookupOpenRoomSelector(
  runtime: Runtime,
  selector: string,
  contextPath: string,
  readOnly = false
): PathRoom | null {
  const rooms = runtime.commands.listRooms({ read_only: readOnly }).rooms;
  try {
    return resolveRoomSelector(rooms, selector, contextPath);
  } catch (error) {
    if (error instanceof RoomSelectorError && error.reason === "not_found") return null;
    throw error;
  }
}

export function resolveCliTargetOrSet(
  runtime: Runtime,
  arg: string,
  options: {
    cwd?: string;
    homeDir?: string;
    forceSet?: boolean;
    includeRoomSelectors?: boolean;
    readOnly?: boolean;
  } = {}
): ResolvedTarget {
  const cwd = options.cwd ?? process.cwd();
  return resolveTargetOrSet({
    arg,
    cwd,
    homeDir: options.homeDir,
    forceSet: options.forceSet,
    lookupSet: (name) => runtime.commands.getRoomSet(name),
    lookupRoomSelector: options.includeRoomSelectors
      ? (selector) => lookupOpenRoomSelector(runtime, selector, cwd, options.readOnly)
      : undefined
  });
}

export function handleSetCommand(runtime: Runtime, parsed: ParsedCommand): void {
  const [action, name, ...rest] = parsed.positionals;
  if (!action || rest.length > 0 || !["list", "show", "remove"].includes(action)) {
    throw new Error(`Usage: ${SET_USAGE}`);
  }
  if (action === "list") {
    if (name !== undefined) throw new Error(`Usage: ${SET_USAGE}`);
    const sets = runtime.commands.listRoomSets();
    printResult(parsed, { sets }, () => renderSetList(sets));
    return;
  }
  if (!name) throw new Error(`Usage: ${SET_USAGE}`);
  validateRoomSetName(name);
  if (action === "show") {
    const set = runtime.commands.getRoomSet(name);
    if (!set) {
      throw new ProtocolError("set_not_found", `No saved set named "${name}". Run \`rooms set list\` to see saved sets.`);
    }
    const members = set.members.map((member) => ({
      ...member,
      exists: Boolean(fs.statSync(member.canonical_path, { throwIfNoEntry: false })?.isDirectory())
    }));
    const keeper = runtime.commands.getSetKeeper(name);
    printResult(parsed, { ...set, members, keeper }, () => renderSetDetail(set, members, keeper));
    return;
  }
  const keeper = runtime.commands.getSetKeeper(name)?.keeper ?? null;
  const removed = runtime.commands.removeRoomSet(name);
  if (!removed) {
    throw new ProtocolError("set_not_found", `No saved set named "${name}". Run \`rooms set list\` to see saved sets.`);
  }
  // The approval goes with the set; designations it made are ordinary room designations now.
  printResult(parsed, { status: "removed", name, keeper_approval_dropped: keeper?.alias ?? null }, () => [
    `Removed saved set "${name}". Directories, rooms, and running workers were left untouched.`,
    ...(keeper ? [`Dropped its keeper approval for ${keeper.alias}. Rooms keep their designated keepers; clear one with rooms keeper clear --in <room>.`] : [])
  ].join("\n"));
}

function renderSetList(sets: RoomSet[]): string {
  if (sets.length === 0) return "No saved sets. Save one with: rooms up <dir1> <dir2> --save <name>";
  return sets.map((set) => {
    const agents = set.default_agents ? ` · agents: ${set.default_agents.map(agentLabel).join(",")}` : "";
    const restricted = set.restricted ? " · restricted" : "";
    return `${set.name}  (${set.members.length} ${set.members.length === 1 ? "room" : "rooms"}${agents}${restricted})\n` +
      set.members.map((member) => `  - ${member.canonical_path}`).join("\n");
  }).join("\n");
}

function renderSetDetail(
  set: RoomSet,
  members: Array<{ position: number; canonical_path: string; room_id: string | null; exists: boolean }>,
  keeper: SetKeeperState | null
): string {
  const lines = [
    `Set ${set.name} (${members.length} ${members.length === 1 ? "room" : "rooms"})`,
    `Default agents: ${set.default_agents ? set.default_agents.map(agentLabel).join(", ") : "default pair / saved defaults"}`,
    `Permissions: ${set.restricted ? "restricted" : "unrestricted"}`,
    "Directories:"
  ];
  for (const member of members) {
    const missing = member.exists ? "" : " (missing on disk)";
    const roomId = member.room_id ? ` · ${member.room_id}` : "";
    lines.push(`  ${member.position + 1}. ${member.canonical_path}${roomId}${missing}`);
  }
  if (keeper) lines.push(...setKeeperLines(keeper));
  lines.push(`Live view: rooms status ${set.name}`);
  return lines.join("\n");
}

/**
 * The saved set `tt status`/`tt health` should show, or null for today's
 * single-room card. Only `--set NAME`, or a bare name that is a saved set,
 * selects one; a name that is also a directory is refused as ambiguous.
 */
export function statusSetTarget(runtime: Runtime, parsed: ParsedCommand, cwd = process.cwd()): RoomSet | null {
  const forced = hasOption(parsed, "set");
  const arg = forced ? getStringOption(parsed, "set") : parsed.positionals[0];
  if (forced && arg === undefined) throw new Error(`--set needs a value. Usage: ${SET_STATUS_USAGE}`);
  if (arg === undefined) return null;
  if (!forced && (isPathOnlyArg(arg) || !ROOM_SET_NAME_PATTERN.test(arg) || !runtime.commands.getRoomSet(arg))) return null;
  if ((forced && parsed.positionals.length > 0) || parsed.positionals.length > 1) {
    throw new Error(`Give one set. Usage: ${SET_STATUS_USAGE}`);
  }
  for (const flag of ["all", "verbose"]) {
    if (hasOption(parsed, flag)) throw new Error(`--${flag} applies to a single room. Usage: ${SET_STATUS_USAGE}`);
  }
  const resolved = resolveCliTargetOrSet(runtime, arg, { cwd, forceSet: forced });
  return resolved.kind === "set" ? resolved.set : null;
}

/** `rooms status <set>`: a read-only live view of every room in a saved set. */
export function handleSetStatus(runtime: Runtime, parsed: ParsedCommand, set: RoomSet, env: NodeJS.ProcessEnv = process.env): void {
  const snapshot = readSeatSnapshot(resolveDataDir({ env }), { env });
  const view = readSetStatus(setStatusReader(runtime.commands), set, snapshot);
  printResult(parsed, view, () => renderSetStatusText(view));
}

export interface HandleSetUpInput {
  /** Existing saved set being launched (when not defining/updating one). */
  set?: RoomSet;
  /** Raw directory arguments when saving a set or previewing multiple directories. */
  rawDirs?: string[];
  /** Set name from `--save <name>` when creating or updating a saved set. */
  saveSetName?: string;
  cwd?: string;
}

/**
 * Resolve raw directory arguments to canonical room paths, checking that every
 * directory exists on disk before saving or launching anything, and deduplicating
 * directories that resolve to the same room.
 */
function resolveSetDirectories(
  runtime: Runtime,
  rawDirs: string[],
  cwd: string,
  homeDir?: string
): { members: Array<{ canonical_path: string; room_id: string | null }>; notes: string[] } {
  if (rawDirs.length === 0) {
    throw new ProtocolError("invalid_input", "Provide at least one directory.");
  }
  if (rawDirs.length > MAX_SET_ROOMS) {
    throw new ProtocolError(
      "invalid_input",
      `Too many directories (${rawDirs.length}); a set can include at most ${MAX_SET_ROOMS} rooms.`
    );
  }
  const missing: string[] = [];
  const realDirs: Array<{ raw: string; real: string }> = [];
  for (const raw of rawDirs) {
    const expanded = path.resolve(cwd, expandHomePath(raw, homeDir));
    if (!fs.statSync(expanded, { throwIfNoEntry: false })?.isDirectory()) {
      missing.push(raw);
      continue;
    }
    realDirs.push({ raw, real: fs.realpathSync(expanded) });
  }
  if (missing.length > 0) {
    const hasGlob = missing.some((item) => LITERAL_GLOB_PATTERN.test(item));
    const globHint = hasGlob ? " (glob matched no existing directory)" : "";
    throw new ProtocolError(
      "room_not_found",
      `Missing ${missing.length === 1 ? "directory" : "directories"}: ${missing.join(", ")}${globHint}. Nothing was saved or launched.`
    );
  }

  const members: Array<{ canonical_path: string; room_id: string | null }> = [];
  const seen = new Map<string, string>();
  const notes: string[] = [];
  for (const entry of realDirs) {
    const existingRoom = pickDeepestRoom(runtime.commands.listRooms({ context_path: entry.real, read_only: true }).rooms);
    const resolved = resolveContextPath(entry.real);
    const roomCanonicalPath = existingRoom?.canonical_path ?? resolved.room_path;
    const first = seen.get(roomCanonicalPath);
    if (first) {
      notes.push(`Deduplicated ${entry.real} (same room as ${first}: ${roomCanonicalPath}).`);
      continue;
    }
    seen.set(roomCanonicalPath, entry.real);
    members.push({ canonical_path: roomCanonicalPath, room_id: existingRoom?.room_id ?? null });
  }
  if (members.length > MAX_SET_ROOMS) {
    throw new ProtocolError(
      "invalid_input",
      `Too many rooms (${members.length}); a set can include at most ${MAX_SET_ROOMS} rooms.`
    );
  }
  return { members, notes };
}

export async function handleSetUp(
  runtime: Runtime,
  parsed: ParsedCommand,
  input: HandleSetUpInput,
  options: HeadlessUpOptions = {}
): Promise<void> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const launchctl = options.launchctl ?? systemLaunchctl;
  const cwd = input.cwd ?? process.cwd();

  for (const flag of SET_UP_PANE_ONLY_FLAGS) {
    if (hasOption(parsed, flag)) {
      throw new Error(`--${flag} is for single-room pane launches; saved sets run headlessly.`);
    }
  }
  for (const flag of ["agents", "prefix"]) {
    if (hasOption(parsed, flag) && getStringOption(parsed, flag) === undefined) {
      throw new Error(`--${flag} needs a value.`);
    }
  }
  if (hasOption(parsed, "prefix")) {
    throw new Error("--prefix applies to a single room; saved sets name each room's workers from its room name.");
  }
  if (platform === "win32") {
    throw new Error("Headless workers run on macOS and Linux; the server has no Windows process control yet.");
  }

  const preview = hasOption(parsed, "print");
  const requestedAgentsStr = getStringOption(parsed, "agents");
  const requestedAgents = requestedAgentsStr === undefined ? undefined : parseLaunchAgents(requestedAgentsStr);
  const restrictedFlag = hasOption(parsed, "restricted");

  let targetSetName: string | null = input.set?.name ?? null;
  let saved = false;
  let effectiveAgents: LaunchAgent[] | undefined = requestedAgents;
  let effectiveRestricted = restrictedFlag;
  let members: Array<{ canonical_path: string; room_id: string | null }>;
  let deduplicatedNotes: string[] = [];

  if (input.rawDirs) {
    if (input.saveSetName !== undefined) {
      validateRoomSetName(input.saveSetName);
      // Refuse `rooms up d1 --save d2` when d2 is also an existing directory on disk.
      const saveCollision = path.resolve(cwd, input.saveSetName);
      if (fs.statSync(saveCollision, { throwIfNoEntry: false })?.isDirectory()) {
        throw new ProtocolError(
          "ambiguous_target",
          `"${input.saveSetName}" is also an existing directory (${fs.realpathSync(saveCollision)}). Pick a set name that does not match a directory, or pass all directories before --save <name>.`
        );
      }
      targetSetName = input.saveSetName;
    }
    const resolved = resolveSetDirectories(runtime, input.rawDirs, cwd, options.homeDir);
    members = resolved.members;
    deduplicatedNotes = resolved.notes;
  } else if (input.set) {
    effectiveAgents = requestedAgents ?? input.set.default_agents ?? undefined;
    effectiveRestricted = restrictedFlag || input.set.restricted;
    members = input.set.members.map((member) => ({ canonical_path: member.canonical_path, room_id: member.room_id }));
  } else {
    throw new Error("Provide a saved set name or directories.");
  }

  const dataDir = resolveDataDir({ env });
  const state = inspectServerState(dataDir, env);
  if (state.kind === "legacy" || state.kind === "migrating") {
    throw new Error(`Server state in ${state.root.dataDir} must move to ${state.root.dir} first: run tt server migrate.`);
  }
  // Refuse the whole set upfront if the worker roster cannot be read or needs migration.
  const initialSnapshot = readSeatSnapshot(dataDir, { env, liveness: options.liveness });
  const initialRoster = seatRoster(initialSnapshot);
  if (initialRoster.kind === "unknown") {
    throw new Error(`${initialRoster.detail} Nothing was started.`);
  }

  // Confirm once for the whole set, before saving it or opening a room.
  if (!preview && !effectiveRestricted) {
    const confirmAccess = options.confirmFullAccess ?? (dir => confirmCliHeadlessAccess(dir, hasOption(parsed, "json")));
    await confirmAccess(dataDir);
  }

  if (input.rawDirs && targetSetName && !preview) {
    const persisted = runtime.commands.saveRoomSet({
      name: targetSetName,
      default_agents: requestedAgents ?? null,
      restricted: restrictedFlag,
      members
    });
    saved = true;
    members = persisted.members.map((member) => ({ canonical_path: member.canonical_path, room_id: member.room_id }));
  }

  const rooms: SetUpRoomOutcome[] = [];
  const reservedWorkerNames = new Set<string>();
  let serviceSearchPath: string | undefined;
  let serverRoot = state.kind === "ready" ? state.root : undefined;

  for (const member of members) {
    try {
      const outcome = await runHeadlessRoom(runtime, parsed, {
        contextPath: member.canonical_path,
        requested: effectiveAgents,
        restricted: effectiveRestricted,
        preview,
        skipService: true,
        // One set-wide request follows the whole batch instead of one per room.
        suppressKeeperApproval: true,
        disambiguateName: true,
        reservedWorkerNames
      }, { ...options, confirmFullAccess: () => {} });
      serviceSearchPath ??= outcome.searchPath;
      serverRoot ??= outcome.root;
      if (!preview && outcome.roomId && targetSetName) {
        runtime.commands.syncRoomSetMemberRoom(member.canonical_path, outcome.roomId);
      }
      rooms.push({
        canonical_path: member.canonical_path,
        room: outcome.result.room,
        room_id: outcome.roomId ?? member.room_id ?? null,
        status: outcome.result.status,
        workers: outcome.result.workers,
        skipped: outcome.result.skipped
      });
    } catch (error) {
      rooms.push({
        canonical_path: member.canonical_path,
        room: path.basename(member.canonical_path) || member.canonical_path,
        room_id: member.room_id ?? null,
        status: "failed",
        workers: [],
        skipped: [],
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  let service: HeadlessService;
  if (preview) {
    const daemon = initialSnapshot.kind === "ready" ? initialSnapshot.daemon : initialSnapshot.kind === "none" ? "stopped" : "unknown";
    service = planService(daemon, dataDir, state.root, platform, options.homeDir, launchctl);
  } else if (rooms.some((room) => room.status !== "failed")) {
    const root = serverRoot ?? prepareServerRoot(dataDir, env);
    const callerPath = workerSearchPath(env, options.homeDir, platform);
    const servicePath = matchingServiceSearchPath(dataDir, root, platform, options.homeDir);
    const searchPath = serviceSearchPath ?? (servicePath ? mergeSearchPaths(servicePath, callerPath) : callerPath);
    service = ensureService(dataDir, root, platform, options, launchctl, searchPath);
  } else {
    const daemon = initialSnapshot.kind === "ready" ? initialSnapshot.daemon : initialSnapshot.kind === "none" ? "stopped" : "unknown";
    service = planService(daemon, dataDir, state.root, platform, options.homeDir, launchctl);
  }

  const anyFailed = rooms.some((room) => room.status === "failed");
  const allFailed = rooms.length > 0 && rooms.every((room) => room.status === "failed");
  const anyStarted = rooms.some((room) => room.status === "started");
  const status: SetUpResult["status"] = preview
    ? allFailed ? "failed" : anyFailed ? "partial" : "preview"
    : allFailed ? "failed" : anyFailed ? "partial" : anyStarted ? "started" : "nothing_to_add";

  // Launch locks are released by now; the set gets at most one request.
  const approval = !preview && targetSetName && !allFailed && service.state !== "not_started"
    ? await approveSetKeeperAfterLaunch(runtime, parsed, targetSetName, env, options.approvalPrompter) : undefined;

  const result: SetUpResult = {
    status,
    set: targetSetName,
    saved,
    directories: members.map((member) => member.canonical_path),
    ...(deduplicatedNotes.length > 0 ? { deduplicated_notes: deduplicatedNotes } : {}),
    default_agents: effectiveAgents ?? null,
    restricted: effectiveRestricted,
    rooms,
    service,
    ...approval
  };

  printResult(parsed, result, () => renderSetUp(result, preview));
  if (anyFailed || (!preview && service.state === "not_started")) {
    process.exitCode = 1;
  }
}

export function renderSetUp(result: SetUpResult, preview: boolean): string {
  const title = preview
    ? result.set ? `Headless set preview for "${result.set}" (nothing saved or started)` : "Headless multi-room preview"
    : result.set
      ? `Headless set "${result.set}"${result.saved ? " (saved)" : ""} — ${result.status}`
      : `Headless rooms — ${result.status}`;
  const lines = [title, "", "Resolved directories:"];
  result.directories.forEach((dir, index) => {
    lines.push(`  ${index + 1}. ${dir}`);
  });
  if (result.deduplicated_notes && result.deduplicated_notes.length > 0) {
    lines.push("", ...result.deduplicated_notes.map((note) => `  note: ${note}`));
  }
  lines.push("", "Rooms:");
  for (const room of result.rooms) {
    if (room.status === "failed") {
      lines.push(`  ${room.room} (${room.canonical_path}): failed — ${room.error}`);
      continue;
    }
    const workerSummary = room.workers.map((worker) => {
      const verb = worker.action === "added" ? `added ${worker.worker}`
        : worker.action === "add" ? `would add ${worker.worker}`
        : worker.action === "restart" ? `would restart ${worker.worker}`
        : worker.action === "restart_queued" ? `restarted ${worker.worker}`
        : `exists ${worker.worker}${worker.desired && worker.desired !== "running" ? ` (${worker.desired})` : ""}`;
      return `${agentLabel(worker.agent)}: ${verb}`;
    });
    const skippedSummary = room.skipped.map((item) => `skipped (${item})`);
    const details = [...workerSummary, ...skippedSummary].join("; ") || "nothing to do";
    lines.push(`  ${room.room} (${room.canonical_path}): ${details}`);
  }
  lines.push("", describeService(result.service));
  if (result.service.state === "not_started" || result.service.state === "unknown") {
    lines.push(`  Next: ${result.service.remedy}`);
  }
  if (result.keeper_message) lines.push("", result.keeper_message);
  return lines.join("\n");
}
