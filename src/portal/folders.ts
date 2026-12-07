import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProtocolError } from "../errors.js";
import { readLaunchDefaults, resolveAgentChoice, type AgentChoiceSource } from "../launch-defaults.js";
import { roomShortName } from "../cli/room-selector.js";
import {
  agentLabel,
  matchingServiceSearchPath,
  mergeSearchPaths,
  workerSearchPath
} from "../cli/up-headless.js";
import { readPortalProfile } from "../portal-model.js";
import { readSeatSnapshot } from "../seat-census.js";
import type { ProcessLivenessReader } from "../server/daemon.js";
import { resolveOpenCodeV2Executable } from "../server/adapters/opencode-gate.js";
import { inspectServerState } from "../server/root.js";
import { resolvePrimarySkillTargetPath } from "../skill-install.js";
import type { TalkingStickService } from "../service.js";
import {
  installedLaunchAgents,
  LAUNCH_AGENTS,
  launchUnavailableReason,
  type LaunchAgent
} from "../workspace-launch.js";

export const MAX_FOLDER_RESULTS = 50;
const MAX_FOLDER_QUERY_LENGTH = 1024;
const MAX_LAUNCH_RECORD_SCAN = 200;

export type PortalFolderSource = "room" | "archived_room" | "set" | "launch" | "dir";

export interface PortalFolderExistingRoom {
  id: string;
  name: string;
  archived: boolean;
  keeper: string | null;
}

export interface PortalFolderEntry {
  /** POSIX path relative to real HOME (never leaks the operator's absolute home prefix). */
  path: string;
  /** Display path starting with ~/. */
  display: string;
  source: PortalFolderSource;
  existing_room: PortalFolderExistingRoom | null;
}

export interface PortalFolderCreatable {
  path: string;
  display: string;
  /** Exact full host path that will be created when confirmed. */
  full_path: string;
}

export interface PortalStartHarnessChoice {
  harness: LaunchAgent;
  label: string;
  available: boolean;
  reason: string | null;
}

export interface PortalFoldersResponse {
  home_display: string;
  server_running: boolean;
  server_reason: string | null;
  defaults: {
    agents: LaunchAgent[];
    restricted: boolean;
    source: AgentChoiceSource;
  };
  harnesses: PortalStartHarnessChoice[];
  folders: PortalFolderEntry[];
  creatable: PortalFolderCreatable | null;
  error: string | null;
}

export interface ParsedPortalFolderPath {
  /** Lexical path under realHome. */
  candidatePath: string;
  /** Normalized POSIX path relative to realHome ("" means realHome itself). */
  relPath: string;
  segments: string[];
  trailingSlash: boolean;
  /** True when the typed leaf is a bare "." (dotfolder prefix for typeahead). */
  trailingDotLeaf: boolean;
}

/** Resolves the real home directory path, rejecting unreadable home roots. */
export function resolveRealHome(homeDir?: string): string {
  const raw = homeDir ?? os.homedir();
  if (!raw || raw.includes("\0")) {
    throw new ProtocolError("invalid_input", "Home directory is unavailable.");
  }
  try {
    const real = fs.realpathSync(raw);
    if (!fs.statSync(real).isDirectory()) {
      throw new ProtocolError("invalid_input", "Home directory is not a directory.");
    }
    return real;
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("invalid_input", "Home directory is unavailable.");
  }
}

export function isInsideRealHome(realHome: string, realCandidate: string, allowHomeItself = false): boolean {
  if (realCandidate === realHome) return allowHomeItself;
  const prefix = realHome.endsWith(path.sep) ? realHome : `${realHome}${path.sep}`;
  return realCandidate.startsWith(prefix);
}

export function toRelativeHomePath(realHome: string, realTarget: string): { path: string; display: string } {
  const rel = path.relative(realHome, realTarget).split(path.sep).filter(Boolean).join("/");
  return { path: rel, display: rel ? `~/${rel}` : "~" };
}

/** Validates a single plain folder name for one-level folder creation. */
export function isValidPlainFolderName(name: string): boolean {
  if (!name || name.length > 255) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  if (/[\x00-\x1f\x7f]/.test(name)) return false;
  return true;
}

/**
 * Parses a user-supplied folder path or typeahead query against realHome.
 * Accepts relative paths (`dev/app`), `~/dev/app`, or absolute paths inside realHome
 * (or inside an un-resolved symlinked homeDir). Refuses `..` traversal, NULs, and
 * absolute paths outside HOME.
 */
