import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TalkingStickCommands } from "../commands.js";
import { ProtocolError } from "../errors.js";
import type { DerivedIdentity } from "../identity.js";
import { resolveContextPath } from "../path-resolution.js";
import { changeRoomArchive } from "../room-archive.js";
import { readSeatSnapshot } from "../seat-census.js";
import { resolveLiveServerSocket, type ProcessLivenessReader } from "../server/daemon.js";
import { sendIntakePoke } from "../server/intake.js";
import { inspectServerState } from "../server/root.js";
import { serverPaths, systemProcessLiveness } from "../server/run.js";
import { parseLaunchAgents, type LaunchAgent } from "../workspace-launch.js";
import type { ParsedCommand } from "../cli/parser.js";
import { roomShortName } from "../cli/room-selector.js";
import { pickDeepestRoom } from "../cli/session.js";
import { runHeadlessRoom } from "../cli/up-headless.js";
import {
  assertNoSymlinkParentChain,
  isInsideRealHome,
  isValidPlainFolderName,
  parsePortalFolderPath,
  readRoomStartCapabilities,
  resolveRealHome,
  toRelativeHomePath
} from "./folders.js";

export interface StartPortalRoomInput {
  path: string;
  agents?: LaunchAgent[];
  restricted?: boolean;
  create_folder?: boolean;
  keeper?: string | null;
  keeper_inbox?: string;
}

export interface StartPortalRoomOptions {
  confirmFullAccess?: (dataDir: string) => void;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  liveness?: ProcessLivenessReader;
}

export interface StartPortalRoomWorker {
  agent: LaunchAgent;
  worker: string;
  action: string;
  unrestricted: boolean;
}

export interface StartPortalRoomResult {
  status: "started" | "existing" | "restored";
  room_id: string;
  room: string;
  canonical_path: string;
  display_path: string;
  created_folder: boolean;
  restricted: boolean;
  keeper: string | null;
  workers: StartPortalRoomWorker[];
  skipped: string[];
  note?: string;
}

