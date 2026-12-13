import { confirmCliHeadlessAccess } from "./headless-access.js";
import type { ApprovalPrompter } from "../keeper-approval.js";
import { approveKeeperAfterLaunch, approveSetKeeperAfterLaunch, type SetKeeperApprovalResult } from "./keeper-approval.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { HerdrRunner, HerdrStartRunner } from "../herdr.js";
import { createSystemStartTimeReader, type StartTimeReader } from "../launch-identity.js";
import { acquireLaunchLock, readLaunchRecord, type LaunchRecord } from "../launch-record.js";
import { openPaneSession } from "../pane-backend.js";
import {
  findOccupiedSeat,
  readSeatSnapshot,
  realDirectoryPath,
  roomResolver,
  seatHarnessLabel,
  seatRoster,
  workerBelongsToRoom,
  type RoomResolver
} from "../seat-census.js";
import { resolveDataDir } from "../config.js";
import { ProtocolError } from "../errors.js";
import {
  ensureFolderTrust,
  renderFolderTrustPreviewLines,
  renderFolderTrustSummaryLines,
  type FolderTrustEntry,
  type FolderTrustOptions
} from "../folder-trust.js";
import type { WorkerSpec } from "../server/adapter.js";
import { parseOpenCodeModelRef } from "../server/adapters/opencode-gate.js";
import { readServerOwnerLock, resolveLiveServerSocket, type ProcessLivenessReader } from "../server/daemon.js";
import { requiredModelCapability } from "../server/worker-model.js";
import { systemLaunchctl, type LaunchctlRunner } from "../server/launchd.js";
import { inspectServerState, prepareServerRoot } from "../server/root.js";
import { serverPaths, systemProcessLiveness } from "../server/run.js";
import { sendIntakePoke } from "../server/intake.js";
import {
  readServerWorkers,
  type ServerSnapshot,
  type ServerWorkerStatus
} from "../server/snapshot.js";
import { ServerStore } from "../server/state.js";
import type { InviteMode, PathRoom, RoomInvite } from "../types.js";
import {
  LAUNCH_AGENTS,
  planWorkspaceLaunch,
  type LaunchAgent,
  type WorkspaceLaunchPlan
} from "../workspace-launch.js";
import {
  DEFAULT_JOIN_TIMEOUT_MS,
  executeWorkspaceLaunch,
  type LaunchAgentOutcome,
  type WorkspaceLaunchResult
} from "../workspace-launch-run.js";
import { deriveCliIdentity } from "./identity.js";
import type { DerivedIdentity } from "../identity.js";
import { printResult } from "./output.js";
import { getStringOption, hasOption, type ParsedCommand } from "./parser.js";
import { roomShortName } from "./room-selector.js";
import { resolveCliTargetOrSet } from "./room-sets.js";
import type { RoomSet } from "../room-sets.js";
import type { Runtime } from "./runtime.js";
import { defaultWorkerPermissions, RESTRICTED_WORKER_NOTE } from "./server-commands.js";
import {
  agentLabel,
  checkHeadlessAgentAvailability,
  describeService,
  ensureService,
  headlessPrefix,
  matchingServiceSearchPath,
  mergeSearchPaths,
  planService,
  servicePathCoversAgent,
  workerSearchPath,
  type HeadlessService,
  type HeadlessUpOptions
} from "./up-headless.js";

export const ROOM_INVITE_USAGE =
  "tt invite <harness> [--in ROOM|SET | --set SET] [--headless | --pane] [--model M] [--restricted] [--print] [--json]";

const ALLOWED_INVITE_OPTIONS = new Set([
  "in", "set", "headless", "pane", "model", "restricted", "print", "json", "text", "agent"
]);

class SeatOccupiedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeatOccupiedError";
  }
}