export function parsePortalFolderPath(
  rawInput: string,
  realHome: string,
  configuredHome?: string
): ParsedPortalFolderPath | null {
  if (typeof rawInput !== "string" || rawInput.length > MAX_FOLDER_QUERY_LENGTH || rawInput.includes("\0")) {
    return null;
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { candidatePath: realHome, relPath: "", segments: [], trailingSlash: false, trailingDotLeaf: false };
  }
  if (trimmed.includes("\\")) return null;
  const trailingSlash = trimmed.endsWith("/") && trimmed !== "/" && trimmed !== "~/";
  let relativeRaw: string;

  if (trimmed === "~" || trimmed === "~/") {
    return { candidatePath: realHome, relPath: "", segments: [], trailingSlash: trimmed === "~/", trailingDotLeaf: false };
  }
  if (trimmed.startsWith("~/")) {
    relativeRaw = trimmed.slice(2);
  } else if (path.isAbsolute(trimmed)) {
    const normalizedAbs = path.normalize(trimmed);
    const homeBases = [realHome];
    if (configuredHome) {
      const normalizedConfigured = path.normalize(configuredHome);
      if (!homeBases.includes(normalizedConfigured)) homeBases.push(normalizedConfigured);
    }
    let matchedBase: string | null = null;
    for (const base of homeBases) {
      const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
      if (normalizedAbs === base || normalizedAbs.startsWith(prefix)) {
        matchedBase = base;
        break;
      }
    }
    if (!matchedBase) return null;
    relativeRaw = normalizedAbs === matchedBase ? "" : normalizedAbs.slice(matchedBase.length).replace(/^\/+/, "");
  } else {
    relativeRaw = trimmed;
  }

  const rawSegments = relativeRaw.split("/");
  const trailingDotLeaf = !trailingSlash && rawSegments.length > 0 && rawSegments[rawSegments.length - 1] === ".";
  const segments: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const segment = rawSegments[i]!;
    if (!segment || segment === ".") continue;
    if (segment === "..") return null;
    if (/[\x00-\x1f\x7f]/.test(segment)) return null;
    segments.push(segment);
  }
  const relPath = segments.join("/");
  const candidatePath = segments.length ? path.join(realHome, ...segments) : realHome;
  return { candidatePath, relPath, segments, trailingSlash, trailingDotLeaf };
}

/**
 * Ensures every existing directory segment from realHome down through `segments`
 * is a real directory with NO symlink anywhere in the parent chain.
 */
export function assertNoSymlinkParentChain(realHome: string, segments: readonly string[]): string {
  let current = realHome;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      throw new ProtocolError("folder_missing", "Parent folder does not exist. Create only one folder level at a time.");
    }
    if (stat.isSymbolicLink()) {
      throw new ProtocolError("outside_home", "Symlinks in the parent path are not allowed when creating a folder.");
    }
    if (!stat.isDirectory()) {
      throw new ProtocolError("invalid_input", "Parent path is not a folder.");
    }
  }
  const realParent = fs.realpathSync(current);
  if (!isInsideRealHome(realHome, realParent, true)) {
    throw new ProtocolError("outside_home", "Folders must stay inside your home directory.");
  }
  return realParent;
}

function readKnownLaunchPaths(dataDir: string): string[] {
  const dir = path.join(dataDir, "launches");
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: Array<{ canonicalPath: string; updatedAt: string }> = [];
  let scanned = 0;
  for (const entry of entries) {
    if (scanned >= MAX_LAUNCH_RECORD_SCAN) break;
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    scanned++;
    try {
      const filePath = path.join(dir, entry.name);
      const fileStat = fs.lstatSync(filePath);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { canonical_path?: unknown; updated_at?: unknown };
      if (typeof parsed.canonical_path === "string" && parsed.canonical_path.length > 0) {
        found.push({
          canonicalPath: parsed.canonical_path,
          updatedAt: typeof parsed.updated_at === "string" ? parsed.updated_at : ""
        });
      }
    } catch {
      // Skip malformed launch records cleanly.
    }
  }
  found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return found.map(entry => entry.canonicalPath);
}