function resolveOrCreateTargetFolder(
  commands: TalkingStickCommands,
  rawPath: string,
  createFolder: boolean,
  configuredHome: string,
  validateBeforeCreate: () => void
): { realTarget: string; realHome: string; createdFolder: boolean } {
  const realHome = resolveRealHome(configuredHome);
  const parsed = parsePortalFolderPath(rawPath, realHome, configuredHome);
  if (!parsed) {
    throw new ProtocolError("outside_home", "Folders must stay inside your home directory.");
  }
  if (parsed.segments.length === 0 || parsed.trailingDotLeaf) {
    throw new ProtocolError("invalid_input", "Choose a project folder inside your home directory.");
  }

  const existingStat = fs.lstatSync(parsed.candidatePath, { throwIfNoEntry: false });
  if (existingStat) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(parsed.candidatePath);
    } catch {
      throw new ProtocolError("folder_missing", "Folder could not be resolved.");
    }
    if (!isInsideRealHome(realHome, realTarget, false)) {
      throw new ProtocolError("outside_home", "Folders must stay inside your home directory.");
    }
    if (!fs.statSync(realTarget).isDirectory()) {
      throw new ProtocolError("invalid_input", "Choose a folder, not a file.");
    }
    return { realTarget, realHome, createdFolder: false };
  }

  if (!createFolder) {
    throw new ProtocolError("folder_missing", "Folder does not exist. Choose Create folder to make it.");
  }

  const leaf = parsed.segments[parsed.segments.length - 1]!;
  if (!isValidPlainFolderName(leaf)) {
    throw new ProtocolError("invalid_input", "Use a plain single-level folder name.");
  }
  const parentSegments = parsed.segments.slice(0, -1);
  const realParent = assertNoSymlinkParentChain(realHome, parentSegments);

  // Refuse creating a subfolder inside an existing room's folder so we never leave stray dirs behind.
  const parentRoom = pickDeepestRoom(
    commands.listRooms({ context_path: realParent, read_only: true, include_archived: true }).rooms
  );
  if (parentRoom) {
    throw new ProtocolError(
      "invalid_input",
      `That folder is inside existing room ${roomShortName(parentRoom)}. Choose a folder outside existing rooms.`
    );
  }
  validateBeforeCreate();
  const targetPath = path.join(realParent, leaf);

  let createdFolder = false;
  try {
    // Single-level creation only: never create missing parents.
    fs.mkdirSync(targetPath, { recursive: false });
    createdFolder = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new ProtocolError(
        "invalid_input",
        `Could not create folder: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(targetPath);
  } catch {
    throw new ProtocolError("folder_missing", "Created folder could not be resolved.");
  }
  if (!isInsideRealHome(realHome, realTarget, false)) {
    throw new ProtocolError("outside_home", "Folders must stay inside your home directory.");
  }
  if (!fs.statSync(realTarget).isDirectory()) {
    throw new ProtocolError("invalid_input", "Target path exists and is not a folder.");
  }
  return { realTarget, realHome, createdFolder };
}

function syntheticParsedForStart(): ParsedCommand {
  return {
    name: "up",
    positionals: [],
    options: new Map()
  };
}

/**
 * Starts a headless room from the portal or chat, reusing `runHeadlessRoom`.
 * Never starts or installs the rooms server; strictly confines folders to real HOME.
 */
export async function startPortalRoom(
  commands: TalkingStickCommands,
  dataDir: string,
  operator: DerivedIdentity,
  input: StartPortalRoomInput,
  options: StartPortalRoomOptions = {}
): Promise<StartPortalRoomResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const configuredHome = options.homeDir ?? env.HOME ?? os.homedir();
  const restricted = input.restricted === true;

  if (platform === "win32") {
    throw new ProtocolError("harness_unavailable", "Headless workers are not supported on Windows.");
  }

  // Never start or install the rooms server from the portal.
  const snapshot = readSeatSnapshot(dataDir, { env, liveness: options.liveness });
  if (snapshot.kind !== "ready" || snapshot.daemon !== "running") {
    throw new ProtocolError("server_not_running", "Start the rooms server from a terminal before starting a room.");
  }

  const { realTarget, realHome, createdFolder } = resolveOrCreateTargetFolder(
    commands,
    input.path,
    input.create_folder === true,
    configuredHome,
    () => {
      if (input.agents && input.agents.length > 0) {
        const caps = readRoomStartCapabilities({ dataDir, env, homeDir: configuredHome, platform, liveness: options.liveness });
        const missing = input.agents
          .map(agent => caps.harnesses.find(h => h.harness === agent))
          .filter(choice => !choice || !choice.available)
          .map(choice => choice ? `${choice.label} (${choice.reason ?? "unavailable"})` : "unknown");
        if (missing.length > 0) {
          throw new ProtocolError("harness_unavailable", `Cannot start ${missing.join(", ")} here.`);
        }
      }
      if (!restricted) options.confirmFullAccess?.(dataDir);
    }
  );
  const resolved = resolveContextPath(realTarget);
  const displayPath = toRelativeHomePath(realHome, resolved.canonical_context_path).display;

  // If a room already exists for this folder (or owns it), open or restore it instead of starting a second team.
  const existing = pickDeepestRoom(
    commands.listRooms({ context_path: resolved.canonical_context_path, read_only: true, include_archived: true }).rooms
  );
  if (existing) {
    const existingName = roomShortName(existing);
    let status: "existing" | "restored" = "existing";
    let note: string;
    if (existing.archived_at) {
      changeRoomArchive(commands, dataDir, operator, { room_id: existing.room_id, archived: false });
      status = "restored";
      note = `Restored existing archived room ${existingName} instead of starting a second team.`;
    } else if (existing.canonical_path === resolved.canonical_context_path) {
      note = `Opened existing room ${existingName} instead of starting a second team.`;
    } else {
      note = `This folder belongs to existing room ${existingName}; opened it instead of starting a second team.`;
    }
    const currentKeeper = commands.getRoomKeeper(existing.room_id)?.alias ?? null;
    return {
      status,
      room_id: existing.room_id,
      room: existingName,
      canonical_path: existing.canonical_path,
      display_path: toRelativeHomePath(realHome, existing.canonical_path).display,
      created_folder: createdFolder,
      restricted,
      keeper: currentKeeper,
      workers: [],
      skipped: [],
      note
    };
  }

  // Re-verify server is still running immediately before launching headless workers.
  const recheck = readSeatSnapshot(dataDir, { env, liveness: options.liveness });
  if (recheck.kind !== "ready" || recheck.daemon !== "running") {
    throw new ProtocolError("server_not_running", "Start the rooms server from a terminal before starting a room.");
  }

  let outcome: Awaited<ReturnType<typeof runHeadlessRoom>>;
  try {
    outcome = await runHeadlessRoom(
      { commands, close: () => {} },
      syntheticParsedForStart(),
      {
        contextPath: realTarget,
        requested: input.agents && input.agents.length > 0 ? input.agents : undefined,
        restricted,
        preview: false,
        skipService: true,
        suppressKeeperApproval: true,
        disambiguateName: true
      },
      {
        env: { ...env, TALKING_STICK_DATA_DIR: dataDir },
        homeDir: configuredHome,
        platform,
        liveness: options.liveness,
        caller: operator,
        confirmFullAccess: options.confirmFullAccess ?? (() => {})
      }
    );
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const code = /cannot start|not installed|can run headless|not supported on windows/i.test(message)
      ? "harness_unavailable"
      : "invalid_input";
    throw new ProtocolError(code, message);
  }

  const roomId = outcome.roomId;
  if (!roomId) {
    throw new Error("The room started without a room id.");
  }

  // Wake the live daemon so new workers start immediately (best-effort; queue is already durable).
  try {
    const { root } = inspectServerState(dataDir, env);
    const socket = resolveLiveServerSocket(serverPaths(root.dir), options.liveness ?? systemProcessLiveness());
    if (socket) await sendIntakePoke(socket);
  } catch {
    // Existing daemon reconciles on its next tick.
  }

  // Optional keeper assignment is inbox-fenced and falls back to No keeper with a note instead of failing room start.
  let assignedKeeper: string | null = commands.getRoomKeeper(roomId)?.alias ?? null;
  let note: string | undefined;
  if (input.keeper) {
    try {
      const keeper = commands.setRoomKeeper(operator, {
        room_id: roomId,
        alias: input.keeper,
        ...(input.keeper_inbox !== undefined ? { expected: { inbox: input.keeper_inbox } } : {})
      });
      assignedKeeper = keeper?.alias ?? null;
    } catch {
      assignedKeeper = null;
      note = `Started under No keeper because keeper ${input.keeper} changed or is no longer registered.`;
    }
  }

  return {
    status: "started",
    room_id: roomId,
    room: outcome.result.room,
    canonical_path: outcome.result.room_path,
    display_path: displayPath,
    created_folder: createdFolder,
    restricted,
    keeper: assignedKeeper,
    workers: outcome.result.workers.map(worker => ({
      agent: worker.agent,
      worker: worker.worker,
      action: worker.action,
      unrestricted: worker.unrestricted
    })),
    skipped: outcome.result.skipped,
    ...(note ? { note } : {})
  };
}

export const CHAT_ROOMS_START_USAGE =
  "Usage: /rooms start <path> [--agents claude,codex] [--keeper <alias>] [--create] [--restricted]";

function tokenizeShellLike(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote || escaped) {
    throw new ProtocolError("invalid_input", `Unclosed quote or escape. ${CHAT_ROOMS_START_USAGE}`);
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function parseChatRoomStartArgs(raw: string): StartPortalRoomInput {
  const tokens = tokenizeShellLike(raw.trim());
  let folderPath: string | undefined;
  let agents: LaunchAgent[] | undefined;
  let keeper: string | undefined;
  let createFolder = false;
  let restricted = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--create") {
      createFolder = true;
      continue;
    }
    if (token === "--restricted") {
      restricted = true;
      continue;
    }
    if (token === "--agents" || token.startsWith("--agents=")) {
      const value = token === "--agents" ? tokens[++i] : token.slice("--agents=".length);
      if (!value || value.startsWith("--")) {
        throw new ProtocolError("invalid_input", `--agents needs a comma-separated list of harnesses. ${CHAT_ROOMS_START_USAGE}`);
      }
      try {
        agents = parseLaunchAgents(value);
      } catch (error) {
        throw new ProtocolError("invalid_input", error instanceof Error ? error.message : String(error));
      }
      continue;
    }
    if (token === "--keeper" || token.startsWith("--keeper=")) {
      const value = token === "--keeper" ? tokens[++i] : token.slice("--keeper=".length);
      if (!value || value.startsWith("--")) {
        throw new ProtocolError("invalid_input", `--keeper needs a keeper alias. ${CHAT_ROOMS_START_USAGE}`);
      }
      keeper = value;
      continue;
    }
    if (token.startsWith("--")) {
      throw new ProtocolError("invalid_input", `Unknown option ${token}. ${CHAT_ROOMS_START_USAGE}`);
    }
    if (folderPath !== undefined) {
      throw new ProtocolError("invalid_input", `Unexpected extra argument "${token}". ${CHAT_ROOMS_START_USAGE}`);
    }
    folderPath = token;
  }

  if (!folderPath) {
    throw new ProtocolError("invalid_input", CHAT_ROOMS_START_USAGE);
  }
  return {
    path: folderPath,
    ...(agents ? { agents } : {}),
    ...(keeper !== undefined ? { keeper } : {}),
    create_folder: createFolder,
    restricted
  };
}

export function formatPortalRoomStart(result: StartPortalRoomResult): string {
  const parts: string[] = [];
  if (result.status === "started") {
    const workerSummary = result.workers.map(w => `${w.worker} (${w.action})`).join(", ");
    parts.push(`Started #${result.room} (${result.display_path})${workerSummary ? ` · ${workerSummary}` : ""}`);
    if (result.keeper) parts.push(`keeper: ${result.keeper}`);
    parts.push(result.restricted ? "restricted" : "full access");
  } else if (result.status === "restored") {
    parts.push(`Restored #${result.room} (${result.display_path})`);
  } else {
    parts.push(`Opened existing #${result.room} (${result.display_path})`);
  }
  const lines = [parts.join(" · ")];
  if (result.note) lines.push(`Note: ${result.note}`);
  for (const skip of result.skipped) lines.push(`Skipped: ${skip}`);
  return lines.join("\n");
}