export interface InviteCommandOptions {
  cwd?: string;
  approvalPrompter?: ApprovalPrompter;
  confirmFullAccess?: (dataDir: string) => void | Promise<void>;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  launchctl?: LaunchctlRunner;
  liveness?: ProcessLivenessReader;
  installService?: HeadlessUpOptions["installService"];
  runner?: HerdrRunner;
  startRunner?: HerdrStartRunner;
  readStartTime?: StartTimeReader;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  joinTimeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface InviteHeadlessResult {
  status: "invited" | "preview";
  mode: "headless";
  auto_headless: boolean;
  room_id: string;
  room: string;
  canonical_path: string;
  harness: LaunchAgent;
  worker_id: string;
  worker_action: "add" | "added" | "restart" | "restarted";
  model: string | null;
  restricted: boolean;
  invited_by: string;
  invite?: RoomInvite;
  event_seq?: number;
  service: HeadlessService;
  next_steps: string[];
}

export interface InvitePaneResult {
  status: "invited" | "preview" | "blocked" | "partial" | "needs_confirmation";
  mode: "pane";
  room_id: string;
  room: string;
  canonical_path: string;
  harness: LaunchAgent;
  model: string | null;
  invited_by: string;
  invite?: RoomInvite;
  event_seq?: number;
  plan?: WorkspaceLaunchPlan;
  agent?: LaunchAgentOutcome;
  launch?: WorkspaceLaunchResult;
  folder_trust?: FolderTrustEntry[];
  next_steps: string[];
}

export type InviteResult = InviteHeadlessResult | InvitePaneResult;

export function parseInviteHarness(raw: string | undefined): LaunchAgent {
  if (!raw?.trim()) {
    throw new Error(`Usage: ${ROOM_INVITE_USAGE}`);
  }
  const normalized = raw.trim().toLowerCase() === "agy" ? "antigravity" : raw.trim().toLowerCase();
  if (!(LAUNCH_AGENTS as string[]).includes(normalized)) {
    throw new Error(`Unsupported harness "${raw}". Supported: claude, codex, grok, agy, opencode.`);
  }
  return normalized as LaunchAgent;
}

function validateModelForInvite(harness: LaunchAgent, mode: InviteMode, model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const trimmed = model.trim();
  if (!trimmed || trimmed.startsWith("-")) throw new Error("--model needs a value.");
  if (harness === "opencode") {
    parseOpenCodeModelRef(trimmed);
  }
  if (mode === "headless" && harness === "antigravity") {
    throw new Error("Antigravity does not accept --model at add time. Start the worker first, then switch its model with /model, tt server model or Orrery.");
  }
  return trimmed;
}

function assertLiveServerSupportsInviteModel(
  harness: LaunchAgent,
  mode: InviteMode,
  model: string | undefined,
  dataDir: string,
  env: NodeJS.ProcessEnv,
  liveness?: ProcessLivenessReader
): void {
  if (mode !== "headless" || harness !== "grok" || model === undefined) return;
  const state = inspectServerState(dataDir, env);
  const owner = readServerOwnerLock(serverPaths(state.root.dir).lock);
  const requiredCap = requiredModelCapability("grok");
  if (
    typeof owner === "object" &&
    (liveness ?? systemProcessLiveness())(owner.pid, owner.process_started_at) === "alive" &&
    !(owner.capabilities ?? []).includes(requiredCap)
  ) {
    throw new Error(
      "The running rooms server does not support Grok --model pins yet. Restart the rooms server (tt server restart) before inviting Grok with --model, or omit --model to use Grok's default."
    );
  }
}

function chooseWorkerName(
  roomName: string,
  canonicalPath: string,
  harness: LaunchAgent,
  existing: readonly ServerWorkerStatus[],
  reserved?: ReadonlySet<string>
): string {
  const prefix = headlessPrefix(roomName);
  const label = agentLabel(harness);
  const base = `${prefix}-${label}`.slice(0, 48).replace(/-+$/, "");
  const conflict = existing.find((worker) => worker.worker_id === base);
  if (!conflict && !reserved?.has(base)) return base;
  const hash = createHash("sha256").update(canonicalPath).digest("hex").slice(0, 6);
  const maxPrefix = Math.max(1, 48 - label.length - hash.length - 2);
  const disambiguated = `${prefix.slice(0, maxPrefix).replace(/-+$/, "") || "room"}-${label}-${hash}`;
  if (existing.some((worker) => worker.worker_id === disambiguated) || reserved?.has(disambiguated)) {
    throw new Error(
      conflict
        ? `Worker name ${base} is already used by ${conflict.harness} in ${conflict.cwd}.`
        : `Worker name ${base} is already planned for another room in this set.`
    );
  }
  return disambiguated;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function handleInviteCommand(
  runtime: Runtime,
  parsed: ParsedCommand,
  resolveRoom: () => PathRoom,
  options: InviteCommandOptions = {}
): Promise<void> {
  for (const key of parsed.options.keys()) {
    if (!ALLOWED_INVITE_OPTIONS.has(key)) {
      throw new Error(`Unknown option --${key} for invite.\n${ROOM_INVITE_USAGE}`);
    }
  }
  if (hasOption(parsed, "in") && !getStringOption(parsed, "in")) {
    throw new Error("--in needs a room or saved set.");
  }
  if (hasOption(parsed, "set") && !getStringOption(parsed, "set")) {
    throw new Error("--set needs a saved set name.");
  }
  if (hasOption(parsed, "in") && hasOption(parsed, "set")) {
    throw new Error("Use either --in or --set, not both.");
  }
  if (hasOption(parsed, "model") && !getStringOption(parsed, "model")) {
    throw new Error("--model needs a value.");
  }
  if (parsed.positionals.length !== 1) {
    throw new Error(`Usage: ${ROOM_INVITE_USAGE}`);
  }
  const wantHeadless = hasOption(parsed, "headless");
  const wantPane = hasOption(parsed, "pane");
  if (wantHeadless && wantPane) {
    throw new Error("--headless and --pane are mutually exclusive.");
  }

  const harness = parseInviteHarness(parsed.positionals[0]);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const preview = hasOption(parsed, "print");
  const restricted = hasOption(parsed, "restricted");
  const identity = deriveCliIdentity(parsed);
  options = { ...options, confirmFullAccess: options.confirmFullAccess ?? (dataDir => confirmCliHeadlessAccess(dataDir, hasOption(parsed, "json"))) };

  // Resolve --set or --in through the shared target/set resolver before single-room fallback.
  const setOption = getStringOption(parsed, "set");
  const inOption = getStringOption(parsed, "in");
  let room: PathRoom;
  if (setOption !== undefined) {
    const resolved = resolveCliTargetOrSet(runtime, setOption, {
      cwd: options.cwd,
      homeDir: options.homeDir,
      forceSet: true,
      readOnly: preview
    });
    if (resolved.kind !== "set") throw new Error(`No saved set named "${setOption}".`);
    await handleSetInvite(runtime, parsed, resolved.set, harness, identity, {
      env, platform, preview, restricted, wantPane, options
    });
    return;
  } else if (inOption !== undefined) {
    const resolved = resolveCliTargetOrSet(runtime, inOption, {
      cwd: options.cwd,
      homeDir: options.homeDir,
      includeRoomSelectors: true,
      readOnly: preview
    });
    if (resolved.kind === "set") {
      await handleSetInvite(runtime, parsed, resolved.set, harness, identity, {
        env, platform, preview, restricted, wantPane, options
      });
      return;
    }
    if (resolved.kind === "room") {
      room = resolved.room;
    } else {
      const covered = runtime.commands.listRooms({ context_path: resolved.path, read_only: preview }).rooms
        .find((candidate) => candidate.state !== "closed");
      if (!covered) throw new Error(`No open room covers ${resolved.path}. Run \`tt room list --all\` to see rooms.`);
      room = covered;
    }
  } else {
    // Target room resolved without joining; admission checked before any side effect.
    room = resolveRoom();
  }
  const result = await inviteToRoom(runtime, room.room_id, harness, identity, {
    ...options,
    mode: wantHeadless ? "headless" : wantPane ? "pane" : undefined,
    preview,
    restricted,
    model: getStringOption(parsed, "model"),
    onProgress: (message) => { process.stderr.write(`[tt invite] ${message}\n`); }
  });
  const launched = result.mode === "headless"
    ? result.status === "invited" && result.service.state !== "not_started" : Boolean(result.invite);
  const approval = launched && !preview
    ? await approveKeeperAfterLaunch(runtime, parsed, room.room_id, env, options.approvalPrompter) : undefined;
  const rendered = result.mode === "headless" ? renderHeadlessInvite(result) : renderPaneInvite(result, { env, homeDir: options.homeDir });
  printResult(parsed, { ...result, ...approval }, () => [rendered, approval?.keeper_message].filter(Boolean).join("\n"));
  if (result.mode === "headless" ? !preview && result.service.state === "not_started"
    : result.status !== "invited" && result.status !== "preview") process.exitCode = 1;
}

export async function inviteToRoom(
  runtime: Runtime,
  roomId: string,
  harness: LaunchAgent,
  identity: DerivedIdentity,
  options: InviteCommandOptions & { mode?: InviteMode; preview?: boolean; restricted?: boolean; model?: string } = {}
): Promise<InviteResult> {
  options.signal?.throwIfAborted();
  const room = runtime.commands.assertRoomAdmission(roomId);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const preview = options.preview ?? false;
  const restricted = options.restricted ?? false;

  // Detect pane host without mutating anything.
  const readMembers = () => runtime.commands.getRoomState({ room_id: room.room_id }).members;
  const panes = openPaneSession(env, {
    runner: options.runner,
    startRunner: options.startRunner,
    readMembers
  });

  if (options.mode === "pane" && !panes.context) {
    throw new Error("Cannot invite a pane outside Herdr or tmux; omit --pane to start headless, or run inside Herdr or tmux.");
  }
  const mode = options.mode ?? (panes.context ? "pane" : "headless");
  const autoHeadless = options.mode === undefined && mode === "headless";

  if (mode === "pane" && restricted) {
    throw new Error("--restricted applies to headless workers; add --headless. Pane launches use each harness's own permission defaults.");
  }
  const model = validateModelForInvite(harness, mode, options.model);

  const dataDir = resolveDataDir({ env });
  assertLiveServerSupportsInviteModel(harness, mode, model, dataDir, env, options.liveness);
  const members = readMembers();
  const snapshot = readSeatSnapshot(dataDir, { env, liveness: options.liveness });
  const occupied = findOccupiedSeat({
    harness,
    roomCanonicalPath: room.canonical_path,
    members,
    workers: knownSeatWorkers(snapshot),
    resolveRoom: inviteRoomResolver(runtime)
  });
  if (occupied) {
    throw new Error(occupied.detail);
  }

  return mode === "headless"
    ? inviteHeadless(runtime, room, harness, identity, {
        env, platform, preview, restricted, model, autoHeadless, dataDir, options
      })
    : invitePane(runtime, room, harness, identity, {
        env, platform, preview, model, dataDir, panes, readMembers, options
      });
}

/** Workers the census counts; a roster that cannot be read refuses the invite. */
function knownSeatWorkers(snapshot: ServerSnapshot): ServerWorkerStatus[] {
  const roster = seatRoster(snapshot);
  if (roster.kind === "unknown") throw new Error(`${roster.detail} Nothing was started.`);
  return roster.workers;
}

function inviteRoomResolver(runtime: Pick<Runtime, "commands">): RoomResolver {
  return roomResolver((dir) => runtime.commands.peekRoomForPath({ context_path: dir }));
}

async function inviteHeadless(
  runtime: Pick<Runtime, "commands">,
  room: PathRoom,
  harness: LaunchAgent,
  identity: DerivedIdentity,
  context: {
    env: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
    preview: boolean;
    restricted: boolean;
    model: string | undefined;
    autoHeadless: boolean;
    dataDir: string;
    skipService?: boolean;
    beforeWrite?: () => void;
    openRoomOnCommit?: () => PathRoom;
    reservedWorkerNames?: Set<string>;
    options: InviteCommandOptions;
  }
): Promise<InviteHeadlessResult> {
  const actor = identity.agent_id;
  const { env, platform, preview, restricted, model, autoHeadless, dataDir, options } = context;
  const launchctl = options.launchctl ?? systemLaunchctl;
  if (platform === "win32") {
    throw new Error("Headless workers run on macOS and Linux; the server has no Windows process control yet.");
  }
  if (!fs.statSync(room.canonical_path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${room.canonical_path} is not a directory on disk; cannot start a headless worker there.`);
  }
  const cwd = realDirectoryPath(room.canonical_path);
  const roomName = roomShortName(room);

  const state = inspectServerState(dataDir, env);
  if (state.kind === "legacy" || state.kind === "migrating") {
    throw new Error(`Server state in ${state.root.dataDir} must move to ${state.root.dir} first: run tt server migrate.`);
  }
  assertLiveServerSupportsInviteModel(harness, "headless", model, dataDir, env, options.liveness);

  const callerPath = workerSearchPath(env, options.homeDir, platform);
  const servicePath = matchingServiceSearchPath(dataDir, state.root, platform, options.homeDir);
  const searchPath = servicePath ? mergeSearchPaths(servicePath, callerPath) : callerPath;
  const workerEnv = { ...env, PATH: searchPath };

  const availability = checkHeadlessAgentAvailability(harness, workerEnv, options.homeDir, platform);
  if (!availability.ok) {
    const message = `Cannot start ${agentLabel(harness)} headlessly here (${availability.reason}).`;
    if (context.beforeWrite) throw new ProtocolError("harness_unavailable", message);
    throw new Error(message);
  }

  const resolveRoom = inviteRoomResolver(runtime);
  const planWorker = (
    workers: readonly ServerWorkerStatus[],
    currentRoomId: string = room.room_id
  ): { workerId: string; action: "add" | "restart" } => {
    const occupied = findOccupiedSeat({
      harness,
      roomCanonicalPath: room.canonical_path,
      members: currentRoomId ? runtime.commands.getRoomState({ room_id: currentRoomId }).members : [],
      workers,
      resolveRoom
    });
    if (occupied) throw new SeatOccupiedError(occupied.detail);
    const same = workers.find((worker) =>
      worker.harness === harness && workerBelongsToRoom(worker.cwd, room.canonical_path, resolveRoom)
    );
    // The census above leaves only a stopped worker with no live generation.
    if (same) return { workerId: same.worker_id, action: "restart" };
    return { workerId: chooseWorkerName(roomName, cwd, harness, workers, context.reservedWorkerNames), action: "add" };
  };

  const buildNextSteps = (service: HeadlessService): string[] => {
    const next: string[] = [];
    if (service.state === "not_started" || service.state === "unknown") next.push(service.remedy);
    next.push(`Watch the room: tt chat ${shellQuote(cwd)}`);
    next.push("The worker joins within a minute; tt server status shows its startup.");
    return next;
  };

  if (preview) {
    const snapshot = readSeatSnapshot(dataDir, { env, liveness: options.liveness });
    const planned = planWorker(knownSeatWorkers(snapshot));
    if (planned.action === "add") context.reservedWorkerNames?.add(planned.workerId);
    const daemon = snapshot.kind === "ready" ? snapshot.daemon : snapshot.kind === "none" ? "stopped" : "unknown";
    const service = context.skipService
      ? { state: "running" as const }
      : planService(daemon, dataDir, state.root, platform, options.homeDir, launchctl);
    const result: InviteHeadlessResult = {
      status: "preview",
      mode: "headless",
      auto_headless: autoHeadless,
      room_id: room.room_id,
      room: roomName,
      canonical_path: cwd,
      harness,
      worker_id: planned.workerId,
      worker_action: planned.action,
      model: model ?? null,
      restricted,
      invited_by: actor,
      service,
      next_steps: buildNextSteps(service)
    };
    return result;
  }

  if (!restricted) await options.confirmFullAccess?.(dataDir);
  const inviteId = randomUUID();
  const root = prepareServerRoot(dataDir, env);
  // The room lock pane up, headless up and pane invite share; planWorker re-reads the census under it.
  const release = acquireLaunchLock(dataDir, room.canonical_path);
  let applied: { workerId: string; action: "added" | "restarted"; previousRow: ReturnType<ServerStore["worker"]> };
  let resolvedRoomId = room.room_id;
  let created: ReturnType<Runtime["commands"]["createRoomInvite"]>;
  try {
    context.beforeWrite?.();
    const store = new ServerStore(serverPaths(root.dir).database);
    try {
      const at = new Date().toISOString();
      applied = store.transaction(() => {
        if (!resolvedRoomId) {
          const existingRoom = runtime.commands.listRooms({ read_only: true }).rooms
            .find((candidate) => candidate.state !== "closed" && candidate.canonical_path === room.canonical_path);
          if (existingRoom) resolvedRoomId = existingRoom.room_id;
        }
        if (resolvedRoomId) runtime.commands.assertRoomAdmission(resolvedRoomId);
        const planned = planWorker(readServerWorkers(store.db), resolvedRoomId);
        if (!resolvedRoomId && context.openRoomOnCommit) {
          const opened = context.openRoomOnCommit();
          resolvedRoomId = opened.room_id;
          runtime.commands.assertRoomAdmission(resolvedRoomId);
        }
        const pinPath = searchPath && !(servicePath && servicePathCoversAgent(harness, servicePath, env, options.homeDir, platform));
        const spec: WorkerSpec = {
          worker_id: planned.workerId,
          harness,
          cwd,
          ...(model ? { model } : {}),
          permissions: defaultWorkerPermissions(harness, { restricted }),
          env: [
            ...(pinPath ? [{ name: "PATH", from: "literal" as const, value: searchPath }] : []),
            ...(harness === "opencode" && availability.openCodeExecutable
              ? [{ name: "OPENCODE_EXECUTABLE", from: "literal" as const, value: availability.openCodeExecutable }]
              : []),
            { name: "TT_INVITE_ID", from: "literal" as const, value: inviteId }
          ]
        };
        if (planned.action === "restart") {
          const previousRow = store.worker(planned.workerId);
          // Re-arm a stopped worker cleanly with the invited spec (model, permissions, invite id).
          store.db.prepare(
            `UPDATE workers
             SET spec_json = ?, desired = 'running', desired_version = desired_version + 1,
                 fresh_next = 1, restart_next = 0, hold_reason = NULL, next_start_at = NULL
             WHERE worker_id = ?`
          ).run(JSON.stringify(spec), planned.workerId);
          store.audit(at, actor, "invite_restart", planned.workerId, { harness, invite_id: inviteId });
          return { workerId: planned.workerId, action: "restarted" as const, previousRow };
        }
        store.addWorker(spec, actor, at);
        return { workerId: planned.workerId, action: "added" as const, previousRow: null };
      });
    } finally {
      store.close();
    }

    try {
      created = runtime.commands.createRoomInvite(identity, {
        invite_id: inviteId,
        room_id: resolvedRoomId,
        harness,
        mode: "headless",
        worker_id: applied.workerId,
        model: model ?? null,
        restricted
      });
    } catch (error) {
      // Roll back the server worker mutation so no worker is left without a matching invite.
      const rollback = new ServerStore(serverPaths(root.dir).database);
      try {
        rollback.transaction(() => {
          if (applied.action === "added") {
            rollback.removeWorker(applied.workerId);
          } else if (applied.previousRow) {
            rollback.db.prepare(
              `UPDATE workers
               SET spec_json = ?, desired = ?, desired_version = ?, fresh_next = ?, restart_next = ?, hold_reason = ?, next_start_at = ?,
                 hold_boot_count = ?
               WHERE worker_id = ?`
            ).run(
              applied.previousRow.spec_json,
              applied.previousRow.desired,
              applied.previousRow.desired_version,
              applied.previousRow.fresh_next,
              applied.previousRow.restart_next,
              applied.previousRow.hold_reason,
              applied.previousRow.next_start_at,
              applied.previousRow.hold_boot_count ?? 0,
              applied.workerId
            );
          }
        });
      } finally {
        rollback.close();
      }
      throw error;
    }
  } finally {
    release();
  }
  const service = context.skipService
    ? { state: "running" as const }
    : ensureService(
        dataDir,
        root,
        platform,
        { env, homeDir: options.homeDir, platform, launchctl, liveness: options.liveness, installService: options.installService },
        launchctl,
        searchPath
      );
  const result: InviteHeadlessResult = {
    status: "invited",
    mode: "headless",
    auto_headless: autoHeadless,
    room_id: resolvedRoomId,
    room: roomName,
    canonical_path: cwd,
    harness,
    worker_id: applied.workerId,
    worker_action: applied.action,
    model: model ?? null,
    restricted,
    invited_by: actor,
    invite: created.invite,
    ...(created.event_seq !== null ? { event_seq: created.event_seq } : {}),
    service,
    next_steps: buildNextSteps(service)
  };
  return result;
}

/** The portal may use an existing daemon, never set one up or open or retarget a room. */
export async function inviteHeadlessFromPortal(
  commands: Runtime["commands"], dataDir: string, identity: DerivedIdentity,
  input: { room_id: string; harness: LaunchAgent; restricted: boolean },
  options: InviteCommandOptions = {}
): Promise<InviteHeadlessResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (platform === "win32") throw new ProtocolError("harness_unavailable", "Headless workers are not supported on Windows.");
  const checkRoom = () => {
    const admitted = commands.assertRoomAdmission(input.room_id);
    const listed = commands.listRooms({ read_only: true }).rooms.find(room => room.room_id === input.room_id);
    if (!listed || listed.move === "moving" || listed.move === "moved") {
      throw new ProtocolError("room_moving", "The room is moving.");
    }
    if (!fs.statSync(admitted.canonical_path, { throwIfNoEntry: false })?.isDirectory()) {
      throw new ProtocolError("folder_missing", "The room folder is missing.");
    }
    return admitted;
  };
  const checkServer = () => {
    const snapshot = readSeatSnapshot(dataDir, { env, liveness: options.liveness });
    if (snapshot.kind !== "ready" || snapshot.daemon !== "running") {
      throw new ProtocolError("server_not_running", "Start the server from the terminal before adding members.");
    }
  };
  const room = checkRoom();
  checkServer();
  try {
    const result = await inviteHeadless({ commands }, room, input.harness, identity, {
      env, platform, dataDir, restricted: input.restricted, preview: false, model: undefined,
      autoHeadless: false, skipService: true, options,
      beforeWrite: () => {
        const current = checkRoom();
        if (current.canonical_path !== room.canonical_path) throw new ProtocolError("room_moving", "The room moved.");
        checkServer();
      }
    });
    // The invite is durable. A failed poke must not turn it into a failed invite.
    try {
      const { root } = inspectServerState(dataDir, env);
      const socket = resolveLiveServerSocket(serverPaths(root.dir), options.liveness ?? systemProcessLiveness());
      if (socket) await sendIntakePoke(socket);
    } catch { /* the existing daemon will reconcile on its next tick */ }
    return result;
  } catch (error) {
    if (error instanceof SeatOccupiedError) throw new ProtocolError("seat_occupied", error.message);
    throw error;
  }
}

async function invitePane(
  runtime: Runtime,
  room: PathRoom,
  harness: LaunchAgent,
  identity: DerivedIdentity,
  context: {
    env: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
    preview: boolean;
    model: string | undefined;
    dataDir: string;
    panes: ReturnType<typeof openPaneSession>;
    readMembers: () => ReturnType<Runtime["commands"]["getRoomState"]>["members"];
    options: InviteCommandOptions;
  }
): Promise<InvitePaneResult> {
  const actor = identity.agent_id;
  const { env, platform, preview, model, dataDir, panes, readMembers, options } = context;
  const readStartTime = options.readStartTime ?? createSystemStartTimeReader();
  const roomName = roomShortName(room);
  const contextPath = fs.statSync(room.canonical_path, { throwIfNoEntry: false })?.isDirectory()
    ? room.canonical_path
    : process.cwd();
  const inviteId = preview ? "<invite-id>" : randomUUID();

  const release = preview ? () => {} : acquireLaunchLock(dataDir, room.canonical_path);
  try {
    const record = readLaunchRecord(dataDir, room.canonical_path);
    const plan = planWorkspaceLaunch({
      agents: [harness],
      context_path: contextPath,
      topology: "here",
      herdr: panes.context,
      backend: panes.backend,
      runner: panes.runner,
      room: { room_id: room.room_id, members: readMembers() },
      pin_room_id: room.room_id,
      readStartTime,
      record,
      skip_chat: true,
      ...(model ? { agent_models: { [harness]: model } } : {}),
      agent_env: { [harness]: { TT_INVITE_ID: inviteId } },
      env,
      homeDir: options.homeDir,
      platform
    });

    if (preview) {
      const result: InvitePaneResult = {
        status: plan.status === "ready" ? "preview" : plan.status,
        mode: "pane",
        room_id: room.room_id,
        room: roomName,
        canonical_path: plan.canonical_path,
        harness,
        model: model ?? null,
        invited_by: actor,
        plan,
        ...(plan.folder_trust?.length ? { folder_trust: plan.folder_trust } : {}),
        next_steps: []
      };
      return result;
    }

    // Re-check admission & seat census under the launch lock before mutating anything.
    runtime.commands.assertRoomAdmission(room.room_id);
    const snapshot = readSeatSnapshot(dataDir, { env, liveness: options.liveness });
    const occupied = findOccupiedSeat({
      harness,
      roomCanonicalPath: room.canonical_path,
      members: readMembers(),
      workers: knownSeatWorkers(snapshot),
      resolveRoom: inviteRoomResolver(runtime)
    });
    if (occupied) throw new Error(occupied.detail);

    if (plan.status !== "ready") {
      const result: InvitePaneResult = {
        status: plan.status,
        mode: "pane",
        room_id: room.room_id,
        room: roomName,
        canonical_path: plan.canonical_path,
        harness,
        model: model ?? null,
        invited_by: actor,
        plan,
        next_steps: []
      };
      return result;
    }

    const folderTrust = plan.agents.some((agent) => agent.action === "launch")
      ? ensureFolderTrust([harness], plan.canonical_path, { env, homeDir: options.homeDir, now: options.now })
      : [];

    // Reserve the room_invites token before launch so TT_INVITE_ID resolves on
    // join, but emit the transcript event only once the pane actually started.
    const reserved = runtime.commands.createRoomInvite(identity, {
      invite_id: inviteId,
      room_id: room.room_id,
      harness,
      mode: "pane",
      model: model ?? null,
      restricted: false,
      emit_event: false
    });

    const launchRecord: LaunchRecord = record ?? {
      canonical_path: plan.canonical_path,
      chat_pane_id: null,
      agents: {},
      updated_at: new Date((options.now ?? Date.now)()).toISOString()
    };
    const previousAgent = launchRecord.agents[harness];
    const startupAbort = new AbortController();
    const signal = options.signal ? AbortSignal.any([startupAbort.signal, options.signal]) : startupAbort.signal;
    const cancelStartup = () => startupAbort.abort();
    process.once("SIGINT", cancelStartup);
    process.once("SIGTERM", cancelStartup);
    let launch: WorkspaceLaunchResult;
    try {
      launch = await executeWorkspaceLaunch(plan, {
        runner: panes.runner,
        startRunner: panes.startRunner,
        signal,
        readStartTime,
        readMembers: () => readMembers(),
        dataDir,
        record: launchRecord,
        joinTimeoutMs: options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS,
        sleep: options.sleep ?? ((ms) => sleep(ms, undefined, { signal })),
        now: options.now,
        onProgress: options.onProgress
      });
    } catch (error) {
      const agent = launchRecord.agents[harness];
      // After a start may have reached the pane, keep the invitation so a
      // late join can still claim it, even if the console stopped waiting.
      if (agent && agent !== previousAgent && agent.pane_id &&
          ["starting", "started", "confirmed", "ambiguous"].includes(agent.state)) {
        runtime.commands.publishRoomInviteEvent(room.room_id, inviteId);
      } else {
        runtime.commands.deleteUnjoinedRoomInvite(room.room_id, inviteId);
      }
      throw error;
    } finally {
      process.off("SIGINT", cancelStartup);
      process.off("SIGTERM", cancelStartup);
    }

    if (folderTrust.length > 0) launch.folder_trust = folderTrust;
    const agent = launch.agents[0];
    const ok = launch.status === "launched" || launch.status === "nothing_to_do";
    const launchFailedBeforeStart = !ok && (agent?.state === "failed" || agent?.state === "blocked" || agent?.state === "not_started");
    let eventSeq: number | undefined;
    let inviteRecord: RoomInvite | undefined;
    if (launchFailedBeforeStart && runtime.commands.deleteUnjoinedRoomInvite(room.room_id, inviteId)) {
      inviteRecord = undefined;
    } else {
      eventSeq = runtime.commands.publishRoomInviteEvent(room.room_id, inviteId);
      inviteRecord = runtime.commands.listRoomInvites({ room_id: room.room_id })
        .find((row) => row.invite_id === inviteId) ?? reserved.invite;
    }
    const result: InvitePaneResult = {
      status: ok ? "invited" : launch.status === "blocked" ? "blocked" : "partial",
      mode: "pane",
      room_id: room.room_id,
      room: roomName,
      canonical_path: launch.canonical_path,
      harness,
      model: model ?? null,
      invited_by: actor,
      ...(inviteRecord ? { invite: inviteRecord } : {}),
      ...(eventSeq !== undefined ? { event_seq: eventSeq } : {}),
      agent,
      launch,
      ...(folderTrust.length > 0 ? { folder_trust: folderTrust } : {}),
      next_steps: launch.next_steps
    };
    return result;
  } finally {
    release();
  }
}

export function renderHeadlessInvite(result: InviteHeadlessResult): string {
  const label = seatHarnessLabel(result.harness);
  const heading = result.status === "preview" ? "Invite preview" : "Invited";
  const lines: string[] = [];
  if (result.auto_headless) {
    lines.push("Not in a Herdr or tmux pane; starting headless.");
  }
  const verb = result.worker_action === "add" ? `would add headless worker ${result.worker_id}`
    : result.worker_action === "added" ? `added headless worker ${result.worker_id}`
    : result.worker_action === "restart" ? `would restart stopped headless worker ${result.worker_id}`
    : `restarted stopped headless worker ${result.worker_id}`;
  const perms = result.restricted ? "restricted" : "unrestricted";
  const modelText = result.model ? ` · configured model ${result.model}` : "";
  lines.push(`${heading} ${label} to #${result.room} (${result.canonical_path}): ${verb} · ${perms}${modelText}`);
  if (result.restricted) {
    lines.push(RESTRICTED_WORKER_NOTE);
  }
  lines.push(describeService(result.service));
  if (result.next_steps.length > 0) {
    lines.push("", "Next:", ...result.next_steps.map((step) => `  - ${step}`));
  }
  return lines.join("\n");
}

export function renderPaneInvite(
  result: InvitePaneResult,
  trustDisplay: Pick<FolderTrustOptions, "env" | "homeDir"> = {}
): string {
  const label = seatHarnessLabel(result.harness);
  const modelText = result.model ? ` · configured model ${result.model}` : "";
  if (result.status === "preview" && result.plan) {
    const lines = [`Invite preview: ${label} in a pane for #${result.room} (${result.canonical_path})${modelText}`];
    const previewTrust = result.folder_trust ?? result.plan.folder_trust;
    if (previewTrust && previewTrust.length > 0) {
      lines.push("", "Folder trust:", ...renderFolderTrustPreviewLines(previewTrust, trustDisplay));
    }
    if (result.plan.steps.length > 0) {
      lines.push("", "Steps (nothing has been run):");
      result.plan.steps.forEach((step, index) => {
        lines.push(`  ${index + 1}. ${step.description}`, `     ${step.argv.map(shellQuote).join(" ")}`);
      });
    }
    return lines.join("\n");
  }
  if ((result.status === "blocked" || result.status === "needs_confirmation") && result.plan) {
    const lines = [`Cannot invite ${label} in a pane for #${result.room} — ${result.status}`];
    for (const check of result.plan.checks.filter((candidate) => candidate.status === "failed")) {
      lines.push(`  failed: ${check.name}: ${check.detail}${check.remedy ? ` (fix: ${check.remedy})` : ""}`);
    }
    for (const agent of result.plan.agents.filter((candidate) => candidate.action === "inspect")) {
      lines.push(`  inspect: ${agent.reason}`);
    }
    return lines.join("\n");
  }
  const pane = result.agent?.pane_id ? ` (${result.agent.pane_id})` : "";
  const member = result.agent?.member_id ? ` as ${result.agent.member_id}` : "";
  const detail = result.agent?.detail ? ` — ${result.agent.detail}` : "";
  const lines = [
    `Invited ${label} in a pane for #${result.room} (${result.canonical_path})${modelText}: ${result.agent?.state ?? result.status}${pane}${member}${detail}`
  ];
  const trustLines = result.folder_trust ? renderFolderTrustSummaryLines(result.folder_trust, trustDisplay) : [];
  if (trustLines.length > 0) {
    lines.push("", ...trustLines);
  }
  if (result.next_steps.length > 0) {
    lines.push("", "Next:", ...result.next_steps.map((step) => `  - ${step}`));
  }
  return lines.join("\n");
}

export function renderChatPaneInvite(
  result: InvitePaneResult,
  trustDisplay: Pick<FolderTrustOptions, "env" | "homeDir"> = {}
): string[] {
  if (result.status === "preview" || result.status === "blocked" || result.status === "needs_confirmation") {
    return [renderPaneInvite(result, trustDisplay)];
  }
  const lines = result.folder_trust ? renderFolderTrustSummaryLines(result.folder_trust, trustDisplay) : [];
  if (result.agent?.detail) lines.push(result.agent.detail);
  lines.push(...result.next_steps);
  const pane = result.agent?.pane_id ? ` (${result.agent.pane_id})` : "";
  const state = result.agent?.state ?? result.status;
  lines.push(`Invited ${seatHarnessLabel(result.harness)} in a pane: ${state}${pane}`);
  return lines;
}

interface SetInviteRoomOutcome {
  canonical_path: string;
  room: string;
  room_id: string | null;
  status: "invited" | "preview" | "skipped" | "failed";
  worker_id?: string;
  worker_action?: InviteHeadlessResult["worker_action"];
  invite?: RoomInvite;
  detail?: string;
  error?: string;
}

interface SetInviteResult {
  status: "invited" | "nothing_to_invite" | "preview" | "partial" | "failed";
  set: string;
  mode: "headless";
  harness: LaunchAgent;
  model: string | null;
  restricted: boolean;
  rooms: SetInviteRoomOutcome[];
  service: HeadlessService;
  keeper_approval?: SetKeeperApprovalResult["keeper_approval"];
  keeper_message?: string;
  set_keeper?: SetKeeperApprovalResult["set_keeper"];
}

async function handleSetInvite(
  runtime: Runtime,
  parsed: ParsedCommand,
  set: RoomSet,
  harness: LaunchAgent,
  identity: DerivedIdentity,
  context: {
    env: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
    preview: boolean;
    restricted: boolean;
    wantPane: boolean;
    options: InviteCommandOptions;
  }
): Promise<void> {
  const { env, platform, preview, restricted, wantPane, options } = context;
  if (wantPane) {
    throw new Error("Set invites run headlessly; omit --pane.");
  }
  if (platform === "win32") {
    throw new Error("Headless workers run on macOS and Linux; the server has no Windows process control yet.");
  }
  const model = validateModelForInvite(harness, "headless", getStringOption(parsed, "model"));
  const dataDir = resolveDataDir({ env });
  const launchctl = options.launchctl ?? systemLaunchctl;

  const state = inspectServerState(dataDir, env);
  if (state.kind === "legacy" || state.kind === "migrating") {
    throw new Error(`Server state in ${state.root.dataDir} must move to ${state.root.dir} first: run tt server migrate.`);
  }
  assertLiveServerSupportsInviteModel(harness, "headless", model, dataDir, env, options.liveness);
  // Refuse the whole set upfront if the worker roster cannot be read or needs migration.
  const initialSnapshot = readSeatSnapshot(dataDir, { env, liveness: options.liveness });
  knownSeatWorkers(initialSnapshot);

  const callerPath = workerSearchPath(env, options.homeDir, platform);
  const servicePath = matchingServiceSearchPath(dataDir, state.root, platform, options.homeDir);
  const searchPath = servicePath ? mergeSearchPaths(servicePath, callerPath) : callerPath;
  const workerEnv = { ...env, PATH: searchPath };
  const availability = checkHeadlessAgentAvailability(harness, workerEnv, options.homeDir, platform);
  if (!availability.ok) {
    throw new Error(`Cannot start ${agentLabel(harness)} headlessly here (${availability.reason}).`);
  }

  if (!preview && !restricted) await options.confirmFullAccess?.(dataDir);
  const openRooms = () => runtime.commands.listRooms({ read_only: preview }).rooms.filter((room) => room.state !== "closed");
  const outcomes: SetInviteRoomOutcome[] = [];
  const reservedWorkerNames = new Set<string>();

  for (const member of set.members) {
    if (!fs.statSync(member.canonical_path, { throwIfNoEntry: false })?.isDirectory()) {
      outcomes.push({
        canonical_path: member.canonical_path,
        room: roomShortName({ canonical_path: member.canonical_path }),
        room_id: member.room_id,
        status: "failed",
        error: `${member.canonical_path} is not a directory on disk; cannot start a headless worker there.`
      });
      continue;
    }

    const rooms = openRooms();
    const existingRoom = (member.room_id ? rooms.find((room) => room.room_id === member.room_id) : undefined)
      ?? rooms.find((room) => room.canonical_path === member.canonical_path);

    let room: PathRoom;
    try {
      if (existingRoom) {
        runtime.commands.assertRoomAdmission(existingRoom.room_id);
        room = existingRoom;
      } else {
        room = {
          room_id: "",
          canonical_path: member.canonical_path,
          sequence_index: 0,
          state: "idle",
          owner: null,
          reserved_for: null,
          turn_id: 0,
          lease_id: null,
          lease_expires_at: null,
          claim_expires_at: null,
          pending_handoff_event_seq: null,
          updated_at: ""
        };
      }

      const result = await inviteHeadless(runtime, room, harness, identity, {
        env,
        platform,
        preview,
        restricted,
        model,
        autoHeadless: false,
        dataDir,
        skipService: true,
        reservedWorkerNames,
        openRoomOnCommit: existingRoom
          ? undefined
          : () => {
              const opened = runtime.commands.openRoom({ context_path: member.canonical_path });
              runtime.commands.syncRoomSetMemberRoom(member.canonical_path, opened.room_id);
              return opened;
            },
        options: { ...options, confirmFullAccess: undefined }
      });
      outcomes.push({
        canonical_path: member.canonical_path,
        room: result.room,
        room_id: result.room_id || null,
        status: preview ? "preview" : "invited",
        worker_id: result.worker_id,
        worker_action: result.worker_action,
        ...(result.invite ? { invite: result.invite } : {})
      });
    } catch (error) {
      if (error instanceof SeatOccupiedError) {
        outcomes.push({
          canonical_path: member.canonical_path,
          room: roomShortName({ canonical_path: member.canonical_path }),
          room_id: existingRoom?.room_id ?? member.room_id,
          status: "skipped",
          detail: error.message
        });
      } else {
        outcomes.push({
          canonical_path: member.canonical_path,
          room: roomShortName({ canonical_path: member.canonical_path }),
          room_id: existingRoom?.room_id ?? member.room_id,
          status: "failed",
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  let service: HeadlessService;
  if (preview) {
    const daemon = initialSnapshot.kind === "ready" ? initialSnapshot.daemon : initialSnapshot.kind === "none" ? "stopped" : "unknown";
    service = planService(daemon, dataDir, state.root, platform, options.homeDir, launchctl);
  } else if (outcomes.some((outcome) => outcome.status === "invited")) {
    const root = prepareServerRoot(dataDir, env);
    service = ensureService(
      dataDir,
      root,
      platform,
      { env, homeDir: options.homeDir, platform, launchctl, liveness: options.liveness, installService: options.installService },
      launchctl,
      searchPath
    );
  } else {
    const daemon = initialSnapshot.kind === "ready" ? initialSnapshot.daemon : initialSnapshot.kind === "none" ? "stopped" : "unknown";
    service = planService(daemon, dataDir, state.root, platform, options.homeDir, launchctl);
  }

  const anyFailed = outcomes.some((outcome) => outcome.status === "failed");
  const allFailed = outcomes.length > 0 && outcomes.every((outcome) => outcome.status === "failed");
  const anyInvited = outcomes.some((outcome) => outcome.status === "invited");
  const status: SetInviteResult["status"] = preview
    ? allFailed ? "failed" : anyFailed ? "partial" : "preview"
    : allFailed ? "failed" : anyFailed ? "partial" : anyInvited ? "invited" : "nothing_to_invite";

  // Every launch is done and its lock released; one request covers the set.
  const approval = !preview && anyInvited && service.state !== "not_started"
    ? await approveSetKeeperAfterLaunch(runtime, parsed, set.name, env, options.approvalPrompter) : undefined;

  const result: SetInviteResult = {
    status,
    set: set.name,
    mode: "headless",
    harness,
    model: model ?? null,
    restricted,
    rooms: outcomes,
    service,
    ...approval
  };
  printResult(parsed, result, () => renderSetInvite(result, preview));
  if (anyFailed || (!preview && service.state === "not_started")) {
    process.exitCode = 1;
  }
}

function renderSetInvite(result: SetInviteResult, preview: boolean): string {
  const label = seatHarnessLabel(result.harness);
  const heading = preview
    ? `Invite preview: ${label} across set "${result.set}"`
    : `Invited ${label} across set "${result.set}" — ${result.status}`;
  const lines = [heading, ""];
  for (const room of result.rooms) {
    if (room.status === "skipped") {
      lines.push(`  ${room.room} (${room.canonical_path}): skipped — ${room.detail}`);
    } else if (room.status === "failed") {
      lines.push(`  ${room.room} (${room.canonical_path}): failed — ${room.error}`);
    } else {
      const verb = room.worker_action === "add" ? `would add ${room.worker_id}`
        : room.worker_action === "added" ? `added ${room.worker_id}`
        : room.worker_action === "restart" ? `would restart ${room.worker_id}`
        : `restarted ${room.worker_id}`;
      lines.push(`  ${room.room} (${room.canonical_path}): ${verb}`);
    }
  }
  lines.push("", describeService(result.service));
  if (result.service.state === "not_started" || result.service.state === "unknown") {
    lines.push(`  Next: ${result.service.remedy}`);
  }
  if (result.keeper_message) lines.push("", result.keeper_message);
  return lines.join("\n");
}