function collectKnownFolders(
  dataDir: string,
  realHome: string,
  providedService?: TalkingStickService | null
): { ordered: PortalFolderEntry[]; byRealPath: Map<string, PortalFolderEntry> } {
  const byRealPath = new Map<string, PortalFolderEntry>();
  const ordered: PortalFolderEntry[] = [];

  const register = (
    rawPath: string,
    source: PortalFolderSource,
    existingRoom: PortalFolderExistingRoom | null
  ): void => {
    if (!rawPath) return;
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(rawPath);
      if (!fs.statSync(realTarget).isDirectory()) return;
    } catch {
      return;
    }
    if (!isInsideRealHome(realHome, realTarget, false)) return;
    const existing = byRealPath.get(realTarget);
    if (existing) {
      if (!existing.existing_room && existingRoom) existing.existing_room = existingRoom;
      return;
    }
    const display = toRelativeHomePath(realHome, realTarget);
    const entry: PortalFolderEntry = {
      path: display.path,
      display: display.display,
      source,
      existing_room: existingRoom
    };
    byRealPath.set(realTarget, entry);
    ordered.push(entry);
  };

  const inspectService = (service: TalkingStickService | null): void => {
    if (!service) return;
    const rooms = service.listRooms({ read_only: true, include_archived: true }).rooms;
    const keeperByRoom = new Map<string, string>();
    for (const keeper of service.listKeepers()) {
      for (const kept of keeper.rooms) keeperByRoom.set(kept.room_id, keeper.alias);
    }
    // Active rooms first, then archived rooms.
    for (const room of rooms.filter(r => !r.archived_at)) {
      register(room.canonical_path, "room", {
        id: room.room_id,
        name: roomShortName(room),
        archived: false,
        keeper: keeperByRoom.get(room.room_id) ?? null
      });
    }
    for (const room of rooms.filter(r => Boolean(r.archived_at))) {
      register(room.canonical_path, "archived_room", {
        id: room.room_id,
        name: roomShortName(room),
        archived: true,
        keeper: keeperByRoom.get(room.room_id) ?? null
      });
    }
    for (const set of service.listRoomSets()) {
      for (const member of set.members) {
        register(member.canonical_path, "set", null);
      }
    }
  };

  if (providedService !== undefined) {
    inspectService(providedService);
  } else {
    readPortalProfile(dataDir, service => {
      inspectService(service);
      return null;
    });
  }

  for (const launchPath of readKnownLaunchPaths(dataDir)) {
    register(launchPath, "launch", null);
  }

  return { ordered, byRealPath };
}

export function readRoomStartCapabilities(options: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  liveness?: ProcessLivenessReader;
}): {
  server_running: boolean;
  server_reason: string | null;
  harnesses: PortalStartHarnessChoice[];
  defaults: { agents: LaunchAgent[]; restricted: boolean; source: AgentChoiceSource };
} {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const snapshot = readSeatSnapshot(options.dataDir, { env, liveness: options.liveness });
  const serverRunning = platform !== "win32" && snapshot.kind === "ready" && snapshot.daemon === "running";
  const serverReason = platform === "win32"
    ? "Headless workers are not supported on Windows."
    : serverRunning ? null : "Start the rooms server from a terminal before starting a room.";

  const state = inspectServerState(options.dataDir, env);
  const callerPath = workerSearchPath(env, options.homeDir, platform);
  const servicePath = matchingServiceSearchPath(options.dataDir, state.root, platform, options.homeDir);
  const searchPath = servicePath ? mergeSearchPaths(servicePath, callerPath) : callerPath;
  const workerEnv = { ...env, PATH: searchPath };

  const launchable: LaunchAgent[] = installedLaunchAgents(workerEnv, options.homeDir, true, platform)
    .filter(agent => agent !== "opencode");
  let openCodeReason: string | null = "OpenCode 2.4+ is required";
  const openCodeSkill = resolvePrimarySkillTargetPath("opencode", { homeDir: options.homeDir });
  if (!fs.existsSync(path.join(openCodeSkill, "SKILL.md"))) {
    openCodeReason = "skill missing · tt install opencode";
  } else {
    try {
      resolveOpenCodeV2Executable(workerEnv);
      launchable.push("opencode");
      openCodeReason = null;
    } catch {
      // Keep openCodeReason.
    }
  }

  const harnesses: PortalStartHarnessChoice[] = LAUNCH_AGENTS.map(harness => {
    if (harness === "opencode") {
      return { harness, label: agentLabel(harness), available: openCodeReason === null, reason: openCodeReason };
    }
    const reason = launchUnavailableReason(harness, workerEnv, options.homeDir, platform);
    return { harness, label: agentLabel(harness), available: reason === null, reason };
  });

  let defaultsFile: ReturnType<typeof readLaunchDefaults> = {};
  try {
    defaultsFile = readLaunchDefaults(options.dataDir);
  } catch {
    // Fall back to default pair if launch.json is unreadable during picker display;
    // room.start still validates launch.json strictly on submit.
    defaultsFile = {};
  }
  const choice = resolveAgentChoice({ defaults: defaultsFile, roomKey: "", launchable });
  return {
    server_running: serverRunning,
    server_reason: serverReason,
    harnesses,
    defaults: {
      agents: choice.agents,
      restricted: false,
      source: choice.source
    }
  };
}

export function listPortalFolders(options: {
  dataDir: string;
  query?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  liveness?: ProcessLivenessReader;
  service?: TalkingStickService | null;
}): PortalFoldersResponse {
  const configuredHome = options.homeDir ?? os.homedir();
  const realHome = resolveRealHome(configuredHome);
  const capabilities = readRoomStartCapabilities({
    dataDir: options.dataDir,
    env: options.env,
    homeDir: configuredHome,
    platform: options.platform,
    liveness: options.liveness
  });

  const { ordered: known, byRealPath } = collectKnownFolders(options.dataDir, realHome, options.service);
  const rawQuery = options.query ?? "";
  const trimmed = rawQuery.trim();

  if (!trimmed) {
    return {
      home_display: "~",
      ...capabilities,
      folders: known.slice(0, MAX_FOLDER_RESULTS),
      creatable: null,
      error: null
    };
  }

  const parsed = parsePortalFolderPath(rawQuery, realHome, configuredHome);
  if (!parsed) {
    return {
      home_display: "~",
      ...capabilities,
      folders: [],
      creatable: null,
      error: "Folders must stay inside your home directory."
    };
  }

  // Known folders ranked first by case-insensitive substring match against relative path.
  const needle = parsed.relPath.toLowerCase();
  const results: PortalFolderEntry[] = [];
  const seenRel = new Set<string>();
  for (const entry of known) {
    if (!needle || entry.path.toLowerCase().includes(needle)) {
      results.push(entry);
      seenRel.add(entry.path);
      if (results.length >= MAX_FOLDER_RESULTS) break;
    }
  }

  // One-level directory listing under parentSegments matching leafPrefix.
  const parentSegments = parsed.trailingSlash || parsed.trailingDotLeaf ? parsed.segments : parsed.segments.slice(0, -1);
  const leafPrefix = parsed.trailingDotLeaf ? "." : parsed.trailingSlash ? "" : (parsed.segments[parsed.segments.length - 1] ?? "");
  const parentCandidate = parentSegments.length ? path.join(realHome, ...parentSegments) : realHome;
  const includeDotfolders = leafPrefix.startsWith(".");

  let realParent: string | null = null;
  let parentEscaped = false;
  try {
    const resolvedParent = fs.realpathSync(parentCandidate);
    if (!isInsideRealHome(realHome, resolvedParent, true)) {
      parentEscaped = true;
    } else if (fs.statSync(resolvedParent).isDirectory()) {
      realParent = resolvedParent;
    }
  } catch {
    realParent = null;
  }

  if (parentEscaped) {
    return {
      home_display: "~",
      ...capabilities,
      folders: [],
      creatable: null,
      error: "Folders must stay inside your home directory."
    };
  }

  if (realParent && results.length < MAX_FOLDER_RESULTS) {
    let dirents: fs.Dirent[] = [];
    try {
      dirents = fs.readdirSync(realParent, { withFileTypes: true });
    } catch {
      dirents = [];
    }
    const lowerPrefix = leafPrefix.toLowerCase();
    const matchedChildren: PortalFolderEntry[] = [];
    for (const dirent of dirents) {
      const name = dirent.name;
      if (name.startsWith(".") && !includeDotfolders) continue;
      if (lowerPrefix && !name.toLowerCase().startsWith(lowerPrefix)) continue;
      if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
      const childPath = path.join(realParent, name);
      let realChild: string;
      try {
        realChild = fs.realpathSync(childPath);
        if (!fs.statSync(realChild).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!isInsideRealHome(realHome, realChild, false)) continue;
      const knownMatch = byRealPath.get(realChild);
      const rel = toRelativeHomePath(realHome, realChild);
      if (seenRel.has(rel.path)) continue;
      seenRel.add(rel.path);
      matchedChildren.push(knownMatch ?? {
        path: rel.path,
        display: rel.display,
        source: "dir",
        existing_room: null
      });
    }
    matchedChildren.sort((a, b) => a.path.localeCompare(b.path));
    for (const child of matchedChildren) {
      results.push(child);
      if (results.length >= MAX_FOLDER_RESULTS) break;
    }
  }

  // Offer one-level folder creation only when leaf is a valid plain name, does not exist yet,
  // and parent exists with zero symlinks in the parent chain inside HOME.
  let creatable: PortalFolderCreatable | null = null;
  if (!parsed.trailingSlash && parsed.segments.length > 0 && isValidPlainFolderName(leafPrefix)) {
    try {
      const strictParent = assertNoSymlinkParentChain(realHome, parentSegments);
      const targetPath = path.join(strictParent, leafPrefix);
      if (!fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
        const rel = toRelativeHomePath(realHome, targetPath);
        creatable = {
          path: rel.path,
          display: rel.display,
          full_path: targetPath
        };
      }
    } catch {
      creatable = null;
    }
  }

  return {
    home_display: "~",
    ...capabilities,
    folders: results,
    creatable,
    error: null
  };
}
